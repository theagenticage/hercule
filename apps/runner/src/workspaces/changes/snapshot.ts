/**
 * Turns a checkout's working tree into a stored tree, so the diff that follows
 * compares two trees and never opens a working file itself.
 *
 * Listing asks git, against the shadow repository, which paths differ from
 * HEAD and which are untracked. That output holds names only: git may look at
 * a file to decide whether it changed, but none of its bytes leave git.
 *
 * The snapshot then decides, from each path's `lstat` alone, which content it
 * takes and which it leaves out (a FIFO, a socket or a device; a file over
 * `MAX_SNAPSHOT_FILE_BYTES`; anything past `MAX_SNAPSHOT_BYTES`), reads the
 * rest through `readWorkingFile` and streams the bytes into `git fast-import`
 * inside the shadow repository, on top of HEAD's tree.
 *
 * A path whose content is left out gets, in the snapshot, the same entry it
 * has in the tree the diff starts from: it drops out of git's diff on both
 * sides, so it can never vanish into an equal stand-in or be paired with
 * another file as a rename. `omitted` records it, and the caller lists it
 * itself.
 */
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import { runBoundedGit } from "../git";
import {
  BINARY_SNIFF_BYTES,
  MAX_LISTED_PATHS,
  MAX_LISTING_BYTES,
  MAX_SNAPSHOT_BYTES,
  MAX_SNAPSHOT_FILE_BYTES,
} from "./limits";
import {
  EMPTY_TREE,
  READ_ONLY_GIT_OPTIONS,
  buildExcludesOptions,
  buildListingEnv,
  buildTreeEnv,
  extractFirstLine,
  failWithDetail,
  type OpenRepository,
} from "./read-only-git";
import { readWorkingFile } from "./safe-open";

/** One path that differs between HEAD and the working tree. */
export interface ListedPath {
  readonly path: string;
  /** Tracked in HEAD or the index, as opposed to untracked. */
  readonly tracked: boolean;
  /** Gone from the working tree. */
  readonly deleted: boolean;
  /** A submodule: its new commit is recorded, its files are never read. */
  readonly submodule: boolean;
}

/** The changed paths of a working tree, by path. */
export interface WorkingChanges {
  readonly paths: ReadonlyArray<ListedPath>;
  /** True when some paths were left out: past `MAX_LISTED_PATHS`, or not UTF-8. */
  readonly truncated: boolean;
}

/** A file whose content the snapshot left out. */
export interface OmittedFile {
  readonly reason: "binary" | "tooLarge";
  readonly binary: boolean;
  /** Whether the tree the diff starts from holds the path, which makes it modified rather than added. */
  readonly inBase: boolean;
}

/** A working tree stored as a tree in the shadow repository. */
export interface Snapshot {
  /** A tree-ish naming the snapshot: a tree, or HEAD's commit when nothing differs. */
  readonly tree: string;
  /** The paths whose content was left out, by path. */
  readonly omitted: ReadonlyMap<string, OmittedFile>;
  /** True when some paths were not listed, or some content past the byte cap was left out. */
  readonly truncated: boolean;
}

/** How much output the small commands of a snapshot may write. */
const MAX_SMALL_OUTPUT_BYTES = 64 * 1024;

/** How many working files are examined or read at once. */
const READ_CONCURRENCY = 16;

/** How many paths one `ls-tree` names, keeping its command line short. */
const PATHS_PER_LS_TREE = 200;

/** The ref the snapshot commit is written to, inside the throwaway shadow repository. */
const SNAPSHOT_REF = "refs/heads/snapshot";

/** The message of a read that met a file changing under it. */
const CHANGED_WHILE_READ = "A file changed while its changes were read. Read the changes again.";

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const lenientUtf8 = new TextDecoder("utf-8", { ignoreBOM: true });

/**
 * Splits git's NUL-separated output into tokens. When the output was cut at
 * the cap, the last token may be partial, so it is dropped.
 */
const splitTokens = (bytes: Uint8Array, cut: boolean): Array<Uint8Array> => {
  const tokens: Array<Uint8Array> = [];
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] === 0) {
      tokens.push(bytes.subarray(start, index));
      start = index + 1;
    }
  }
  if (!cut && start < bytes.length) tokens.push(bytes.subarray(start));
  return tokens;
};

/** Decodes a path git wrote, or returns undefined when it is not UTF-8 and cannot be named in an answer. */
const decodePath = (bytes: Uint8Array): string | undefined => {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return undefined;
  }
};

/** Orders two paths the same way every time, by UTF-16 code unit. */
export const comparePaths = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

/** Returns the start tree of the working tree's diff: HEAD's commit, or the empty tree on an unborn HEAD. */
export const readStartTree = (repository: OpenRepository): string =>
  repository.head ?? EMPTY_TREE[repository.objectFormat];

/**
 * Lists the paths of the working tree that differ from HEAD, and the
 * untracked paths that are not ignored, ordered by path and at most
 * `MAX_LISTED_PATHS`. Fails when git fails.
 */
export const listWorkingChanges = (
  repository: OpenRepository,
): Effect.Effect<WorkingChanges, Error> =>
  Effect.gen(function* () {
    const options = {
      cwd: repository.workTree,
      env: buildListingEnv(repository.shadow, repository),
      maxOutputBytes: MAX_LISTING_BYTES,
    };
    const differing = yield* runBoundedGit(
      [
        ...READ_ONLY_GIT_OPTIONS,
        "diff-index",
        "--raw",
        "-z",
        "--no-abbrev",
        "--no-renames",
        "--ignore-submodules=dirty",
        readStartTree(repository),
        "--",
      ],
      options,
    );
    if (differing.exitCode !== 0 && !differing.overflowed)
      return yield* failWithDetail(
        "git could not list the changed files. The runner's log has git's message.",
        extractFirstLine(differing.stderr),
      );
    const untracked = yield* runBoundedGit(
      [
        ...READ_ONLY_GIT_OPTIONS,
        ...buildExcludesOptions(repository),
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      options,
    );
    if (untracked.exitCode !== 0 && !untracked.overflowed)
      return yield* failWithDetail(
        "git could not list the untracked files. The runner's log has git's message.",
        extractFirstLine(untracked.stderr),
      );

    let truncated = differing.overflowed || untracked.overflowed;
    const paths: Array<ListedPath> = [];
    const differingTokens = splitTokens(differing.stdout, differing.overflowed);
    // Each entry is a ":<old mode> <new mode> <old id> <new id> <status>" token, then the path.
    for (let index = 0; index + 1 < differingTokens.length; index += 2) {
      const [, newMode, , , status] = lenientUtf8
        .decode(differingTokens[index])
        .slice(1)
        .split(" ");
      const path = decodePath(differingTokens[index + 1]!);
      if (path === undefined) {
        truncated = true;
        continue;
      }
      paths.push({ path, tracked: true, deleted: status === "D", submodule: newMode === "160000" });
    }
    for (const token of splitTokens(untracked.stdout, untracked.overflowed)) {
      const path = decodePath(token);
      // A nested repository is listed as its directory, with a trailing slash;
      // its files are its own and are never read.
      if (path === undefined || path.endsWith("/")) {
        truncated ||= path === undefined;
        continue;
      }
      paths.push({ path, tracked: false, deleted: false, submodule: false });
    }
    // The sort is stable, so a tracked path git deleted from the index stays
    // ahead of the same path listed as untracked, and its `D` comes first.
    paths.sort((left, right) => comparePaths(left.path, right.path));
    return paths.length > MAX_LISTED_PATHS
      ? { paths: paths.slice(0, MAX_LISTED_PATHS), truncated: true }
      : { paths, truncated };
  });

/**
 * Returns the commit a changed submodule's HEAD is on, as git resolves it from
 * the submodule's refs, or undefined when git does not name one. Git reads no
 * file of the submodule for this.
 */
const readSubmoduleCommit = (
  repository: OpenRepository,
  path: string,
): Effect.Effect<string | undefined, Error> =>
  Effect.map(
    runBoundedGit(
      [
        ...READ_ONLY_GIT_OPTIONS,
        "diff-index",
        "-p",
        "--no-ext-diff",
        "--no-textconv",
        "--submodule=short",
        "--ignore-submodules=dirty",
        readStartTree(repository),
        "--",
        path,
      ],
      {
        cwd: repository.workTree,
        env: buildListingEnv(repository.shadow, repository),
        maxOutputBytes: MAX_SMALL_OUTPUT_BYTES,
      },
    ),
    (outcome) =>
      /^\+Subproject commit ([0-9a-f]{40}|[0-9a-f]{64})$/m.exec(
        lenientUtf8.decode(outcome.stdout),
      )?.[1],
  );

/** An entry of a stored tree: its mode and object name. */
interface TreeEntry {
  readonly mode: string;
  readonly id: string;
}

/**
 * Returns the entries `tree` holds at exactly `paths`. A path that is a
 * directory there, or absent, has no entry.
 */
const readTreeEntries = (
  repository: OpenRepository,
  tree: string,
  paths: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, TreeEntry>, Error> =>
  Effect.gen(function* () {
    const entries = new Map<string, TreeEntry>();
    const wanted = new Set(paths);
    for (let start = 0; start < paths.length; start += PATHS_PER_LS_TREE) {
      const listed = yield* runBoundedGit(
        [
          "ls-tree",
          "-r",
          "-z",
          "--full-tree",
          tree,
          "--",
          ...paths.slice(start, start + PATHS_PER_LS_TREE),
        ],
        { env: buildTreeEnv(repository.shadow), maxOutputBytes: MAX_LISTING_BYTES },
      );
      if (listed.exitCode !== 0 || listed.overflowed)
        return yield* failWithDetail(
          "git could not read the tree the changes start from. The runner's log has git's message.",
          extractFirstLine(listed.stderr),
        );
      // Each entry is "<mode> <type> <id>\t<path>".
      for (const token of splitTokens(listed.stdout, false)) {
        const tab = token.indexOf(9);
        const path = decodePath(token.subarray(tab + 1));
        const [mode, , id] = lenientUtf8.decode(token.subarray(0, tab)).split(" ");
        if (path !== undefined && wanted.has(path) && mode !== undefined && id !== undefined)
          entries.set(path, { mode, id });
      }
    }
    return entries;
  });

/**
 * Quotes a path for a `fast-import` command, C-style: the path always goes in
 * double quotes, so a space, a newline or a leading quote cannot be misread.
 */
export const quoteFastImportPath = (path: string): string =>
  // The control characters are what must be escaped: git reads each as `\NNN`.
  // eslint-disable-next-line no-control-regex
  `"${path.replace(/[\\"\u0000-\u001f\u007f]/g, (character) =>
    character === "\\" || character === '"'
      ? `\\${character}`
      : `\\${character.charCodeAt(0).toString(8).padStart(3, "0")}`,
  )}"`;

/** What a path's `lstat` decides about it before any byte is read. */
type Plan =
  | { readonly kind: "delete" }
  | { readonly kind: "read" }
  | { readonly kind: "omit"; readonly reason: "binary" | "tooLarge"; readonly sniff: boolean };

/** Decides from `lstat` alone what the snapshot does with one listed path. */
const planPath = async (root: string, entry: ListedPath): Promise<{ plan: Plan; size: number }> => {
  try {
    const found = await lstat(join(root, entry.path));
    if (found.isDirectory()) return { plan: { kind: "delete" }, size: 0 };
    if (found.isSymbolicLink()) return { plan: { kind: "read" }, size: 0 };
    if (!found.isFile()) return { plan: { kind: "omit", reason: "binary", sniff: false }, size: 0 };
    return found.size > MAX_SNAPSHOT_FILE_BYTES
      ? { plan: { kind: "omit", reason: "tooLarge", sniff: true }, size: 0 }
      : { plan: { kind: "read" }, size: found.size };
  } catch {
    return { plan: { kind: "delete" }, size: 0 };
  }
};

const encoder = new TextEncoder();

/**
 * Stores the working tree as a tree in the shadow repository: HEAD's tree
 * with every listed path as it is on disk now, and every path whose content
 * is left out as it is in `from`, the tree the diff starts from. With
 * `onlyPaths`, only those paths' content is read; every listed deletion is
 * kept, so a rename into one of them still pairs. Returns HEAD's commit (or
 * the empty tree) unchanged when nothing is listed.
 *
 * Fails when a file changes kind or grows past its cap between the `lstat`
 * and the read, or is swapped for a link, with a message that asks to read
 * again; and when git fails.
 */
export const writeSnapshot = (
  repository: OpenRepository,
  listed: WorkingChanges,
  from: string,
  onlyPaths?: ReadonlySet<string>,
): Effect.Effect<Snapshot, Error> =>
  Effect.gen(function* () {
    if (listed.paths.length === 0)
      return { tree: readStartTree(repository), omitted: new Map(), truncated: listed.truncated };
    const isRead = (entry: ListedPath): boolean =>
      !entry.deleted && !entry.submodule && (onlyPaths === undefined || onlyPaths.has(entry.path));

    const plans = new Map<ListedPath, Plan>();
    const omitted = new Map<string, OmittedFile>();
    let truncated = listed.truncated;
    let budget = MAX_SNAPSHOT_BYTES;
    const toPlan = listed.paths.filter(isRead);
    for (let start = 0; start < toPlan.length; start += READ_CONCURRENCY) {
      const batch = toPlan.slice(start, start + READ_CONCURRENCY);
      const planned = yield* Effect.promise(() =>
        Promise.all(batch.map((entry) => planPath(repository.workTree, entry))),
      );
      for (const [index, entry] of batch.entries()) {
        let { plan } = planned[index]!;
        const { size } = planned[index]!;
        if (plan.kind === "read") {
          if (size > budget) {
            plan = { kind: "omit", reason: "tooLarge", sniff: false };
            truncated = true;
          } else budget -= size;
        }
        // The first bytes read to tell whether a file is binary count toward
        // the budget too, reserved here at their most.
        if (plan.kind === "omit" && plan.sniff) {
          if (budget < BINARY_SNIFF_BYTES) {
            plan = { ...plan, sniff: false };
            truncated = true;
          } else budget -= BINARY_SNIFF_BYTES;
        }
        plans.set(entry, plan);
      }
    }

    // A file over the size cap is listed as binary when its first bytes hold a NUL.
    const omittedPaths: Array<string> = [];
    for (const [entry, plan] of plans) {
      if (plan.kind !== "omit") continue;
      let binary = plan.reason === "binary";
      if (plan.sniff) {
        const start = yield* Effect.promise(() =>
          readWorkingFile(repository.workTree, entry.path, BINARY_SNIFF_BYTES),
        );
        if (start.kind !== "omitted" || start.reason !== "tooLarge")
          return yield* Effect.fail(new Error(CHANGED_WHILE_READ));
        binary = start.binary;
      }
      omitted.set(entry.path, { reason: plan.reason, binary, inBase: false });
      omittedPaths.push(entry.path);
    }
    const baseEntries = yield* readTreeEntries(repository, from, omittedPaths);
    for (const [path, file] of omitted)
      omitted.set(path, { ...file, inBase: baseEntries.has(path) });

    const submoduleCommits = new Map<string, string>();
    for (const entry of listed.paths) {
      if (
        !entry.submodule ||
        entry.deleted ||
        (onlyPaths !== undefined && !onlyPaths.has(entry.path))
      )
        continue;
      const commit = yield* readSubmoduleCommit(repository, entry.path);
      if (commit !== undefined) submoduleCommits.set(entry.path, commit);
    }

    const writeInput = async (input: Bun.FileSink): Promise<void> => {
      const writeLine = async (line: string) => {
        await input.write(encoder.encode(line));
      };
      const writeBlob = async (mode: string, path: string, bytes: Uint8Array) => {
        await writeLine(
          `M ${mode} inline ${quoteFastImportPath(path)}\ndata ${String(bytes.byteLength)}\n`,
        );
        await input.write(bytes);
        await input.write("\n");
        await input.flush();
      };
      await writeLine(
        `commit ${SNAPSHOT_REF}\ncommitter snapshot <snapshot> 0 +0000\ndata 0\n${
          repository.head === null ? "" : `from ${repository.head}\n`
        }`,
      );
      const toRead = listed.paths.filter((entry) => plans.get(entry)?.kind === "read");
      const reads = new Map<ListedPath, Awaited<ReturnType<typeof readWorkingFile>>>();
      let readCursor = 0;
      for (const entry of listed.paths) {
        const quoted = quoteFastImportPath(entry.path);
        if (entry.deleted) {
          if (entry.tracked) await writeLine(`D ${quoted}\n`);
          continue;
        }
        if (entry.submodule) {
          const commit = submoduleCommits.get(entry.path);
          if (commit !== undefined) await writeLine(`M 160000 ${commit} ${quoted}\n`);
          continue;
        }
        const plan = plans.get(entry);
        if (plan === undefined) continue;
        if (plan.kind === "delete") {
          if (entry.tracked) await writeLine(`D ${quoted}\n`);
          continue;
        }
        if (plan.kind === "omit") {
          const base = baseEntries.get(entry.path);
          await writeLine(
            base === undefined ? `D ${quoted}\n` : `M ${base.mode} ${base.id} ${quoted}\n`,
          );
          continue;
        }
        if (!reads.has(entry)) {
          // Reads run a batch ahead, in path order, while the stream waits.
          const next = toRead.slice(readCursor, readCursor + READ_CONCURRENCY);
          readCursor += next.length;
          const files = await Promise.all(
            next.map((one) =>
              readWorkingFile(repository.workTree, one.path, MAX_SNAPSHOT_FILE_BYTES),
            ),
          );
          next.forEach((one, index) => reads.set(one, files[index]!));
        }
        const file = reads.get(entry)!;
        reads.delete(entry);
        if (file.kind === "missing") {
          if (entry.tracked) await writeLine(`D ${quoted}\n`);
        } else if (file.kind === "link") await writeBlob("120000", entry.path, file.target);
        else if (file.kind === "file")
          await writeBlob(file.executable ? "100755" : "100644", entry.path, file.bytes);
        else throw new Error(CHANGED_WHILE_READ);
      }
      await writeLine("done\n");
      await input.flush();
    };

    const env = buildTreeEnv(repository.shadow);
    let changedWhileRead = false;
    const imported = yield* runBoundedGit(["fast-import", "--quiet", "--done"], {
      env,
      maxOutputBytes: MAX_SMALL_OUTPUT_BYTES,
      writeInput: (input) =>
        writeInput(input).catch((error: unknown) => {
          changedWhileRead = error instanceof Error && error.message === CHANGED_WHILE_READ;
          throw error;
        }),
    });
    if (changedWhileRead) return yield* Effect.fail(new Error(CHANGED_WHILE_READ));
    if (imported.exitCode !== 0)
      return yield* failWithDetail(
        "git could not store the working tree. The runner's log has git's message.",
        extractFirstLine(imported.stderr),
      );
    const tree = yield* runBoundedGit(["rev-parse", "--verify", `${SNAPSHOT_REF}^{tree}`], {
      env,
      maxOutputBytes: MAX_SMALL_OUTPUT_BYTES,
    });
    if (tree.exitCode !== 0)
      return yield* failWithDetail(
        "git could not read the stored working tree. The runner's log has git's message.",
        extractFirstLine(tree.stderr),
      );
    return { tree: lenientUtf8.decode(tree.stdout).trim(), omitted, truncated };
  });

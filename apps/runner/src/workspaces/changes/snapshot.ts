/**
 * Turns a checkout's working tree into a stored tree, so the diff that follows
 * compares two trees and never opens a working file itself.
 *
 * Listing asks git, against the shadow repository, which paths differ from
 * HEAD and which are untracked. That output holds names only: git may look at
 * a file to decide whether it changed, but none of its bytes leave git. The
 * snapshot then reads each listed path through `readWorkingFile` and streams
 * the bytes into `git fast-import` inside the shadow repository, on top of
 * HEAD's tree. A file whose content is left out still gets a one-byte stand-in
 * there, so it stays listed as changed; `omitted` records why.
 */
import * as Effect from "effect/Effect";
import { runBoundedGit } from "../git";
import {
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
  type ResolvedRepository,
} from "./read-only-git";
import { readWorkingFile, type WorkingFile } from "./safe-open";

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

/** Why a file's content was left out of the snapshot, and whether it is binary. */
export interface OmittedContent {
  readonly reason: "binary" | "tooLarge";
  readonly binary: boolean;
}

/** A working tree stored as a tree in the shadow repository. */
export interface Snapshot {
  /** A tree-ish naming the snapshot: a tree, or HEAD's commit when nothing differs. */
  readonly tree: string;
  /** The paths whose content was left out, by path. */
  readonly omitted: ReadonlyMap<string, OmittedContent>;
  /** True when some paths were not listed, or some content past the byte cap was left out. */
  readonly truncated: boolean;
}

/** How much output the small commands of a snapshot may write. */
const MAX_SMALL_OUTPUT_BYTES = 64 * 1024;

/** How many working files are read at once while the snapshot streams. */
const READ_CONCURRENCY = 16;

/** The ref the snapshot commit is written to, inside the throwaway shadow repository. */
const SNAPSHOT_REF = "refs/heads/snapshot";

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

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

/** Returns the start tree of the working tree's diff: HEAD's commit, or the empty tree on an unborn HEAD. */
export const readStartTree = (repository: ResolvedRepository): string =>
  repository.head ?? EMPTY_TREE[repository.objectFormat];

/**
 * Lists the paths of the working tree that differ from HEAD, and the
 * untracked paths that are not ignored, at most `MAX_LISTED_PATHS`. Fails
 * with git's message when git fails.
 */
export const listWorkingChanges = (
  shadow: string,
  repository: ResolvedRepository,
): Effect.Effect<
  { readonly paths: ReadonlyArray<ListedPath>; readonly truncated: boolean },
  Error
> =>
  Effect.gen(function* () {
    const env = buildListingEnv(shadow, repository);
    const options = { cwd: repository.workTree, env, maxOutputBytes: MAX_LISTING_BYTES };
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
      return yield* Effect.fail(
        new Error(`git could not list the changed files: ${extractFirstLine(differing.stderr)}`),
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
      return yield* Effect.fail(
        new Error(`git could not list the untracked files: ${extractFirstLine(untracked.stderr)}`),
      );

    let truncated = differing.overflowed || untracked.overflowed;
    const paths: Array<ListedPath> = [];
    const differingTokens = splitTokens(differing.stdout, differing.overflowed);
    // Each entry is a ":<old mode> <new mode> <old id> <new id> <status>" token, then the path.
    for (let index = 0; index + 1 < differingTokens.length; index += 2) {
      const [, newMode, , , status] = new TextDecoder()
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
    if (paths.length > MAX_LISTED_PATHS)
      return { paths: paths.slice(0, MAX_LISTED_PATHS), truncated: true };
    return { paths, truncated };
  });

/**
 * Returns the commit a changed submodule's HEAD is on, as git resolves it from
 * the submodule's refs, or undefined when git does not name one. Git reads no
 * file of the submodule for this.
 */
const readSubmoduleCommit = (
  shadow: string,
  repository: ResolvedRepository,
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
        env: buildListingEnv(shadow, repository),
        maxOutputBytes: MAX_SMALL_OUTPUT_BYTES,
      },
    ),
    (outcome) =>
      /^\+Subproject commit ([0-9a-f]{40}|[0-9a-f]{64})$/m.exec(
        new TextDecoder().decode(outcome.stdout),
      )?.[1],
  );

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

/** The content a file whose own content is left out gets in the snapshot. */
const STAND_IN = new Uint8Array([0]);

const encoder = new TextEncoder();

/**
 * Stores the working tree as a tree in `shadow`: HEAD's tree with every
 * listed path replaced by what is on disk now. Returns HEAD's commit (or the
 * empty tree) unchanged when nothing is listed. Fails with git's message when
 * fast-import fails.
 */
export const writeSnapshot = (
  shadow: string,
  repository: ResolvedRepository,
  listed: { readonly paths: ReadonlyArray<ListedPath>; readonly truncated: boolean },
): Effect.Effect<Snapshot, Error> =>
  Effect.gen(function* () {
    if (listed.paths.length === 0)
      return { tree: readStartTree(repository), omitted: new Map(), truncated: listed.truncated };
    const submoduleCommits = new Map<string, string>();
    for (const entry of listed.paths) {
      if (!entry.submodule || entry.deleted) continue;
      const commit = yield* readSubmoduleCommit(shadow, repository, entry.path);
      if (commit !== undefined) submoduleCommits.set(entry.path, commit);
    }
    const omitted = new Map<string, OmittedContent>();
    let truncated = listed.truncated;
    let snapshotBytes = 0;

    const writeInput = async (input: Bun.FileSink): Promise<void> => {
      const writeBlob = async (mode: string, path: string, bytes: Uint8Array) => {
        await input.write(
          encoder.encode(
            `M ${mode} inline ${quoteFastImportPath(path)}\ndata ${String(bytes.byteLength)}\n`,
          ),
        );
        await input.write(bytes);
        await input.write("\n");
        await input.flush();
      };
      await input.write(
        `commit ${SNAPSHOT_REF}\ncommitter snapshot <snapshot> 0 +0000\ndata 0\n${
          repository.head === null ? "" : `from ${repository.head}\n`
        }`,
      );
      for (let start = 0; start < listed.paths.length; start += READ_CONCURRENCY) {
        const batch = listed.paths.slice(start, start + READ_CONCURRENCY);
        const files = await Promise.all(
          batch.map((entry): Promise<WorkingFile | undefined> =>
            entry.deleted || entry.submodule || snapshotBytes > MAX_SNAPSHOT_BYTES
              ? Promise.resolve(undefined)
              : readWorkingFile(repository.workTree, entry.path, MAX_SNAPSHOT_FILE_BYTES),
          ),
        );
        for (const [index, entry] of batch.entries()) {
          const file = files[index];
          const quoted = quoteFastImportPath(entry.path);
          if (entry.submodule && !entry.deleted) {
            const commit = submoduleCommits.get(entry.path);
            if (commit !== undefined) await input.write(`M 160000 ${commit} ${quoted}\n`);
            continue;
          }
          if (entry.deleted || file?.kind === "missing" || file?.kind === "directory") {
            if (entry.tracked) await input.write(`D ${quoted}\n`);
            continue;
          }
          if (
            file === undefined ||
            (file.kind === "file" && snapshotBytes + file.bytes.byteLength > MAX_SNAPSHOT_BYTES)
          ) {
            // Past the snapshot's byte cap: the file stays listed, without content.
            truncated = true;
            snapshotBytes = MAX_SNAPSHOT_BYTES + 1;
            omitted.set(entry.path, { reason: "tooLarge", binary: false });
            await writeBlob("100644", entry.path, STAND_IN);
            continue;
          }
          if (file.kind === "link") {
            await writeBlob("120000", entry.path, file.target);
            continue;
          }
          if (file.kind === "omitted") {
            omitted.set(entry.path, { reason: file.reason, binary: file.binary });
            await writeBlob("100644", entry.path, STAND_IN);
            continue;
          }
          snapshotBytes += file.bytes.byteLength;
          await writeBlob(file.executable ? "100755" : "100644", entry.path, file.bytes);
        }
      }
      await input.write("done\n");
      await input.flush();
    };

    const env = buildTreeEnv(shadow);
    const imported = yield* runBoundedGit(["fast-import", "--quiet", "--done"], {
      env,
      maxOutputBytes: MAX_SMALL_OUTPUT_BYTES,
      writeInput,
    });
    if (imported.exitCode !== 0)
      return yield* Effect.fail(
        new Error(`git could not store the working tree: ${extractFirstLine(imported.stderr)}`),
      );
    const tree = yield* runBoundedGit(["rev-parse", "--verify", `${SNAPSHOT_REF}^{tree}`], {
      env,
      maxOutputBytes: MAX_SMALL_OUTPUT_BYTES,
    });
    if (tree.exitCode !== 0)
      return yield* Effect.fail(
        new Error(`git could not read the stored working tree: ${extractFirstLine(tree.stderr)}`),
      );
    return { tree: new TextDecoder().decode(tree.stdout).trim(), omitted, truncated };
  });

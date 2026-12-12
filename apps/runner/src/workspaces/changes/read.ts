/**
 * Reads a checkout's changes: the Changed Files of a Diff Scope, one File
 * Diff, and the Change Totals (spec 03 section 6.10). Nothing is stored.
 *
 * Every read follows the same four steps:
 *
 * 1. Resolve where the checkout's git lives and check it is the registered
 *    storage (`read-only-git.ts`).
 * 2. List the working tree's changed paths, names only (`snapshot.ts`).
 * 3. Store the working tree as a tree, reading each file through the one safe
 *    reader (`snapshot.ts`, `safe-open.ts`).
 * 4. Compare two stored trees. Git gets no working tree and no index here,
 *    so it opens no working file.
 *
 * The scope only chooses the two trees. A `commit` scope compares two
 * commits, so it needs no snapshot.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  DiffPath,
  MAX_CHANGE_COMMITS,
  MAX_CHANGED_FILES,
  type ChangeTotals,
  type ChangedFile,
  type CommitSummary,
  type DiffScope,
  type FileDiff,
  type FileDiffResult,
  type WorkspaceChanges,
} from "@hercule/protocol";
import { FILE_DIFFS_ROOM, takeFileDiffResult } from "../../frame-size";
import { runBoundedGit } from "../git";
import type { RegisteredCheckout } from "../registry";
import {
  MAX_FAILURE_BYTES,
  MAX_LISTED_PATHS,
  MAX_LISTING_BYTES,
  MAX_PATCH_BYTES,
  MAX_PATH_BYTES,
  MAX_SUBJECT_BYTES,
} from "./limits";
import {
  EMPTY_TREE,
  buildTreeEnv,
  extractFirstLine,
  failWithDetail,
  openRepository,
  readCommit,
  readRef,
  readShadowText,
  readSymbolicRef,
  type OpenRepository,
} from "./read-only-git";
import { comparePaths, listWorkingChanges, writeSnapshot, type OmittedFile } from "./snapshot";

/** The two trees a diff compares, and what the answer says about them. */
interface DiffEnds {
  readonly scope: DiffScope;
  /** The base commit the answer names; null on an unborn HEAD and for a root commit. */
  readonly base: string | null;
  /** The tree-ish the diff starts from. */
  readonly from: string;
  /** The tree-ish the diff ends at, or null for the working tree, which a snapshot stores first. */
  readonly to: string | null;
}

/** Every Changed File of a diff, before the answer's caps, with why some content was left out. */
interface TreeDiff {
  readonly files: ReadonlyArray<ChangedFile>;
  readonly omitted: ReadonlyMap<string, OmittedFile>;
  readonly truncated: boolean;
  readonly ends: DiffEnds;
  /** The tree-ish the diff ended at, for a patch read afterwards. */
  readonly to: string;
}

const isDiffPath = Schema.is(DiffPath);

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

/** Cuts `text` to at most `maxBytes` of UTF-8, at a character boundary. */
export const cutToBytes = (text: string, maxBytes: number): string => {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let cut = "";
  let bytes = 0;
  for (const character of text) {
    const size = Buffer.byteLength(character, "utf8");
    if (bytes + size > maxBytes) break;
    cut += character;
    bytes += size;
  }
  return cut;
};

/** Checks that a path can be named in an answer: short enough, and a valid diff path. */
const isAnswerablePath = (path: string): boolean =>
  Buffer.byteLength(path, "utf8") <= MAX_PATH_BYTES && isDiffPath(path);

/**
 * Returns the base commit of the `branch` scope, or undefined when none
 * resolves: the merge base of HEAD and the local remote-tracking ref of the
 * branch the checkout started from (else the remote's default branch), and
 * else the checkout's recorded base commit. Never fetches. Only the refs are
 * read in the checkout; the merge base and the commits are read in the
 * shadow repository.
 */
const resolveBranchBase = (
  repository: OpenRepository,
  checkout: RegisteredCheckout,
): Effect.Effect<string | undefined, Error> =>
  Effect.gen(function* () {
    if (repository.head === null) return undefined;
    const remote = checkout.remoteName ?? "origin";
    const started =
      checkout.startingRevision?.kind === "remote" ? checkout.startingRevision.branch : undefined;
    const branch =
      started ??
      (yield* readSymbolicRef(repository, `refs/remotes/${remote}/HEAD`))?.replace(
        `refs/remotes/${remote}/`,
        "",
      );
    if (branch !== undefined && branch !== "") {
      const tracking = yield* readRef(repository, `refs/remotes/${remote}/${branch}`);
      const mergeBase =
        tracking === undefined
          ? undefined
          : yield* readShadowText(repository.shadow, ["merge-base", repository.head, tracking]);
      if (mergeBase !== undefined && mergeBase !== "") return mergeBase;
    }
    if (checkout.baseCommit === undefined || checkout.baseCommit === null) return undefined;
    return yield* readCommit(repository.shadow, checkout.baseCommit);
  });

/**
 * Chooses the two trees `scope` compares; `null` asks for the default scope,
 * `branch` when its base resolves, else `uncommitted`. Fails with a message
 * for the user when the scope is unavailable.
 */
const resolveDiffEnds = (
  repository: OpenRepository,
  checkout: RegisteredCheckout,
  scope: DiffScope | null,
): Effect.Effect<DiffEnds, Error> =>
  Effect.gen(function* () {
    if (scope?.kind === "commit") {
      const commit = yield* readCommit(repository.shadow, scope.sha);
      if (commit === undefined)
        return yield* Effect.fail(
          new Error(`The commit ${scope.sha} is not in this checkout's repository.`),
        );
      const parent = yield* readCommit(repository.shadow, `${commit}^1`);
      return {
        scope,
        base: parent ?? null,
        from: parent ?? EMPTY_TREE[repository.objectFormat],
        to: commit,
      };
    }
    if (scope === null || scope.kind === "branch") {
      const base = yield* resolveBranchBase(repository, checkout);
      if (base !== undefined) return { scope: { kind: "branch" }, base, from: base, to: null };
      if (scope !== null)
        return yield* Effect.fail(
          new Error(
            "The branch scope is unavailable: the checkout has no base branch or base commit to compare with. Choose the uncommitted scope.",
          ),
        );
    }
    return {
      scope: { kind: "uncommitted" },
      base: repository.head,
      from: repository.head ?? EMPTY_TREE[repository.objectFormat],
      to: null,
    };
  });

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Git's NUL-separated output, split into tokens. */
interface Tokens {
  readonly texts: ReadonlyArray<string>;
  /** The indexes of the tokens that are not UTF-8. Only a path can be; such a path cannot be named in an answer. */
  readonly invalid: ReadonlySet<number>;
}

/** Splits NUL-separated output into tokens. Bytes after the last NUL, cut at the cap, are dropped. */
const splitTokens = (bytes: Uint8Array): Tokens => {
  const texts: Array<string> = [];
  const invalid = new Set<number>();
  let start = 0;
  for (let index = 0; index < bytes.length; index += 1) {
    if (bytes[index] !== 0) continue;
    const token = bytes.subarray(start, index);
    try {
      texts.push(strictUtf8.decode(token));
    } catch {
      invalid.add(texts.length);
      texts.push(decoder.decode(token));
    }
    start = index + 1;
  }
  return { texts, invalid };
};

const CHANGE_KINDS: Readonly<Record<string, ChangedFile["change"]>> = {
  A: "added",
  D: "removed",
  M: "modified",
  T: "modified",
  R: "renamed",
};

/**
 * Parses `git diff --raw --numstat -z --no-abbrev` into at most
 * `MAX_LISTED_PATHS` Changed Files. The raw records come first, each a
 * `:<old mode> <new mode> <old id> <new id> <status>` token and one path, or
 * two for a rename; then one numstat record per file,
 * `<added>\t<removed>\t<path>`, whose path is empty and followed by two
 * tokens for a rename. Only the first two tabs separate: a path may hold one.
 *
 * A file's `revision` is `<old mode>:<old id>:<new mode>:<new id>`: both
 * blobs and both modes, so a content edit and a mode change each give a new
 * one, and a repeat read without edits gives the same.
 */
const parseTreeDiff = ({
  texts,
  invalid,
}: Tokens): { readonly files: Array<ChangedFile>; readonly dropped: boolean } => {
  const raw: Array<{
    path: string;
    previousPath: string | null;
    change: ChangedFile["change"];
    revision: string;
  }> = [];
  let dropped = false;
  let index = 0;
  while (index < texts.length && texts[index]!.startsWith(":")) {
    const [oldMode = "", newMode = "", oldId = "", newId = "", status = ""] =
      texts[index]!.slice(1).split(" ");
    const change = CHANGE_KINDS[status[0] ?? ""] ?? "modified";
    const pathCount = change === "renamed" ? 2 : 1;
    if (index + pathCount >= texts.length) break;
    const path = texts[index + pathCount]!;
    const previousPath = change === "renamed" ? texts[index + 1]! : null;
    if (
      invalid.has(index + 1) ||
      invalid.has(index + pathCount) ||
      !isAnswerablePath(path) ||
      (previousPath !== null && !isAnswerablePath(previousPath)) ||
      raw.length >= MAX_LISTED_PATHS
    )
      dropped = true;
    else
      raw.push({ path, previousPath, change, revision: `${oldMode}:${oldId}:${newMode}:${newId}` });
    index += 1 + pathCount;
  }
  const counts = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  while (index < texts.length) {
    const record = texts[index]!;
    const first = record.indexOf("\t");
    const second = record.indexOf("\t", first + 1);
    const added = record.slice(0, first);
    const removed = record.slice(first + 1, second);
    let target = record.slice(second + 1);
    if (target === "") {
      target = texts[index + 2] ?? "";
      index += 3;
    } else index += 1;
    const binary = added === "-";
    counts.set(target, {
      additions: binary ? 0 : Number(added),
      deletions: binary ? 0 : Number(removed),
      binary,
    });
  }
  const files = raw.map((entry) => ({
    ...entry,
    ...(counts.get(entry.path) ?? { additions: 0, deletions: 0, binary: false }),
  }));
  return { files, dropped };
};

/**
 * Runs `use` with the checkout open for one read (`openRepository`); the
 * shadow git directory is deleted afterwards. Fails with a message for the
 * user when the checkout cannot be read or its storage is not the registered
 * one.
 */
const withRepository = <A>(
  storageDir: string,
  checkout: RegisteredCheckout,
  use: (repository: OpenRepository) => Effect.Effect<A, Error>,
): Effect.Effect<A, Error> =>
  Effect.scoped(Effect.flatMap(openRepository(checkout, storageDir), use));

/**
 * Compares the two trees of `scope`, snapshotting the working tree when the
 * scope ends there. With `onlyPaths`, only those paths' content is read (see
 * `writeSnapshot`), so the result is exact for those paths alone. Files whose
 * content was left out are listed from the snapshot's record, never from git.
 */
const readTreeDiff = (
  repository: OpenRepository,
  checkout: RegisteredCheckout,
  scope: DiffScope | null,
  onlyPaths?: ReadonlySet<string>,
): Effect.Effect<TreeDiff, Error> =>
  Effect.gen(function* () {
    const ends = yield* resolveDiffEnds(repository, checkout, scope);
    const snapshot =
      ends.to === null
        ? yield* writeSnapshot(
            repository,
            yield* listWorkingChanges(repository),
            ends.from,
            onlyPaths,
          )
        : { tree: ends.to, omitted: new Map<string, OmittedFile>(), truncated: false };
    const compared = yield* runBoundedGit(
      [
        "diff",
        "--raw",
        "--numstat",
        "-z",
        "--no-abbrev",
        "--find-renames",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=dirty",
        ends.from,
        snapshot.tree,
        "--",
      ],
      { env: buildTreeEnv(repository.shadow), maxOutputBytes: MAX_LISTING_BYTES },
    );
    if (compared.exitCode !== 0 && !compared.overflowed)
      return yield* failWithDetail(
        "git could not compare the changes. The runner's log has git's message.",
        extractFirstLine(compared.stderr),
      );
    const parsed = parseTreeDiff(splitTokens(compared.stdout));
    const omittedFiles = [...snapshot.omitted].map(([path, file]): ChangedFile => ({
      path,
      previousPath: null,
      change: file.inBase ? "modified" : "added",
      additions: 0,
      deletions: 0,
      binary: file.binary,
      // Its content was left out, so an edit to it cannot be seen.
      revision: null,
    }));
    return {
      files: [...parsed.files, ...omittedFiles].sort((left, right) =>
        comparePaths(left.path, right.path),
      ),
      omitted: snapshot.omitted,
      truncated: snapshot.truncated || compared.overflowed || parsed.dropped,
      ends,
      to: snapshot.tree,
    };
  });

/** Returns the commits from `base` to `head`, newest first, and whether more than the cap exist. */
const readCommits = (
  shadow: string,
  base: string,
  head: string,
): Effect.Effect<
  { readonly commits: ReadonlyArray<CommitSummary>; readonly truncated: boolean },
  Error
> =>
  Effect.gen(function* () {
    const logged = yield* runBoundedGit(
      [
        "log",
        "--no-show-signature",
        "--no-color",
        "-z",
        "--format=%H%x00%s%x00%aI",
        `--max-count=${String(MAX_CHANGE_COMMITS + 1)}`,
        `${base}..${head}`,
        "--",
      ],
      { env: buildTreeEnv(shadow), maxOutputBytes: MAX_LISTING_BYTES },
    );
    if (logged.exitCode !== 0 && !logged.overflowed)
      return yield* failWithDetail(
        "git could not list the branch's commits. The runner's log has git's message.",
        extractFirstLine(logged.stderr),
      );
    const fields = decoder.decode(logged.stdout).split("\0");
    const commits: Array<CommitSummary> = [];
    for (let index = 0; index + 2 < fields.length; index += 3) {
      const authored = new Date(fields[index + 2]!);
      if (Number.isNaN(authored.getTime())) continue;
      commits.push({
        sha: fields[index]!,
        subject: cutToBytes(fields[index + 1]!, MAX_SUBJECT_BYTES),
        authoredAt: authored.toISOString(),
      });
    }
    return {
      commits: commits.slice(0, MAX_CHANGE_COMMITS),
      truncated: logged.overflowed || commits.length > MAX_CHANGE_COMMITS,
    };
  });

/**
 * Reads the Changed Files of `checkout` under `scope`, or under its default
 * scope when `scope` is null. Lists at most `MAX_CHANGED_FILES`, by path, and
 * for `branch` the commits since the base. `storageDir` is the runner's
 * storage, where the shadow git directory is made. Fails with a message for
 * the user.
 */
export const readChanges = (
  storageDir: string,
  checkout: RegisteredCheckout,
  scope: DiffScope | null,
): Effect.Effect<WorkspaceChanges, Error> =>
  withRepository(storageDir, checkout, (repository) =>
    Effect.gen(function* () {
      const diff = yield* readTreeDiff(repository, checkout, scope);
      const listed = diff.files.slice(0, MAX_CHANGED_FILES);
      const commits =
        diff.ends.scope.kind === "branch" && diff.ends.base !== null && repository.head !== null
          ? yield* readCommits(repository.shadow, diff.ends.base, repository.head)
          : { commits: [], truncated: false };
      return {
        checkoutId: checkout.checkoutId,
        scope: diff.ends.scope,
        base: diff.ends.base,
        head: repository.head,
        files: listed,
        additions: listed.reduce((sum, file) => sum + file.additions, 0),
        deletions: listed.reduce((sum, file) => sum + file.deletions, 0),
        truncated: diff.truncated || diff.files.length > MAX_CHANGED_FILES || commits.truncated,
        commits: [...commits.commits],
      };
    }),
  );

/** Checks whether any of `files` has its path or previous path below the folder `path`. */
const hasChangedFileBelow = (path: string, files: ReadonlyArray<ChangedFile>): boolean =>
  files.some(
    (file) => file.path.startsWith(`${path}/`) || file.previousPath?.startsWith(`${path}/`),
  );

/**
 * Builds the pathspecs that name exactly `path`, and `previousPath` for a
 * rename, and never a file below either: git's pathspec `dir` also matches
 * `dir/file`, which matters where a file and a folder swapped places.
 */
const buildExactPathspecs = (
  path: string,
  previousPath: string | null,
  files: ReadonlyArray<ChangedFile>,
): Array<string> =>
  [...(previousPath === null ? [] : [previousPath]), path].flatMap((one) => [
    `:(literal)${one}`,
    // Only where a changed file sits below the path: the exclusion would also
    // hide a submodule, which git treats as a folder.
    ...(hasChangedFileBelow(one, files) ? [`:(exclude,literal)${one}/`] : []),
  ]);

/** The options of every patch git reads: no external diff or textconv, renames found, `a/` and `b/` before the paths. */
const PATCH_OPTIONS = [
  "--patch",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--find-renames",
  "--ignore-submodules=dirty",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

/**
 * Returns the File Diff of `file` when it needs no patch from git: its
 * content was left out of the snapshot, or it is binary. Returns undefined
 * when git must read its patch.
 */
const answerWithoutPatch = (diff: TreeDiff, file: ChangedFile): FileDiff | undefined => {
  const omitted = diff.omitted.get(file.path);
  if (omitted !== undefined) return { ...file, patch: null, patchOmitted: omitted.reason };
  if (file.binary) return { ...file, patch: null, patchOmitted: "binary" };
  return undefined;
};

/**
 * The most output kept from git when it reads the patches of several files in
 * one run: the room of a whole answer, plus one patch that may not fit in it.
 * An answer holds no more than that, so git is stopped there, and a file whose
 * patch git had not finished is read on its own if the answer still has room.
 */
const MAX_JOINT_PATCH_BYTES = FILE_DIFFS_ROOM + MAX_PATCH_BYTES;

/** The bytes git writes between two files of one patch output: a line break, then the next file's header. */
const NEXT_FILE_HEADER = Buffer.from("\ndiff --git ");

/** The escapes git writes in a quoted path for the bytes that have a letter of their own. */
const PATH_ESCAPES: Readonly<Record<number, string>> = {
  0x07: "a",
  0x08: "b",
  0x09: "t",
  0x0a: "n",
  0x0b: "v",
  0x0c: "f",
  0x0d: "r",
  0x22: '"',
  0x5c: "\\",
};

/**
 * Returns `name` as git writes it in a patch header with `core.quotePath`
 * on, its default (git's `quote_c_style`): unchanged when it holds only
 * printable ASCII other than `"` and `\`; else in double quotes, with a
 * backslash escape for those two and for control bytes, and the other bytes
 * outside printable ASCII as three octal digits each, byte by byte of UTF-8.
 */
const quoteGitPath = (name: string): string => {
  let quoted = "";
  let needsQuotes = false;
  for (const byte of Buffer.from(name, "utf8")) {
    const escape = PATH_ESCAPES[byte];
    if (escape !== undefined) quoted += `\\${escape}`;
    else if (byte < 0x20 || byte >= 0x7f) quoted += `\\${byte.toString(8).padStart(3, "0")}`;
    else {
      quoted += String.fromCharCode(byte);
      continue;
    }
    needsQuotes = true;
  }
  return needsQuotes ? `"${quoted}"` : name;
};

/** Returns the first line git writes for `file` in a patch: `diff --git a/<previous path> b/<path>`. */
const buildPatchHeader = (file: ChangedFile): string =>
  `diff --git ${quoteGitPath(`a/${file.previousPath ?? file.path}`)} ${quoteGitPath(`b/${file.path}`)}`;

/**
 * Checks whether `file` changed between a regular file, a symbolic link and a
 * submodule. Git writes such a change as a deletion and an addition, two
 * patches under the same header. The type is the mode in the file's
 * `revision` without its last four digits; an added or removed file has the
 * mode `000000` on one side and no change of type.
 */
const changesType = (file: ChangedFile): boolean => {
  const [oldMode = "", , newMode = ""] = (file.revision ?? "").split(":");
  return (
    oldMode !== "000000" && newMode !== "000000" && oldMode.slice(0, -4) !== newMode.slice(0, -4)
  );
};

/**
 * Splits the output of one `git diff --patch` over several files into the File
 * Diff of each of `files`. Each file's part starts at the header git writes
 * for it (`buildPatchHeader`). Returns only the files whose part is certain:
 *
 * - no other of `files` has the same header;
 * - the output holds as many parts under that header as git writes for the
 *   file: two for a change of type (`changesType`), else one, next to each
 *   other;
 * - none of them is the last part of an output that was `cut` at its cap,
 *   because that part may be incomplete.
 *
 * Any other file is left out, for the caller to read on its own. A part over
 * `MAX_PATCH_BYTES` answers `tooLarge`, as a patch read alone does.
 */
const splitJointPatch = (
  output: Uint8Array,
  cut: boolean,
  files: ReadonlyArray<ChangedFile>,
): Map<string, FileDiff> => {
  const bytes = Buffer.from(output.buffer, output.byteOffset, output.byteLength);
  const starts: Array<number> = [];
  if (bytes.subarray(0, NEXT_FILE_HEADER.length - 1).equals(NEXT_FILE_HEADER.subarray(1)))
    starts.push(0);
  for (
    let found = bytes.indexOf(NEXT_FILE_HEADER);
    found !== -1;
    found = bytes.indexOf(NEXT_FILE_HEADER, found + 1)
  )
    starts.push(found + 1);
  const parts = new Map<string, Array<{ readonly start: number; readonly end: number }>>();
  const completeParts = cut ? starts.length - 1 : starts.length;
  for (let index = 0; index < completeParts; index += 1) {
    const start = starts[index]!;
    const end = starts[index + 1] ?? bytes.length;
    const header = decoder.decode(bytes.subarray(start, bytes.indexOf(0x0a, start)));
    parts.set(header, [...(parts.get(header) ?? []), { start, end }]);
  }
  const headers = files.map(buildPatchHeader);
  const split = new Map<string, FileDiff>();
  for (const [index, file] of files.entries()) {
    const header = headers[index]!;
    const found = parts.get(header) ?? [];
    if (headers.indexOf(header) !== headers.lastIndexOf(header)) continue;
    if (found.length !== (changesType(file) ? 2 : 1)) continue;
    if (found.some((part, at) => at > 0 && found[at - 1]!.end !== part.start)) continue;
    const start = found[0]!.start;
    const end = found.at(-1)!.end;
    split.set(
      file.path,
      end - start > MAX_PATCH_BYTES
        ? { ...file, patch: null, patchOmitted: "tooLarge" }
        : { ...file, patch: decoder.decode(bytes.subarray(start, end)) },
    );
  }
  return split;
};

/**
 * Checks whether `file` is a rename between a path and a path inside it, as
 * where a file became a folder that holds its content (`place` to
 * `place/child`), or the reverse.
 */
const isRenameWithinItsFolder = (
  file: ChangedFile,
): file is ChangedFile & { readonly previousPath: string } =>
  file.previousPath !== null &&
  (file.path.startsWith(`${file.previousPath}/`) || file.previousPath.startsWith(`${file.path}/`));

/**
 * Reads the patch of `file`, a rename within its folder
 * (`isRenameWithinItsFolder`), without the exclusions of
 * `buildExactPathspecs`. The exclusion of the outer path's folder would also
 * hide the rename's inner end, so git could not pair the two and would show a
 * deletion or an addition alone. The run names both ends, so its output may
 * also hold other changed files inside the folder; the rename's own part is
 * taken by its header (`splitJointPatch`). Returns undefined when that part
 * is not certain, or git fails: the output was cut at its cap, or git paired
 * the ends differently from the comparison.
 */
const readRenameWithinItsFolder = (
  repository: OpenRepository,
  diff: TreeDiff,
  file: ChangedFile & { readonly previousPath: string },
): Effect.Effect<FileDiff | undefined, Error> =>
  Effect.gen(function* () {
    const patched = yield* runBoundedGit(
      [
        // The header is matched as git quotes it by default; never let a config change that.
        "-c",
        "core.quotePath=true",
        "diff",
        ...PATCH_OPTIONS,
        diff.ends.from,
        diff.to,
        "--",
        `:(literal)${file.previousPath}`,
        `:(literal)${file.path}`,
      ],
      { env: buildTreeEnv(repository.shadow, true), maxOutputBytes: MAX_JOINT_PATCH_BYTES },
    );
    if (patched.exitCode !== 0 && !patched.overflowed) return undefined;
    return splitJointPatch(patched.stdout, patched.overflowed, [file]).get(file.path);
  });

/**
 * Reads the File Diff of `file`, a file the comparison lists, with git's
 * patch of exactly that path. The patch is left out for a binary file, a
 * file whose content was left out, and a patch over `MAX_PATCH_BYTES`. A
 * rename within its folder is read by `readRenameWithinItsFolder` first, and
 * as any other file when that read is not certain. Fails with a message for
 * the user when git cannot read the patch.
 */
const readPatch = (
  repository: OpenRepository,
  diff: TreeDiff,
  file: ChangedFile,
): Effect.Effect<FileDiff, Error> =>
  Effect.gen(function* () {
    const known = answerWithoutPatch(diff, file);
    if (known !== undefined) return known;
    if (isRenameWithinItsFolder(file)) {
      const rename = yield* readRenameWithinItsFolder(repository, diff, file);
      if (rename !== undefined) return rename;
    }
    const patched = yield* runBoundedGit(
      [
        "diff",
        ...PATCH_OPTIONS,
        diff.ends.from,
        diff.to,
        "--",
        ...buildExactPathspecs(file.path, file.previousPath, diff.files),
      ],
      { env: buildTreeEnv(repository.shadow, true), maxOutputBytes: MAX_PATCH_BYTES },
    );
    if (patched.overflowed) return { ...file, patch: null, patchOmitted: "tooLarge" };
    if (patched.exitCode !== 0)
      return yield* failWithDetail(
        "git could not read the patch. The runner's log has git's message.",
        extractFirstLine(patched.stderr),
      );
    return { ...file, patch: decoder.decode(patched.stdout) };
  });

/**
 * Checks whether the patch of `file` can come from a joint run
 * (`readJointPatch`): git must read its patch, and its own read needs no
 * exclusion (`buildExactPathspecs`). Such a file is read on its own
 * (`readPatch`), whose pathspecs differ from the joint run's, so that a batch
 * answers each file as its single read does.
 */
const canShareJointPatch = (diff: TreeDiff, file: ChangedFile): boolean =>
  answerWithoutPatch(diff, file) === undefined &&
  ![file.path, ...(file.previousPath === null ? [] : [file.previousPath])].some((path) =>
    hasChangedFileBelow(path, diff.files),
  );

/**
 * Reads the patches of `files`, files the comparison lists that need a patch
 * from git, in one git run, and returns the File Diff of each file whose
 * patch it can tell apart (`splitJointPatch`). Returns nothing for fewer than
 * two files, and when git fails or cannot be started: the caller then reads
 * each file on its own, so a failure stays the failure of the one file that
 * causes it. Never fails.
 *
 * The run names each path and previous path, with no exclusion, so `files`
 * must pass `canShareJointPatch`.
 */
const readJointPatch = (
  repository: OpenRepository,
  diff: TreeDiff,
  files: ReadonlyArray<ChangedFile>,
): Effect.Effect<ReadonlyMap<string, FileDiff>> =>
  Effect.gen(function* () {
    if (files.length < 2) return new Map<string, FileDiff>();
    const patched = yield* runBoundedGit(
      [
        // The headers are matched as git quotes them by default; never let a config change that.
        "-c",
        "core.quotePath=true",
        "diff",
        ...PATCH_OPTIONS,
        diff.ends.from,
        diff.to,
        "--",
        ...files.flatMap((file) => [
          ...(file.previousPath === null ? [] : [`:(literal)${file.previousPath}`]),
          `:(literal)${file.path}`,
        ]),
      ],
      { env: buildTreeEnv(repository.shadow, true), maxOutputBytes: MAX_JOINT_PATCH_BYTES },
    );
    if (patched.exitCode !== 0 && !patched.overflowed) return new Map<string, FileDiff>();
    return splitJointPatch(patched.stdout, patched.overflowed, files);
  }).pipe(Effect.catch(() => Effect.succeed(new Map<string, FileDiff>())));

/**
 * Reads the File Diffs of `paths` in `checkout` under `scope` (the default
 * scope when null) in one pass: one snapshot of those paths' content alone,
 * one comparison, then one git run for all their patches (`readJointPatch`),
 * answered in the order of `paths`. A file whose patch that run cannot tell
 * apart is read on its own. Answers a non-empty prefix of `paths` whose results fit in a frame
 * (`takeFileDiffResult`). A path that did not change in the scope, or whose
 * patch git could not read, answers `failed` and the others are read. `paths`
 * must not be empty. Fails with a message for the user when the whole read
 * fails.
 */
export const readFileDiffs = (
  storageDir: string,
  checkout: RegisteredCheckout,
  scope: DiffScope | null,
  paths: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<FileDiffResult>, Error> =>
  withRepository(storageDir, checkout, (repository) =>
    Effect.gen(function* () {
      const diff = yield* readTreeDiff(repository, checkout, scope, new Set(paths));
      const filesByPath = new Map(diff.files.map((file) => [file.path, file]));
      const joint = yield* readJointPatch(
        repository,
        diff,
        paths.flatMap((path) => {
          const file = filesByPath.get(path);
          return file !== undefined && canShareJointPatch(diff, file) ? [file] : [];
        }),
      );
      const results: Array<FileDiffResult> = [];
      let roomLeft = FILE_DIFFS_ROOM;
      for (const path of paths) {
        const file = filesByPath.get(path);
        const jointRead = joint.get(path);
        const result: FileDiffResult =
          file === undefined
            ? { _tag: "failed", path, message: "It did not change in this scope." }
            : jointRead !== undefined
              ? { _tag: "read", file: jointRead }
              : yield* readPatch(repository, diff, file).pipe(
                  Effect.map((read): FileDiffResult => ({ _tag: "read", file: read })),
                  Effect.catch((error) =>
                    Effect.succeed<FileDiffResult>({
                      _tag: "failed",
                      path,
                      message: cutToBytes(error.message, MAX_FAILURE_BYTES),
                    }),
                  ),
                );
        const taken = takeFileDiffResult(result, roomLeft, results.length === 0);
        if (taken === undefined) break;
        results.push(taken.result);
        roomLeft = taken.room;
      }
      return results;
    }),
  );

/**
 * Reads the File Diff of `path` in `checkout` under `scope` (the default
 * scope when null). Reads the content of `path` alone. The patch is left out
 * of a binary file, a file whose content was left out, and a patch over
 * `MAX_PATCH_BYTES`. Fails with a message for the user, also when the path
 * did not change in the scope.
 */
export const readFileDiff = (
  storageDir: string,
  checkout: RegisteredCheckout,
  scope: DiffScope | null,
  path: string,
): Effect.Effect<FileDiff, Error> =>
  withRepository(storageDir, checkout, (repository) =>
    Effect.gen(function* () {
      const diff = yield* readTreeDiff(repository, checkout, scope, new Set([path]));
      const file = diff.files.find((candidate) => candidate.path === path);
      if (file === undefined)
        return yield* Effect.fail(new Error(`${path} did not change in this scope.`));
      return yield* readPatch(repository, diff, file);
    }),
  );

/**
 * Returns how many commits HEAD has that its upstream lacks, or null when
 * the branch has no upstream. The upstream is read as a ref in the checkout;
 * the commits are counted in the shadow repository.
 */
const readUnpushedCount = (repository: OpenRepository): Effect.Effect<number | null, Error> =>
  Effect.gen(function* () {
    if (repository.head === null) return null;
    const upstream = yield* readRef(repository, "@{upstream}");
    if (upstream === undefined) return null;
    const counted = yield* readShadowText(repository.shadow, [
      "rev-list",
      "--count",
      `${upstream}..${repository.head}`,
    ]);
    const count = Number(counted);
    return counted !== undefined && Number.isInteger(count) && count >= 0 ? count : null;
  });

/**
 * Reads the Change Totals of `checkout` under its default scope: every
 * changed file, the lines added and removed in them, and the commits on HEAD
 * its upstream lacks (null without an upstream). Returns null when the
 * runner could not count every file, because partial counts would read as
 * exact. Fails with a message when the read fails.
 */
export const readChangeTotals = (
  storageDir: string,
  checkout: RegisteredCheckout,
): Effect.Effect<ChangeTotals | null, Error> =>
  withRepository(storageDir, checkout, (repository) =>
    Effect.gen(function* () {
      const [diff, unpushed] = yield* Effect.all(
        [readTreeDiff(repository, checkout, null), readUnpushedCount(repository)],
        { concurrency: "unbounded" },
      );
      if (diff.truncated) return null;
      return {
        files: diff.files.length,
        additions: diff.files.reduce((sum, file) => sum + file.additions, 0),
        deletions: diff.files.reduce((sum, file) => sum + file.deletions, 0),
        unpushed,
      };
    }),
  );

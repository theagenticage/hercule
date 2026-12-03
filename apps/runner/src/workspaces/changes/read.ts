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
  type WorkspaceChanges,
} from "@hercule/protocol";
import { runBoundedGit } from "../git";
import type { RegisteredCheckout } from "../registry";
import { MAX_LISTING_BYTES, MAX_PATCH_BYTES, MAX_PATH_BYTES, MAX_SUBJECT_BYTES } from "./limits";
import {
  EMPTY_TREE,
  buildTreeEnv,
  extractFirstLine,
  findConfinementProblem,
  makeShadowGitDir,
  resolveRepository,
  runResolvingGit,
  type ResolvedRepository,
} from "./read-only-git";
import { listWorkingChanges, writeSnapshot, type OmittedContent } from "./snapshot";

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
  readonly omitted: ReadonlyMap<string, OmittedContent>;
  readonly truncated: boolean;
  readonly ends: DiffEnds;
  /** The tree-ish the diff ended at, for a patch read afterwards. */
  readonly to: string;
}

const isDiffPath = Schema.is(DiffPath);

const decoder = new TextDecoder();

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

const runResolvingText = (
  repository: ResolvedRepository,
  args: ReadonlyArray<string>,
): Effect.Effect<string | undefined, Error> =>
  Effect.map(runResolvingGit(repository.workTree, args), (outcome) =>
    outcome.exitCode === 0 ? decoder.decode(outcome.stdout).trim() : undefined,
  );

/**
 * Returns the base commit of the `branch` scope, or undefined when none
 * resolves: the merge base of HEAD and the local remote-tracking ref of the
 * branch the checkout started from (else the remote's default branch), and
 * else the checkout's recorded base commit. Never fetches.
 */
const resolveBranchBase = (
  repository: ResolvedRepository,
  checkout: RegisteredCheckout,
): Effect.Effect<string | undefined, Error> =>
  Effect.gen(function* () {
    if (repository.head === null) return undefined;
    const remote = checkout.remoteName ?? "origin";
    const started =
      checkout.startingRevision?.kind === "remote" ? checkout.startingRevision.branch : undefined;
    const branch =
      started ??
      (yield* runResolvingText(repository, [
        "symbolic-ref",
        "--quiet",
        `refs/remotes/${remote}/HEAD`,
      ]))?.replace(`refs/remotes/${remote}/`, "");
    if (branch !== undefined && branch !== "") {
      const mergeBase = yield* runResolvingText(repository, [
        "merge-base",
        repository.head,
        `refs/remotes/${remote}/${branch}`,
      ]);
      if (mergeBase !== undefined && mergeBase !== "") return mergeBase;
    }
    if (checkout.baseCommit === undefined || checkout.baseCommit === null) return undefined;
    return yield* runResolvingText(repository, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${checkout.baseCommit}^{commit}`,
    ]);
  });

/**
 * Chooses the two trees `scope` compares; `null` asks for the default scope,
 * `branch` when its base resolves, else `uncommitted`. Fails with a message
 * for the user when the scope is unavailable.
 */
const resolveDiffEnds = (
  repository: ResolvedRepository,
  checkout: RegisteredCheckout,
  scope: DiffScope | null,
): Effect.Effect<DiffEnds, Error> =>
  Effect.gen(function* () {
    if (scope?.kind === "commit") {
      const commit = yield* runResolvingText(repository, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${scope.sha}^{commit}`,
      ]);
      if (commit === undefined)
        return yield* Effect.fail(
          new Error(`The commit ${scope.sha} is not in this checkout's repository.`),
        );
      const parent = yield* runResolvingText(repository, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${commit}^1`,
      ]);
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

const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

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
 * Parses `git diff --raw --numstat -z` into Changed Files. The raw records
 * come first, each a `:<modes> <ids> <status>` token and one path, or two for
 * a rename; then one numstat record per file, `<added>\t<removed>\t<path>`,
 * whose path is empty and followed by two tokens for a rename.
 */
const parseTreeDiff = ({
  texts,
  invalid,
}: Tokens): { readonly files: Array<ChangedFile>; readonly dropped: boolean } => {
  const raw: Array<{ path: string; previousPath: string | null; change: ChangedFile["change"] }> =
    [];
  let dropped = false;
  let index = 0;
  while (index < texts.length && texts[index]!.startsWith(":")) {
    const status = texts[index]!.split(" ")[4] ?? "";
    const change = CHANGE_KINDS[status[0] ?? ""] ?? "modified";
    const pathCount = change === "renamed" ? 2 : 1;
    if (index + pathCount >= texts.length) break;
    const path = texts[index + pathCount]!;
    const previousPath = change === "renamed" ? texts[index + 1]! : null;
    if (
      invalid.has(index + 1) ||
      invalid.has(index + pathCount) ||
      !isAnswerablePath(path) ||
      (previousPath !== null && !isAnswerablePath(previousPath))
    )
      dropped = true;
    else raw.push({ path, previousPath, change });
    index += 1 + pathCount;
  }
  const counts = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  while (index < texts.length) {
    const [added, removed, path] = texts[index]!.split("\t");
    let target = path ?? "";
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
 * Runs `use` with the checkout's resolved repository and a fresh shadow git
 * directory, deleted afterwards. Fails with a message for the user when the
 * checkout is not a git checkout or its storage is not the registered one.
 */
const withRepository = <A>(
  checkout: RegisteredCheckout,
  use: (repository: ResolvedRepository, shadow: string) => Effect.Effect<A, Error>,
): Effect.Effect<A, Error> =>
  Effect.scoped(
    Effect.gen(function* () {
      const repository = yield* resolveRepository(checkout.path);
      const problem = findConfinementProblem(repository, checkout);
      if (problem !== undefined)
        return yield* Effect.fail(
          new Error(
            `The checkout's Git storage is not the one this runner registered: ${problem}.`,
          ),
        );
      return yield* use(repository, yield* makeShadowGitDir(repository));
    }),
  );

/** Compares the two trees of `scope`, snapshotting the working tree when the scope ends there. */
const readTreeDiff = (
  repository: ResolvedRepository,
  shadow: string,
  checkout: RegisteredCheckout,
  scope: DiffScope | null,
): Effect.Effect<TreeDiff, Error> =>
  Effect.gen(function* () {
    const ends = yield* resolveDiffEnds(repository, checkout, scope);
    const snapshot =
      ends.to === null
        ? yield* writeSnapshot(shadow, repository, yield* listWorkingChanges(shadow, repository))
        : { tree: ends.to, omitted: new Map<string, OmittedContent>(), truncated: false };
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
      { env: buildTreeEnv(shadow), maxOutputBytes: MAX_LISTING_BYTES },
    );
    if (compared.exitCode !== 0 && !compared.overflowed)
      return yield* Effect.fail(
        new Error(`git could not compare the changes: ${extractFirstLine(compared.stderr)}`),
      );
    const parsed = parseTreeDiff(splitTokens(compared.stdout));
    const files = parsed.files
      .map((file) => {
        const omitted = snapshot.omitted.get(file.path);
        return omitted === undefined
          ? file
          : { ...file, additions: 0, deletions: 0, binary: omitted.binary };
      })
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    return {
      files,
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
      return yield* Effect.fail(
        new Error(`git could not list the branch's commits: ${extractFirstLine(logged.stderr)}`),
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
 * for `branch` the commits since the base. Fails with a message for the user.
 */
export const readChanges = (
  checkout: RegisteredCheckout,
  scope: DiffScope | null,
): Effect.Effect<WorkspaceChanges, Error> =>
  withRepository(checkout, (repository, shadow) =>
    Effect.gen(function* () {
      const diff = yield* readTreeDiff(repository, shadow, checkout, scope);
      const listed = diff.files.slice(0, MAX_CHANGED_FILES);
      const commits =
        diff.ends.scope.kind === "branch" && diff.ends.base !== null && repository.head !== null
          ? yield* readCommits(shadow, diff.ends.base, repository.head)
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

/**
 * Reads the File Diff of `path` in `checkout` under `scope` (the default
 * scope when null). The patch is left out of a binary file, a file whose
 * content was left out, and a patch over `MAX_PATCH_BYTES`. Fails with a
 * message for the user, also when the path did not change in the scope.
 */
export const readFileDiff = (
  checkout: RegisteredCheckout,
  scope: DiffScope | null,
  path: string,
): Effect.Effect<FileDiff, Error> =>
  withRepository(checkout, (repository, shadow) =>
    Effect.gen(function* () {
      const diff = yield* readTreeDiff(repository, shadow, checkout, scope);
      const file = diff.files.find((candidate) => candidate.path === path);
      if (file === undefined)
        return yield* Effect.fail(new Error(`${path} did not change in this scope.`));
      const omitted = diff.omitted.get(path);
      if (omitted !== undefined) return { ...file, patch: null, patchOmitted: omitted.reason };
      if (file.binary) return { ...file, patch: null, patchOmitted: "binary" };
      const patched = yield* runBoundedGit(
        [
          "diff",
          "--patch",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--find-renames",
          "--ignore-submodules=dirty",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          diff.ends.from,
          diff.to,
          "--",
          ...(file.previousPath === null ? [] : [file.previousPath]),
          path,
        ],
        { env: buildTreeEnv(shadow), maxOutputBytes: MAX_PATCH_BYTES },
      );
      if (patched.overflowed) return { ...file, patch: null, patchOmitted: "tooLarge" };
      if (patched.exitCode !== 0)
        return yield* Effect.fail(
          new Error(`git could not read the patch: ${extractFirstLine(patched.stderr)}`),
        );
      return { ...file, patch: decoder.decode(patched.stdout) };
    }),
  );

/**
 * Reads the Change Totals of `checkout` under its default scope: every
 * changed file the runner listed, the lines added and removed in them, and
 * the commits on HEAD its upstream lacks (null without an upstream). Fails
 * with a message when the read fails.
 */
export const readChangeTotals = (
  checkout: RegisteredCheckout,
): Effect.Effect<ChangeTotals, Error> =>
  withRepository(checkout, (repository, shadow) =>
    Effect.gen(function* () {
      const [diff, unpushed] = yield* Effect.all(
        [
          readTreeDiff(repository, shadow, checkout, null),
          repository.head === null
            ? Effect.succeed(undefined)
            : runResolvingText(repository, ["rev-list", "--count", "@{upstream}..HEAD"]),
        ],
        { concurrency: "unbounded" },
      );
      const count = unpushed === undefined ? Number.NaN : Number(unpushed);
      return {
        files: diff.files.length,
        additions: diff.files.reduce((sum, file) => sum + file.additions, 0),
        deletions: diff.files.reduce((sum, file) => sum + file.deletions, 0),
        unpushed: Number.isInteger(count) && count >= 0 ? count : null,
      };
    }),
  );

/**
 * The read-only git that reads a checkout without running any of the
 * repository's code (spec 03 section 6.10).
 *
 * A repository's config can make git run commands: `core.fsmonitor`, clean
 * and process filters, an external diff, a textconv, a signing program. Flags
 * that turn these off one by one miss some, so this module never lets git
 * read the repository's config where it matters:
 *
 * 1. `resolveRepository` asks git only where the repository lives and which
 *    commit HEAD is, with commands that read no file content.
 * 2. `makeShadowGitDir` makes a throwaway bare repository the runner owns,
 *    whose `objects/info/alternates` points at the repository's objects.
 *    Every command that lists files or reads content runs against it, so the
 *    repository's config, `info/attributes` and hooks are never read.
 *
 * Every git child gets an environment built from scratch: `PATH`, `HOME`,
 * `LANG` and the variables named here. Nothing else the runner inherited
 * reaches git, so a `GIT_DIR`, `GIT_CONFIG_PARAMETERS` or `GIT_EXTERNAL_DIFF`
 * in the runner's own environment changes nothing.
 */
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { runBoundedGit, type BoundedGitOutcome, type GitEnv } from "../git";
import { readDirectoryIdentity } from "../identity";
import { isInsideDirectory } from "../managed-paths";
import type { RegisteredCheckout } from "../registry";

/** The variables a read-only git child takes from the runner's own environment. */
const INHERITED_VARIABLES = ["PATH", "HOME", "LANG"] as const;

/** How much output the resolving commands may write; they print a few paths. */
const MAX_RESOLVE_OUTPUT_BYTES = 64 * 1024;

/** Where a checkout's git lives, as git reported it and resolved to real paths. */
export interface ResolvedRepository {
  /** The checkout's top-level directory. */
  readonly workTree: string;
  /** The checkout's own git directory: the common one, or a linked worktree's admin directory. */
  readonly gitDir: string;
  /** The git directory that holds the objects and refs. */
  readonly commonDir: string;
  readonly objectFormat: "sha1" | "sha256";
  /** HEAD's commit, or null on an unborn HEAD. */
  readonly head: string | null;
}

/** The empty tree's object name in each object format. Git knows it without storing it. */
export const EMPTY_TREE = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
} as const;

/**
 * Builds the environment of a read-only git child: the few inherited
 * variables a process needs, no system or global config, no prompt, and
 * `extra`.
 */
export const buildReadOnlyGitEnv = (extra: Readonly<Record<string, string>> = {}): GitEnv => {
  const env: Record<string, string> = {};
  for (const name of INHERITED_VARIABLES) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    ...extra,
  };
};

/**
 * The options every read-only git command starts with. `core.fsmonitor=false`
 * matters for the resolving commands, which run in the checkout and read its
 * config; `--no-optional-locks` keeps a read from colliding with the agent's
 * own `git commit`.
 */
export const READ_ONLY_GIT_OPTIONS = ["--no-optional-locks", "-c", "core.fsmonitor=false"];

/** Returns the first line of git's error output, which names the problem. */
export const extractFirstLine = (stderr: string): string => stderr.split("\n")[0] ?? "";

const decodeText = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/**
 * Runs a resolving git command in the checkout at `directory`: one that reads
 * refs and commits but no file content, such as `rev-parse` or `merge-base`.
 */
export const runResolvingGit = (
  directory: string,
  args: ReadonlyArray<string>,
): Effect.Effect<BoundedGitOutcome, Error> =>
  runBoundedGit([...READ_ONLY_GIT_OPTIONS, "-C", directory, ...args], {
    env: buildReadOnlyGitEnv(),
    maxOutputBytes: MAX_RESOLVE_OUTPUT_BYTES,
  });

const toRealPath = (path: string): Effect.Effect<string, Error> =>
  Effect.try({
    try: () => realpathSync(path),
    catch: () => new Error(`${path} cannot be resolved`),
  });

/**
 * Asks git where the checkout in `directory` keeps its git, which object
 * format it uses and which commit HEAD is. Runs `rev-parse` only, which reads
 * the repository's config but no file content and runs nothing. Fails with a
 * message when `directory` is not a git checkout.
 */
export const resolveRepository = (directory: string): Effect.Effect<ResolvedRepository, Error> =>
  Effect.gen(function* () {
    const located = yield* runResolvingGit(directory, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-dir",
      "--git-common-dir",
      "--show-object-format",
    ]);
    const lines = decodeText(located.stdout).split("\n");
    if (located.exitCode !== 0 || located.overflowed || lines.length < 4)
      return yield* Effect.fail(
        new Error(`git cannot read the checkout: ${extractFirstLine(located.stderr)}`),
      );
    const [workTree, gitDir, commonDir, objectFormat] = lines as [string, string, string, string];
    if (objectFormat !== "sha1" && objectFormat !== "sha256")
      return yield* Effect.fail(
        new Error(`the checkout uses the object format ${objectFormat}, which is not supported`),
      );
    const head = yield* runResolvingGit(directory, [
      "rev-parse",
      "--verify",
      "--quiet",
      "HEAD^{commit}",
    ]);
    return {
      workTree: yield* toRealPath(workTree),
      gitDir: yield* toRealPath(gitDir),
      commonDir: yield* toRealPath(commonDir),
      objectFormat,
      head: head.exitCode === 0 ? decodeText(head.stdout).trim() : null,
    };
  });

/**
 * Checks that every object directory `objectsDir` borrows from, through its
 * `info/alternates` and theirs, lies inside `commonDir`. Returns the problem,
 * or undefined. An alternate outside would make git read objects from a
 * repository the checkout was never registered with.
 */
const findOutsideAlternate = (
  objectsDir: string,
  commonDir: string,
  depth: number,
): string | undefined => {
  const file = join(objectsDir, "info", "alternates");
  let listed: string;
  try {
    if (!lstatSync(file).isFile()) return `${file} is not a regular file`;
    listed = readFileSync(file, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? undefined
      : `${file} cannot be read`;
  }
  // Git follows alternates five levels deep; deeper ones are never read.
  if (depth >= 5) return undefined;
  for (const line of listed.split("\n")) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    let target: string;
    try {
      target = realpathSync(resolve(objectsDir, line));
    } catch {
      return `the alternate object directory ${line} cannot be resolved`;
    }
    if (!isInsideDirectory(commonDir, target))
      return `its objects borrow from ${target}, outside its Git directory`;
    const deeper = findOutsideAlternate(target, commonDir, depth + 1);
    if (deeper !== undefined) return deeper;
  }
  return undefined;
};

/**
 * Checks that the git `repository` resolved to belongs to `checkout`'s
 * registered storage (spec 03 section 6.8), before any of its metadata is
 * trusted. Returns the problem in plain words, or undefined.
 *
 * - The checkout root is the one recorded.
 * - The common git directory is the one recorded (the checkout's own `.git`
 *   when none is recorded, as for an old clone), with the recorded inode.
 * - The checkout's own git directory is the common one, for a checkout whose
 *   `.git` is that directory, or the common one's `worktrees/<name>`, whose
 *   `gitdir` file points back at this checkout.
 * - The index is a regular file in that directory, and every object source
 *   lies inside the common git directory.
 */
export const findConfinementProblem = (
  repository: ResolvedRepository,
  checkout: RegisteredCheckout,
): string | undefined => {
  try {
    const root = checkout.canonicalRoot ?? realpathSync(checkout.path);
    if (repository.workTree !== root)
      return `its root resolves to ${repository.workTree}, not ${root}`;
    const expectedCommon = checkout.commonDirectory ?? join(root, ".git");
    if (repository.commonDir !== expectedCommon)
      return `its Git directory is ${repository.commonDir}, not ${expectedCommon}`;
    if (/[\n"]/.test(repository.commonDir))
      return "its Git directory's path holds a newline or a quote";
    if (
      checkout.commonDirectoryIdentity !== undefined &&
      readDirectoryIdentity(repository.commonDir) !== checkout.commonDirectoryIdentity
    )
      return `its Git directory ${repository.commonDir} was replaced`;
    if (repository.gitDir === repository.commonDir) {
      if (repository.commonDir !== join(root, ".git"))
        return `its Git directory ${repository.commonDir} is not the checkout's own .git`;
    } else {
      if (dirname(repository.gitDir) !== join(repository.commonDir, "worktrees"))
        return `its worktree directory ${repository.gitDir} is not inside ${repository.commonDir}`;
      const pointer = readFileSync(join(repository.gitDir, "gitdir"), "utf8").trim();
      if (realpathSync(pointer) !== join(root, ".git"))
        return `its worktree directory ${repository.gitDir} belongs to another checkout`;
    }
    try {
      if (!lstatSync(join(repository.gitDir, "index")).isFile())
        return "its index is not a regular file";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const objects = join(repository.commonDir, "objects");
    if (realpathSync(objects) !== objects) return `its object directory ${objects} is redirected`;
    return findOutsideAlternate(objects, repository.commonDir, 0);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

/**
 * Makes a throwaway bare repository whose objects are borrowed from
 * `repository` and returns its path. It has no config of the repository's,
 * no attributes and no hooks, so git run against it runs none of the
 * repository's code. Objects written into it, such as a snapshot, stay in
 * it. It is deleted when the scope closes.
 */
export const makeShadowGitDir = (
  repository: ResolvedRepository,
): Effect.Effect<string, Error, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const shadow = mkdtempSync(join(tmpdir(), "git-shadow-"));
        try {
          mkdirSync(join(shadow, "refs", "heads"), { recursive: true });
          mkdirSync(join(shadow, "objects", "info"), { recursive: true });
          writeFileSync(join(shadow, "HEAD"), "ref: refs/heads/main\n");
          writeFileSync(
            join(shadow, "config"),
            repository.objectFormat === "sha256"
              ? "[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n"
              : "[core]\n\trepositoryformatversion = 0\n\tbare = true\n",
          );
          writeFileSync(
            join(shadow, "objects", "info", "alternates"),
            `${join(repository.commonDir, "objects")}\n`,
          );
          return shadow;
        } catch (error) {
          rmSync(shadow, { recursive: true, force: true });
          throw error;
        }
      },
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (shadow) => Effect.sync(() => rmSync(shadow, { recursive: true, force: true })),
  );

/**
 * Builds the environment for git that lists the checkout's files against
 * `shadow`: git sees the working tree and the checkout's own index, and
 * nothing of the repository's config.
 */
export const buildListingEnv = (shadow: string, repository: ResolvedRepository): GitEnv =>
  buildReadOnlyGitEnv({
    GIT_DIR: shadow,
    GIT_WORK_TREE: repository.workTree,
    GIT_INDEX_FILE: join(repository.gitDir, "index"),
    GIT_LITERAL_PATHSPECS: "1",
  });

/**
 * Builds the environment for git that compares stored trees in `shadow`. It
 * names no working tree and no index, so git touches no working file.
 */
export const buildTreeEnv = (shadow: string): GitEnv =>
  buildReadOnlyGitEnv({ GIT_DIR: shadow, GIT_LITERAL_PATHSPECS: "1" });

/**
 * Returns the `-c core.excludesFile=...` options that make the repository's
 * `info/exclude` apply in the shadow, or none when it has no such regular
 * file. Ignore files hold glob patterns only and run nothing.
 */
export const buildExcludesOptions = (repository: ResolvedRepository): ReadonlyArray<string> => {
  const file = join(repository.commonDir, "info", "exclude");
  try {
    return lstatSync(file).isFile() ? ["-c", `core.excludesFile=${file}`] : [];
  } catch {
    return [];
  }
};

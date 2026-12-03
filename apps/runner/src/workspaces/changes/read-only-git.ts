/**
 * The read-only git that reads a checkout without running any of the
 * repository's code (spec 03 section 6.10).
 *
 * A repository's config can make git run commands: `core.fsmonitor`, clean
 * and process filters, an external diff, a textconv, a signing program, and a
 * partial clone's promisor remote, which git runs to fetch an object it lacks.
 * Flags that turn these off one by one miss some, so the repository's config
 * is never read where it matters:
 *
 * 1. In the checkout itself, git answers only questions about refs and paths
 *    (`rev-parse --verify <ref>` with no peel, `--show-toplevel`,
 *    `--git-dir`, `--git-common-dir`, `--show-object-format`,
 *    `symbolic-ref`). None of them reads an object, so none can start a lazy
 *    fetch.
 * 2. The paths are checked against the checkout's registered storage
 *    (`findConfinementProblem`) before anything else is read.
 * 3. Every command that reads an object or a file runs against a throwaway
 *    bare repository the runner owns (`makeShadowGitDir`), whose
 *    `objects/info/alternates` points at the repository's objects. It has no
 *    config of the repository's, no attributes, no hooks and no promisor.
 *
 * Every git child gets an environment built from scratch: `PATH`, `HOME`,
 * `LANG` and the variables named here. Nothing else the runner inherited
 * reaches git, so a `GIT_DIR`, `GIT_CONFIG_PARAMETERS` or `GIT_EXTERNAL_DIFF`
 * in the runner's own environment changes nothing.
 *
 * Messages for the user never name a path on the runner (spec 03 section
 * 1.3): the details go to the runner's log.
 */
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import { buildCacheDir, runBoundedGit, type BoundedGitOutcome, type GitEnv } from "../git";
import { readDirectoryIdentity } from "../identity";
import { isInsideDirectory } from "../managed-paths";
import type { RegisteredCheckout } from "../registry";

/** The variables a read-only git child takes from the runner's own environment. */
const INHERITED_VARIABLES = ["PATH", "HOME", "LANG"] as const;

/** How much output the resolving commands may write; they print a few paths. */
const MAX_RESOLVE_OUTPUT_BYTES = 64 * 1024;

/** The largest git metadata file the runner reads itself: an `alternates` or a `gitdir` file. */
const MAX_METADATA_BYTES = 64 * 1024;

/** How many alternate object directories the confinement check follows, in all. */
const MAX_ALTERNATES = 32;

/** Where a checkout's git lives, as git reported it and resolved to real paths. */
export interface RepositoryLocation {
  /** The checkout's top-level directory. */
  readonly workTree: string;
  /** The checkout's own git directory: the common one, or a linked worktree's admin directory. */
  readonly gitDir: string;
  /** The git directory that holds the objects and refs. */
  readonly commonDir: string;
  readonly objectFormat: "sha1" | "sha256";
}

/** A checked repository, with its shadow git directory open for this one read. */
export interface OpenRepository extends RepositoryLocation {
  /** HEAD's commit, or null on an unborn HEAD. */
  readonly head: string | null;
  /** The throwaway bare repository every object read runs against. */
  readonly shadow: string;
}

/** The empty tree's object name in each object format. Git knows it without storing it. */
export const EMPTY_TREE = {
  sha1: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
  sha256: "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321",
} as const;

/**
 * Returns the folder the shadow git directories are made in: inside the
 * runner's storage, beside `cache/` and the workspaces, so no workspace and
 * no other user of the machine's temporary folder can reach into one.
 */
export const buildShadowRoot = (storageDir: string): string => join(storageDir, "shadows");

/**
 * Deletes every shadow git directory under `buildShadowRoot(storageDir)` and
 * keeps the folder. Call it once, when the runner starts and no read runs:
 * a directory found then was left by a runner that stopped mid-read.
 */
export const removeLeftoverShadows = (storageDir: string): void => {
  const root = buildShadowRoot(storageDir);
  let leftovers: Array<string>;
  try {
    leftovers = readdirSync(root);
  } catch {
    return;
  }
  for (const name of leftovers) rmSync(join(root, name), { recursive: true, force: true });
};

/**
 * Builds the environment of a read-only git child: the few inherited
 * variables a process needs, no system or global config, no prompt, no lazy
 * fetch of a missing object, and `extra`.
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
    GIT_NO_LAZY_FETCH: "1",
    ...extra,
  };
};

/**
 * The options every read-only git command starts with. `core.fsmonitor=false`
 * matters for the commands that run in the checkout and read its config;
 * `--no-optional-locks` keeps a read from colliding with the agent's own
 * `git commit`.
 */
export const READ_ONLY_GIT_OPTIONS = ["--no-optional-locks", "-c", "core.fsmonitor=false"];

/** Returns the first line of git's error output, which names the problem. */
export const extractFirstLine = (stderr: string): string => stderr.split("\n")[0] ?? "";

/**
 * A read that failed: `message` is for the user and names no path; `detail`
 * is for the runner's log and may name one.
 */
export class ReadFailure extends Error {
  readonly detail: string;

  constructor(message: string, detail: string) {
    super(message);
    this.detail = detail;
  }
}

/** Fails with a `ReadFailure`: `message` for the user, `detail` for the runner's log. */
export const failWithDetail = (
  message: string,
  detail: string,
): Effect.Effect<never, ReadFailure> => Effect.fail(new ReadFailure(message, detail));

/** Returns what to log about a failed read: its detail when it carries one, else its message. */
export const describeReadFailure = (error: Error): string =>
  error instanceof ReadFailure ? `${error.message} ${error.detail}` : error.message;

const decodeText = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

/**
 * Runs a ref or path query in the checkout at `directory`. Only commands
 * that read no object may come here: see the top of this file.
 */
const runRefQuery = (
  directory: string,
  args: ReadonlyArray<string>,
): Effect.Effect<BoundedGitOutcome, Error> =>
  runBoundedGit([...READ_ONLY_GIT_OPTIONS, "-C", directory, ...args], {
    env: buildReadOnlyGitEnv(),
    maxOutputBytes: MAX_RESOLVE_OUTPUT_BYTES,
  });

/**
 * Returns the object name `ref` points at in the checkout, without peeling it
 * and without reading the object, or undefined when it does not resolve.
 */
export const readRef = (
  location: RepositoryLocation,
  ref: string,
): Effect.Effect<string | undefined, Error> =>
  Effect.map(
    runRefQuery(location.workTree, ["rev-parse", "--verify", "--quiet", ref]),
    (outcome) =>
      outcome.exitCode === 0 ? decodeText(outcome.stdout).trim() || undefined : undefined,
  );

/** Returns the ref a symbolic ref points at, such as `refs/remotes/origin/main`, or undefined. */
export const readSymbolicRef = (
  location: RepositoryLocation,
  name: string,
): Effect.Effect<string | undefined, Error> =>
  Effect.map(runRefQuery(location.workTree, ["symbolic-ref", "--quiet", name]), (outcome) =>
    outcome.exitCode === 0 ? decodeText(outcome.stdout).trim() || undefined : undefined,
  );

/**
 * Asks git where the checkout in `directory` keeps its git and which object
 * format it uses. Runs one `rev-parse` of paths, which reads the repository's
 * config but no object and runs nothing. Fails with a message that names no
 * path when `directory` is not a git checkout.
 */
export const locateRepository = (directory: string): Effect.Effect<RepositoryLocation, Error> =>
  Effect.gen(function* () {
    const located = yield* runRefQuery(directory, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-dir",
      "--git-common-dir",
      "--show-object-format",
    ]);
    const [workTree, gitDir, commonDir, objectFormat] = decodeText(located.stdout).split("\n");
    const unreadable =
      "The checkout is not a Git checkout the runner can read. The runner's log says why.";
    if (
      located.exitCode !== 0 ||
      located.overflowed ||
      workTree === undefined ||
      gitDir === undefined ||
      commonDir === undefined
    )
      return yield* failWithDetail(
        unreadable,
        `git rev-parse in ${directory} failed: ${extractFirstLine(located.stderr)}`,
      );
    if (objectFormat !== "sha1" && objectFormat !== "sha256")
      return yield* failWithDetail(
        "The checkout uses a Git object format the runner does not read.",
        `${directory} uses ${String(objectFormat)}.`,
      );
    const format: RepositoryLocation["objectFormat"] = objectFormat;
    return yield* Effect.try({
      try: () => ({
        workTree: realpathSync(workTree),
        gitDir: realpathSync(gitDir),
        commonDir: realpathSync(commonDir),
        objectFormat: format,
      }),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    }).pipe(
      Effect.catch((error) =>
        failWithDetail(unreadable, `a path of ${directory} cannot be resolved: ${error.message}`),
      ),
    );
  });

/**
 * Reads a small git metadata file the repository controls, such as
 * `objects/info/alternates`. Opens it without following a link and without
 * blocking on a FIFO, and reads it only when it is a regular file of at most
 * `MAX_METADATA_BYTES`. Returns undefined when it does not exist. Throws with
 * the problem otherwise.
 */
const readMetadataFile = (path: string): string | undefined => {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`${path} cannot be opened`, { cause: error });
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error(`${path} is not a regular file`);
    if (opened.size > MAX_METADATA_BYTES) throw new Error(`${path} is too large`);
    const buffer = Buffer.alloc(MAX_METADATA_BYTES + 1);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read > MAX_METADATA_BYTES) throw new Error(`${path} is too large`);
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
};

/**
 * Checks that every object directory `objects` borrows from, through its
 * `info/alternates` and theirs, lies inside `commonDir`. Follows at most
 * `MAX_ALTERNATES` in all, five levels deep as git does. Returns the problem,
 * or undefined.
 */
const findOutsideAlternate = (objects: string, commonDir: string): string | undefined => {
  const pending = [{ directory: objects, depth: 0 }];
  let followed = 0;
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
    const listed = readMetadataFile(join(next.directory, "info", "alternates"));
    if (listed === undefined || next.depth >= 5) continue;
    for (const line of listed.split("\n")) {
      if (line.trim() === "" || line.startsWith("#")) continue;
      followed += 1;
      if (followed > MAX_ALTERNATES) return "it lists too many alternate object directories";
      let target: string;
      try {
        target = realpathSync(resolve(next.directory, line));
      } catch {
        return `the alternate object directory ${line} cannot be resolved`;
      }
      if (!isInsideDirectory(commonDir, target))
        return `its objects borrow from ${target}, outside its Git directory`;
      pending.push({ directory: target, depth: next.depth + 1 });
    }
  }
  return undefined;
};

/**
 * Returns the common git directory `checkout` is registered with: the one
 * recorded, else for an older record the runner's own repository cache when
 * the checkout is a linked worktree, else the checkout's own `.git`.
 */
const findRegisteredCommonDir = (
  location: RepositoryLocation,
  checkout: RegisteredCheckout,
  storageDir: string,
  root: string,
): string => {
  if (checkout.commonDirectory !== undefined) return checkout.commonDirectory;
  if (location.gitDir === location.commonDir) return join(root, ".git");
  try {
    return realpathSync(buildCacheDir(storageDir, checkout.resourceId));
  } catch {
    return buildCacheDir(storageDir, checkout.resourceId);
  }
};

/**
 * Checks that the git `location` resolved to belongs to `checkout`'s
 * registered storage (spec 03 section 6.8), before any of its metadata or
 * objects are read. Returns the problem in plain words, for the runner's log,
 * or undefined.
 *
 * - The checkout root is the one recorded.
 * - The common git directory is the registered one (`findRegisteredCommonDir`),
 *   with the recorded inode when one is recorded.
 * - The checkout's own git directory is the common one, for a checkout whose
 *   `.git` is that directory, or the common one's `worktrees/<name>`, whose
 *   `gitdir` file points back at this checkout.
 * - The index is a regular file in that directory, and every object source
 *   lies inside the common git directory.
 */
export const findConfinementProblem = (
  location: RepositoryLocation,
  checkout: RegisteredCheckout,
  storageDir: string,
): string | undefined => {
  try {
    const root = checkout.canonicalRoot ?? realpathSync(checkout.path);
    if (location.workTree !== root) return `its root resolves to ${location.workTree}, not ${root}`;
    const expectedCommon = findRegisteredCommonDir(location, checkout, storageDir, root);
    if (location.commonDir !== expectedCommon)
      return `its Git directory is ${location.commonDir}, not ${expectedCommon}`;
    if (/[\n"]/.test(location.commonDir))
      return "its Git directory's path holds a newline or a quote";
    if (
      checkout.commonDirectoryIdentity !== undefined &&
      readDirectoryIdentity(location.commonDir) !== checkout.commonDirectoryIdentity
    )
      return `its Git directory ${location.commonDir} was replaced`;
    if (location.gitDir === location.commonDir) {
      if (location.commonDir !== join(root, ".git"))
        return `its Git directory ${location.commonDir} is not the checkout's own .git`;
    } else {
      if (dirname(location.gitDir) !== join(location.commonDir, "worktrees"))
        return `its worktree directory ${location.gitDir} is not inside ${location.commonDir}`;
      const pointer = readMetadataFile(join(location.gitDir, "gitdir"))?.trim();
      if (pointer === undefined || realpathSync(pointer) !== join(root, ".git"))
        return `its worktree directory ${location.gitDir} belongs to another checkout`;
    }
    try {
      if (!lstatSync(join(location.gitDir, "index")).isFile())
        return "its index is not a regular file";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const objects = join(location.commonDir, "objects");
    if (realpathSync(objects) !== objects) return `its object directory ${objects} is redirected`;
    return findOutsideAlternate(objects, location.commonDir);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

/**
 * Makes a throwaway bare repository under `buildShadowRoot(storageDir)` whose
 * objects are borrowed from `location`, and returns its path. It has no
 * config of the repository's, no attributes, no hooks and no promisor, so
 * git run against it runs none of the repository's code. Objects written
 * into it, such as a snapshot, stay in it. It is deleted when the scope
 * closes.
 */
export const makeShadowGitDir = (
  storageDir: string,
  location: RepositoryLocation,
): Effect.Effect<string, Error, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const root = buildShadowRoot(storageDir);
        mkdirSync(root, { recursive: true, mode: 0o700 });
        const shadow = mkdtempSync(join(root, "shadow-"));
        try {
          mkdirSync(join(shadow, "refs", "heads"), { recursive: true });
          mkdirSync(join(shadow, "objects", "info"), { recursive: true });
          writeFileSync(join(shadow, "HEAD"), "ref: refs/heads/main\n");
          writeFileSync(
            join(shadow, "config"),
            location.objectFormat === "sha256"
              ? "[core]\n\trepositoryformatversion = 1\n\tbare = true\n[extensions]\n\tobjectformat = sha256\n"
              : "[core]\n\trepositoryformatversion = 0\n\tbare = true\n",
          );
          writeFileSync(
            join(shadow, "objects", "info", "alternates"),
            `${join(location.commonDir, "objects")}\n`,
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
export const buildListingEnv = (shadow: string, location: RepositoryLocation): GitEnv =>
  buildReadOnlyGitEnv({
    GIT_DIR: shadow,
    GIT_WORK_TREE: location.workTree,
    GIT_INDEX_FILE: join(location.gitDir, "index"),
    GIT_LITERAL_PATHSPECS: "1",
  });

/**
 * Builds the environment for git that reads objects in `shadow`. It names no
 * working tree and no index, so git touches no working file. Pathspecs are
 * literal unless `pathspecMagic` is set, for a command that spells its own.
 */
export const buildTreeEnv = (shadow: string, pathspecMagic = false): GitEnv =>
  buildReadOnlyGitEnv({
    GIT_DIR: shadow,
    ...(pathspecMagic ? {} : { GIT_LITERAL_PATHSPECS: "1" }),
  });

/**
 * Returns the object name `revision` names as a commit, read in `shadow`, or
 * undefined when it names no commit the repository holds.
 */
export const readCommit = (
  shadow: string,
  revision: string,
): Effect.Effect<string | undefined, Error> =>
  Effect.map(
    runBoundedGit(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`], {
      env: buildTreeEnv(shadow),
      maxOutputBytes: MAX_RESOLVE_OUTPUT_BYTES,
    }),
    (outcome) =>
      outcome.exitCode === 0 ? decodeText(outcome.stdout).trim() || undefined : undefined,
  );

/**
 * Runs a git command that reads objects in `shadow` and returns its trimmed
 * output, or undefined when git fails.
 */
export const readShadowText = (
  shadow: string,
  args: ReadonlyArray<string>,
): Effect.Effect<string | undefined, Error> =>
  Effect.map(
    runBoundedGit(args, { env: buildTreeEnv(shadow), maxOutputBytes: MAX_RESOLVE_OUTPUT_BYTES }),
    (outcome) => (outcome.exitCode === 0 ? decodeText(outcome.stdout).trim() : undefined),
  );

/**
 * Opens `checkout` for one read: locates its git, checks the location against
 * its registered storage, reads HEAD as a ref, makes the shadow git directory
 * and peels HEAD to its commit there. Fails with a message that names no path
 * when the checkout cannot be read or its storage is not the registered one.
 */
export const openRepository = (
  checkout: RegisteredCheckout,
  storageDir: string,
): Effect.Effect<OpenRepository, Error, Scope.Scope> =>
  Effect.gen(function* () {
    const location = yield* locateRepository(checkout.path);
    const problem = findConfinementProblem(location, checkout, storageDir);
    if (problem !== undefined)
      return yield* failWithDetail(
        "The checkout's Git storage is not the one this runner registered, so its changes are not read. The runner's log says what differs.",
        `Checkout ${checkout.checkoutId} at ${checkout.path}: ${problem}.`,
      );
    const headRef = yield* readRef(location, "HEAD");
    const shadow = yield* makeShadowGitDir(storageDir, location);
    const head = headRef === undefined ? null : yield* readCommit(shadow, headRef);
    if (head === undefined)
      return yield* failWithDetail(
        "The checkout's HEAD names a commit its repository does not hold.",
        `Checkout ${checkout.checkoutId}: HEAD is ${String(headRef)}.`,
      );
    return { ...location, head, shadow };
  });

/**
 * Returns the `-c core.excludesFile=...` options that make the repository's
 * `info/exclude` apply in the shadow, or none when it has no such regular
 * file. Ignore files hold glob patterns only and run nothing.
 */
export const buildExcludesOptions = (location: RepositoryLocation): ReadonlyArray<string> => {
  const file = join(location.commonDir, "info", "exclude");
  try {
    return lstatSync(file).isFile() ? ["-c", `core.excludesFile=${file}`] : [];
  } catch {
    return [];
  }
};

/**
 * Runs real git as a child process, not through a shell. Each argument is
 * passed separately, so a shell never interprets a remote or a branch name.
 */
import { join as joinPath } from "node:path";
import * as Effect from "effect/Effect";

export interface GitOutcome {
  readonly ok: boolean;
  readonly stdout: string;
  /** Git's error output. A failed workspace reports it to the user as it is. */
  readonly stderr: string;
}

export type GitEnv = Readonly<Record<string, string | undefined>>;

/**
 * Runs `command` with `args` as a child process in its own process group and
 * returns its exit status and output. Fails with an error when the command
 * cannot be started, for example when it is not installed.
 *
 * The output is trimmed, unless `keepWhitespace` is set: a NUL-separated list
 * of paths needs it, because a path can start with a space.
 *
 * When the returned effect is interrupted, for instance by a timeout, the
 * whole process group is killed, so no child is left running.
 */
export const runCommand = (
  command: string,
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env: GitEnv; readonly keepWhitespace?: boolean },
): Effect.Effect<GitOutcome, Error> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () =>
        Bun.spawn([command, ...args], {
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          env: { ...options.env },
          detached: true,
          stdout: "pipe",
          stderr: "pipe",
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (child) =>
      Effect.gen(function* () {
        const [stdout, stderr] = yield* Effect.all(
          [
            Effect.tryPromise({
              try: () => new Response(child.stdout).text(),
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            }),
            Effect.tryPromise({
              try: () => new Response(child.stderr).text(),
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            }),
          ],
          { concurrency: "unbounded" },
        );
        const code = yield* Effect.promise(() => child.exited);
        return {
          ok: code === 0,
          stdout: options.keepWhitespace === true ? stdout : stdout.trim(),
          stderr: stderr.trim(),
        };
      }),
    (child) =>
      Effect.gen(function* () {
        yield* Effect.ignore(
          Effect.try(() => {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              if (child.exitCode === null) child.kill("SIGKILL");
            }
          }),
        );
        yield* Effect.promise(() => child.exited);
      }),
  );

/** What a git process run by `runBoundedGit` left behind. */
export interface BoundedGitOutcome {
  readonly exitCode: number;
  /** The first bytes git wrote, at most the cap. */
  readonly stdout: Uint8Array;
  /**
   * True when git wrote more than the cap. The process group was stopped
   * then, so `exitCode` says nothing about success.
   */
  readonly overflowed: boolean;
  /** The start of git's error output, trimmed. */
  readonly stderr: string;
}

/** How much of git's error output is kept; it only ever goes into a short message. */
const MAX_STDERR_BYTES = 16 * 1024;

/**
 * Reads `stream` to its end, keeping at most `limit` bytes. Calls `onOverflow`
 * once, as soon as the stream passes the limit, and stops reading there.
 */
const readCapped = async (
  stream: ReadableStream<Uint8Array>,
  limit: number,
  onOverflow?: () => void,
): Promise<{ readonly bytes: Uint8Array; readonly overflowed: boolean }> => {
  const reader = stream.getReader();
  const chunks: Array<Uint8Array> = [];
  let kept = 0;
  let overflowed = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = limit - kept;
    if (value.byteLength > room) {
      if (room > 0) chunks.push(value.subarray(0, room));
      kept = limit;
      if (!overflowed && onOverflow !== undefined) {
        overflowed = true;
        onOverflow();
        break;
      }
      overflowed = true;
      continue;
    }
    chunks.push(value);
    kept += value.byteLength;
  }
  return { bytes: Buffer.concat(chunks), overflowed };
};

/** Kills the process group a detached child leads, or the child alone when the group is gone. */
const killGroup = (child: Bun.Subprocess): void => {
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
};

/**
 * Runs git with `args` in its own process group and keeps at most
 * `maxOutputBytes` of its output. Past that, the whole group is killed and
 * `overflowed` is true. `writeInput`, when given, streams git's standard
 * input; it is closed when the function returns.
 *
 * When the returned effect is interrupted, for instance by a deadline, the
 * process group is killed, so no git is left running. Fails only when git
 * cannot be started.
 */
export const runBoundedGit = (
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env: GitEnv;
    readonly maxOutputBytes: number;
    readonly writeInput?: (input: Bun.FileSink) => Promise<void>;
  },
): Effect.Effect<BoundedGitOutcome, Error> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () =>
        Bun.spawn(["git", ...args], {
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          env: { ...options.env },
          detached: true,
          stdin: options.writeInput === undefined ? "ignore" : "pipe",
          stdout: "pipe",
          stderr: "pipe",
        }),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
    (child) =>
      Effect.tryPromise({
        try: async () => {
          const writing =
            options.writeInput === undefined
              ? Promise.resolve()
              : (async () => {
                  const input = child.stdin as Bun.FileSink;
                  try {
                    await options.writeInput!(input);
                  } finally {
                    // Git may have exited already; a closed pipe is not an error here.
                    await Promise.resolve(input.end()).catch(() => undefined);
                  }
                })().catch(() => undefined);
          const [stdout, stderr] = await Promise.all([
            readCapped(child.stdout, options.maxOutputBytes, () => killGroup(child)),
            readCapped(child.stderr, MAX_STDERR_BYTES),
            writing,
          ]);
          const exitCode = await child.exited;
          return {
            exitCode,
            stdout: stdout.bytes,
            overflowed: stdout.overflowed,
            stderr: new TextDecoder().decode(stderr.bytes).trim(),
          };
        },
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }),
    // A child git started may outlive git itself, so the group is killed even
    // after git exited.
    (child) =>
      Effect.promise(async () => {
        killGroup(child);
        await child.exited;
      }),
  );

/** Runs git with `args`; see `runCommand`. */
export const runGit = (
  args: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env: GitEnv; readonly keepWhitespace?: boolean },
): Effect.Effect<GitOutcome, Error> => runCommand("git", args, options);

/**
 * Switches a working copy to the branch a session was asked to start on,
 * before the session runs. `ok` is false if git cannot switch, for example
 * because the branch does not exist.
 *
 * The trailing `--` makes sure this only ever switches branches. Without it,
 * git reads a name that is not a branch but is a file as "restore that file
 * from HEAD", which throws away the user's uncommitted edits. With `--`, the
 * same name is an unknown branch, the switch fails, and the session does not
 * start.
 */
export const switchBranch = (
  dir: string,
  branch: string,
  env: GitEnv,
): Effect.Effect<GitOutcome, Error> => runGit(["-C", dir, "checkout", branch, "--"], { env });

/**
 * Returns the branch a working copy is on, or null if there is none: on a
 * detached HEAD, or when git fails. It returns null rather than text such as
 * `unknown`, `HEAD` or git's error, because the result is stored as the
 * checkout's branch, and text stored there would look like a branch name
 * nobody can use.
 */
export const readCurrentBranch = (dir: string, env: GitEnv): Effect.Effect<string | null, Error> =>
  Effect.gen(function* () {
    const shown = yield* runGit(["-C", dir, "branch", "--show-current"], { env });
    if (!shown.ok || shown.stdout.length === 0) return null;
    return shown.stdout;
  });

/** Returns the branch `origin/HEAD` points at, or null if it is not set. */
export const readDefaultBranch = (
  dir: string,
  env: GitEnv,
  remoteName = "origin",
): Effect.Effect<string | null, Error> =>
  Effect.gen(function* () {
    const head = yield* runGit(
      ["-C", dir, "symbolic-ref", "--short", `refs/remotes/${remoteName}/HEAD`],
      {
        env,
      },
    );
    if (!head.ok) return null;
    const target = head.stdout.startsWith(`${remoteName}/`)
      ? head.stdout.slice(remoteName.length + 1)
      : head.stdout;
    return target.length === 0 ? null : target;
  });

export const buildCacheDir = (storageDir: string, resourceId: string): string =>
  joinPath(storageDir, "cache", `${resourceId}.git`);

export const buildCacheRoot = (storageDir: string): string => joinPath(storageDir, "cache");

/** Establishes bare storage once, without fetching when it already exists. */
export const ensureCache = (options: {
  readonly storageDir: string;
  readonly resourceId: string;
  readonly remote: string;
  readonly env: GitEnv;
}): Effect.Effect<{ readonly path: string; readonly failure?: string }, Error> =>
  Effect.gen(function* () {
    const path = buildCacheDir(options.storageDir, options.resourceId);
    const known = yield* runGit(["-C", path, "rev-parse", "--git-dir"], { env: options.env });
    if (!known.ok) {
      const cloned = yield* runGit(["clone", "--bare", "--", options.remote, path], {
        env: options.env,
      });
      if (!cloned.ok) return { path, failure: cloned.stderr };
    }
    return { path };
  });

/**
 * What git says when another process updated or held a ref while this fetch
 * was updating it: two workspaces of one repository fetching at once, or the
 * user's own git fetching into an existing checkout. The other fetch has
 * brought the ref, so fetching again succeeds.
 */
const LOST_REF_LOCK =
  /cannot lock ref '[^']+': (?:is at [0-9a-f]+ but expected [0-9a-f]+|Unable to create '[^']+\.lock': File exists)/;

/**
 * Fetches remote refs and refreshes that remote's default without changing
 * local branches. A fetch that lost a ref lock to another fetch is run again,
 * at most twice; any other failure fails at once.
 */
export const fetchRemote = (
  directory: string,
  remoteName: string,
  remote: string,
  env: GitEnv,
): Effect.Effect<string | null, Error> =>
  Effect.gen(function* () {
    const lostRefLock = (outcome: GitOutcome): boolean =>
      !outcome.ok && LOST_REF_LOCK.test(outcome.stderr);
    const fetched = yield* runGit(
      [
        "-C",
        directory,
        "fetch",
        "--no-tags",
        "--prune",
        "--",
        remote,
        `+refs/heads/*:refs/remotes/${remoteName}/*`,
      ],
      { env },
    ).pipe(Effect.repeat({ while: lostRefLock, times: 2 }));
    if (lostRefLock(fetched))
      return yield* Effect.fail(
        new Error(
          `The remote fetch kept losing a ref lock to another git process using this repository. Try a fresh workspace once it has finished: ${fetched.stderr}`,
        ),
      );
    if (!fetched.ok)
      return yield* Effect.fail(
        new Error(
          `The remote fetch failed. Check the repository Connection and try a fresh workspace: ${fetched.stderr}`,
        ),
      );
    const head = yield* runGit(["-C", directory, "ls-remote", "--symref", "--", remote, "HEAD"], {
      env,
    });
    if (!head.ok)
      return yield* Effect.fail(new Error(`The remote default could not be read: ${head.stderr}`));
    const branch = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(head.stdout)?.[1];
    if (branch === undefined) return null;
    const updated = yield* runGit(
      [
        "-C",
        directory,
        "symbolic-ref",
        `refs/remotes/${remoteName}/HEAD`,
        `refs/remotes/${remoteName}/${branch}`,
      ],
      { env },
    );
    if (!updated.ok)
      return yield* Effect.fail(
        new Error(`The remote default could not be recorded: ${updated.stderr}`),
      );
    return branch;
  });

/** Resolves one fully qualified ref to its committed revision, without falling back to another ref. */
export const resolveCommit = (
  directory: string,
  ref: string,
  env: GitEnv,
): Effect.Effect<string, Error> =>
  Effect.gen(function* () {
    const resolved = yield* runGit(
      ["-C", directory, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
      { env },
    );
    if (!resolved.ok)
      return yield* Effect.fail(
        new Error(
          `The requested revision ${ref} is unavailable in the selected repository. Choose an existing local or fetched remote branch.`,
        ),
      );
    return resolved.stdout;
  });
/**
 * Removes a worktree through Git, forcing removal only after explicit discard
 * authorization. Forced, it is given twice, so a locked worktree goes too.
 */
export const removeWorktree = (
  cache: string,
  dir: string,
  env: GitEnv,
  discardChanges = false,
): Effect.Effect<GitOutcome, Error> =>
  runGit(
    [
      "-C",
      cache,
      "worktree",
      "remove",
      ...(discardChanges ? ["--force", "--force"] : []),
      "--",
      dir,
    ],
    { env },
  );

/**
 * Makes the cache forget worktrees whose directories are gone. Call it after
 * the directories are deleted, never before: a prune only forgets directories
 * that are already gone.
 */
export const pruneWorktrees = (cache: string, env: GitEnv): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    yield* runGit(["-C", cache, "worktree", "prune"], { env });
  });

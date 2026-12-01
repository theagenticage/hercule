/**
 * The folders this runner could not remove, and what the user can do about
 * each. The runner removes folders in several places (a session's scratch
 * folder at teardown, the leftovers at start, the private folders of harness
 * adapters). Each place keeps its own removal code and tells the tracker the
 * outcome. The tracker holds the folders that are still in the way, tells the
 * user about them through the controller (a Runner Problem), and writes the
 * same sentence to the runner's log.
 *
 * The tracker never deletes anything. Deleting stays with the code that owns a
 * folder's lifetime: `scratch/<sessionId>` and the start folders are reused, so
 * a retry on a timer could delete live files. A problem therefore clears in two
 * ways only:
 *
 * - a removal of the path, or of a folder above it, succeeds (`removed`);
 * - the path is seen to be gone: every minute, while any problem is held, the
 *   tracker looks at each held path.
 *
 * Every change of the held set happens in one synchronous step, diagnosis
 * included, so a problem that was cleared can never be added again by a
 * failure that finished earlier.
 */
import { lstatSync, readdirSync, readFileSync, rmSync, type Dirent, type RmOptions } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import type * as Scope from "effect/Scope";
import { MAX_FOLDER_PROBLEMS, MAX_MESSAGE_LENGTH, type FolderProblem } from "@hercule/protocol";

/** The most problems the runner holds. A removal that fails with more held is logged and not held. */
const MAX_HELD_PROBLEMS = 1000;

/** The most entries the search for a folder owned by another user looks at. */
const MAX_SEARCHED_ENTRIES = 2000;

/** How long the tracker waits between two looks at the held paths. */
const EXISTENCE_CHECK_INTERVAL = Duration.seconds(60);

/** Where the names of users are looked up. */
const PASSWD_FILE = "/etc/passwd";

/** What a site tells about the folders it removes, and what the connection reads. */
export interface FolderProblems {
  /**
   * Tells the tracker that `path`, with everything in it, is gone. Clears
   * every held problem at `path` and below it. Call it after every successful
   * removal of a path the tracker may hold, also the one that precedes
   * recreating the folder, so a held path is never live again.
   */
  readonly removed: (path: string) => void;
  /**
   * Tells the tracker that removing `path` failed with `error`. Diagnoses the
   * failure, holds the problem (keeping its first `since` when the path was
   * held already), logs it and signals the connection. Never throws.
   *
   * `path` is the folder that should be gone. Callers that remove a start
   * folder name one direct child of it, never the whole folder, so the command
   * the user is offered never targets a folder in use.
   */
  readonly couldNotRemove: (path: string, error: unknown) => void;
  /** The held problems, oldest first, all of them. */
  readonly current: Effect.Effect<ReadonlyArray<FolderProblem>>;
  /**
   * Sends the oldest `MAX_FOLDER_PROBLEMS` problems at once (the empty list
   * too), and again after each change, with changes that arrive together
   * sent once. The list sent is the latest at the time of sending: nothing is
   * buffered. Runs until interrupted, and fails when `send` fails. A newer
   * call replaces the slot of an older one.
   */
  readonly reportTo: <E>(
    send: (problems: ReadonlyArray<FolderProblem>) => Effect.Effect<void, E>,
  ) => Effect.Effect<never, E>;
}

/** The tracker for tests that do not look at problems: it holds nothing and reports nothing. */
export const unobservedFolderProblems: FolderProblems = {
  removed: () => {},
  couldNotRemove: () => {},
  current: Effect.succeed([]),
  reportTo: () => Effect.never,
};

/** Returns the error's `code` (`EACCES`, `ENOENT`...), or undefined when it has none. */
const readErrorCode = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
};

/** Returns the text of an error, or of whatever else was thrown. */
const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** Returns whether `inner` is `outer` or below it, by whole path components. */
const isAtOrUnder = (outer: string, inner: string): boolean =>
  inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);

/** Quotes `text` for a POSIX shell: single quotes around it, each inner single quote written `'\''`. */
const quoteForShell = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/**
 * Returns how the user reads a user id: `root` for 0, else the name in
 * `passwd` (the text of `/etc/passwd`), else `user <uid>`.
 */
export const describeOwner = (uid: number, passwd: string): string => {
  if (uid === 0) return "root";
  for (const line of passwd.split("\n")) {
    const [name, , id] = line.split(":");
    if (name !== undefined && name !== "" && id === String(uid)) return name;
  }
  return `user ${uid}`;
};

/** Returns the text of `/etc/passwd`, or an empty text when it cannot be read. */
const readPasswd = (): string => {
  try {
    return readFileSync(PASSWD_FILE, "utf8");
  } catch {
    return "";
  }
};

/** Control characters (C0, DEL, C1) and the bidirectional embedding, override and isolate controls. */
const UNSAFE_REASON_CHARACTERS = /[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu;

/**
 * Returns `text` with each unsafe character replaced by U+FFFD. A reason holds
 * names an agent created, and a newline or a direction override in one would
 * disguise what the user reads on the page and in the log.
 */
const replaceUnsafeCharacters = (text: string): string =>
  text.replace(UNSAFE_REASON_CHARACTERS, "\uFFFD");

/** What the tracker tells the user about a path it could not remove. */
interface Diagnosis {
  readonly reason: string;
  readonly fix: string | null;
}

/** A folder below the one that could not be removed, and the user who owns it. */
interface ForeignFolder {
  readonly folder: string;
  readonly uid: number;
}

/**
 * Returns the first folder in the tree under `path`, looking level by level,
 * that is not owned by `runnerUid`. Returns undefined when it finds none in
 * the first `MAX_SEARCHED_ENTRIES` entries it looks at. A folder it cannot
 * read is skipped.
 */
const searchForeignFolder = (path: string, runnerUid: number): ForeignFolder | undefined => {
  const queue = [path];
  let looked = 0;
  for (let next = 0; next < queue.length; next++) {
    let entries: Array<Dirent>;
    try {
      entries = readdirSync(queue[next]!, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++looked > MAX_SEARCHED_ENTRIES) return undefined;
      // `isDirectory` is false for a link, so the search never leaves the tree.
      if (!entry.isDirectory()) continue;
      const folder = join(queue[next]!, entry.name);
      try {
        const { uid } = lstatSync(folder);
        if (uid !== runnerUid) return { folder, uid };
        queue.push(folder);
      } catch {
        continue;
      }
    }
  }
  return undefined;
};

/**
 * Finds the folder under `path` that the runner's user cannot empty because
 * another user owns it, or returns undefined.
 *
 * Node names the entry that failed in the error's `path`, so its parent is
 * the answer to check. Bun names the folder it was asked to remove instead, so
 * the failing entry is unknown and the tree is searched. The search runs only
 * after a failure, and is bounded by `MAX_SEARCHED_ENTRIES`: the folder is a
 * session's work area and can hold a checkout with a hundred thousand files,
 * and a failed removal that is retried must not turn into a long walk of it.
 */
const findForeignFolder = (
  path: string,
  error: unknown,
  runnerUid: number,
): ForeignFolder | undefined => {
  const entry = (error as { path?: unknown } | null)?.path;
  if (typeof entry === "string" && entry !== path && isAtOrUnder(path, entry)) {
    const parent = dirname(entry);
    try {
      const { uid } = lstatSync(parent);
      return uid === runnerUid ? undefined : { folder: parent, uid };
    } catch {
      return undefined;
    }
  }
  return searchForeignFolder(path, runnerUid);
};

/**
 * Works out why `error` stopped the removal of `path`.
 *
 * The answer names a cause and offers a fix only for one verified case: the
 * failure is `EACCES`, and a folder under `path` is owned by another user than
 * `runnerUid` (`findForeignFolder`). A folder like that, such as `bin/Debug`
 * made by a container that ran as root, cannot be emptied by this user, and
 * `sudo rm -rf` removes it. In every other case the error's own message is
 * the reason, and no command is offered. `EPERM` is one of those: it also
 * comes from flags and mounts, which `sudo rm` may not fix.
 */
const diagnose = (path: string, error: unknown, runnerUid: number): Diagnosis => {
  const message = describeError(error).slice(0, MAX_MESSAGE_LENGTH);
  const foreign =
    readErrorCode(error) === "EACCES" ? findForeignFolder(path, error, runnerUid) : undefined;
  if (foreign === undefined) return { reason: message, fix: null };
  const owner = describeOwner(foreign.uid, readPasswd());
  const inside = relative(path, foreign.folder);
  return {
    reason:
      inside === ""
        ? `It is owned by ${owner}.`
        : `It holds folders owned by ${owner}, such as ${inside}.`,
    fix: `sudo rm -rf -- ${quoteForShell(path)}`,
  };
};

/**
 * Makes the tracker. It lives as long as the scope: the daemon makes one and
 * passes it to every place that removes folders.
 *
 * `runnerUid` is the user the runner runs as. It defaults to the process's
 * own user, and tests set another to stand for a folder owned by someone else.
 */
export const makeFolderProblems = (
  options: { readonly runnerUid?: number } = {},
): Effect.Effect<FolderProblems, never, Scope.Scope> =>
  Effect.gen(function* () {
    const services = yield* Effect.context<never>();
    const runnerUid = options.runnerUid ?? process.getuid?.() ?? -1;
    // Insertion order is the order of `since`: a refreshed problem keeps its place.
    const held = new Map<string, FolderProblem>();
    let reportChanged: Queue.Queue<void> | undefined;
    let existenceCheck: Fiber.Fiber<void> | undefined;
    yield* Effect.addFinalizer(() =>
      existenceCheck === undefined ? Effect.void : Fiber.interrupt(existenceCheck),
    );

    const signalChange = (): void => {
      if (reportChanged !== undefined) Queue.offerUnsafe(reportChanged, undefined);
    };

    /** Drops each held path for which `isGone` says so. */
    const clearWhere = (isGone: (path: string) => boolean): void => {
      let changed = false;
      for (const path of [...held.keys()]) {
        if (isGone(path)) {
          held.delete(path);
          changed = true;
        }
      }
      if (changed) signalChange();
    };

    /** Whether a look at `path` proves it is gone: only `ENOENT` does, never a path that cannot be read. */
    const isAbsent = (path: string): boolean => {
      try {
        lstatSync(path);
        return false;
      } catch (error) {
        return readErrorCode(error) === "ENOENT";
      }
    };

    /**
     * Looks at the held paths after a minute, and again for as long as any is
     * held. Started when the first problem is held, so a runner with none
     * wakes for nothing.
     */
    const scheduleExistenceCheck = (): void => {
      if (existenceCheck !== undefined || held.size === 0) return;
      existenceCheck = Effect.runForkWith(services)(
        Effect.sleep(EXISTENCE_CHECK_INTERVAL).pipe(
          Effect.andThen(
            Effect.sync(() => {
              existenceCheck = undefined;
              clearWhere(isAbsent);
              scheduleExistenceCheck();
            }),
          ),
        ),
      );
    };

    /** Writes a line to the runner's log. The tracker is called outside any fiber, so it uses the services it captured. */
    const logWarning = (line: string): void => {
      void Effect.runForkWith(services)(Effect.logWarning(line));
    };

    const couldNotRemove = (path: string, error: unknown): void => {
      const diagnosis = diagnose(path, error, runnerUid);
      const reason = replaceUnsafeCharacters(diagnosis.reason);
      const { fix } = diagnosis;
      const existing = held.get(path);
      logWarning(
        `could not remove the folder ${path}. ${reason} ` +
          (fix === null ? "Remove it by hand." : `To remove it, run: ${fix}`),
      );
      if (existing === undefined && held.size >= MAX_HELD_PROBLEMS) return;
      held.set(path, { path, since: existing?.since ?? new Date().toISOString(), reason, fix });
      signalChange();
      scheduleExistenceCheck();
    };

    const current = Effect.sync((): ReadonlyArray<FolderProblem> => [...held.values()]);

    return {
      removed: (path) => clearWhere((heldPath) => isAtOrUnder(path, heldPath)),
      couldNotRemove,
      current,
      reportTo: (send) =>
        Effect.gen(function* () {
          const changed = yield* Queue.sliding<void>(1);
          reportChanged = changed;
          // The first signal sends the report straight after hello.
          Queue.offerUnsafe(changed, undefined);
          return yield* Effect.forever(
            Effect.gen(function* () {
              yield* Queue.take(changed);
              const problems = yield* current;
              yield* send(problems.slice(0, MAX_FOLDER_PROBLEMS));
            }),
          ).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                // A newer connection may have replaced the slot already.
                if (reportChanged === changed) reportChanged = undefined;
              }),
            ),
          );
        }),
    };
  });

/**
 * Removes `path` with everything in it, like `rmSync`, and tells `problems`
 * the outcome. Throws what `rmSync` throws, after reporting it, so a caller
 * keeps its own way of handling a failure.
 */
export const removeFolder = (
  problems: FolderProblems,
  path: string,
  options: RmOptions = { recursive: true, force: true },
): void => {
  try {
    rmSync(path, options);
  } catch (error) {
    problems.couldNotRemove(path, error);
    throw error;
  }
  problems.removed(path);
};

/**
 * Removes each direct child of `root` through `removeFolder`, and then `root`
 * itself when every child went. Never throws, and tries every child even when
 * one fails, so every stuck leftover is found and not only the first. Meant for
 * the folders a runner wipes at start, which each hold one child per session:
 * a failure is held against the child, never against `root`, so the command
 * the user is offered never targets a folder the runner is about to use.
 * A `root` that cannot be listed is the exception: it is held as a whole.
 */
export const removeFolderChildren = (problems: FolderProblems, root: string): void => {
  let names: Array<string>;
  try {
    names = readdirSync(root);
  } catch (error) {
    if (readErrorCode(error) !== "ENOENT") problems.couldNotRemove(root, error);
    return;
  }
  let allRemoved = true;
  for (const name of names) {
    try {
      removeFolder(problems, join(root, name));
    } catch {
      allRemoved = false;
    }
  }
  if (!allRemoved) return;
  try {
    removeFolder(problems, root);
  } catch {
    // Reported by `removeFolder`.
  }
};

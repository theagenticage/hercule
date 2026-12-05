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
 * a retry on a timer could delete live files. A problem therefore clears in
 * three ways only:
 *
 * - a removal of the path, or of a folder above it, succeeds (`removed`);
 * - the runner takes the path into use again (`reused`), so a held path is
 *   never one in use;
 * - the path is seen to be gone: every minute, while any problem is held, the
 *   tracker looks at each held path.
 *
 * Every change of the held set happens in one synchronous step, diagnosis
 * included, so a problem that was cleared can never be added again by a
 * failure that finished earlier.
 */
import {
  lstatSync,
  opendirSync,
  readFileSync,
  readdirSync,
  rmSync,
  type Dir,
  type RmOptions,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import {
  buildFolderFix,
  FolderProblem,
  MAX_FOLDER_PROBLEMS,
  MAX_MESSAGE_LENGTH,
} from "@hercule/protocol";

/** The most problems the runner holds. A removal that fails with more held is logged and not held. */
const MAX_HELD_PROBLEMS = 1000;

/** The most entries the search for a folder owned by another user reads. */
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
   * Tells the tracker that the runner uses `path` again without having removed
   * it, for example a start that takes over a session's existing folder. Clears
   * every held problem at `path` and below it, because a folder in use is not
   * one for the user to remove. The teardown that ends the use reports again
   * if it fails again.
   */
  readonly reused: (path: string) => void;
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
  /**
   * Sends the oldest `MAX_FOLDER_PROBLEMS` problems at once (the empty list
   * too), and again after each change, with changes that arrive together
   * sent once. The list sent is the latest at the time of sending: nothing is
   * buffered. A held problem that does not fit the protocol's schema is left
   * out and logged once, so one bad item can never close the connection. Runs
   * until interrupted, and fails when `send` fails. A newer call replaces the
   * slot of an older one.
   */
  readonly reportTo: <E>(
    send: (problems: ReadonlyArray<FolderProblem>) => Effect.Effect<void, E>,
  ) => Effect.Effect<never, E>;
}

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

/**
 * Returns how the user reads a user id: `root` for 0, else the name in
 * `passwd` (the text of `/etc/passwd`), else `user <uid>`.
 */
const describeOwner = (uid: number, passwd: string): string => {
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
const UNSAFE_CHARACTERS = /[\p{Cc}‪-‮⁦-⁩]/gu;

/**
 * Returns `text` with each unsafe character replaced by U+FFFD. A reason and a
 * path hold names an agent created, and a newline or a direction override in
 * one would disguise what the user reads on the page and in the log.
 */
const replaceUnsafeCharacters = (text: string): string => text.replace(UNSAFE_CHARACTERS, "�");

/** Returns `text` cut to at most `limit` UTF-16 units, never between the halves of a surrogate pair. */
const cutText = (text: string, limit: number): string => {
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  const splitsPair = last >= 0xd800 && last <= 0xdbff;
  return text.slice(0, splitsPair ? limit - 1 : limit);
};

/** What the tracker found out about a path it could not remove. */
interface Diagnosis {
  readonly reason: string;
  /** Whether the runner verified the cause, so that `sudo rm` is the right command. */
  readonly verified: boolean;
}

/** A folder below the one that could not be removed, and the user who owns it. */
interface ForeignFolder {
  readonly folder: string;
  readonly uid: number;
}

/**
 * Returns the first folder in the tree under `path`, looking level by level,
 * that is not owned by `runnerUid`. Returns undefined when it finds none in
 * the first `MAX_SEARCHED_ENTRIES` entries it reads. A folder it cannot read
 * is skipped.
 *
 * It reads a folder one entry at a time and stops at the budget in the middle
 * of a listing. Listing a whole folder first would read a hundred thousand
 * entries of a checkout to look at 2,000.
 */
const searchForeignFolder = (path: string, runnerUid: number): ForeignFolder | undefined => {
  const queue = [path];
  let looked = 0;
  for (let next = 0; next < queue.length; next++) {
    const parent = queue[next]!;
    let dir: Dir;
    try {
      dir = opendirSync(parent);
    } catch {
      continue;
    }
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        if (++looked > MAX_SEARCHED_ENTRIES) return undefined;
        // `isDirectory` is false for a link, so the search never leaves the tree.
        if (!entry.isDirectory()) continue;
        const folder = join(parent, entry.name);
        const { uid } = lstatSync(folder);
        if (uid !== runnerUid) return { folder, uid };
        queue.push(folder);
      }
    } catch {
      // A folder that cannot be read, or an entry that went away: skip it.
    } finally {
      dir.closeSync();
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
 * after a failure, and is bounded by `MAX_SEARCHED_ENTRIES` entries read: the
 * folder is a session's work area and can hold a checkout with a hundred
 * thousand files, and a failed removal that is retried must not turn into a
 * long walk of it.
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
 * The answer is verified, and the user is offered a command, only for one
 * case: the failure is `EACCES`, and a folder under `path` is owned by another
 * user than `runnerUid` (`findForeignFolder`). A folder like that, such as
 * `bin/Debug` made by a container that ran as root, cannot be emptied by this
 * user, and `sudo rm -rf` removes it. The reason then says what the runner saw
 * (it holds a folder owned by that user), not that this folder is the one that
 * failed. In every other case the error's own message is the reason.
 * `EPERM` is one of those: it also comes from flags and mounts, which `sudo
 * rm` may not fix.
 */
const diagnose = (path: string, error: unknown, runnerUid: number): Diagnosis => {
  const foreign =
    readErrorCode(error) === "EACCES" ? findForeignFolder(path, error, runnerUid) : undefined;
  if (foreign === undefined) return { reason: describeError(error), verified: false };
  const owner = describeOwner(foreign.uid, readPasswd());
  const inside = relative(path, foreign.folder);
  return {
    reason:
      inside === ""
        ? `It is owned by ${owner}.`
        : `It holds folders owned by ${owner}, such as ${inside}.`,
    verified: true,
  };
};

/** Returns whether the protocol accepts `value` as a folder problem. */
const isReportable = (value: unknown): boolean => Schema.is(FolderProblem)(value);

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
    // The held paths whose problem did not fit the protocol, so each is logged once.
    const unreportable = new Set<string>();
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
          unreportable.delete(path);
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

    const clearAtAndUnder = (path: string): void => {
      const folder = resolve(path);
      clearWhere((heldPath) => isAtOrUnder(folder, heldPath));
    };

    const couldNotRemove = (rawPath: string, error: unknown): void => {
      const path = resolve(rawPath);
      const existing = held.get(path);
      const shownPath = replaceUnsafeCharacters(path);
      // A full tracker holds nothing more, so it does not spend a search on it.
      if (existing === undefined && held.size >= MAX_HELD_PROBLEMS) {
        logWarning(
          `could not remove the folder ${shownPath}. ${replaceUnsafeCharacters(describeError(error))} ` +
            "The runner already holds 1,000 folders it could not remove, so this one is not listed for the user.",
        );
        return;
      }
      const diagnosis = diagnose(path, error, runnerUid);
      const reason = cutText(replaceUnsafeCharacters(diagnosis.reason), MAX_MESSAGE_LENGTH);
      const fix = diagnosis.verified ? buildFolderFix(path) : null;
      logWarning(
        `could not remove the folder ${shownPath}. ${reason} ` +
          (fix === null ? "Remove it by hand." : `To remove it, run: ${fix}`),
      );
      held.set(path, {
        path,
        since: existing?.since ?? new Date().toISOString(),
        reason,
        fixable: fix !== null,
      });
      unreportable.delete(path);
      signalChange();
      scheduleExistenceCheck();
    };

    /** Returns the oldest problems the protocol accepts, at most `MAX_FOLDER_PROBLEMS`, and logs each one it leaves out once. */
    const listReportable = (): ReadonlyArray<FolderProblem> => {
      const listed: Array<FolderProblem> = [];
      for (const problem of held.values()) {
        if (isReportable(problem)) {
          if (listed.length < MAX_FOLDER_PROBLEMS) listed.push(problem);
        } else if (!unreportable.has(problem.path)) {
          unreportable.add(problem.path);
          logWarning(
            `left the folder ${replaceUnsafeCharacters(problem.path)} out of the report to the controller: ` +
              "it does not fit the protocol (its path is too long, for example). Remove it by hand.",
          );
        }
      }
      return listed;
    };

    return {
      removed: clearAtAndUnder,
      reused: clearAtAndUnder,
      couldNotRemove,
      reportTo: (send) =>
        Effect.gen(function* () {
          const changed = yield* Queue.sliding<void>(1);
          reportChanged = changed;
          // The first signal sends the report straight after hello.
          Queue.offerUnsafe(changed, undefined);
          return yield* Effect.forever(
            Effect.gen(function* () {
              yield* Queue.take(changed);
              yield* Effect.suspend(() => send(listReportable()));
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
 *
 * - A `root` that is not a real folder (a link, or a file) is removed as one
 *   entry and never listed: listing a link would delete what it points to.
 * - A `root` that cannot be listed is held as a whole.
 * - `nested` names folders inside `root` that the runner makes folders in
 *   while it runs (the edit marks' `sessions` folder). Each is wiped child by
 *   child with a call of its own, after `root` itself is found to be a real
 *   folder: a `root` that is a link is removed as one entry and its nested
 *   folders are never reached. They are then skipped when `root` is wiped, and
 *   `root` stays while one remains: a failure to remove a folder the runner
 *   then makes things in would hold a folder in use.
 */
export const removeFolderChildren = (
  problems: FolderProblems,
  root: string,
  nested: ReadonlyArray<string> = [],
): void => {
  let names: Array<string>;
  try {
    if (!lstatSync(root).isDirectory()) {
      try {
        removeFolder(problems, root);
      } catch {
        // Reported by `removeFolder`.
      }
      return;
    }
    for (const folder of nested) removeFolderChildren(problems, folder);
    names = readdirSync(root);
  } catch (error) {
    if (readErrorCode(error) !== "ENOENT") problems.couldNotRemove(root, error);
    return;
  }
  let allRemoved = true;
  for (const name of names) {
    const child = join(root, name);
    if (nested.includes(child)) {
      allRemoved = false;
      continue;
    }
    try {
      removeFolder(problems, child);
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

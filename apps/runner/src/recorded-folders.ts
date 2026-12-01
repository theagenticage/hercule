/**
 * The runner's record of the private folders its harness adapters make for one
 * process (pi's agent folder, Antigravity's log folder and temporary folder).
 * An adapter removes its folder when the process ends. A runner that crashes
 * never gets there, and the folder stays with what is in it: model files that
 * may hold an API key, the account's email address in a log, whatever the
 * agent's commands wrote.
 *
 * The record is how the runner finds those folders again. At start it removes
 * exactly the folders it recorded, never every folder whose name looks like
 * one: other runners and several accounts' processes use the same machine, and
 * a folder of a process that still runs must stay.
 *
 * A record is one small file in `recordsDir`: a JSON object with the folder's
 * absolute path and the path of the credential socket of the daemon that made
 * it (`owner`), written relative to `recordsDir` so that a Hercule Home that was
 * moved still finds it. One file per folder, not one list, so sessions that start at
 * the same moment never rewrite each other's entries.
 *
 * The owner is what makes the sweep safe when two daemons share one Hercule
 * Home, for example one that joined again under a new identity while the old
 * one still runs. Every daemon listens on its own socket for its whole life
 * and makes folders only after it is listening, so a listener at the owner's
 * socket is a live daemon whose folders must stay.
 */
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import * as Effect from "effect/Effect";
import { RECORDED_FOLDER_NAME_PATTERN } from "@hercule/protocol";
import { isDaemonGone } from "./credentials";
import { removeFolder, type FolderProblems } from "./folder-problems";

/**
 * The folder was removed, and its record could not be. The record then points
 * at a folder that is gone, which the next start of the runner drops. This is
 * not a folder problem, so it is not reported to `FolderProblems`: the caller
 * logs it.
 */
export class RecordNotRemoved extends Error {
  constructor(folder: string, cause: unknown) {
    super(
      `could not remove the record of the folder ${folder}: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "RecordNotRemoved";
  }
}

/** What an adapter uses to make and remove the folders the runner records. */
export interface RecordedFolders {
  /**
   * Makes an empty folder named `prefix` plus random characters inside
   * `parent`, readable by the runner's user only (mode 0700), and returns its
   * path. The record is written before the folder exists, so a crash between
   * the two leaves a record of a folder that is not there, never a folder
   * without a record. Throws when the record or the folder cannot be written.
   */
  readonly make: (parent: string, prefix: string) => string;
  /**
   * Removes a folder made by `make`, with everything in it, and then its
   * record. Throws when the folder cannot be removed. The record then stays,
   * so the next runner start tries again. The failure is also reported to
   * the runner's `FolderProblems`, which logs it and tells the user. Throws
   * `RecordNotRemoved` when the folder is gone and its record is not.
   */
  readonly remove: (path: string) => void;
}

/** How long an empty record file is taken for one that `make` is still writing. */
const EMPTY_RECORD_GRACE_MS = 60_000;

/** The record file of a folder: a hash of its path, so `remove` finds it without a lookup table. */
const recordFile = (recordsDir: string, folder: string): string =>
  join(recordsDir, createHash("sha256").update(folder).digest("hex"));

/** Returns true when `error` is a file system error with the given `code`. */
const hasCode = (error: unknown, code: string): boolean =>
  (error as NodeJS.ErrnoException).code === code;

/**
 * Returns the `RecordedFolders` that keeps its records in `recordsDir`, each
 * stamped with `ownerSocket`: the path of the credential socket of the daemon
 * that makes the folders. A folder it cannot remove is reported to
 * `folderProblems`.
 */
export const makeRecordedFolders = (
  recordsDir: string,
  ownerSocket: string,
  folderProblems: FolderProblems,
): RecordedFolders => ({
  make: (parent, prefix) => {
    mkdirSync(recordsDir, { recursive: true, mode: 0o700 });
    for (;;) {
      const folder = join(parent, prefix + randomBytes(3).toString("hex"));
      const record = recordFile(recordsDir, folder);
      try {
        // `wx`: a record of a folder that exists is never overwritten.
        writeFileSync(
          record,
          JSON.stringify({ folder, owner: relative(recordsDir, ownerSocket) }),
          {
            flag: "wx",
            mode: 0o600,
          },
        );
      } catch (error) {
        if (hasCode(error, "EEXIST")) continue;
        throw error;
      }
      try {
        mkdirSync(folder, { mode: 0o700 });
        return folder;
      } catch (error) {
        rmSync(record, { force: true });
        // The name is taken by a folder this runner did not make: pick another.
        if (hasCode(error, "EEXIST")) continue;
        throw error;
      }
    }
  },
  remove: (path) => {
    // A few retries cover a process that has just been killed and is still
    // closing a file in the folder.
    removeFolder(folderProblems, path, { recursive: true, force: true, maxRetries: 3 });
    try {
      rmSync(recordFile(recordsDir, path), { force: true });
    } catch (error) {
      throw new RecordNotRemoved(path, error);
    }
  },
});

/** Returns the text of an error, or of whatever else was thrown. */
const describeFailure = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** What a record holds: a folder, and the absolute path of the credential socket of the daemon that made it. */
interface FolderRecord {
  readonly folder: string;
  readonly owner: string;
}

/**
 * Reads the record in `recordsDir` called `name`. Returns undefined when it is
 * not whole. Throws when the file cannot be read.
 *
 * A record is only followed when three things hold: it is a JSON object with a
 * folder and an owner, the file is named by the hash of the folder's path, and
 * the folder's name has the shape of a folder `make` creates. The hash catches
 * a record that a crash cut short. The shape keeps a damaged record from ever
 * pointing at something like a Harness Home. Neither stops someone who writes a
 * record on purpose with the right hash and a `hercule-...` name: that record
 * removes that one folder. The records directory is in the runner's own
 * directory, and whoever can write there can already delete those folders
 * directly.
 */
const readWholeRecord = (recordsDir: string, name: string): FolderRecord | undefined => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(recordsDir, name), "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
  const { folder, owner } = (parsed ?? {}) as Partial<Record<keyof FolderRecord, unknown>>;
  if (typeof folder !== "string" || typeof owner !== "string") return undefined;
  const whole =
    isAbsolute(folder) &&
    recordFile(recordsDir, folder) === join(recordsDir, name) &&
    RECORDED_FOLDER_NAME_PATTERN.test(basename(folder));
  return whole ? { folder, owner: resolve(recordsDir, owner) } : undefined;
};

/**
 * Handles one record: removes the folder it names, and then the record, and
 * logs what it did. Never fails: a folder that cannot be removed is reported to
 * `folderProblems`, and its record stays. A record that is not whole is dropped with a warning, and the
 * path in it is never touched. A record of another daemon that is still
 * listening on its socket is left alone, with a log line.
 */
const sweepRecord = (
  recordsDir: string,
  ownerSocket: string,
  name: string,
  folderProblems: FolderProblems,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const record = join(recordsDir, name);
    // `make` creates the file empty and writes it a moment later. A daemon that
    // starts in that moment must not drop the record of a folder that is about
    // to exist. An empty record that stays is a crash's, and is dropped below.
    const beingWritten = yield* Effect.try({
      try: () => {
        const info = statSync(record);
        return info.size === 0 && Date.now() - info.mtimeMs < EMPTY_RECORD_GRACE_MS;
      },
      catch: describeFailure,
    });
    if (beingWritten) return;
    const whole = yield* Effect.try({
      try: () => readWholeRecord(recordsDir, name),
      catch: describeFailure,
    });
    if (whole === undefined) {
      yield* Effect.try({ try: () => rmSync(record, { force: true }), catch: describeFailure });
      return yield* Effect.logWarning(
        `dropped the record ${record}: it does not name a folder this runner made`,
      );
    }
    if (
      whole.owner !== resolve(ownerSocket) &&
      !(yield* Effect.promise(() => isDaemonGone(whole.owner)))
    ) {
      return yield* Effect.logInfo(
        `kept the folder ${whole.folder}: the runner that made it may still run (its socket ${whole.owner} answers, or could not be checked)`,
      );
    }
    // The record stays when the folder does, so the next start tries again.
    // `removeFolder` has already reported why.
    const removed = yield* Effect.sync(() => {
      try {
        removeFolder(folderProblems, whole.folder);
        return true;
      } catch {
        return false;
      }
    });
    if (!removed) return;
    yield* Effect.try({ try: () => rmSync(record, { force: true }), catch: describeFailure });
    yield* Effect.logInfo(`removed the leftover folder ${whole.folder} of an earlier run`);
  }).pipe(
    Effect.catch((reason) =>
      Effect.logWarning(`could not handle the record ${join(recordsDir, name)}: ${reason}`),
    ),
  );

/**
 * Removes the folders recorded in `recordsDir`, and then their records. Meant
 * for the start of a runner daemon that already listens on `ownerSocket`.
 *
 * A record is a leftover, and its folder is removed, when its daemon is this
 * one or no daemon listens at its socket any more. This daemon holds
 * `ownerSocket` exclusively (a second daemon of the same identity fails to bind
 * it), so the earlier daemon of this identity is gone. The runner also assumes
 * the harness processes of that daemon are gone: systemd stops the whole unit
 * with it, and launchd kills the rest of its process group (the runner starts
 * harness processes without detaching them from it). A record whose daemon still listens belongs to a
 * second runner on the same Hercule Home (one that joined again, or was started
 * by hand), and its folders are live: they stay.
 *
 * Never fails, because a leftover is cleanup and must not keep the runner from
 * starting. A folder that cannot be removed (for example one that holds files
 * a container created as root) is reported to `folderProblems` with its path
 * and the reason, and its record stays for the next start. Each removed folder is logged with its
 * path (see `sweepRecord`).
 *
 * Whether another daemon still runs is decided by `isDaemonGone`, which says
 * "gone" only when the connection fails in a way that proves nobody listens. A
 * daemon that answers, a full accept queue and a socket that cannot be reached
 * all keep the folder. The cost of keeping is a folder that stays until the
 * next start. The owner is the daemon that made the record, found by its
 * socket's path relative to the records directory. A different daemon that
 * later listens at the same path, after a restore from a backup, keeps the
 * folder too.
 */
export const sweepRecordedFolders = (
  recordsDir: string,
  ownerSocket: string,
  folderProblems: FolderProblems,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const names = yield* Effect.try({
      try: () => readdirSync(recordsDir),
      catch: (error) => error,
    }).pipe(
      Effect.catch((error) =>
        hasCode(error, "ENOENT")
          ? Effect.succeed([])
          : Effect.logWarning(
              `could not list the records of leftover folders in ${recordsDir}: ${describeFailure(error)}`,
            ).pipe(Effect.as([])),
      ),
    );
    for (const name of names) yield* sweepRecord(recordsDir, ownerSocket, name, folderProblems);
  });

/**
 * How a client reads the File Diffs of a checkout's Changed Files: many to a
 * request, and again when the list says a file changed since its diff was
 * asked for (spec 17 §Change views; spec 14 builds the same). The desktop app
 * and the web app read through the same batcher and the same check.
 */
import { MAX_FILE_DIFFS_PER_READ, type DiffScope, type FileDiff } from "@hercule/contract";
import type { Operations } from "../client";
import { isInvalidState, isNotFound } from "../errors";
import { buildChangesQuery, keyDiffScope } from "./scope";

/** The most requests out at once for File Diffs, so a long list or several tabs do not flood the runner. */
const MAX_FILE_DIFF_READS = 4;

/** Where a File Diff is read: one checkout of a workspace under one Diff Scope. */
export interface FileDiffTarget {
  readonly workspaceId: string;
  readonly checkoutId: string;
  /** The scope to read under, or `undefined` for the checkout's default scope. */
  readonly scope: DiffScope | undefined;
}

/** What the batcher reads File Diffs through: the two operations it uses. */
export type FileDiffClient = {
  readonly workspace: Pick<Operations["workspace"], "readFileDiff" | "readFileDiffs">;
};

/**
 * Why a File Diff is read: `asked` for a file the user jumped to, `drawn` for
 * a file the surface draws, `readAhead` for one read before it is wanted
 * (`pickReadAheadPaths`).
 */
export type FileDiffReadKind = "asked" | "drawn" | "readAhead";

/**
 * Reads the File Diff of `path` in `target`, and rejects with `signal`'s
 * reason when it aborts. `kind` is `drawn` unless said otherwise.
 */
type ReadFileDiffBatched = (
  target: FileDiffTarget,
  path: string,
  signal: AbortSignal,
  kind?: FileDiffReadKind,
) => Promise<ReadFileDiff>;

/** One call to the batcher, waiting for its batch or for its batch's answer. */
interface PendingRead {
  readonly path: string;
  /** Whether this path goes in a request of its own, because a request of several paths failed as a whole. */
  alone: boolean;
  /** The batch this read was sent in, or `undefined` while it waits to be sent. */
  batch: SentBatch | undefined;
  /** Resolves the call with `diff`. Does nothing once the call has settled. */
  readonly answer: (diff: ReadFileDiff) => void;
  /** Rejects the call with `error`. Does nothing once the call has settled. */
  readonly fail: (error: Error) => void;
  readonly isSettled: () => boolean;
}

/** One request on its way: its own signal, aborted when every call in it has aborted. */
interface SentBatch {
  readonly controller: AbortController;
  /** How many of its calls have neither been answered nor aborted. */
  live: number;
}

/** What one path came to: its File Diff, or why it could not be read. */
type ReadOutcome = { readonly file: FileDiff } | { readonly error: Error };

/**
 * The calls of one kind for one target: the ones waiting, and how many
 * requests are out for them. The lane stays while one is out, because that
 * request may return paths to the queue. A lane holds one kind, so a request
 * never mixes drawn calls and read-ahead calls.
 */
interface Lane {
  readonly target: FileDiffTarget;
  readonly kind: FileDiffReadKind;
  queue: PendingRead[];
  active: number;
  /** The pending `setTimeout(0)` that gathers the calls of one task, or `undefined`. */
  timer: ReturnType<typeof setTimeout> | undefined;
}

const buildLaneKey = (target: FileDiffTarget, kind: FileDiffReadKind): string =>
  JSON.stringify([
    target.workspaceId,
    target.checkoutId,
    target.scope === undefined ? "default" : keyDiffScope(target.scope),
    kind,
  ]);

/**
 * Returns the function that reads File Diffs for `client`, many to a request.
 *
 * A file the user jumped to (kind `asked`) goes at once, alone, as one
 * `workspace.readFileDiff`, ahead of every other kind: the files drawn around
 * it must neither delay it nor share its answer, or its first frame waits for
 * the others to be drawn too. The first drawn call of a task goes the same
 * way, for the same reason: the diffs the user waits for at the opening of a
 * list are not held back by the patches of the rest.
 *
 * The other calls for one target (workspace, checkout and scope) and one kind
 * (drawn or read-ahead) that arrive in the same task go out as one
 * `workspace.readFileDiffs` request, in the order they were made, at most
 * `MAX_FILE_DIFFS_PER_READ` paths to a request. A request never holds drawn
 * and read-ahead calls together, so a file the user waits for is never read
 * with the files read before they are wanted. Calls of a later task start
 * over, each in a request of its own, as soon as fewer than
 * `MAX_FILE_DIFF_READS` requests are out across all targets; a target may
 * have several out, so a call never waits for an earlier request to end. When
 * several requests may go, `asked` ones go first, then drawn ones. Paths the
 * runner left unanswered (it answers a prefix) go first in the next request.
 *
 * Calls never join: a request names each path once, so a call for a path
 * that is already waiting or out goes in a later request. A read made after
 * a Refresh therefore never receives the answer of a request sent before it.
 * Each diff's `requestedAt` is the time its request was sent.
 *
 * A call whose `signal` aborts before its request is sent leaves the queue,
 * and no request is sent when none is left. One that aborts after rejects at
 * once; the request is aborted only when all of its calls have aborted. A path
 * the runner could not read rejects its own call only. A request of several
 * paths that fails as a whole with `invalid_state` (a file changed while it
 * was read, the runner's deadline) is sent again as one request per path,
 * so one file does not fail the others.
 *
 * A controller that does not know `workspace.readFileDiffs` (an older one)
 * answers `not_found` to it. The batcher then reads that request's first
 * path with `workspace.readFileDiff`: when that succeeds, the controller is
 * older, and every read from then on, for as long as this function lives, is
 * one `workspace.readFileDiff` request to a path, under the same limit of
 * `MAX_FILE_DIFF_READS` requests out. When it fails, its failure is the
 * answer of the request's calls, as the `not_found` was about something else.
 */
export const createFileDiffBatcher = (client: FileDiffClient): ReadFileDiffBatched => {
  const lanes = new Map<string, Lane>();
  let readsOneByOne = false;
  /** How many requests are out, for all targets together. */
  let running = 0;

  /** Reads the File Diff of `path` with `workspace.readFileDiff`. */
  const readSingle = (target: FileDiffTarget, path: string, signal: AbortSignal) =>
    client.workspace.readFileDiff(
      {
        params: { id: target.workspaceId },
        query: { ...buildChangesQuery(target.checkoutId, target.scope), path },
      },
      { signal },
    );

  /** Whether `lane` is read one path to a request: the controller is older, or the user asked for the file. */
  const readsSingly = (lane: Lane): boolean => readsOneByOne || lane.kind === "asked";

  /** Reads `paths` and returns what each came to, for a prefix of them. */
  const readPaths = async (
    lane: Lane,
    paths: readonly string[],
    signal: AbortSignal,
  ): Promise<readonly ReadOutcome[]> => {
    const { target } = lane;
    if (readsSingly(lane)) {
      return [
        await readSingle(target, paths[0]!, signal).then(
          (file): ReadOutcome => ({ file }),
          (error: Error): ReadOutcome => ({ error }),
        ),
      ];
    }
    const { results } = await client.workspace.readFileDiffs(
      {
        params: { id: target.workspaceId },
        payload: { ...buildChangesQuery(target.checkoutId, target.scope), paths },
      },
      { signal },
    );
    return results.map((result): ReadOutcome =>
      result._tag === "read" ? { file: result.file } : { error: new Error(result.message) },
    );
  };

  /**
   * Settles the calls of a request the controller answered `not_found`: that
   * may be an older controller, or a missing workspace or checkout. The first
   * path read alone tells which.
   */
  const settleNotFound = async (
    lane: Lane,
    reads: readonly PendingRead[],
    batch: SentBatch,
  ): Promise<void> => {
    const first = reads[0]!;
    const requestedAt = Date.now();
    let file: FileDiff;
    try {
      file = await readSingle(lane.target, first.path, batch.controller.signal);
    } catch (error) {
      for (const read of reads) read.fail(error as Error);
      return;
    }
    readsOneByOne = true;
    first.answer({ ...file, requestedAt });
    returnToQueue(lane, reads.slice(1));
  };

  /** Sends one request for `reads` and settles them with its answer. Never rejects. */
  const sendBatch = async (lane: Lane, reads: readonly PendingRead[]): Promise<void> => {
    const batch: SentBatch = { controller: new AbortController(), live: reads.length };
    for (const read of reads) read.batch = batch;
    const askedAsBatch = !readsSingly(lane);
    const requestedAt = Date.now();
    let outcomes: readonly ReadOutcome[];
    try {
      outcomes = await readPaths(
        lane,
        reads.map((read) => read.path),
        batch.controller.signal,
      );
    } catch (error) {
      if (askedAsBatch && isNotFound(error)) {
        await settleNotFound(lane, reads, batch);
      } else if (isInvalidState(error) && reads.length > 1) {
        for (const read of reads) read.alone = true;
        returnToQueue(lane, reads);
      } else {
        for (const read of reads) read.fail(error as Error);
      }
      return;
    }
    reads.forEach((read, index) => {
      const outcome = outcomes[index];
      if (outcome === undefined) return;
      if ("file" in outcome) read.answer({ ...outcome.file, requestedAt });
      else read.fail(outcome.error);
    });
    returnToQueue(lane, reads.slice(outcomes.length));
  };

  /** Puts the reads that are still waiting for an answer back at the front of the queue, in order. */
  const returnToQueue = (lane: Lane, reads: readonly PendingRead[]): void => {
    const waiting = reads.filter((read) => !read.isSettled());
    for (const read of waiting) read.batch = undefined;
    lane.queue.unshift(...waiting);
  };

  /**
   * Takes the next request's reads off the front of `lane`'s queue, each path
   * once: one read when the first is to go alone or the controller is older,
   * else the reads that are not.
   */
  const takeReads = (lane: Lane): PendingRead[] => {
    const alone = readsSingly(lane) || lane.queue[0]!.alone;
    const limit = alone ? 1 : MAX_FILE_DIFFS_PER_READ;
    const paths = new Set<string>();
    const reads: PendingRead[] = [];
    for (const read of lane.queue) {
      if (reads.length === limit) break;
      if (paths.has(read.path) || (!alone && read.alone)) continue;
      paths.add(read.path);
      reads.push(read);
    }
    lane.queue = lane.queue.filter((read) => !reads.includes(read));
    return reads;
  };

  /**
   * Sends every request that may go now: each lane whose calls are gathered
   * sends one while fewer than `MAX_FILE_DIFF_READS` requests are out in all.
   * The lanes of drawn calls send until none is ready, and only then the lanes
   * of read-ahead calls, and not while a lane of drawn calls is still
   * gathering its task's calls. Lanes of a kind take turns, so one target's
   * long queue does not keep the others waiting.
   */
  const sendReady = (): void => {
    for (const kind of ["asked", "drawn", "readAhead"] as const) {
      if (
        kind === "readAhead" &&
        [...lanes.values()].some((lane) => lane.kind === "drawn" && lane.timer !== undefined)
      )
        break;
      let sent = true;
      while (sent && running < MAX_FILE_DIFF_READS) {
        sent = false;
        for (const [key, lane] of [...lanes]) {
          if (running >= MAX_FILE_DIFF_READS) break;
          if (lane.kind !== kind || lane.timer !== undefined || lane.queue.length === 0) continue;
          lanes.delete(key);
          lanes.set(key, lane);
          lane.active += 1;
          running += 1;
          sent = true;
          void sendBatch(lane, takeReads(lane)).finally(() => {
            lane.active -= 1;
            running -= 1;
            sendReady();
          });
        }
      }
    }
    for (const [key, lane] of lanes) {
      if (lane.queue.length === 0 && lane.active === 0 && lane.timer === undefined) {
        lanes.delete(key);
      }
    }
  };

  /** Returns the lane of `target` and `kind`, made when there is none. */
  const takeLane = (target: FileDiffTarget, kind: FileDiffReadKind): Lane => {
    const key = buildLaneKey(target, kind);
    let lane = lanes.get(key);
    if (lane === undefined) {
      lane = { target, kind, queue: [], active: 0, timer: undefined };
      lanes.set(key, lane);
    }
    return lane;
  };

  /** Opens the window in which the calls of one task are gathered into `lane`'s request. */
  const openWindow = (lane: Lane): void => {
    lane.timer = setTimeout(() => {
      lane.timer = undefined;
      sendReady();
    }, 0);
  };

  return (target, path, signal, kind = "drawn") =>
    new Promise<ReadFileDiff>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason as Error);
        return;
      }
      // The first drawn call of a task goes alone and at once, as a file the user
      // asked for does: its diff is not delayed by the others' patches. The
      // rest of the task's drawn calls gather behind it.
      let readKind = kind;
      if (kind === "drawn") {
        const drawn = takeLane(target, "drawn");
        if (drawn.timer === undefined) {
          openWindow(drawn);
          readKind = "asked";
        }
      }
      const ownLane = takeLane(target, readKind);
      let settled = false;
      const finish = (settle: () => void): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", leave);
        if (read.batch !== undefined) read.batch.live -= 1;
        settle();
      };
      const read: PendingRead = {
        path,
        alone: false,
        batch: undefined,
        isSettled: () => settled,
        answer: (diff) => {
          finish(() => {
            resolve(diff);
          });
        },
        fail: (error) => {
          finish(() => {
            reject(error);
          });
        },
      };
      /** Rejects the call, and takes its path out of the queue or out of its request's count. */
      const leave = (): void => {
        const batch = read.batch;
        read.fail(signal.reason as Error);
        if (batch === undefined) ownLane.queue.splice(ownLane.queue.indexOf(read), 1);
        else if (batch.live === 0) batch.controller.abort(signal.reason);
      };
      signal.addEventListener("abort", leave, { once: true });
      ownLane.queue.push(read);
      // A file read alone goes at once, without waiting for the calls of its
      // task: the files drawn around it must not delay it.
      if (readKind === "asked") {
        sendReady();
        return;
      }
      // The calls of one task are gathered before their request goes. Calls
      // of a later task start a window of their own, whatever is out.
      if (ownLane.timer === undefined) openWindow(ownLane);
    });
};

/** A File Diff as the surface holds it: what the runner answered, and when it was asked. */
export type ReadFileDiff = FileDiff & {
  /** When the read was sent, in milliseconds since the epoch. */
  readonly requestedAt: number;
};

/**
 * Checks whether `diff` may be older than the list that lists its file as
 * `file`, read at `listReadAt` (milliseconds since the epoch): it was asked
 * for before that list arrived, and its revision differs from the list's,
 * or the file has no revision, which cannot tell whether it changed. A diff
 * asked for later is newer than the list, so it is kept whatever its
 * revision, and checking it cannot read the same file again and again.
 */
export const isFileDiffBehind = (
  diff: ReadFileDiff,
  file: Pick<FileDiff, "revision">,
  listReadAt: number,
): boolean => {
  if (diff.requestedAt >= listReadAt) return false;
  const revision = file.revision ?? null;
  return revision === null || (diff.revision ?? null) !== revision;
};

const batchers = new WeakMap<object, ReadFileDiffBatched>();

/**
 * Returns the one batcher of `client`, made on the first call. A client is one
 * controller, so what the batcher learns about that controller (that it is
 * older and has no `workspace.readFileDiffs`) is never applied to another.
 */
export const getFileDiffBatcher = (client: FileDiffClient): ReadFileDiffBatched => {
  let batcher = batchers.get(client);
  if (batcher === undefined) {
    batcher = createFileDiffBatcher(client);
    batchers.set(client, batcher);
  }
  return batcher;
};

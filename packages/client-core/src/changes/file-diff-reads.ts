/**
 * How a client reads the File Diffs of a checkout's Changed Files: many to a
 * request, and again when the list says a file changed since its diff was
 * asked for (spec 17 §Change views; spec 14 builds the same). The desktop app
 * and the web app read through the same batcher and the same check.
 */
import {
  MAX_FILE_DIFFS_PER_READ,
  ROUTE_NOT_FOUND_MESSAGE,
  type DiffScope,
  type FileDiff,
} from "@hercule/contract";
import type { Operations } from "../client";
import { isNotFound, type ApiError } from "../errors";
import { buildChangesQuery, keyDiffScope } from "./scope";

/** The most requests out at once for File Diffs, so a long list or several tabs do not flood the runner. */
export const MAX_FILE_DIFF_READS = 4;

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

/** Reads the File Diff of `path` in `target`, and rejects with `signal`'s reason when it aborts. */
export type ReadFileDiffBatched = (
  target: FileDiffTarget,
  path: string,
  signal: AbortSignal,
) => Promise<ReadFileDiff>;

/** One call to the batcher, waiting for its batch or for its batch's answer. */
interface PendingRead {
  readonly path: string;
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

/** The calls for one target: the ones waiting, and how many requests are out for it. */
interface Lane {
  readonly target: FileDiffTarget;
  queue: PendingRead[];
  active: number;
  /** The pending `setTimeout(0)` that gathers the calls of one task, or `undefined`. */
  timer: ReturnType<typeof setTimeout> | undefined;
}

/**
 * Checks whether `error` is what a controller without `workspace.readFileDiffs`
 * answers: the router's `not_found` for a route nobody owns. A `not_found`
 * about the workspace or the checkout carries another message, and is not it.
 */
const isRouteMissing = (error: unknown): boolean =>
  isNotFound(error) && (error as ApiError).message === ROUTE_NOT_FOUND_MESSAGE;

const buildLaneKey = (target: FileDiffTarget): string =>
  JSON.stringify([
    target.workspaceId,
    target.checkoutId,
    target.scope === undefined ? "default" : keyDiffScope(target.scope),
  ]);

/**
 * Returns the function that reads File Diffs for `client`, many to a request.
 *
 * Calls for one target (workspace, checkout and scope) that arrive in the
 * same task go out as one `workspace.readFileDiffs` request, in the order
 * they were made, at most `MAX_FILE_DIFFS_PER_READ` paths to a request. A
 * target has at most one request out: calls that arrive meanwhile wait, and
 * the next request takes all of them. Paths the runner left unanswered (it
 * answers a prefix) go first in the next request. Across all targets, at
 * most `MAX_FILE_DIFF_READS` requests are out at once.
 *
 * Calls never join: a request names each path once, so a call for a path
 * that is already waiting or out goes in a later request. A read made after
 * a Refresh therefore never receives the answer of a request sent before it.
 * Each diff's `requestedAt` is the time its request was sent.
 *
 * A call whose `signal` aborts before its request is sent leaves the queue,
 * and no request is sent when none is left. One that aborts after rejects at
 * once; the request is aborted only when all of its calls have aborted. A path
 * the runner could not read rejects its own call only.
 *
 * A controller that does not know `workspace.readFileDiffs` (an older one)
 * is read with `workspace.readFileDiff` instead, one request to a path, under
 * the same limit of `MAX_FILE_DIFF_READS` requests out, for as long as this
 * function lives.
 */
export const createFileDiffBatcher = (client: FileDiffClient): ReadFileDiffBatched => {
  const lanes = new Map<string, Lane>();
  let readsOneByOne = false;
  /** How many requests are out, for all targets together. */
  let running = 0;

  /** Reads `paths` and returns what each came to, for a prefix of them. */
  const readPaths = async (
    target: FileDiffTarget,
    paths: readonly string[],
    signal: AbortSignal,
  ): Promise<readonly ReadOutcome[]> => {
    const params = { id: target.workspaceId };
    const filters = buildChangesQuery(target.checkoutId, target.scope);
    if (readsOneByOne) {
      return Promise.all(
        paths.map((path) =>
          client.workspace.readFileDiff({ params, query: { ...filters, path } }, { signal }).then(
            (file): ReadOutcome => ({ file }),
            (error: Error): ReadOutcome => ({ error }),
          ),
        ),
      );
    }
    const { results } = await client.workspace.readFileDiffs(
      { params, payload: { ...filters, paths } },
      { signal },
    );
    return results.map((result): ReadOutcome =>
      result._tag === "read" ? { file: result.file } : { error: new Error(result.message) },
    );
  };

  /** Sends one request for `reads` and settles them with its answer. Never rejects. */
  const sendBatch = async (lane: Lane, reads: readonly PendingRead[]): Promise<void> => {
    const batch: SentBatch = { controller: new AbortController(), live: reads.length };
    for (const read of reads) read.batch = batch;
    const askedAsBatch = !readsOneByOne;
    const requestedAt = Date.now();
    let outcomes: readonly ReadOutcome[];
    try {
      outcomes = await readPaths(
        lane.target,
        reads.map((read) => read.path),
        batch.controller.signal,
      );
    } catch (error) {
      if (askedAsBatch && isRouteMissing(error)) {
        readsOneByOne = true;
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

  /** Takes the next request's reads off the front of `lane`'s queue, each path once. */
  const takeReads = (lane: Lane): PendingRead[] => {
    const limit = readsOneByOne ? 1 : MAX_FILE_DIFFS_PER_READ;
    const paths = new Set<string>();
    const reads: PendingRead[] = [];
    for (const read of lane.queue) {
      if (reads.length === limit) break;
      if (paths.has(read.path)) continue;
      paths.add(read.path);
      reads.push(read);
    }
    lane.queue = lane.queue.filter((read) => !reads.includes(read));
    return reads;
  };

  /**
   * Sends every request that may go now: a lane whose calls are gathered
   * sends one when it has none out (or any, when reading one by one) and
   * fewer than `MAX_FILE_DIFF_READS` are out in all. Lanes take turns, so
   * one target's long queue does not keep the others waiting.
   */
  const sendReady = (): void => {
    let sent = true;
    while (sent && running < MAX_FILE_DIFF_READS) {
      sent = false;
      for (const [key, lane] of [...lanes]) {
        if (running >= MAX_FILE_DIFF_READS) break;
        if (lane.timer !== undefined || lane.queue.length === 0) continue;
        if (lane.active > 0 && !readsOneByOne) continue;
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
    for (const [key, lane] of lanes) {
      if (lane.queue.length === 0 && lane.active === 0 && lane.timer === undefined) {
        lanes.delete(key);
      }
    }
  };

  return (target, path, signal) =>
    new Promise<ReadFileDiff>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason as Error);
        return;
      }
      const key = buildLaneKey(target);
      let lane = lanes.get(key);
      if (lane === undefined) {
        lane = { target, queue: [], active: 0, timer: undefined };
        lanes.set(key, lane);
      }
      const ownLane = lane;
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
      // A lane with a request out sends this call in its turn, unless reads go
      // one by one. Otherwise the calls of one task are gathered before the
      // first request goes.
      if ((ownLane.active > 0 && !readsOneByOne) || ownLane.timer !== undefined) return;
      ownLane.timer = setTimeout(() => {
        ownLane.timer = undefined;
        sendReady();
      }, 0);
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

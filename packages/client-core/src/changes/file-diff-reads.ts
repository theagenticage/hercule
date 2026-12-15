/**
 * How a client reads the File Diffs of a checkout's Changed Files: many to a
 * request, and again when the list says a file changed since its diff was
 * asked for (spec 17 §Change views; spec 14 builds the same). The desktop app
 * and the web app read through the same batcher and the same check.
 */
import { MAX_FILE_DIFFS_PER_READ, type DiffScope, type FileDiff } from "@hercule/contract";
import type { Operations } from "../client";
import { hasInvalidStateReason, isNotFound } from "../errors";
import { buildChangesQuery, keyDiffScope } from "./scope";

/** The most requests out at once for File Diffs, so a long list or several tabs do not flood the runner. */
const MAX_FILE_DIFF_REQUESTS_OUT = 4;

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
 * Why a File Diff is read: `focused` for a file the user jumped to, `drawn`
 * for a file the surface draws, `readAhead` for one read before it is wanted
 * (`pickObservedPaths`).
 */
export type FileDiffReadKind = "focused" | "drawn" | "readAhead";

/** What the surface reads File Diffs through: one batcher for a controller. */
export interface FileDiffBatcher {
  /**
   * Reads the File Diff of `path` in `target`, and rejects with `signal`'s
   * reason when it aborts.
   */
  readonly read: (
    target: FileDiffTarget,
    path: string,
    signal: AbortSignal,
    kind: FileDiffReadKind,
  ) => Promise<ReadFileDiff>;
  /**
   * Makes the reads of `path` in `target` that are waiting to be sent focused
   * ones: the user jumped to the file, which another read had already asked
   * for. A read already sent is not sent again; its answer is the file's, and
   * when its request comes back without one, it is read again as a focused one.
   */
  readonly focus: (target: FileDiffTarget, path: string) => void;
}

/**
 * The kinds of lane. `lead` is the first drawn call of a task, read alone as
 * a focused file is, but after the focused ones: a jump goes before it.
 */
type LaneKind = FileDiffReadKind | "lead";

/** One call to the batcher, waiting for its request or for its request's answer. */
interface PendingRead {
  readonly path: string;
  /** The lane whose queue holds this read while it waits to be sent. */
  lane: Lane;
  /** Whether the user jumped to the file while this read was out: what comes back of it is focused. */
  focused: boolean;
  /** Whether this path goes in a request of its own, because a request of several paths failed as a whole. */
  alone: boolean;
  /** The request this read was sent in, or `undefined` while it waits to be sent. */
  request: SentRequest | undefined;
  /** Resolves the call with `diff`. Does nothing once the call has settled. */
  readonly answer: (diff: ReadFileDiff) => void;
  /** Rejects the call with `error`. Does nothing once the call has settled. */
  readonly fail: (error: Error) => void;
  readonly isSettled: () => boolean;
}

/** One request on its way: its own signal, aborted when every call in it has settled. */
interface SentRequest {
  readonly controller: AbortController;
  readonly reads: readonly PendingRead[];
}

/** What one path came to: its File Diff, or why it could not be read. */
type ReadOutcome = { readonly file: FileDiff } | { readonly error: Error };

/**
 * What a request came to: when it was sent, and what each of its paths came
 * to. A path without an outcome was not read, and is asked for again.
 */
interface Answer {
  readonly requestedAt: number;
  readonly outcomes: readonly (ReadOutcome | undefined)[];
}

/** The next request of a lane: the reads it carries, and whether it is `workspace.readFileDiff`. */
interface Plan {
  readonly reads: PendingRead[];
  readonly single: boolean;
}

/**
 * The calls of one kind for one target: the ones waiting, and how many
 * requests are out for them. The lane stays while one is out, because that
 * request may return paths to the queue. A lane holds one kind, so a request
 * never mixes drawn calls and read-ahead calls.
 */
interface Lane {
  readonly target: FileDiffTarget;
  readonly kind: LaneKind;
  queue: PendingRead[];
  /** The requests of this lane that are out. */
  readonly out: Set<SentRequest>;
  /** Whether the calls of one task are still being gathered: the lane sends nothing until they are. */
  gathering: boolean;
}

const buildTargetKey = (target: FileDiffTarget): string =>
  JSON.stringify([
    target.workspaceId,
    target.checkoutId,
    target.scope === undefined ? "default" : keyDiffScope(target.scope),
  ]);

const buildLaneKey = (target: FileDiffTarget, kind: LaneKind): string =>
  `${buildTargetKey(target)}${kind}`;

/** The kinds of lane in the order their requests go. */
const KINDS_BY_PRIORITY = ["focused", "lead", "drawn", "readAhead"] as const;

/**
 * Returns the batcher that reads File Diffs for `client`, many to a request.
 *
 * A file the user jumped to (kind `focused`) goes at once, alone, as one
 * `workspace.readFileDiff`, ahead of every other kind: the files drawn around
 * it must neither delay it nor share its answer, or its first frame waits for
 * the others to be drawn too. A read of the file that was already waiting
 * (read ahead, say) becomes a focused one through `focus`; one already sent is
 * not sent again, and its answer is the file's, but when its request comes back
 * without an answer for it (the runner answers a prefix), it is read again as a
 * focused one.
 *
 * The first drawn call of a task, its lead, is read alone the same way, for
 * the same reason: the diffs the user waits for at the opening of a list are
 * not held back by the patches of the rest. It goes after the focused calls,
 * and only once the task's other calls of the same React commit have
 * registered (a microtask), so a jump is never behind a lead.
 *
 * The other calls for one target (workspace, checkout and scope) and one kind
 * (drawn or read-ahead) that arrive in the same task go out as one
 * `workspace.readFileDiffs` request, in the order they were made, at most
 * `MAX_FILE_DIFFS_PER_READ` paths to a request. A request never holds drawn
 * and read-ahead calls together, so a file the user waits for is never read
 * with the files read before they are wanted. Calls of a later task start
 * over, each in a request of its own, as soon as fewer than
 * `MAX_FILE_DIFF_REQUESTS_OUT` requests are out across all targets; a target
 * may have several out, so a call never waits for an earlier request to end.
 * When several requests may go, focused ones go first, then leads, then drawn
 * ones. Paths the runner left unanswered (it answers a prefix) go first in the
 * next request.
 *
 * Calls never join: a request names each path once, so a call for a path
 * that is already waiting or out goes in a later request. A read made after
 * a Refresh therefore never receives the answer of a request sent before it.
 * Each diff's `requestedAt` is the time its request was sent.
 *
 * A call whose `signal` aborts before its request is sent leaves the queue,
 * and no request is sent when none is left. One that aborts after rejects at
 * once; the request is aborted only when all of its calls have settled. A
 * path the runner could not read rejects its own call only. A request of
 * several paths that the runner failed as a whole (`invalid_state` with the
 * reason `diff-read-failed`: a file changed while it was read, or the read ran
 * out of its time) is sent again as one request per path, so one file does not
 * fail the others. Any other failure, such as no answer from an offline
 * runner, fails the calls at once: sending each path again would only wait
 * longer.
 *
 * A controller that does not know `workspace.readFileDiffs` (an older one)
 * answers `not_found` to it. The batcher then reads the path of the first call
 * of the request that is still waiting, with `workspace.readFileDiff`: when
 * that succeeds, the controller is older, and every read from then on, for as long as this function lives, is
 * one `workspace.readFileDiff` request to a path, under the same limit of
 * `MAX_FILE_DIFF_REQUESTS_OUT` requests out. When it fails, its failure is the
 * answer of the request's calls, as the `not_found` was about something else.
 */
const createFileDiffBatcher = (client: FileDiffClient): FileDiffBatcher => {
  const lanes = new Map<string, Lane>();
  let controllerLacksBatchRead = false;
  /** How many requests are out, for all targets together. */
  let running = 0;

  /** Reads the File Diff of `path` with `workspace.readFileDiff`. */
  const readOne = async (
    target: FileDiffTarget,
    path: string,
    signal: AbortSignal,
  ): Promise<Answer> => {
    const requestedAt = Date.now();
    const file = await client.workspace.readFileDiff(
      {
        params: { id: target.workspaceId },
        query: { ...buildChangesQuery(target.checkoutId, target.scope), path },
      },
      { signal },
    );
    return { requestedAt, outcomes: [{ file }] };
  };

  /** Reads `paths` with `workspace.readFileDiffs`. */
  const readMany = async (
    target: FileDiffTarget,
    paths: readonly string[],
    signal: AbortSignal,
  ): Promise<Answer> => {
    const requestedAt = Date.now();
    const { results } = await client.workspace.readFileDiffs(
      {
        params: { id: target.workspaceId },
        payload: { ...buildChangesQuery(target.checkoutId, target.scope), paths },
      },
      { signal },
    );
    const outcomes = results.map((result): ReadOutcome =>
      result._tag === "read" ? { file: result.file } : { error: new Error(result.message) },
    );
    return { requestedAt, outcomes };
  };

  /**
   * Sends the request of `plan`. A controller that answers `not_found` may be
   * an older one, or a workspace or checkout may be missing: the first path
   * read alone tells which.
   */
  const send = async (target: FileDiffTarget, plan: Plan, signal: AbortSignal): Promise<Answer> => {
    const { reads } = plan;
    if (plan.single) return readOne(target, reads[0]!.path, signal);
    try {
      return await readMany(
        target,
        reads.map((read) => read.path),
        signal,
      );
    } catch (error) {
      // A call that left meanwhile is not the one to ask for: its path may be gone.
      const probe = reads.find((read) => !read.isSettled());
      if (!isNotFound(error) || probe === undefined) throw error;
      const { requestedAt, outcomes } = await readOne(target, probe.path, signal);
      controllerLacksBatchRead = true;
      return {
        requestedAt,
        outcomes: reads.map((read) => (read === probe ? outcomes[0] : undefined)),
      };
    }
  };

  /**
   * Puts the reads that are still waiting for an answer back at the front of
   * the queue, in order, except those the user jumped to meanwhile, which go to
   * the focused lane.
   */
  const returnToQueue = (lane: Lane, reads: readonly PendingRead[]): void => {
    const waiting = reads.filter((read) => !read.isSettled());
    for (const read of waiting) read.request = undefined;
    const jumped = waiting.filter((read) => read.focused);
    if (jumped.length > 0) {
      const focused = takeLane(lane.target, "focused");
      for (const read of jumped) read.lane = focused;
      focused.queue.push(...jumped);
    }
    lane.queue.unshift(...waiting.filter((read) => !read.focused));
  };

  /** Sends the request of `plan` and settles its reads with the answer. Never rejects. */
  const sendRequest = async (lane: Lane, plan: Plan): Promise<void> => {
    const { reads } = plan;
    const request: SentRequest = { controller: new AbortController(), reads };
    for (const read of reads) read.request = request;
    lane.out.add(request);
    try {
      const { requestedAt, outcomes } = await send(lane.target, plan, request.controller.signal);
      reads.forEach((read, index) => {
        const outcome = outcomes[index];
        if (outcome === undefined) return;
        if ("file" in outcome) read.answer({ ...outcome.file, requestedAt });
        else read.fail(outcome.error);
      });
      returnToQueue(lane, reads);
    } catch (error) {
      if (hasInvalidStateReason(error, "diff-read-failed") && reads.length > 1) {
        for (const read of reads) read.alone = true;
        returnToQueue(lane, reads);
      } else {
        for (const read of reads) read.fail(error as Error);
      }
    } finally {
      lane.out.delete(request);
    }
  };

  /**
   * Takes the next request off the front of `lane`'s queue. A focused file, a
   * lead, and every file once the controller is older, is one
   * `workspace.readFileDiff`; a path that failed with others is one
   * `workspace.readFileDiffs` of its own; the rest is one `readFileDiffs` of
   * the paths that are not, each path once.
   */
  const takePlan = (lane: Lane): Plan => {
    const head = lane.queue[0]!;
    const single = controllerLacksBatchRead || lane.kind === "focused" || lane.kind === "lead";
    if (single || head.alone) {
      lane.queue.shift();
      return { reads: [head], single };
    }
    const paths = new Set<string>();
    const reads: PendingRead[] = [];
    for (const read of lane.queue) {
      if (reads.length === MAX_FILE_DIFFS_PER_READ) break;
      if (read.alone || paths.has(read.path)) continue;
      paths.add(read.path);
      reads.push(read);
    }
    lane.queue = lane.queue.filter((read) => !reads.includes(read));
    return { reads, single };
  };

  /**
   * Returns the lane whose request goes next: of the first kind that has a
   * lane with calls gathered, the one that has waited longest. Read-ahead
   * waits while a lane of drawn calls is still gathering its task's calls.
   */
  const findReadyLane = (): Lane | undefined => {
    const all = [...lanes.values()];
    for (const kind of KINDS_BY_PRIORITY) {
      if (kind === "readAhead" && all.some((lane) => lane.kind === "drawn" && lane.gathering)) {
        return undefined;
      }
      const ready = all.find(
        (lane) => lane.kind === kind && !lane.gathering && lane.queue.length > 0,
      );
      if (ready !== undefined) return ready;
    }
    return undefined;
  };

  /**
   * Sends every request that may go now, while fewer than
   * `MAX_FILE_DIFF_REQUESTS_OUT` are out in all. A lane that sends goes to the
   * back of the order, so one target's long queue does not keep the others
   * waiting.
   */
  const sendReady = (): void => {
    while (running < MAX_FILE_DIFF_REQUESTS_OUT) {
      const lane = findReadyLane();
      if (lane === undefined) break;
      const key = buildLaneKey(lane.target, lane.kind);
      lanes.delete(key);
      lanes.set(key, lane);
      running += 1;
      void sendRequest(lane, takePlan(lane)).finally(() => {
        running -= 1;
        sendReady();
      });
    }
    for (const [key, lane] of lanes) {
      if (lane.queue.length === 0 && lane.out.size === 0 && !lane.gathering) {
        lanes.delete(key);
      }
    }
  };

  /** Returns the lane of `target` and `kind`, made when there is none. */
  const takeLane = (target: FileDiffTarget, kind: LaneKind): Lane => {
    const key = buildLaneKey(target, kind);
    let lane = lanes.get(key);
    if (lane === undefined) {
      lane = { target, kind, queue: [], out: new Set(), gathering: false };
      lanes.set(key, lane);
    }
    return lane;
  };

  /**
   * Opens the window in which the calls of one task are gathered into
   * `lane`'s request: until the next task for a lane of drawn or read-ahead
   * calls, and until the end of the running one for a lead, so that every
   * call of one React commit, a jump included, is registered before a lead
   * takes a place.
   */
  const openWindow = (lane: Lane): void => {
    lane.gathering = true;
    const close = (): void => {
      lane.gathering = false;
      sendReady();
    };
    if (lane.kind === "lead") queueMicrotask(close);
    else setTimeout(close, 0);
  };

  /**
   * Moves the reads of `path` that wait in a lane of `target` to its focused
   * lane, and sends. A read of it that is out is marked: if its request comes
   * back without an answer for it, it goes to the focused lane too.
   */
  const focus = (target: FileDiffTarget, path: string): void => {
    const targetKey = buildTargetKey(target);
    const focused = takeLane(target, "focused");
    for (const lane of lanes.values()) {
      if (lane === focused || buildTargetKey(lane.target) !== targetKey) continue;
      for (const request of lane.out) {
        for (const read of request.reads) {
          if (read.path === path) read.focused = true;
        }
      }
      const moving = lane.queue.filter((read) => read.path === path);
      if (moving.length === 0) continue;
      lane.queue = lane.queue.filter((read) => read.path !== path);
      for (const read of moving) read.lane = focused;
      focused.queue.push(...moving);
    }
    sendReady();
  };

  const read: FileDiffBatcher["read"] = (target, path, signal, kind) =>
    new Promise<ReadFileDiff>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason as Error);
        return;
      }
      // The first drawn call of a task goes alone, as a focused file does: its
      // diff is not delayed by the others' patches. The rest of the task's
      // drawn calls gather behind it.
      let laneKind: LaneKind = kind;
      if (kind === "drawn") {
        const drawn = takeLane(target, "drawn");
        if (!drawn.gathering) {
          openWindow(drawn);
          laneKind = "lead";
        }
      }
      const lane = takeLane(target, laneKind);
      let settled = false;
      const finish = (settle: () => void): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", leave);
        settle();
      };
      const pending: PendingRead = {
        path,
        lane,
        focused: false,
        alone: false,
        request: undefined,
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
      /** Rejects the call, and takes its path out of the queue, or aborts its request when no call in it is left. */
      const leave = (): void => {
        const { request } = pending;
        pending.fail(signal.reason as Error);
        if (request === undefined)
          pending.lane.queue.splice(pending.lane.queue.indexOf(pending), 1);
        else if (request.reads.every((each) => each.isSettled()))
          request.controller.abort(signal.reason);
      };
      signal.addEventListener("abort", leave, { once: true });
      lane.queue.push(pending);
      if (laneKind === "focused") {
        // A file the user jumped to goes at once, without waiting for the calls of its task.
        sendReady();
      } else if (laneKind === "lead") {
        openWindow(lane);
      } else if (!lane.gathering) {
        // The calls of one task are gathered before their request goes. Calls
        // of a later task start a window of their own, whatever is out.
        openWindow(lane);
      }
    });

  return { read, focus };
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

/**
 * Checks whether a drawn file's diff should be read again under the list
 * that lists the file as `file`, read at `listReadAt` (milliseconds since
 * the epoch). `diff` is the diff held, if any, and `failedAt` is when the
 * last read of it failed, or `undefined` when the last read did not fail.
 *
 * It returns true when the last read failed before that list arrived, or
 * when the diff held is older than the list (`isFileDiffBehind`) and no read
 * of it has failed since the list arrived. So a file is read again at most
 * once per list: a read that fails under a list is tried again only by the
 * next one, such as the list Refresh reads, however often the file is drawn
 * again meanwhile. A file never read returns false: drawing it reads it.
 */
export const shouldReadFileDiffAgain = (
  diff: ReadFileDiff | undefined,
  failedAt: number | undefined,
  file: Pick<FileDiff, "revision">,
  listReadAt: number,
): boolean => {
  if (failedAt !== undefined && failedAt >= listReadAt) return false;
  return diff === undefined ? failedAt !== undefined : isFileDiffBehind(diff, file, listReadAt);
};

const batchers = new WeakMap<object, FileDiffBatcher>();

/**
 * Returns the one batcher of `client`, made on the first call. A client is one
 * controller, so what the batcher learns about that controller (that it is
 * older and has no `workspace.readFileDiffs`) is never applied to another.
 */
export const getFileDiffBatcher = (client: FileDiffClient): FileDiffBatcher => {
  let batcher = batchers.get(client);
  if (batcher === undefined) {
    batcher = createFileDiffBatcher(client);
    batchers.set(client, batcher);
  }
  return batcher;
};

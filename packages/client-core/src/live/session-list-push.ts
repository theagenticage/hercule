/**
 * Keeps a list of every live session current from `session` pushes by reading
 * only the session a push names, when that is safe, instead of every page of
 * the list.
 *
 * The desktop's Fleet screens read every session that has not exited, of
 * every kind, on every runner. A push about one session, such as a turn that
 * started or ended, used to read that whole list again: about 1 kB per open
 * session, so half a megabyte at 500 open sessions, for each turn start and
 * each turn end of any agent. A push about one session that the list already
 * holds now reads that one session, and writes it into the list, or takes it
 * out when it has exited.
 *
 * Every case this cannot be sure of reads the whole list, exactly as before:
 * a push that names no session (the controller's first push on a
 * subscription, so a cold start and every reconnect), several sessions, a
 * session created or deleted, or one the list does not hold; a list that is
 * not shown (it is only marked out of date, and nothing is read) or out of
 * date already; a failed read; and an answer that might be older than
 * something the list was given meanwhile. A push that arrives while the whole
 * list is being read reads its session once that read answers, because the
 * read may have started before the change.
 */
import type { Query, QueryClient, QueryKey } from "@tanstack/query-core";
import { partialMatchKey } from "@tanstack/query-core";
import type { Session } from "@hercule/contract";
import type { HerculeClient } from "../client";
import { invalidateWithoutCancelling } from "./invalidation";
import type { LiveInvalidatePush } from "./live";
import type { LiveQueryKey } from "./keys";
import { writeSessionActivity } from "./session-activity";

/**
 * The read of one session running for a list: which session, whether a push
 * named it again while the read ran, and how many times the list's data had
 * been written when the read started, not counting the last activity this
 * module writes since, or `WAITING` while it waits for a whole-list read to
 * answer first.
 */
interface SessionRead {
  readonly id: string;
  dataUpdateCount: number;
  namedAgain: boolean;
}

const WAITING = -1;

/** The one session read each list has running, at most. */
const runningReads = new WeakMap<Query, SessionRead>();

/**
 * Returns the session read `list` has running, unless the list's data was
 * written since it started by anything but this module's last activity: a
 * whole-list read answered, as after a reconnect or when Fleet is opened
 * again. That read started after the read of one session, so after the push
 * it was for, and holds the change. The session read is superseded and
 * forgotten, so a read that never answers cannot hold the list's one read for
 * good.
 */
const findRunningRead = (list: Query): SessionRead | undefined => {
  const running = runningReads.get(list);
  if (
    running === undefined ||
    running.dataUpdateCount === WAITING ||
    running.dataUpdateCount === list.state.dataUpdateCount
  ) {
    return running;
  }
  runningReads.delete(list);
  return undefined;
};

/** Checks whether `list` is shown and holds the session `id`. */
const showsSession = (list: Query, id: string): boolean =>
  list.isActive() &&
  Array.isArray(list.state.data) &&
  (list.state.data as readonly Session[]).some((session) => session.id === id);

/** Checks whether `list` is shown, current, not being read, and holds the session `id`. */
const canUpdateInPlace = (list: Query, id: string): boolean =>
  showsSession(list, id) && !list.state.isInvalidated && list.state.fetchStatus === "idle";

/**
 * Handles a push on the `session` topic: writes a counts-only push's last
 * activity into the cached sessions, and invalidates every query under
 * `keys`, as `invalidateWithoutCancelling` does. The list of every live
 * session at `liveListKey` is the exception when the push is a change to one
 * session that list holds and the list is shown and current: it is left out
 * of the invalidation, and that session alone is read and written into it.
 * When the whole list is being read as the push arrives, that read may have
 * run before the change, so the session is read once it answers.
 *
 * - One session read runs for the list at a time. A push naming the same
 *   session while it runs reads it once more after it; a push naming another
 *   reads the whole list. Once the list's data is written by anything but
 *   the last activity a counts-only push writes here, the running read is
 *   superseded: its answer is dropped, and the next push starts a read of its
 *   own.
 * - The answer is written only into the same list, still current and not
 *   being read, whose data nothing but that last activity wrote since the
 *   read started; the later of the two last activities is kept. When the list
 *   is out of date or being read by then, that later read holds the change
 *   and the answer is dropped. When its data was written otherwise meanwhile,
 *   as by a whole-list read, which of the two is newer is unknown, so the
 *   whole list is read. A list that left the cache, as on sign-out, is not
 *   created again.
 * - A failed read, a session not found included, reads the whole list.
 *
 * Returns at once; never fails.
 */
export const invalidateForSessionPush = (
  queryClient: QueryClient,
  client: HerculeClient,
  keys: ReadonlyArray<LiveQueryKey>,
  push: LiveInvalidatePush,
  liveListKey: QueryKey,
): void => {
  const list = queryClient.getQueryCache().find({ queryKey: liveListKey, exact: true });
  if (push.lastActivityAt !== undefined) {
    const written = list?.state.dataUpdateCount;
    writeSessionActivity(queryClient, push.lastActivityAt);
    // That write moves no session's status: a running read that nothing else
    // superseded stays current.
    const running = list === undefined ? undefined : runningReads.get(list);
    if (running !== undefined && running.dataUpdateCount === written) {
      running.dataUpdateCount = list!.state.dataUpdateCount;
    }
  }
  const named = keys.some(
    (queryKey) => list !== undefined && partialMatchKey(list.queryKey, queryKey),
  );
  const id = push.ids.length === 1 && push.kind === "updated" ? push.ids[0] : undefined;
  const running = list === undefined ? undefined : findRunningRead(list);
  const listRead = list?.state.fetchStatus === "fetching" ? list.promise : undefined;
  const inPlace =
    list !== undefined &&
    named &&
    id !== undefined &&
    (running === undefined || running.id === id) &&
    (canUpdateInPlace(list, id) || (listRead !== undefined && showsSession(list, id)));
  for (const queryKey of keys) {
    invalidateWithoutCancelling(queryClient, queryKey, inPlace ? list : undefined);
  }
  if (!inPlace) {
    // The whole list is read after this push, which covers what a running
    // session read was for: forget it, so a read that never answers cannot
    // take a later push about its session.
    if (list !== undefined && named) runningReads.delete(list);
    return;
  }
  if (running !== undefined) running.namedAgain = true;
  else if (listRead === undefined) readSession(queryClient, client, list, id);
  else readSessionAfter(queryClient, client, list, id, listRead);
};

/**
 * Reads the session `id` into `list` once the whole-list read `listRead`
 * answers, as `invalidateForSessionPush` describes. When the list is not
 * current by then, it is read whole instead.
 */
const readSessionAfter = (
  queryClient: QueryClient,
  client: HerculeClient,
  list: Query,
  id: string,
  listRead: Promise<unknown>,
): void => {
  const read: SessionRead = { id, dataUpdateCount: WAITING, namedAgain: false };
  runningReads.set(list, read);
  const start = (): void => {
    if (runningReads.get(list) !== read) return;
    runningReads.delete(list);
    if (queryClient.getQueryCache().get(list.queryHash) !== list) return;
    if (canUpdateInPlace(list, id)) readSession(queryClient, client, list, id);
    else invalidateWithoutCancelling(queryClient, list.queryKey);
  };
  // A counts-only push during the whole-list read writes its last activity
  // again once that read answers, in a callback queued beside this one; the
  // session read starts after it, so that write is not taken for a newer
  // whole-list read.
  const startAfterWrites = (): void => queueMicrotask(start);
  listRead.then(startAfterWrites, startAfterWrites);
};

/** Reads the session `id` and writes it into `list`, as `invalidateForSessionPush` describes. */
const readSession = (
  queryClient: QueryClient,
  client: HerculeClient,
  list: Query,
  id: string,
): void => {
  const read: SessionRead = { id, dataUpdateCount: list.state.dataUpdateCount, namedAgain: false };
  runningReads.set(list, read);
  const settle = (session: Session | undefined): void => {
    // A superseded read: what superseded it keeps the list current.
    if (runningReads.get(list) !== read) return;
    runningReads.delete(list);
    if (queryClient.getQueryCache().get(list.queryHash) !== list) return;
    const { state } = list;
    if (session === undefined || state.dataUpdateCount !== read.dataUpdateCount) {
      invalidateWithoutCancelling(queryClient, list.queryKey);
      return;
    }
    if (state.isInvalidated || state.fetchStatus !== "idle") {
      // That read started after the first push, but maybe before the second.
      if (read.namedAgain) invalidateWithoutCancelling(queryClient, list.queryKey);
      return;
    }
    if (read.namedAgain) {
      // The answer may be older than the second push: read the session again.
      if (canUpdateInPlace(list, id)) readSession(queryClient, client, list, id);
      else invalidateWithoutCancelling(queryClient, list.queryKey);
      return;
    }
    // A counts-only push during the read may carry a later last activity.
    queryClient.setQueryData<readonly Session[]>(list.queryKey, (held) =>
      held?.flatMap((row) =>
        row.id !== id
          ? [row]
          : session.status === "exited"
            ? []
            : [
                Date.parse(row.lastActivityAt) > Date.parse(session.lastActivityAt)
                  ? { ...session, lastActivityAt: row.lastActivityAt }
                  : session,
              ],
      ),
    );
  };
  client.session.read({ params: { id } }).then(settle, () => settle(undefined));
};

/**
 * Marking a session unread (`session.markUnread`, spec 17 section Sidebar,
 * "Seeing a session"), from the sidebar row's context menu and from the
 * thread's More menu. The move draws the unread mark at once as a pending
 * change over the cached session, and latches the unread latch when the session's
 * transcript is on screen (`UnreadLatch`).
 */
import { hashKey, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage, type HerculeClient } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useDoneMoves } from "./done-moves";
import type { PendingSessionChanges } from "./pending-session-changes";
import { sessionQuery, threadAndAgentSessionsQuery } from "./queries";

/**
 * The scope the seen tracker's writes and the mark-unread writes of one
 * session share, so the controller receives them in the order they were made.
 */
export const buildSeenScopeId = (sessionId: string): string => `markSeen:${sessionId}`;

/** The key of the mutations that mark session `sessionId` unread, which tells whether one is still on its way. */
export const buildMarkUnreadKey = (sessionId: string) => ["markUnread", sessionId] as const;

/** What a cached copy of a session held as its `seenThroughAt` when the mark was made; `null` when it was not cached. */
type WatermarkWhenMarked = { readonly seenThroughAt: string | undefined } | null;

/** Checks whether the point `later` is after the point `earlier`; an absent point is before every point. */
export const isLater = (later: string | undefined, earlier: string | undefined): boolean =>
  later !== undefined && (earlier === undefined || Date.parse(later) > Date.parse(earlier));

/** The cached copies of a session: its entry in the list and its own record, when they hold data. */
const readCachedCopies = (queryClient: QueryClient, client: HerculeClient, id: string) => ({
  list: queryClient
    .getQueryData(threadAndAgentSessionsQuery(client).queryKey)
    ?.find((each) => each.id === id),
  record: queryClient.getQueryData(sessionQuery(client, id).queryKey),
});

/** Reads the `seenThroughAt` of each cached copy of a session, to compare with once the controller answers. */
const readWatermarksWhenMarked = (queryClient: QueryClient, client: HerculeClient, id: string) => {
  const { list, record } = readCachedCopies(queryClient, client, id);
  const read = (copy: Session | undefined): WatermarkWhenMarked =>
    copy === undefined ? null : { seenThroughAt: copy.seenThroughAt };
  return { list: read(list), record: read(record) };
};

/**
 * Retires the pending `change` of session `id`, once the controller answered the
 * mark with `rewind`, as soon as every cached copy of the session shows it: the
 * copy holds `rewind`, or holds a later point than it held when the mark was
 * made (a later seen write reached it; an older copy, which never heard of the mark,
 * does not count). A copy that was not cached when the mark was made shows it only by holding
 * `rewind`. A manual write of the list for another thread changes neither.
 *
 * The controller's `session.markedUnread` push reads the list and the open record
 * again after any read in flight (`invalidateWithoutCancelling`), which brings the
 * rewind. A record no screen reads is only marked stale by that push, so it is read
 * here, without cancelling a read the thread's loader may be waiting on.
 */
const retireWhenCopiesShowMark = (
  queryClient: QueryClient,
  store: PendingSessionChanges,
  change: symbol,
  client: HerculeClient,
  id: string,
  {
    rewind,
    whenMarked,
  }: { readonly rewind: string; readonly whenMarked: ReturnType<typeof readWatermarksWhenMarked> },
): void => {
  const listKey = threadAndAgentSessionsQuery(client).queryKey;
  const recordKey = sessionQuery(client, id).queryKey;
  const watchedHashes = new Set([hashKey(listKey), hashKey(recordKey)]);
  const showsMark = (which: "list" | "record"): boolean => {
    const copy = readCachedCopies(queryClient, client, id)[which];
    const before = whenMarked[which];
    return (
      copy === undefined ||
      copy.seenThroughAt === rewind ||
      (before !== null && isLater(copy.seenThroughAt, before.seenThroughAt))
    );
  };
  const stopWatching = queryClient.getQueryCache().subscribe((event) => {
    if (watchedHashes.has(event.query.queryHash) && showsMark("list") && showsMark("record")) {
      stopWatching();
      store.remove(change);
    }
  });
  void queryClient.invalidateQueries(
    { queryKey: recordKey, refetchType: "all" },
    { cancelRefetch: false },
  );
};

/**
 * Returns the function that marks `session`, the presented one, unread. The
 * unread mark shows at once as a pending change: `seenThroughAt` one millisecond
 * before the end of the latest turn, the point the controller will write. It stays
 * until every cached copy of the session shows the rewind or a later point
 * (`retireWhenCopiesShowMark`). While a mark of the session is pending, the
 * function does nothing, so the menus offer the mark only while it can be made.
 * When the session's transcript is on screen, the function also latches the unread
 * latch, before anything is sent, so the seen tracker does not mark it seen again.
 * The write waits for a seen write of the same session that is in flight.
 *
 * When the write fails, the pending change and the latch end and the sidebar's
 * toast says why.
 */
export function useMarkUnread(session: Session): () => void {
  const { client, pendingSessionChanges, unreadLatch } = useRouteContext({
    from: "/_connected",
  }).controller;
  const queryClient = useQueryClient();
  const { toasts } = useDoneMoves();
  const { id } = session;
  const { mutate } = useMutation({
    scope: { id: buildSeenScopeId(id) },
    mutationKey: buildMarkUnreadKey(id),
    mutationFn: () => client.session.markUnread({ params: { id } }),
    // `canMarkUnread` holds, so a turn has ended.
    onMutate: () => ({
      change: pendingSessionChanges.add(id, {
        seenThroughAt: new Date(Date.parse(session.lastTurnEndedAt!) - 1).toISOString(),
      }),
      latch: unreadLatch.latchUnread(id),
      whenMarked: readWatermarksWhenMarked(queryClient, client, id),
    }),
    onSuccess: ({ seenThroughAt: rewind }, _variables, { change, whenMarked }) => {
      // The point the controller wrote can differ from the guess (a turn ended since), and
      // the seen tracker compares its writes with it.
      pendingSessionChanges.revise(change, { seenThroughAt: rewind });
      retireWhenCopiesShowMark(queryClient, pendingSessionChanges, change, client, id, {
        rewind,
        whenMarked,
      });
    },
    onError: (error, _variables, context) => {
      if (context !== undefined) {
        pendingSessionChanges.remove(context.change);
        unreadLatch.releaseUnreadLatch(context.latch);
      }
      toasts.showFailure(`Couldn't mark as unread: ${readErrorMessage(error)}`, null);
    },
  });
  return () => {
    // One mark at a time: a second would replace the latch the first holds.
    const isMarking = pendingSessionChanges
      .getSnapshot()
      .some((each) => each.sessionId === id && "seenThroughAt" in each.patch);
    if (!isMarking) mutate();
  };
}

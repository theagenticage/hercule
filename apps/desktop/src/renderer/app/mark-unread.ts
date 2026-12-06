/**
 * Marking a session unread (`session.markUnread`, spec 17 section Sidebar,
 * "Seeing a session"), from the sidebar row's context menu and from the
 * thread's More menu. The move draws the unread mark at once as a pending
 * change over the cached session, and latches the unread latch when the session's
 * transcript is on screen (`UnreadLatch`).
 */
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useDoneMoves } from "./done-moves";
import { retireAfterOrderedRead } from "./retire-after-read";

/**
 * The scope the seen tracker's writes and the mark-unread writes of one
 * session share, so the controller receives them in the order they were made.
 */
export const buildSeenScopeId = (sessionId: string): string => `markSeen:${sessionId}`;

/**
 * Returns the function that marks `session`, the presented one, unread. The
 * unread mark shows at once as a pending change: `seenThroughAt` one millisecond
 * before the end of the latest turn, the point the controller will write. It stays
 * until the caches have been read again after the controller's answer
 * (`retireAfterOrderedRead`). While a mark of the session is pending, the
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
    mutationFn: () => client.session.markUnread({ params: { id } }),
    // `canMarkUnread` holds, so a turn has ended.
    onMutate: () => ({
      change: pendingSessionChanges.add([id], {
        seenThroughAt: new Date(Date.parse(session.lastTurnEndedAt!) - 1).toISOString(),
      }),
      latch: unreadLatch.latchUnread(id),
    }),
    // Not awaited: the scope hands over to the next seen write only after this returns.
    onSuccess: (_answer, _variables, { change }) => {
      void retireAfterOrderedRead(queryClient, pendingSessionChanges, client, [id], change);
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

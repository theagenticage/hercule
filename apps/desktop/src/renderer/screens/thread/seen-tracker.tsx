/**
 * Tells the controller that the user has seen a session, while its transcript
 * is on screen (`session.markSeen`). The sidebar's unread mark follows from it.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { decideMarkSeenThrough } from "@hercule/client-core";
import { buildMarkUnreadKey, buildSeenScopeId, isLater } from "../../app/mark-unread";
import { useUnreadLatchId } from "../../app/unread-latch";
import {
  applyPendingSessionChanges,
  usePendingSessionChanges,
} from "../../app/pending-session-changes";
import { sessionQuery } from "../../app/queries";
import { isWindowVisible, useWindowVisible } from "../../app/window-visibility";

/**
 * How long the transcript must stay on screen before it counts as seen, in
 * milliseconds. Stepping through the sessions with ⌘1 to ⌘9 shows each one for
 * less, so it marks none.
 */
const SEEN_DWELL_MS = 250;

/** Calls `onChange` each time the window gains or loses the keyboard focus. Returns a function that stops. */
const subscribeToFocus = (onChange: () => void): (() => void) => {
  window.addEventListener("focus", onChange);
  window.addEventListener("blur", onChange);
  return () => {
    window.removeEventListener("focus", onChange);
    window.removeEventListener("blur", onChange);
  };
};

/** Checks whether the window has the keyboard focus. */
const isWindowFocused = (): boolean => document.hasFocus();

/**
 * Renders nothing. While it is mounted, and the window has the focus and can
 * be seen, it marks the session `sessionId` seen once its transcript has been
 * on screen for `SEEN_DWELL_MS`, through the end of its latest turn.
 *
 * Mount it with the transcript pane only, keyed by the session, never with a
 * row or a loading pane. It reads one value from the session, the point
 * `decideMarkSeenThrough` returns, so it neither draws again nor works
 * per streamed token: it is its own component so that a change of focus draws
 * neither the thread nor the sidebar.
 *
 * A write waits for the one in flight (the mutation's scope runs them one at a
 * time). A point whose dwell passed meanwhile is written as soon as that write
 * settles, even if the window lost the focus since: the user did see it. A
 * write that fails is not repeated by itself: the next turn that ends tries
 * again. A `seenThroughAt` that was written once is not written again,
 * whether it failed or a read that started earlier puts the old session back
 * in the cache. Once the user marks the session unread while it is on
 * screen (`useMarkUnread` sets the unread latch), it writes nothing until
 * its transcript leaves the screen, or the mark fails and the latch ends, and
 * then it writes the latest point. It reads the session as presented, with a
 * mark the controller has not answered yet applied, so a revisit that starts
 * before the answer still writes, behind the mark. What a write changes in
 * the cache is the controller's push of the session, as for every other
 * change of a session.
 */
export function SeenTracker({ sessionId }: { readonly sessionId: string }): null {
  const { client, pendingSessionChanges, unreadLatch } = useRouteContext({
    from: "/_connected",
  }).controller;
  const queryClient = useQueryClient();
  const pending = usePendingSessionChanges(pendingSessionChanges);
  const visible = useWindowVisible();
  const focused = useSyncExternalStore(subscribeToFocus, isWindowFocused);
  const attended = focused && visible;
  const { data: through } = useQuery({
    ...sessionQuery(client, sessionId),
    // The session as presented: a mark as unread the controller has not answered yet
    // counts, so a visit that starts before it ends still marks the turn seen, behind it.
    select: (session) => decideMarkSeenThrough(applyPendingSessionChanges(session, pending)),
    subscribed: visible,
  });
  const lastWritten = useRef<string | null>(null);
  // Writes of one session's seen mark run one at a time, so a point whose dwell
  // passed during a write goes out when that write settles.
  const { mutate } = useMutation({
    scope: { id: buildSeenScopeId(sessionId) },
    mutationFn: (seenThroughAt: string) =>
      client.session.markSeen({ params: { id: sessionId }, payload: { seenThroughAt } }),
    // A seen write that runs after a mark as unread was answered, and moves the point past the
    // mark's, ends the mark: the user has seen the session, and no read of the old point may
    // keep the dot. A write that ran before the mark (the mark is still on its way) does not.
    onSuccess: (answer) => {
      if (queryClient.isMutating({ mutationKey: buildMarkUnreadKey(sessionId) }) > 0) return;
      const mark = pendingSessionChanges
        .getSnapshot()
        .find((each) => each.sessionId === sessionId && "seenThroughAt" in each.patch);
      if (mark !== undefined && isLater(answer.seenThroughAt, mark.patch.seenThroughAt)) {
        pendingSessionChanges.remove(mark.token);
      }
    },
  });

  // The transcript is on screen: a mark as unread can latch this visit, and
  // the latch ends with it. The latch's release draws this again, so a point
  // that came while it held is written then.
  useEffect(() => unreadLatch.startVisit(sessionId), [unreadLatch, sessionId]);
  const latched = useUnreadLatchId(unreadLatch) === sessionId;

  useEffect(() => {
    if (through === undefined || through === null || !attended || latched) return;
    const timer = setTimeout(() => {
      // The window can lose the focus or be hidden just before this fires and
      // before React has run the cleanup below, so ask again.
      if (!isWindowFocused() || !isWindowVisible()) return;
      if (unreadLatch.getSnapshot() === sessionId) return;
      if (lastWritten.current === through) return;
      lastWritten.current = through;
      mutate(through);
    }, SEEN_DWELL_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [through, attended, latched, mutate, sessionId, unreadLatch]);

  return null;
}

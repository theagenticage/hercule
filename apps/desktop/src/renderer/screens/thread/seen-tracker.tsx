/**
 * Tells the controller that the user has seen a session, while its transcript
 * is on screen (`session.markSeen`). The sidebar's unread mark follows from it.
 */
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { decideMarkSeenThrough } from "@hercule/client-core";
import { sessionQuery, updateCachedSessions } from "../../app/queries";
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
 * row or a loading pane. It reads one value from the session, the `through`
 * time `decideMarkSeenThrough` returns, so it neither draws again nor works
 * per streamed token: it is its own component so that a change of focus draws
 * neither the thread nor the sidebar.
 *
 * A write waits for the one in flight, then the latest `through` is written if
 * it is still ahead. A write that fails is not repeated by itself: the next
 * turn that ends tries again. A `through` that was written once is not written
 * again, whether it failed or a read that started earlier puts the old session
 * back in the cache.
 */
export function SeenTracker({ sessionId }: { readonly sessionId: string }): null {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const visible = useWindowVisible();
  const focused = useSyncExternalStore(subscribeToFocus, isWindowFocused);
  const attended = focused && visible;
  const { data: through } = useQuery({
    ...sessionQuery(client, sessionId),
    select: decideMarkSeenThrough,
    subscribed: visible,
  });
  const lastWritten = useRef<string | null>(null);
  const { mutate, isPending } = useMutation({
    mutationFn: (written: string) =>
      client.session.markSeen({ params: { id: sessionId }, payload: { through: written } }),
    // Only `seenThroughAt` is taken from the answer, and only when it moves
    // forward: a push may already have brought a later turn or a Request.
    onSuccess: ({ seenThroughAt }) => {
      if (seenThroughAt === undefined) return;
      updateCachedSessions(queryClient, client, [sessionId], (session) =>
        session.seenThroughAt !== undefined &&
        Date.parse(session.seenThroughAt) >= Date.parse(seenThroughAt)
          ? session
          : { ...session, seenThroughAt },
      );
    },
  });

  // Called when the dwell has passed. The window is checked again, because
  // the focus can have gone in the meantime without the effect having run.
  const write = useEffectEvent((written: string) => {
    if (!isWindowFocused() || !isWindowVisible()) return;
    if (lastWritten.current === written) return;
    lastWritten.current = written;
    mutate(written);
  });

  useEffect(() => {
    // While a write is in flight the effect waits: when it settles, the effect
    // runs again, so a turn that ended meanwhile is written then.
    if (through === undefined || through === null || !attended || isPending) return;
    const timer = setTimeout(() => {
      write(through);
    }, SEEN_DWELL_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [through, attended, isPending]);

  return null;
}

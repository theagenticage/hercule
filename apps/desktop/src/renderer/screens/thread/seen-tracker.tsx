/**
 * Tells the controller that the user has seen a session, while its transcript
 * is on screen (`session.markSeen`). The sidebar's unread mark follows from it.
 */
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { decideMarkSeenThrough } from "@hercule/client-core";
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
 * A write waits for the one in flight. A point whose dwell passed meanwhile is
 * written as soon as that write settles, if the window still has the focus and
 * the point is still the one to write; it does not start its dwell again. A
 * write that fails is not repeated by itself: the next turn that ends tries
 * again. A `seenThroughAt` that was written once is not written again,
 * whether it failed or a read that started earlier puts the old session back
 * in the cache. What a write changes in the cache is the controller's push of
 * the session, as for every other change of a session.
 */
export function SeenTracker({ sessionId }: { readonly sessionId: string }): null {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const visible = useWindowVisible();
  const focused = useSyncExternalStore(subscribeToFocus, isWindowFocused);
  const attended = focused && visible;
  const { data: through } = useQuery({
    ...sessionQuery(client, sessionId),
    select: decideMarkSeenThrough,
    subscribed: visible,
  });
  const lastWritten = useRef<string | null>(null);
  // The point whose dwell has passed and which waits for a write in flight.
  const dwelled = useRef<string | null>(null);
  const { mutate, isPending } = useMutation({
    mutationFn: (seenThroughAt: string) =>
      client.session.markSeen({ params: { id: sessionId }, payload: { seenThroughAt } }),
  });

  // Called when the dwell has passed, and when a write settles. The window is
  // checked again, because the focus can have gone in the meantime without the
  // effect having run.
  const writeSeenThrough = useEffectEvent((seenThroughAt: string) => {
    if (isPending || !isWindowFocused() || !isWindowVisible()) return;
    if (lastWritten.current === seenThroughAt) return;
    lastWritten.current = seenThroughAt;
    mutate(seenThroughAt);
  });

  useEffect(() => {
    if (through === undefined || through === null || !attended) return;
    const timer = setTimeout(() => {
      dwelled.current = through;
      writeSeenThrough(through);
    }, SEEN_DWELL_MS);
    return () => {
      clearTimeout(timer);
      dwelled.current = null;
    };
  }, [through, attended]);

  // A point whose dwell passed during a write is written as that write settles.
  useEffect(() => {
    if (!isPending && dwelled.current !== null) writeSeenThrough(dwelled.current);
  }, [isPending]);

  return null;
}

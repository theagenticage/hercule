/**
 * The unread latch: what keeps the seen tracker from undoing a mark as unread
 * while the session's transcript stays on screen (`useMarkUnread`). Marking the
 * session that is on screen unread latches it. While latched, the seen tracker
 * writes nothing for the session and the sidebar draws its row unread although
 * it is open. The latch ends when the transcript leaves the screen, or when the
 * mark fails.
 *
 * The latch belongs to one controller (see `SavedController`). Nothing is saved.
 */
import { useSyncExternalStore } from "react";

export interface UnreadLatch {
  /**
   * Registers that the transcript of `sessionId` is on screen, and returns the
   * function that ends the visit, which also ends the session's latch. Only a
   * session with a visit can be latched.
   */
  readonly startVisit: (sessionId: string) => () => void;
  /**
   * Latches `sessionId`. Returns the token that releases it, or `null` when no
   * transcript of the session is on screen, so nothing is latched.
   */
  readonly latchUnread: (sessionId: string) => symbol | null;
  /** Ends the latch `token` set. Does nothing when a newer latch replaced it, or for `null`. */
  readonly releaseUnreadLatch: (token: symbol | null) => void;
  /** Checks whether `sessionId` is latched. */
  readonly isUnreadLatched: (sessionId: string) => boolean;
  /** Returns the id of the latched session, or `null`, as React's `useSyncExternalStore` requires. */
  readonly getSnapshot: () => string | null;
  /** Calls `listener` after every change, until the returned function is called. */
  readonly subscribe: (listener: () => void) => () => void;
}

/** Creates a latch with no visit and nothing latched. */
export const createUnreadLatch = (): UnreadLatch => {
  const visits = new Map<symbol, string>();
  let latched: { readonly sessionId: string; readonly token: symbol } | null = null;
  const listeners = new Set<() => void>();
  const setLatched = (next: typeof latched): void => {
    latched = next;
    for (const listener of listeners) listener();
  };
  const hasVisit = (sessionId: string): boolean => [...visits.values()].includes(sessionId);
  return {
    startVisit: (sessionId) => {
      const visit = Symbol(sessionId);
      visits.set(visit, sessionId);
      return () => {
        visits.delete(visit);
        if (latched?.sessionId === sessionId && !hasVisit(sessionId)) setLatched(null);
      };
    },
    latchUnread: (sessionId) => {
      if (!hasVisit(sessionId)) return null;
      const token = Symbol(sessionId);
      setLatched({ sessionId, token });
      return token;
    },
    releaseUnreadLatch: (token) => {
      if (token !== null && latched?.token === token) setLatched(null);
    },
    isUnreadLatched: (sessionId) => latched?.sessionId === sessionId,
    getSnapshot: () => latched?.sessionId ?? null,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

/** Returns the id of the session `latch` holds, or `null`, and draws again when it changes. */
export const useUnreadLatchId = (latch: UnreadLatch): string | null =>
  useSyncExternalStore(latch.subscribe, latch.getSnapshot, () => null);

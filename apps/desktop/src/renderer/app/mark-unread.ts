/**
 * Marking a session unread (`session.markUnread`, spec 17 section Sidebar,
 * "Seeing a session"), from the sidebar row's context menu and from the
 * thread's More menu. Two things live here: the move itself, which draws the
 * unread mark at once as a pending change, and the visit latch, which keeps
 * the seen tracker from undoing it while the session's transcript stays on
 * screen.
 */
import { useSyncExternalStore } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useDoneMoves } from "./done-moves";
import { sessionQuery, threadAndAgentSessionsQuery } from "./queries";

/** The sessions whose transcript is on screen: the seen tracker mounted for each. */
const visits = new Map<symbol, string>();

/** The latch: the visit the user marked unread, with the token of the mark that set it. */
let latched: { readonly sessionId: string; readonly token: symbol } | null = null;
const listeners = new Set<() => void>();

const setLatched = (next: typeof latched): void => {
  latched = next;
  for (const listener of listeners) listener();
};

/**
 * Registers that the transcript of `sessionId` is on screen, and returns the
 * function that ends the visit, which also ends the session's latch. Only a
 * session with a visit can be latched.
 */
export const startTranscriptVisit = (sessionId: string): (() => void) => {
  const visit = Symbol(sessionId);
  visits.set(visit, sessionId);
  return () => {
    visits.delete(visit);
    if (latched?.sessionId === sessionId && ![...visits.values()].includes(sessionId)) {
      setLatched(null);
    }
  };
};

/**
 * Latches the visit of `sessionId`: until it is released, the seen tracker
 * writes nothing for it and the sidebar draws its unread mark even while it
 * is open. Returns the token that releases it, or `null` when no transcript of
 * the session is on screen, so nothing is latched.
 */
export const latchUnreadVisit = (sessionId: string): symbol | null => {
  if (![...visits.values()].includes(sessionId)) return null;
  const token = Symbol(sessionId);
  setLatched({ sessionId, token });
  return token;
};

/** Ends the latch `token` set. Does nothing when a newer latch replaced it. */
export const releaseUnreadVisit = (token: symbol | null): void => {
  if (token !== null && latched?.token === token) setLatched(null);
};

/** Checks whether the visit of `sessionId` is latched. */
export const isUnreadVisitLatched = (sessionId: string): boolean =>
  latched?.sessionId === sessionId;

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Returns the session whose visit is latched, or `null`; the sidebar and the seen tracker read it. */
export const useUnreadVisitId = (): string | null =>
  useSyncExternalStore(
    subscribe,
    () => latched?.sessionId ?? null,
    () => null,
  );

/**
 * The scope the seen tracker's writes and the mark-unread writes of one
 * session share, so the controller receives them in the order they were made.
 */
export const buildSeenScopeId = (sessionId: string): string => `markSeen:${sessionId}`;

/**
 * Returns the function that marks `session` unread. The unread mark shows at
 * once as a pending change: `seenThroughAt` one millisecond before the end of
 * the latest turn, the point the controller will write. It stays until the
 * controller has answered and the list has answered a fetch. While a mark of the session is pending, the function does nothing. When the
 * session's transcript is on screen, the function also latches its visit,
 * before anything is sent, so the seen tracker does not mark it seen again.
 * The write waits for a seen write of the same session that is in flight.
 *
 * When the write fails, the pending change and the latch end and the
 * sidebar's toast says why. `session` is the presented one, with pending
 * changes applied, so the menus offer the mark only while it can be made.
 */
export function useMarkUnread(session: Session): () => void {
  const { client, pendingSessionChanges } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const { toasts } = useDoneMoves();
  const { id } = session;
  const { mutate } = useMutation({
    scope: { id: buildSeenScopeId(id) },
    // The variable is the latch this mark set, which `onError` releases.
    mutationFn: (visit: symbol | null) => {
      void visit;
      return client.session.markUnread({ params: { id } });
    },
    // `canMarkUnread` holds, so a turn has ended.
    onMutate: () =>
      pendingSessionChanges.add(id, {
        seenThroughAt: new Date(Date.parse(session.lastTurnEndedAt!) - 1).toISOString(),
      }),
    onSuccess: (_answer, _visit, change) => {
      // The patch stays until the list answers a fetch. A manual update of the list (another
      // thread's move) is not an answer, and a fetch can land in the same millisecond as the
      // answer, so no time is compared. Subscribed before the fetch starts, so none is missed.
      const cache = queryClient.getQueryCache();
      const listKey = threadAndAgentSessionsQuery(client).queryKey;
      const unsubscribe = cache.subscribe((event) => {
        const stillPending = pendingSessionChanges
          .getSnapshot()
          .some((each) => each.token === change);
        const fetched =
          event.type === "updated" &&
          event.action.type === "success" &&
          event.action.manual !== true &&
          event.query.queryHash === cache.find({ queryKey: listKey, exact: true })?.queryHash;
        if (stillPending && !fetched) return;
        unsubscribe();
        pendingSessionChanges.remove(change);
      });
      // Not awaited: the mutation holds the scope of the seen writes.
      void queryClient.invalidateQueries({ queryKey: listKey });
      void queryClient.invalidateQueries({ queryKey: sessionQuery(client, id).queryKey });
    },
    onError: (error, visit, change) => {
      if (change !== undefined) pendingSessionChanges.remove(change);
      releaseUnreadVisit(visit);
      toasts.showFailure(`Couldn't mark as unread: ${readErrorMessage(error)}`, null);
    },
  });
  return () => {
    // One mark at a time: a second would replace the latch the first holds.
    const isMarking = pendingSessionChanges
      .getSnapshot()
      .some((each) => each.sessionId === id && "seenThroughAt" in each.patch);
    if (!isMarking) mutate(latchUnreadVisit(id));
  };
}

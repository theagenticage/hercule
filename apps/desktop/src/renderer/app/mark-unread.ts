/**
 * Marking a session unread (`session.markUnread`, spec 17 section Sidebar,
 * "Seeing a session"), from the sidebar row's context menu and from the
 * thread's More menu. Two things live here: the move itself, which draws the
 * unread mark at once, and the visit latch, which keeps the seen tracker from
 * undoing it while the session stays on screen.
 */
import { useSyncExternalStore } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useDoneMoves } from "./done-moves";
import { sessionQuery, threadAndAgentSessionsQuery } from "./queries";

/** The session the user marked unread while it was on screen, or `null`: the visit latch. */
let latched: string | null = null;
const listeners = new Set<() => void>();

const setLatched = (sessionId: string | null): void => {
  latched = sessionId;
  for (const listener of listeners) listener();
};

/**
 * Latches the visit of `sessionId`: until `releaseUnreadVisit`, the seen
 * tracker writes nothing for it and the sidebar draws its unread mark even
 * while it is open. One session is on screen at a time, so one is latched.
 */
export const latchUnreadVisit = (sessionId: string): void => {
  setLatched(sessionId);
};

/** Ends the latch of `sessionId`'s visit. Another session's latch is left alone. */
export const releaseUnreadVisit = (sessionId: string): void => {
  if (latched === sessionId) setLatched(null);
};

/** Checks whether the visit of `sessionId` is latched. */
export const isUnreadVisitLatched = (sessionId: string): boolean => latched === sessionId;

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Returns the session whose visit is latched, or `null`; the sidebar draws its mark. */
export const useUnreadVisitId = (): string | null =>
  useSyncExternalStore(
    subscribe,
    () => latched,
    () => null,
  );

/**
 * The scope the seen tracker's writes and the mark-unread writes of one
 * session share, so the controller receives them in the order they were made.
 */
export const buildSeenScopeId = (sessionId: string): string => `markSeen:${sessionId}`;

/** Returns `session` seen through `seenThroughAt`, or with none when it is `undefined`. */
const withSeenThrough = (session: Session, seenThroughAt: string | undefined): Session => {
  if (seenThroughAt !== undefined) return { ...session, seenThroughAt };
  const { seenThroughAt: dropped, ...rest } = session;
  void dropped;
  return rest;
};

/**
 * Returns the function that marks `session` unread. The unread mark shows at
 * once: the cached list and the session's own cached record take the point
 * the controller will write (one millisecond before the end of the latest
 * turn), and the controller's push replaces them. The function also latches
 * the session's visit, before anything is sent, so the seen tracker does not
 * mark it seen again while it is on screen. The write waits for a seen write
 * of the same session that is in flight.
 *
 * When the write fails, both caches go back to what they held, the latch ends
 * and the sidebar's toast says why.
 */
export function useMarkUnread(session: Session): () => void {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const { toasts } = useDoneMoves();
  const { id } = session;
  const listKey = threadAndAgentSessionsQuery(client).queryKey;
  const recordKey = sessionQuery(client, id).queryKey;
  const { mutate } = useMutation({
    scope: { id: buildSeenScopeId(id) },
    mutationFn: () => client.session.markUnread({ params: { id } }),
    onMutate: async () => {
      // `canMarkUnread` holds, so a turn has ended.
      const optimistic = new Date(Date.parse(session.lastTurnEndedAt!) - 1).toISOString();
      // A read that started before the write would answer without it.
      await Promise.all(
        [listKey, recordKey]
          .filter((queryKey) => queryClient.getQueryData(queryKey) !== undefined)
          .map((queryKey) => queryClient.cancelQueries({ queryKey })),
      );
      queryClient.setQueryData(listKey, (sessions) =>
        sessions?.map((each) => (each.id === id ? withSeenThrough(each, optimistic) : each)),
      );
      queryClient.setQueryData(recordKey, (cached) =>
        cached === undefined ? undefined : withSeenThrough(cached, optimistic),
      );
      return { optimistic };
    },
    onError: (error, _variables, context) => {
      // Only a record that still holds the guess goes back: a push may have replaced it.
      const undo = (each: Session): Session =>
        each.seenThroughAt === context?.optimistic
          ? withSeenThrough(each, session.seenThroughAt)
          : each;
      queryClient.setQueryData(listKey, (sessions) =>
        sessions?.map((each) => (each.id === id ? undo(each) : each)),
      );
      queryClient.setQueryData(recordKey, (cached) =>
        cached === undefined ? undefined : undo(cached),
      );
      releaseUnreadVisit(id);
      toasts.showFailure(`Couldn't mark as unread: ${readErrorMessage(error)}`, null);
    },
  });
  return () => {
    latchUnreadVisit(id);
    mutate();
  };
}

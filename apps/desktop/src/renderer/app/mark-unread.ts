/**
 * Marking a session unread (`session.markUnread`, spec 17 section Sidebar,
 * "Seeing a session"), from the sidebar row's context menu and from the
 * thread's More menu. Two things live here: the move itself, which draws the
 * unread mark at once as a pending change, and the visit latch, which keeps
 * the seen tracker from undoing it while the session's transcript stays on
 * screen.
 */
import { useSyncExternalStore } from "react";
import { hashKey, useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage, type HerculeClient } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useDoneMoves } from "./done-moves";
import type { PendingSessionChanges } from "./pending-session-changes";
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

/** The `seenThroughAt` a cached copy of a session held when the mark was made, or `null` when it held none. */
type CopyBefore = { readonly seenThroughAt: string | undefined } | null;

/**
 * Checks whether a cached copy, which holds `copy` as its `seenThroughAt`, has
 * heard of the mark: it holds the controller's `rewind`, or a later point than it
 * held before (`before`) because a seen write landed. A copy that held nothing
 * when the mark was made (`before` is `null`) is acknowledged only by the rewind.
 */
export const isRewindAcknowledged = (
  rewind: string,
  before: CopyBefore,
  copy: string | undefined,
): boolean =>
  copy === rewind ||
  (before !== null &&
    copy !== undefined &&
    (before.seenThroughAt === undefined || Date.parse(copy) > Date.parse(before.seenThroughAt)));

/** The cached copies of a session: its entry in the list and its own record, when they hold data. */
const readCopies = (queryClient: QueryClient, client: HerculeClient, id: string) => ({
  list: queryClient
    .getQueryData(threadAndAgentSessionsQuery(client).queryKey)
    ?.find((each) => each.id === id),
  record: queryClient.getQueryData(sessionQuery(client, id).queryKey),
});

/** Reads what the cached copies of a session hold now, to compare with later. */
const readBefore = (queryClient: QueryClient, client: HerculeClient, id: string) => {
  const { list, record } = readCopies(queryClient, client, id);
  return {
    list: list === undefined ? null : { seenThroughAt: list.seenThroughAt },
    record: record === undefined ? null : { seenThroughAt: record.seenThroughAt },
  };
};

/**
 * Settles the pending `change` of session `id` after the controller answered the
 * mark with `rewind`. It starts a read of the list and of the session's record, which
 * never cancels a read already in flight (the thread's loader waits on it), and
 * reads a query once more when the read that was in flight did not bring the rewind.
 * It retires `change` when every cached copy has heard of the mark
 * (`isRewindAcknowledged`), or when this window's seen write of the session succeeds
 * with a point later than `rewind` (the user has seen it, so the dot goes anyway; a
 * write that moves nothing does not count). It looks at the two queries' updates and
 * removals only, so a manual write of the list for another thread changes nothing, and
 * once now, in case the reads came first.
 */
const retireWhenAcknowledged = (
  queryClient: QueryClient,
  store: PendingSessionChanges,
  change: symbol,
  client: HerculeClient,
  id: string,
  { rewind, before }: { readonly rewind: string; readonly before: ReturnType<typeof readBefore> },
): void => {
  const listKey = threadAndAgentSessionsQuery(client).queryKey;
  const recordKey = sessionQuery(client, id).queryKey;
  const hashes = new Set([hashKey(listKey), hashKey(recordKey)]);
  let isSeen = false;
  const isHeard = (which: "list" | "record"): boolean => {
    const copy = readCopies(queryClient, client, id)[which];
    return copy === undefined || isRewindAcknowledged(rewind, before[which], copy.seenThroughAt);
  };
  const check = (): void => {
    const isPending = store.getSnapshot().some((each) => each.token === change);
    if (isPending && !isSeen && !(isHeard("list") && isHeard("record"))) return;
    stopQueries();
    stopMutations();
    store.remove(change);
  };
  const stopQueries = queryClient.getQueryCache().subscribe((event) => {
    if (hashes.has(event.query.queryHash)) check();
  });
  const stopMutations = queryClient.getMutationCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const { mutation } = event;
    const answer = mutation.state.data as { readonly seenThroughAt: string } | undefined;
    if (
      mutation.options.scope?.id === buildSeenScopeId(id) &&
      typeof mutation.state.variables === "string" &&
      mutation.state.status === "success" &&
      answer !== undefined &&
      Date.parse(answer.seenThroughAt) > Date.parse(rewind)
    ) {
      isSeen = true;
      check();
    }
  });
  // Not awaited: the mutation holds the scope of the seen writes. The record is read even
  // when no screen reads it now, or only a disabled reader does.
  const refresh = (which: "list" | "record", invalidate: () => Promise<void>): void => {
    void invalidate().then(() => {
      if (!isHeard(which)) void invalidate();
    });
  };
  check();
  const notCancelling = { cancelRefetch: false };
  refresh("list", () => queryClient.invalidateQueries({ queryKey: listKey }, notCancelling));
  refresh("record", () =>
    queryClient.invalidateQueries({ queryKey: recordKey, refetchType: "all" }, notCancelling),
  );
};

/**
 * Returns the function that marks `session` unread. The unread mark shows at
 * once as a pending change: `seenThroughAt` one millisecond before the end of
 * the latest turn, the point the controller will write. It stays until the
 * controller has answered and every cached copy of the session has heard of it. While a mark of the session is pending, the function does nothing. When the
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
    onMutate: () => ({
      change: pendingSessionChanges.add(id, {
        seenThroughAt: new Date(Date.parse(session.lastTurnEndedAt!) - 1).toISOString(),
      }),
      before: readBefore(queryClient, client, id),
    }),
    onSuccess: ({ seenThroughAt: rewind }, _visit, { change, before }) => {
      retireWhenAcknowledged(queryClient, pendingSessionChanges, change, client, id, {
        rewind,
        before,
      });
    },
    onError: (error, visit, context) => {
      if (context !== undefined) pendingSessionChanges.remove(context.change);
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

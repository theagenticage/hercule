import { hashKey, type QueryClient } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import type { PendingSessionChanges } from "./pending-session-changes";
import { sessionQuery, threadAndAgentSessionsQuery } from "./queries";

/** The cached copies of a session: its entry in the list and its own record. */
export interface CachedCopies {
  readonly list: Session | undefined;
  readonly record: Session | undefined;
}

/**
 * Returns the cached copies of a session: its entry in the list and its own
 * record, each `undefined` while the cache holds no data for it. A pending
 * session change (`PendingSessionChanges`) retires when these copies show the
 * controller's answer.
 */
export const readCachedCopies = (
  queryClient: QueryClient,
  client: HerculeClient,
  id: string,
): CachedCopies => ({
  list: queryClient
    .getQueryData(threadAndAgentSessionsQuery(client).queryKey)
    ?.find((each) => each.id === id),
  record: queryClient.getQueryData(sessionQuery(client, id).queryKey),
});

/** Checks whether the point `later` is after the point `earlier`; an absent point is before every point. */
export const isLater = (later: string | undefined, earlier: string | undefined): boolean =>
  later !== undefined && (earlier === undefined || Date.parse(later) > Date.parse(earlier));

/**
 * Retires the pending change of each member (session id to the token of its
 * change) once `isShown` says the cached copies of that session show the
 * controller's answer. It looks at the updates and removals of the list and of
 * the members' records only, and once at the start, since a copy may already
 * hold the answer. Watching ends when every change is retired.
 *
 * The controller's push that announced the change refreshes the list, again
 * after any read in flight. A record no screen reads is only marked stale by
 * that push, so each member's record is read here, without cancelling a read
 * the thread's loader may be waiting on.
 */
export const retireWhenCopiesShow = (
  queryClient: QueryClient,
  store: PendingSessionChanges,
  client: HerculeClient,
  members: ReadonlyMap<string, symbol>,
  isShown: (id: string, copies: CachedCopies) => boolean,
): void => {
  const recordKeys = [...members.keys()].map((id) => sessionQuery(client, id).queryKey);
  const watchedHashes = new Set(
    [threadAndAgentSessionsQuery(client).queryKey, ...recordKeys].map((queryKey) =>
      hashKey(queryKey),
    ),
  );
  const remaining = new Map(members);
  const retire = (): boolean => {
    for (const [id, change] of remaining) {
      if (!isShown(id, readCachedCopies(queryClient, client, id))) continue;
      store.remove(change);
      remaining.delete(id);
    }
    return remaining.size === 0;
  };
  const stopWatching = queryClient.getQueryCache().subscribe((event) => {
    if (watchedHashes.has(event.query.queryHash) && retire()) stopWatching();
  });
  if (retire()) stopWatching();
  for (const queryKey of recordKeys) {
    void queryClient.invalidateQueries({ queryKey, refetchType: "all" }, { cancelRefetch: false });
  }
};

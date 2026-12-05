/**
 * Ends a pending session change (`PendingSessionChanges`) once the caches it
 * covers have been read again after the controller answered it. A pending change
 * covers the session list and the record of each session it names. Reading is
 * ordered, never judged by what the cache holds: a read that was already in
 * flight when the answer came may hold the old session, so it does not count, and
 * the read after it does.
 */
import type { QueryClient } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import type { PendingSessionChanges } from "./pending-session-changes";
import { sessionQuery, threadAndAgentSessionsQuery } from "./queries";

/** How long a change waits for its reads before it ends anyway, so a read that never lands cannot keep it forever. */
const ORDERED_READ_TIMEOUT_MS = 15_000;

/**
 * Ends the pending change `token` once the cache entries of the session list and
 * of the records of `sessionIds`, as they stand when this is called (which is when
 * the controller's answer arrived), have each been read after that moment. An entry
 * with no data yet counts, and so does one no screen uses. An entry created later
 * is not waited for: it starts its own read.
 *
 * Each entry is read with `fetchQuery`, which joins a read in flight or starts
 * one, and does so for a disabled query too. An entry that was reading when this
 * was called is read once more when that read settles, because the first read began
 * before the answer. Nothing is cancelled. The change ends when every read has
 * settled, whether it succeeded or failed, or after 15 seconds. A read that was
 * cancelled, so it never landed, is read again, within that bound. Returns when it
 * has ended the change, and never fails.
 *
 * Call it without waiting for it, from the mutation's `onSuccess`: that runs
 * before the mutation's scope hands over, and a held read would block the next
 * write of the session.
 */
export const retireAfterOrderedRead = async (
  queryClient: QueryClient,
  store: PendingSessionChanges,
  client: HerculeClient,
  sessionIds: readonly string[],
  token: symbol,
): Promise<void> => {
  const list = threadAndAgentSessionsQuery(client);
  const members = [
    { queryKey: list.queryKey, read: () => queryClient.fetchQuery({ ...list, staleTime: 0 }) },
    ...sessionIds.map((id) => {
      const record = sessionQuery(client, id);
      return {
        queryKey: record.queryKey,
        read: () => queryClient.fetchQuery({ ...record, staleTime: 0 }),
      };
    }),
  ];
  const cache = queryClient.getQueryCache();
  let over = false;
  const reads = members
    .filter(({ queryKey }) => cache.find({ queryKey, exact: true }) !== undefined)
    .map(({ queryKey, read }) => {
      const wasReading = cache.find({ queryKey, exact: true })!.state.fetchStatus !== "idle";
      // A read cancelled with `cancelQueries` resolves with the data it reverted to and
      // never lands, so the entry's count of reads that landed tells it. A read cancelled by
      // a newer read (`invalidateQueries`) follows that read, which began later, and needs no
      // second look.
      const settled = async (): Promise<void> => {
        const query = cache.find({ queryKey, exact: true });
        if (query === undefined) return;
        const landed = query.state.dataUpdateCount;
        const failed = await read().then(
          () => false,
          () => true,
        );
        if (!failed && !over && query.state.dataUpdateCount === landed) await settled();
      };
      return wasReading ? settled().then(settled) : settled();
    });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ORDERED_READ_TIMEOUT_MS);
  });
  await Promise.race([Promise.all(reads), expired]);
  clearTimeout(timer);
  over = true;
  store.remove(token);
};

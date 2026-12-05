/**
 * Ends a pending session change (`PendingSessionChanges`) once the caches it
 * covers have been read again after the controller answered it. A pending change
 * covers the session list and the record of each session it names. Reading is
 * ordered, never judged by what the cache holds: a read that was already in
 * flight when the answer came may hold the old session, so it does not count, and
 * the read after it does.
 */
import { isCancelledError, type QueryClient } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import type { PendingSessionChanges } from "./pending-session-changes";
import { sessionQuery, threadAndAgentSessionsQuery } from "./queries";

/** How long a change waits for its reads before it ends anyway, so a read that never lands cannot keep it forever. */
const ORDERED_READ_TIMEOUT_MS = 15_000;

/** How many reads in a row one entry may have cancelled before it is given up. */
const MAX_CANCELLED_READS = 3;

/** Does nothing, to ignore how a read ended. */
const noop = (): void => undefined;

/**
 * Ends the pending change `token` once the cache entries of the session list and
 * of the records of `sessionIds`, as they stand when this is called (which is when
 * the controller's answer arrived), have each been read after that moment. An entry
 * with no data yet counts, and so does one no screen uses. An entry created later
 * is not waited for: it starts its own read.
 *
 * Each entry goes through two steps. First it drains: a read in flight when this was
 * called began before the answer, so it is waited for and ignored, however it ends.
 * Then one ordered read, with the entry's own `fetch` (the client's defaults, no
 * staleness check, a disabled query too), which joins a read already started after the
 * answer or starts one. Nothing is cancelled. A read that someone cancelled is read
 * again, at most 3 times for an entry. Whether it landed is told by the read's own
 * promise, not by the cache: a cancel can resolve the call that started the read with
 * data a manual write left. A real failure of the ordered read ends the wait for the
 * entry. The change ends when every entry is done, or after 15 seconds. Returns when
 * it has ended the change, and never fails.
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
  const cache = queryClient.getQueryCache();
  // Starts the entry's read with the client's defaults (its network mode, for one), and returns the
  // read's own promise: it rejects when the read is cancelled, even when the call that started it
  // resolves with the data the cancel reverted to.
  const begin = (
    entry: { readonly promise: Promise<unknown> | undefined },
    call: Promise<unknown>,
  ) => {
    call.catch(() => undefined);
    return entry.promise ?? call;
  };
  const list = queryClient.defaultQueryOptions(threadAndAgentSessionsQuery(client));
  // Each entry with the call that reads it, typed by its own options.
  const members = [
    {
      queryKey: list.queryKey,
      start: () => {
        const entry = cache.build(queryClient, list);
        return begin(entry, entry.fetch(list));
      },
    },
    ...sessionIds.map((id) => {
      const record = queryClient.defaultQueryOptions(sessionQuery(client, id));
      return {
        queryKey: record.queryKey,
        start: () => {
          const entry = cache.build(queryClient, record);
          return begin(entry, entry.fetch(record));
        },
      };
    }),
  ].filter(({ queryKey }) => cache.find({ queryKey, exact: true }) !== undefined);
  let over = false;
  const readEntry = async ({ queryKey, start }: (typeof members)[number]): Promise<void> => {
    // A read in flight began before the answer, so it only drains, however it ends: it may have
    // failed, and a live push does not read an entry no screen uses. The one read that counts follows.
    const inFlight = cache.find({ queryKey, exact: true })!.promise;
    if (inFlight !== undefined) await inFlight.then(noop, noop);
    for (let cancelled = 0; cancelled < MAX_CANCELLED_READS && !over; cancelled += 1) {
      if (cache.find({ queryKey, exact: true }) === undefined) return;
      const outcome = await start().then(
        () => "landed",
        (error: unknown) => (isCancelledError(error) ? "cancelled" : "failed"),
      );
      if (outcome !== "cancelled") return;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ORDERED_READ_TIMEOUT_MS);
  });
  await Promise.race([Promise.all(members.map(readEntry)), expired]);
  clearTimeout(timer);
  over = true;
  store.remove(token);
};

import type { QueryClient } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import { sessionQuery, threadAndAgentSessionsQuery } from "./queries";

/**
 * Returns the cached copies of a session: its entry in the list and its own
 * record, each `undefined` while the cache holds no data for it. A pending
 * session change (`PendingSessionChanges`) retires when these copies show the
 * controller's answer.
 */
export const readCachedCopies = (queryClient: QueryClient, client: HerculeClient, id: string) => ({
  list: queryClient
    .getQueryData(threadAndAgentSessionsQuery(client).queryKey)
    ?.find((each) => each.id === id),
  record: queryClient.getQueryData(sessionQuery(client, id).queryKey),
});

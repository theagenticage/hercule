/**
 * The reads the entry guard makes, as query options: the only reads the first
 * paint needs. Every other read is in `screen-queries.ts`.
 *
 * The root route's `beforeLoad` runs the entry guard, so this module is
 * first-paint code, and a module is on the first paint whole: a read added
 * here costs the first paint even when only a lazy screen uses it. Keep it to
 * what the entry guard reads.
 *
 * Both reads belong to the shell. They are fetched once per page load and then
 * kept, because first run happens only once, and the settings store changes
 * only through this app's own writes, which put the response into the cache.
 * Neither retries: the user needs to see a failure there, not wait through
 * retries.
 *
 * The query keys come from `client-core`, not from this file. A live push lists
 * changed records, and only key builders that both sides share can turn those
 * records into the keys the cache uses.
 */
import { queryOptions } from "@tanstack/react-query";
import { queryKeys, type HerculeClient } from "@hercule/client-core";

/**
 * Reads whether first run has been completed. Works without a token. It is
 * kept for the life of the page (`gcTime: Infinity`): the entry guard reads it
 * on every navigation, and with Query's default `gcTime` the read is removed
 * 5 minutes after its last use, so the next navigation waits for a new read.
 */
export const setupQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.setup(),
    queryFn: () => client.setup.read(),
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
  });

/** Reads the settings store, both scopes. The user scope holds onboarding progress. */
export const settingsQuery = (client: HerculeClient) =>
  queryOptions({
    queryKey: queryKeys.settings(),
    queryFn: () => client.settings.read(),
    staleTime: Infinity,
    retry: false,
  });

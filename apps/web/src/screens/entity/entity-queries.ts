/**
 * How the web app reads a linked External Entity from its source (spec 14
 * §Change views on the thread surface, spec 17 §Change views): the blocks
 * it shows, and a change review's files and review threads. They live beside
 * the surfaces that read them, not in `app/screen-queries.ts`, because those
 * surfaces load with `import()` and the first paint should not carry them.
 *
 * None of them sits under `queryKeys.externalEntity()`, so an
 * `externalEntity` push about another entity never reads this one's source
 * again: an open tab reads again on Refresh and on a push that names the
 * entity (`useEntityPush`, `readSourceAgain`), never on a timer, a focus or
 * a reconnect, and a closed tab's reads are marked stale by such a push
 * (`useSourceStaleness`) and read again when it opens. None retries on its
 * own, a tab opened again included: a failure says why at once, and the
 * source may have asked to wait, so trying again would only add to it.
 */
import {
  infiniteQueryOptions,
  queryOptions,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import { decideNextChangesCursor, isSourceRateLimited } from "@hercule/client-core/changes";
import { entityBlocksKey, entityReviewKey } from "./source-keys";

/**
 * The options of every read from an entity's source: kept while a tab shows
 * them. A tab that opens reads again what a push marked stale, but never a
 * read whose last attempt failed, with or without an earlier answer kept:
 * the source may have asked to wait, and only Refresh tries again.
 */
const ENTITY_READ_OPTIONS = {
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  refetchOnMount: (query: { readonly state: { readonly status: string } }) =>
    query.state.status !== "error",
  retry: false,
  retryOnMount: false,
} as const;

/**
 * Reads the source read `queryKey` of an open tab again, and resolves once
 * it has answered. A first read still on its way answers with what the
 * source held before whatever asked for this, and Query would only join it:
 * it is waited for, never cancelled, and the source is read again after it.
 * A tab that closed meanwhile reads nothing.
 */
export const readSourceAgain = async (
  queryClient: QueryClient,
  queryKey: QueryKey,
): Promise<void> => {
  const filters = { queryKey, exact: true, type: "active" } as const;
  const state = queryClient.getQueryState(queryKey);
  if (state?.fetchStatus === "fetching" && state.data === undefined) {
    await queryClient.refetchQueries(filters);
  }
  await queryClient.refetchQueries(filters);
};

/**
 * Returns the query that reads the blocks the source of the entity
 * `entityId` shows of it (`externalEntity.readBlocks`): Reference mode's
 * body, and Review mode's checks and description.
 */
export const entityBlocksQuery = (client: HerculeClient, entityId: string) =>
  queryOptions({
    queryKey: entityBlocksKey(entityId),
    queryFn: ({ signal }) =>
      client.externalEntity.readBlocks({ params: { id: entityId } }, { signal }),
    ...ENTITY_READ_OPTIONS,
  });

/**
 * How often the review threads of a shown pull request are read again. An
 * inline review comment written on GitHub reaches no poll of the pull
 * request's metadata reliably, so only a read of the threads finds it.
 */
const REVIEW_THREADS_REFETCH_MS = 60_000;

/**
 * Returns the query that reads the review threads of the entity `entityId`
 * from its source (`externalEntity.readReviewThreads`). Its Entity tab and
 * the Changes surface of the checkout on its branch share it. While a view
 * shows it, it reads again every minute, but not in the background and not
 * while the last read failed with the source's rate limit: it asked to wait,
 * so only Refresh reads again then. Another failure keeps the timer.
 */
export const entityReviewThreadsQuery = (client: HerculeClient, entityId: string) =>
  queryOptions({
    queryKey: [...entityReviewKey(entityId), "threads"],
    queryFn: ({ signal }) =>
      client.externalEntity.readReviewThreads({ params: { id: entityId } }, { signal }),
    ...ENTITY_READ_OPTIONS,
    refetchInterval: (query) =>
      isSourceRateLimited(query.state.error) ? false : REVIEW_THREADS_REFETCH_MS,
    refetchIntervalInBackground: false,
  });

/**
 * Returns the query that reads the files of the change of the entity
 * `entityId` from its source (`externalEntity.readChanges`), one page at a
 * time: the first when the tab opens, the next when the user asks for more.
 * A page whose `nextCursor` names a page already read ends the list
 * (`decideNextChangesCursor`).
 */
export const entityChangesQuery = (client: HerculeClient, entityId: string) =>
  infiniteQueryOptions({
    queryKey: [...entityReviewKey(entityId), "changes"],
    queryFn: ({ signal, pageParam }) =>
      client.externalEntity.readChanges(
        { params: { id: entityId }, query: pageParam === undefined ? {} : { cursor: pageParam } },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    // A source that names a page already read would list the same files again and again.
    getNextPageParam: (last, _pages, _lastCursor, cursors) =>
      decideNextChangesCursor(last.nextCursor, cursors),
    ...ENTITY_READ_OPTIONS,
  });

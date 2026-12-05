/**
 * How the Changes surface reads a checkout's changes from its runner: the
 * file list under one Diff Scope, and one file's diff (spec 17 §Change
 * views, spec 11 "Changes of a workspace, read on demand"). They live beside
 * the surface, not in `app/queries.ts`, because nothing else reads them and
 * the first screen's chunk should not carry them.
 *
 * Neither read sits under the `workspace` key, so a workspace push never
 * reads them again on its own: the surface reads the list again when it
 * opens, after the thread edits a file, when the runner observes changes the
 * list does not hold, and on Refresh. Neither retries on its own, because
 * each failure already waited up to 10 seconds on the runner and says why in
 * words.
 */
import {
  infiniteQueryOptions,
  queryOptions,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { queryKeys, type HerculeClient } from "@hercule/client-core";
import {
  MAX_FILE_DIFF_READS,
  buildChangesQuery,
  createReadLimit,
  decideNextChangesCursor,
  isSourceRateLimited,
  keyDiffScope,
  type ReadFileDiff,
} from "@hercule/client-core/changes";
import type { DiffScope } from "@hercule/contract";
import { entitySourceKey } from "../../app/source-staleness";

/** The options both reads share: kept until the surface reads them again. */
const CHANGES_READ_OPTIONS = {
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  retry: false,
} as const;

/** Returns the cache key of a scope: its own key, or `default` for the checkout's default scope. */
export const keyQueryScope = (scope: DiffScope | undefined): string =>
  scope === undefined ? "default" : keyDiffScope(scope);

/**
 * Returns the query that reads the Changed Files of the checkout
 * `checkoutId` of the workspace `workspaceId` under `scope`, or under the
 * checkout's default scope when `scope` is undefined. It is read again each
 * time a Changes tab mounts, so a tab opened again shows what changed while
 * it was closed; the list held from before stays on screen while it reads.
 */
export const workspaceChangesQuery = (
  client: HerculeClient,
  workspaceId: string,
  checkoutId: string,
  scope: DiffScope | undefined,
) =>
  queryOptions({
    queryKey: queryKeys.workspaceChanges(workspaceId, checkoutId, keyQueryScope(scope)),
    queryFn: ({ signal }) =>
      client.workspace.readChanges(
        { params: { id: workspaceId }, query: buildChangesQuery(checkoutId, scope) },
        { signal },
      ),
    ...CHANGES_READ_OPTIONS,
    refetchOnMount: "always",
  });

/** The one limit every file diff read of the app shares. */
const limitFileDiffRead = createReadLimit(MAX_FILE_DIFF_READS);

/**
 * Returns the query that reads the File Diff of `path` in the checkout
 * `checkoutId` under `scope`, at most `MAX_FILE_DIFF_READS` at a time. A
 * read the cache gives up on, because the file left the screen or the tab
 * closed, leaves the queue without being sent. Its key holds the path, not
 * the file's revision: when a newer list says the file changed, the file
 * reads it again under the same key (`isFileDiffBehind`), so a read that
 * fails leaves the last diff in place.
 */
export const workspaceFileDiffQuery = (
  client: HerculeClient,
  workspaceId: string,
  checkoutId: string,
  scope: DiffScope | undefined,
  path: string,
) =>
  queryOptions({
    queryKey: queryKeys.workspaceFileDiff(workspaceId, checkoutId, keyQueryScope(scope), path),
    queryFn: ({ signal }): Promise<ReadFileDiff> =>
      limitFileDiffRead(async () => {
        const requestedAt = Date.now();
        const diff = await client.workspace.readFileDiff(
          {
            params: { id: workspaceId },
            query: { ...buildChangesQuery(checkoutId, scope), path },
          },
          { signal },
        );
        return { ...diff, requestedAt };
      }, signal),
    ...CHANGES_READ_OPTIONS,
  });

/**
 * The options of every read an Entity tab or the Changes overlay makes from
 * a linked thing's source (its blocks, a pull request's files and review
 * threads): kept while a tab shows them. An open tab reads again on Refresh
 * and on a push that names the entity (`useEntityPush`, `readSourceAgain`),
 * never on a focus or a reconnect, and on no timer but the review threads'
 * (`entityReviewThreadsQuery`); a closed tab's reads are marked
 * stale by such a push (`useSourceStaleness`) and read again when it opens.
 * None retries on its own, a tab opened again included, and a read whose
 * last attempt failed, with or without an earlier answer kept, is not read
 * again when a tab opens: the source may have asked to wait, so only
 * Refresh tries again.
 */
const ENTITY_SOURCE_READ_OPTIONS = {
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
 * Returns the query of the blocks the source of the entity `entityId` shows
 * of it (`externalEntity.readBlocks`), as an Entity tab reads them. It is not
 * the Inbox pane's read of the same blocks (`entityBlocksQuery`), whose key
 * and cache rules are its own.
 */
export const entitySurfaceBlocksQuery = (client: HerculeClient, entityId: string) =>
  queryOptions({
    queryKey: [...entitySourceKey(entityId), "blocks"],
    queryFn: ({ signal }) =>
      client.externalEntity.readBlocks({ params: { id: entityId } }, { signal }),
    ...ENTITY_SOURCE_READ_OPTIONS,
  });

/**
 * How often the review threads of a shown pull request are read again. An
 * inline review comment written on GitHub reaches no poll of the pull
 * request's metadata reliably, so only a read of the threads finds it.
 */
const REVIEW_THREADS_REFETCH_MS = 60_000;

/**
 * Returns the query that reads the review threads of the entity `entityId`
 * from its source (`externalEntity.readReviewThreads`). Its Review tab and
 * the Changes surface of the checkout on its branch share it. While a view
 * shows it, it reads again every minute, but not in the background and not
 * while the last read failed with the source's rate limit: it asked to wait,
 * so only Refresh reads again then. Another failure keeps the timer.
 */
export const entityReviewThreadsQuery = (client: HerculeClient, entityId: string) =>
  queryOptions({
    queryKey: [...entitySourceKey(entityId), "threads"],
    queryFn: ({ signal }) =>
      client.externalEntity.readReviewThreads({ params: { id: entityId } }, { signal }),
    ...ENTITY_SOURCE_READ_OPTIONS,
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
    queryKey: [...entitySourceKey(entityId), "changes"],
    queryFn: ({ signal, pageParam }) =>
      client.externalEntity.readChanges(
        { params: { id: entityId }, query: pageParam === undefined ? {} : { cursor: pageParam } },
        { signal },
      ),
    initialPageParam: undefined as string | undefined,
    // A source that names a page already read would list the same files again and again.
    getNextPageParam: (last, _pages, _lastCursor, cursors) =>
      decideNextChangesCursor(last.nextCursor, cursors),
    ...ENTITY_SOURCE_READ_OPTIONS,
  });

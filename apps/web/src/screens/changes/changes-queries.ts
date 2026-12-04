/**
 * How the Changes surface reads a checkout's changes from its runner: the
 * file list under one Diff Scope, and one file's diff (spec 14 §Change views
 * on the thread surface, spec 17 §Change views, spec 11 "Changes of a
 * workspace, read on demand"). They live beside the surface, not in
 * `app/screen-queries.ts`, because nothing else reads them and the surface
 * loads with `import()`.
 *
 * Neither read sits under the `workspace` key, so a workspace push never
 * reads them again on its own: the surface reads the list again when it
 * opens, after the thread edits a file, when the runner observes changes the
 * list does not hold, and on Refresh. Neither retries on its own, because
 * each failure already waited up to 10 seconds on the runner and says why in
 * words.
 */
import { queryOptions } from "@tanstack/react-query";
import { queryKeys, type HerculeClient } from "@hercule/client-core";
import {
  MAX_FILE_DIFF_READS,
  buildChangesQuery,
  createReadLimit,
  keyDiffScope,
  type ReadFileDiff,
} from "@hercule/client-core/changes";
import type { DiffScope } from "@hercule/contract";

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

/** The one limit every file diff read of the page shares. */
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

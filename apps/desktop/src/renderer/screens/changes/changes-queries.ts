/**
 * How the Changes surface reads a checkout's changes from its runner: the
 * file list under one Diff Scope, and one file's diff (spec 17 §Change
 * views, spec 11 "Changes of a workspace, read on demand"). They live beside
 * the surface, not in `app/queries.ts`, because nothing else reads them and
 * the first screen's chunk should not carry them.
 *
 * Neither read sits under the `workspace` key, so a workspace push never
 * reads them again: the surface reads them again after the thread edits a
 * file, and on Refresh. Neither retries on its own, because each failure
 * already waited up to 10 seconds on the runner and says why in words.
 */
import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { queryKeys, type HerculeClient } from "@hercule/client-core";
import { buildChangesQuery, keyDiffScope } from "@hercule/client-core/changes";
import type { ChangedFile, DiffScope, FileDiff } from "@hercule/contract";

/** The options both reads share: kept until the surface reads them again. */
const CHANGES_READ_OPTIONS = {
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  retry: false,
} as const;

/** The cache key of a scope: its own key, or `default` for the checkout's default scope. */
const keyScope = (scope: DiffScope | undefined): string =>
  scope === undefined ? "default" : keyDiffScope(scope);

/**
 * Returns the query that reads the Changed Files of the checkout
 * `checkoutId` of the workspace `workspaceId` under `scope`, or under the
 * checkout's default scope when `scope` is undefined.
 */
export const workspaceChangesQuery = (
  client: HerculeClient,
  workspaceId: string,
  checkoutId: string,
  scope: DiffScope | undefined,
) =>
  queryOptions({
    queryKey: queryKeys.workspaceChanges(workspaceId, checkoutId, keyScope(scope)),
    queryFn: () =>
      client.workspace.readChanges({
        params: { id: workspaceId },
        query: buildChangesQuery(checkoutId, scope),
      }),
    ...CHANGES_READ_OPTIONS,
  });

/** The most file diffs read at once, so a long list does not queue up the runner. */
export const MAX_FILE_DIFF_READS = 4;

/**
 * Returns a function that runs the tasks it is given, at most `limit` at a
 * time, in the order they were given. Each call resolves or rejects as its
 * task does.
 */
export const createReadLimit = (limit: number) => {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async <Result>(task: () => Promise<Result>): Promise<Result> => {
    if (running >= limit) {
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
      });
    }
    running += 1;
    try {
      return await task();
    } finally {
      running -= 1;
      waiting.shift()?.();
    }
  };
};

/** The one limit every file diff read of the app shares. */
const limitFileDiffRead = createReadLimit(MAX_FILE_DIFF_READS);

/**
 * Returns the query that reads the File Diff of `path` in the checkout
 * `checkoutId` under `scope`, at most `MAX_FILE_DIFF_READS` at a time. Its
 * key holds the path, not the file's revision: when a new list says the
 * file changed, the surface reads it again under the same key, so a read
 * that fails leaves the last diff in place.
 */
export const workspaceFileDiffQuery = (
  client: HerculeClient,
  workspaceId: string,
  checkoutId: string,
  scope: DiffScope | undefined,
  path: string,
) =>
  queryOptions({
    queryKey: queryKeys.workspaceFileDiff(workspaceId, checkoutId, keyScope(scope), path),
    queryFn: () =>
      limitFileDiffRead(() =>
        client.workspace.readFileDiff({
          params: { id: workspaceId },
          query: { ...buildChangesQuery(checkoutId, scope), path },
        }),
      ),
    ...CHANGES_READ_OPTIONS,
  });

/**
 * Marks for a new read every cached File Diff of the checkout `checkoutId`
 * under `scope` whose file `files` lists with another revision, or with
 * none, which cannot tell whether it changed. A diff on screen is read again
 * at once and one off screen when it next shows; its last diff stays on
 * screen until the new one arrives, and if the new read fails.
 */
export const invalidateChangedFileDiffs = (
  queryClient: QueryClient,
  workspaceId: string,
  checkoutId: string,
  scope: DiffScope | undefined,
  files: readonly ChangedFile[],
): void => {
  for (const file of files) {
    const queryKey = queryKeys.workspaceFileDiff(
      workspaceId,
      checkoutId,
      keyScope(scope),
      file.path,
    );
    const held = queryClient.getQueryData<FileDiff>(queryKey);
    if (held === undefined) continue;
    const revision = file.revision ?? null;
    if (revision === null || held.revision !== revision) {
      void queryClient.invalidateQueries({ queryKey, exact: true });
    }
  }
};

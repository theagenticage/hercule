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
import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";
import { queryKeys, type HerculeClient } from "@hercule/client-core";
import {
  buildChangesQuery,
  decideNextChangesCursor,
  keyDiffScope,
} from "@hercule/client-core/changes";
import type { DiffScope, FileDiff } from "@hercule/contract";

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

/** The most file diffs read at once, so a long list does not queue up the runner. */
export const MAX_FILE_DIFF_READS = 4;

/**
 * Returns a function that runs the tasks it is given, at most `limit` at a
 * time, in the order they were given. Each call resolves or rejects as its
 * task does. A call whose `signal` aborts before its task starts leaves the
 * queue, or gives its turn on, and rejects with the signal's reason; its
 * task never starts. A task that has started stops itself on the same
 * signal. A turn that ends passes straight to the next call waiting, so no
 * other call can take it in between.
 */
export const createReadLimit = (limit: number) => {
  let running = 0;
  const waiting: (() => void)[] = [];
  /** Passes a turn that ends to the next call waiting, or frees it. */
  const release = (): void => {
    const next = waiting.shift();
    if (next === undefined) running -= 1;
    else next();
  };
  return async <Result>(task: () => Promise<Result>, signal: AbortSignal): Promise<Result> => {
    if (running < limit) {
      running += 1;
    } else {
      // The turn is counted in `running` already when `start` is called.
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason as Error);
          return;
        }
        const start = (): void => {
          signal.removeEventListener("abort", leave);
          resolve();
        };
        const leave = (): void => {
          waiting.splice(waiting.indexOf(start), 1);
          reject(signal.reason as Error);
        };
        signal.addEventListener("abort", leave, { once: true });
        waiting.push(start);
      });
    }
    if (signal.aborted) {
      release();
      throw signal.reason as Error;
    }
    try {
      return await task();
    } finally {
      release();
    }
  };
};

/** The one limit every file diff read of the app shares. */
const limitFileDiffRead = createReadLimit(MAX_FILE_DIFF_READS);

/** A File Diff as the surface holds it: what the runner answered, and when it was asked. */
export type ReadFileDiff = FileDiff & {
  /** When the read was sent, in milliseconds since the epoch. */
  readonly requestedAt: number;
};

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
 * Checks whether `diff` may be older than the list that lists its file as
 * `file`, read at `listReadAt` (milliseconds since the epoch): it was asked
 * for before that list arrived, and its revision differs from the list's,
 * or the file has no revision, which cannot tell whether it changed. A diff
 * asked for later is newer than the list, so it is kept whatever its
 * revision, and checking it cannot read the same file again and again.
 */
export const isFileDiffBehind = (
  diff: ReadFileDiff,
  file: Pick<FileDiff, "revision">,
  listReadAt: number,
): boolean => {
  if (diff.requestedAt >= listReadAt) return false;
  const revision = file.revision ?? null;
  return revision === null || (diff.revision ?? null) !== revision;
};

/**
 * The options of a change review's reads from its source (a pull request's
 * files and review threads): kept while a tab shows them, read again only on
 * Refresh and on a push that names the entity (`useEntityReadsLive`), never
 * on a timer, a focus or a reconnect. A failure says why at once: the source
 * may have asked to wait, so trying again on its own would only add to it.
 */
const ENTITY_REVIEW_READ_OPTIONS = {
  staleTime: Infinity,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  retry: false,
} as const;

/**
 * The prefix of every read of the change review of the entity `entityId`.
 * Not under `queryKeys.externalEntity()`, so a push about any other entity
 * never reads the source of this one again.
 */
export const entityReviewKey = (entityId: string) => ["entity-review", entityId] as const;

/**
 * Returns the query that reads the review threads of the entity `entityId`
 * from its source (`externalEntity.readReviewThreads`). Its Review tab and
 * the Changes surface of the checkout on its branch share it.
 */
export const entityReviewThreadsQuery = (client: HerculeClient, entityId: string) =>
  queryOptions({
    queryKey: [...entityReviewKey(entityId), "threads"],
    queryFn: ({ signal }) =>
      client.externalEntity.readReviewThreads({ params: { id: entityId } }, { signal }),
    ...ENTITY_REVIEW_READ_OPTIONS,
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
    ...ENTITY_REVIEW_READ_OPTIONS,
  });

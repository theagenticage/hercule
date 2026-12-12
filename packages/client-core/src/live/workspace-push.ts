/**
 * Keeps the cached workspace list current from a `workspace` push about one
 * workspace, by reading that workspace alone instead of the whole list.
 *
 * A runner reports a session's workspace each time one of its turns
 * completes, and the controller announces every report, even one that only
 * moves the time it was observed. The list holds every workspace, the
 * disposed ones too, so reading it again for each turn fetches page after
 * page for one row. Instead, a push that names one workspace as `updated`
 * reads that workspace (`workspace.read`) and writes it into the list, when
 * the list is on a screen, is neither being read nor marked out of date, and
 * holds the workspace. Every other push invalidates the list as before, with
 * `invalidateWithoutCancelling`: a workspace created or deleted, several
 * workspaces, the first push of a subscription (which names none), and a
 * list that is not on a screen, which is only marked out of date.
 *
 * A list reads one workspace at a time. A push that names the same
 * workspace during that read has it read once more afterwards, or afresh at
 * once when the list was written since the read started; any other push
 * cancels the read and invalidates the list. So a read that never answers
 * holds nothing up past the next push, such as the first one after a
 * reconnect.
 *
 * The list holds every page as one array in the desktop app and one page in
 * the web app; the workspace is written into either.
 */
import type { Query, QueryClient } from "@tanstack/query-core";
import type { Workspace } from "@hercule/contract";
import type { HerculeClient } from "../client";
import { invalidateWithoutCancelling } from "./invalidation";
import { queryKeys, type LiveQueryKey } from "./keys";
import type { LiveInvalidatePush } from "./live";

/** Returns the workspaces a cached list holds, as an array or as a page's items. */
const listRows = (data: unknown): readonly Workspace[] | undefined => {
  if (Array.isArray(data)) return data as readonly Workspace[];
  if (data !== null && typeof data === "object" && "items" in data && Array.isArray(data.items)) {
    return data.items as readonly Workspace[];
  }
  return undefined;
};

/** Returns the cached list `data` with `workspace` in place of the row with its id. */
const replaceRow = (data: unknown, workspace: Workspace): unknown => {
  const replace = (rows: readonly Workspace[]): readonly Workspace[] =>
    rows.map((row) => (row.id === workspace.id ? workspace : row));
  return Array.isArray(data)
    ? replace(data as readonly Workspace[])
    : { ...(data as object), items: replace(listRows(data) ?? []) };
};

/** A list's read of one workspace for a push. */
interface RowRead {
  readonly id: string;
  /** The list's `dataUpdateCount` when the read started. */
  readonly writes: number;
  readonly abort: AbortController;
  /** Whether another push named the workspace while it was read. */
  namedAgain: boolean;
}

/** The workspace each list is reading for a push. A list reads one at a time. */
const rowReads = new WeakMap<Query, RowRead>();

/**
 * Checks whether the workspace `id` can be read into `list` alone: the list
 * is on a screen, is neither being read nor marked out of date, and holds
 * the workspace.
 */
const canReadRow = (list: Query, id: string): boolean =>
  list.isActive() &&
  !list.state.isInvalidated &&
  list.state.fetchStatus === "idle" &&
  listRows(list.state.data)?.some((row) => row.id === id) === true;

/**
 * Stops the read of one workspace that `list` is running, if any: the
 * request is cancelled, and its answer or failure, should either still
 * arrive, changes nothing. A read that never answers would otherwise hold
 * the list's one read for good.
 */
const releaseRowRead = (list: Query): void => {
  const reading = rowReads.get(list);
  if (reading === undefined) return;
  rowReads.delete(list);
  reading.abort.abort();
};

/**
 * Reads the workspace `id` and writes it into `list`. The answer is dropped
 * when, by the time it arrives:
 *
 * - the read was released (`releaseRowRead`);
 * - the list has left the cache or was replaced under its key, as on
 *   sign-out: writing by key would create it again;
 * - the list is being read, or is marked out of date and will be read when
 *   a screen uses it. The list was not being read when the push arrived, so
 *   that read started after it.
 *
 * When the list was written meanwhile (a read that started and answered
 * while this one ran, or a mutation's answer), there is no telling which is
 * newer, so the list is read again. So is it when the read fails. A push
 * that named the workspace again while it was read reads it once more.
 */
const readRow = (
  queryClient: QueryClient,
  client: HerculeClient,
  list: Query,
  id: string,
): void => {
  const reading: RowRead = {
    id,
    writes: list.state.dataUpdateCount,
    abort: new AbortController(),
    namedAgain: false,
  };
  rowReads.set(list, reading);
  const settle = (workspace: Workspace | undefined): void => {
    if (rowReads.get(list) !== reading) return;
    rowReads.delete(list);
    if (queryClient.getQueryCache().get(list.queryHash) !== list) return;
    if (list.state.isInvalidated || list.state.fetchStatus !== "idle") {
      // That read may have started before the push that named it again.
      if (reading.namedAgain) invalidateWithoutCancelling(queryClient, list.queryKey);
      return;
    }
    if (workspace === undefined || list.state.dataUpdateCount !== reading.writes) {
      invalidateWithoutCancelling(queryClient, list.queryKey);
      return;
    }
    queryClient.setQueryData(list.queryKey, replaceRow(list.state.data, workspace));
    if (reading.namedAgain && !takePush(queryClient, client, list, id)) {
      invalidateWithoutCancelling(queryClient, list.queryKey);
    }
  };
  client.workspace
    .read({ params: { id } }, { signal: reading.abort.signal })
    .then(settle, () => settle(undefined));
};

/**
 * Reads the workspace `id` into `list` for a push, and returns false when
 * the list must be invalidated instead. While the list reads a workspace, a
 * push that names the same workspace, while the list is still on a screen
 * and neither being read nor marked out of date, joins that read: the
 * workspace is read once more after it. When the list was written since the
 * read started, as by the full read after a reconnect, that read's answer
 * would only send the list to be read again, so it is cancelled and the
 * workspace is read afresh. Any other push returns false.
 */
const takePush = (
  queryClient: QueryClient,
  client: HerculeClient,
  list: Query,
  id: string,
): boolean => {
  const reading = rowReads.get(list);
  if (reading !== undefined) {
    if (reading.id !== id || !canReadRow(list, id)) return false;
    if (list.state.dataUpdateCount === reading.writes) {
      reading.namedAgain = true;
      return true;
    }
    releaseRowRead(list);
  }
  if (!canReadRow(list, id)) return false;
  readRow(queryClient, client, list, id);
  return true;
};

/**
 * Invalidates the queries under `keys` for a `workspace` push, as
 * `invalidateWithoutCancelling` does, except that a push about one updated
 * workspace reads that workspace into the list instead of the list (see the
 * module's comment).
 */
export const invalidateForWorkspacePush = (
  queryClient: QueryClient,
  client: HerculeClient,
  keys: ReadonlyArray<LiveQueryKey>,
  push: LiveInvalidatePush,
): void => {
  const [id] = push.ids;
  const list = queryClient.getQueryCache().find({ queryKey: queryKeys.workspaces(), exact: true });
  const readsRow =
    push.kind === "updated" &&
    push.ids.length === 1 &&
    id !== undefined &&
    list !== undefined &&
    takePush(queryClient, client, list, id);
  // The list is invalidated below: a read that starts after this push, or
  // the next screen to show it, covers the workspace being read, if any, so
  // that read is released. A reconnect's first push releases one that never
  // answered.
  if (!readsRow && list !== undefined) releaseRowRead(list);
  for (const queryKey of keys) {
    if (readsRow && queryKey[0] === queryKeys.workspaces()[0]) continue;
    invalidateWithoutCancelling(queryClient, queryKey);
  }
};

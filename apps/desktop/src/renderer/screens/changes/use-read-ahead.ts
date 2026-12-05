/**
 * The read-ahead of the Changes surface's file diffs (spec 17 §Change
 * views). A drawn, unfolded file reads its own diff (`DiffFile`); this reads
 * the diffs of the few files just outside the drawn range, so a scroll
 * rarely meets a file whose diff is not there yet.
 *
 * Each read-ahead is a query this hook observes, like a drawn file's, with
 * the same query options (`workspaceFileDiffQuery`): the limit of 4 reads at
 * a time, the keys and the revision checks stay as they are. So a read that
 * is still waiting its turn leaves the queue unsent when its file leaves the
 * window or the tab closes, because the cache cancels a read nobody observes
 * any more. A prefetch would not be cancelled that way.
 */
import { useQueries } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import { pickReadAheadPaths, type ReadAheadFile } from "@hercule/client-core/changes";
import type { DiffScope } from "@hercule/contract";
import { workspaceFileDiffQuery } from "./changes-queries";

/**
 * Observes the diffs of the files in the read-ahead window around the drawn
 * files `firstDrawn` to `lastDrawn` of `files` (`pickReadAheadPaths`), while
 * the window is `visible`, so they are read when they are not held. It
 * returns nothing and never renders the surface again when a read ends: the
 * diff is drawn by the `DiffFile` that the list draws for its file later.
 *
 * A file that leaves the window stops being observed, which cancels its
 * read unless a drawn file observes it too. A read that failed leaves no
 * diff; it is read again when the file is observed again, by this hook or by
 * its `DiffFile` (`retryOnMount`), never on its own.
 *
 * The drawn files' own reads are queued first: this hook is called in their
 * parent, and the effects of a child run before its parent's.
 */
export function useReadAhead({
  client,
  workspaceId,
  checkoutId,
  scope,
  files,
  firstDrawn,
  lastDrawn,
  visible,
}: {
  readonly client: HerculeClient;
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly scope: DiffScope | undefined;
  readonly files: readonly ReadAheadFile[];
  readonly firstDrawn: number | undefined;
  readonly lastDrawn: number | undefined;
  readonly visible: boolean;
}): void {
  const paths =
    firstDrawn === undefined || lastDrawn === undefined
      ? []
      : pickReadAheadPaths(files, firstDrawn, lastDrawn);
  useQueries({
    queries: paths.map((path) => ({
      ...workspaceFileDiffQuery(client, workspaceId, checkoutId, scope, path),
      notifyOnChangeProps: [],
    })),
    subscribed: visible,
  });
}

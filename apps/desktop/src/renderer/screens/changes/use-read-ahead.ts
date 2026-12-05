/**
 * The read-ahead of the Changes surface's file diffs (spec 17 §Change
 * views). A drawn, unfolded file reads its own diff (`DiffFile`); this reads
 * the diffs of the few files just outside the drawn range, so a scroll
 * rarely meets a file whose diff is not there yet. It reads data only, never
 * draws a file, and goes through the same query options as a drawn file's
 * read, so the limit of 4 reads at a time, the keys and the revision checks
 * stay as they are.
 */
import { useEffect, useEffectEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { HerculeClient } from "@hercule/client-core";
import { pickReadAheadPaths, type ReadAheadFile } from "@hercule/client-core/changes";
import type { DiffScope } from "@hercule/contract";
import { workspaceFileDiffQuery } from "./changes-queries";

/**
 * Reads ahead of the drawn files `firstDrawn` to `lastDrawn` of `files`,
 * while the window is `visible`. It runs after the drawn files' own reads
 * were queued, which their effects, run first, see to.
 */
export function useReadAhead({
  client,
  workspaceId,
  checkoutId,
  scope,
  files,
  listReadAt,
  firstDrawn,
  lastDrawn,
  visible,
}: {
  readonly client: HerculeClient;
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly scope: DiffScope | undefined;
  readonly files: readonly ReadAheadFile[];
  /** When the list was last read: a new read of it draws the files again. */
  readonly listReadAt: number;
  readonly firstDrawn: number | undefined;
  readonly lastDrawn: number | undefined;
  readonly visible: boolean;
}): void {
  const queryClient = useQueryClient();
  const readAhead = useEffectEvent(() => {
    if (!visible || firstDrawn === undefined || lastDrawn === undefined) return;
    const isHeld = (path: string): boolean => {
      const { queryKey } = workspaceFileDiffQuery(client, workspaceId, checkoutId, scope, path);
      const state = queryClient.getQueryState(queryKey);
      // A read that failed is not sent again until the user asks (Refresh) or the list changes.
      return state?.data !== undefined || state?.status === "error";
    };
    for (const path of pickReadAheadPaths(files, firstDrawn, lastDrawn, isHeld)) {
      void queryClient.prefetchQuery(
        workspaceFileDiffQuery(client, workspaceId, checkoutId, scope, path),
      );
    }
  });
  // The fold state as a string: `files` is a new array every render, so it cannot be a dependency.
  const unfolded = files.map(({ file, open }) => (open ? file.path : "")).join("\n");
  useEffect(() => {
    readAhead();
  }, [firstDrawn, lastDrawn, visible, listReadAt, unfolded, workspaceId, checkoutId, scope]);
}

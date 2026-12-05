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
import type { ChangedFile, DiffScope } from "@hercule/contract";
import { workspaceFileDiffQuery } from "./changes-queries";

/** How many files past the drawn range are read ahead. */
export const READ_AHEAD_AFTER = 2;

/** How many files before the drawn range are read ahead. */
export const READ_AHEAD_BEFORE = 1;

/** A file of the list, as the read-ahead sees it. */
export interface ReadAheadFile {
  readonly file: ChangedFile;
  readonly open: boolean;
}

/**
 * Returns the paths of the diffs to read ahead of the files `first` to `last`
 * (indexes into `files`) that are drawn: the next `READ_AHEAD_AFTER` files
 * after them, then the `READ_AHEAD_BEFORE` before them. Only an unfolded
 * file the list does not call binary, whose diff `isHeld` says is not held,
 * counts.
 */
export const pickReadAhead = (
  files: readonly ReadAheadFile[],
  first: number,
  last: number,
  isHeld: (path: string) => boolean,
): string[] => {
  const picked: string[] = [];
  const take = (from: number, step: 1 | -1, count: number): void => {
    let taken = 0;
    for (let at = from; at >= 0 && at < files.length && taken < count; at += step) {
      const { file, open } = files[at]!;
      if (!open || file.binary || isHeld(file.path)) continue;
      picked.push(file.path);
      taken += 1;
    }
  };
  take(last + 1, 1, READ_AHEAD_AFTER);
  take(first - 1, -1, READ_AHEAD_BEFORE);
  return picked;
};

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
  const queryClient = useQueryClient();
  const readAhead = useEffectEvent(() => {
    if (!visible || firstDrawn === undefined || lastDrawn === undefined) return;
    const isHeld = (path: string): boolean => {
      const { queryKey } = workspaceFileDiffQuery(client, workspaceId, checkoutId, scope, path);
      const state = queryClient.getQueryState(queryKey);
      // A read that failed is not sent again until the user asks (Refresh) or the list changes.
      return state?.data !== undefined || state?.status === "error";
    };
    for (const path of pickReadAhead(files, firstDrawn, lastDrawn, isHeld)) {
      void queryClient.prefetchQuery(
        workspaceFileDiffQuery(client, workspaceId, checkoutId, scope, path),
      );
    }
  });
  // The list's length stands for the list: a new read of it draws the files again.
  useEffect(() => {
    readAhead();
  }, [firstDrawn, lastDrawn, visible, files.length, workspaceId, checkoutId, scope]);
}

/**
 * Reads the changes again while the thread edits files (spec 17 §Change views,
 * Refresh; spec 14 builds the same): 2 seconds after the last `file_change`
 * item the thread's transcript gained, so a burst of edits costs one read.
 *
 * It watches the transcript in the query cache, which the thread's live
 * stream already keeps current, so it adds no subscription and no read of
 * its own, and it runs no timer until a file is edited. It watches only
 * while the Changes tab is open, because only the open tab calls it.
 */
import { useEffect } from "react";
import { hashKey, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@hercule/client-core";
import { findFileChangeAfter } from "@hercule/client-core/changes";
import type { TranscriptRow } from "@hercule/contract";
import { useStableCallback } from "../use-stable-callback";

/** How long the thread must stop editing files before the changes are read again. */
export const FILE_CHANGE_QUIET_MS = 2_000;

/**
 * Calls `onRefresh` `FILE_CHANGE_QUIET_MS` after the transcript of the
 * thread `sessionId` gains a completed `file_change` item, once per burst of
 * edits. Edits made before the caller mounted do not count.
 */
export function useRefreshOnFileChange(sessionId: string, onRefresh: () => void): void {
  const queryClient = useQueryClient();
  const refresh = useStableCallback(onRefresh);
  useEffect(() => {
    const transcriptKey = queryKeys.transcript(sessionId);
    const transcriptHash = hashKey(transcriptKey);
    const held = queryClient.getQueryData<readonly TranscriptRow[]>(transcriptKey) ?? [];
    let seenPosition = held.at(-1)?.position ?? -1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (event.type !== "updated" || event.action.type !== "success") return;
      if (event.query.queryHash !== transcriptHash) return;
      const rows = event.query.state.data as readonly TranscriptRow[] | undefined;
      if (rows === undefined) return;
      const edited = findFileChangeAfter(rows, seenPosition);
      seenPosition = Math.max(seenPosition, rows.at(-1)?.position ?? seenPosition);
      if (edited === undefined) return;
      clearTimeout(timer);
      timer = setTimeout(refresh, FILE_CHANGE_QUIET_MS);
    });
    return () => {
      unsubscribe();
      clearTimeout(timer);
    };
  }, [queryClient, refresh, sessionId]);
}

/**
 * Keeps what the app holds of linked things' sources from being shown stale
 * after their tab was closed (spec 14 §Change views on the thread surface).
 * An open Entity tab, and the Changes overlay, read their source again on a
 * push that names the thing (`useEntityPush`); a tab that is closed hears no
 * push, so its reads, kept for a while in the cache, would show what the
 * source held when the tab closed. This marks them stale instead, reading
 * nothing, and the tab reads them again when it opens.
 */
import { useEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { Live } from "@hercule/client-core";
import { markSourcesStale } from "./source-keys";

/**
 * While `listening`, marks the source reads of every entity an
 * `externalEntity` push names stale. A push that names none, such as the
 * first one of every subscription, says pushes may have been missed: it
 * marks the reads of every tab that is closed, and an open tab keeps what it
 * shows, as it does for that push itself. When the caller leaves the page,
 * which closes every tab with it, every source read is marked, since no push
 * will say when one changes.
 */
export function useSourceStaleness(live: Live, queryClient: QueryClient, listening: boolean): void {
  useEffect(() => {
    if (!listening) return undefined;
    return live.subscribe("externalEntity", (_keys, push) => {
      if (push.ids.length === 0) markSourcesStale(queryClient, undefined, true);
      else markSourcesStale(queryClient, push.ids, false);
    });
  }, [live, queryClient, listening]);
  useEffect(
    () => () => {
      markSourcesStale(queryClient, undefined, false);
    },
    [queryClient],
  );
}

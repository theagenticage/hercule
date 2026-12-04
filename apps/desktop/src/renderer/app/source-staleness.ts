/**
 * The cache keys of every read from a linked thing's source, and what keeps
 * those reads from being shown stale after their Entity tab was closed
 * (spec 17 §Change views). An open Entity tab, and the Changes overlay, read
 * their source again on a push that names the thing (`useEntityPush`); a tab
 * that is closed hears no push, so its reads, kept for a while in the cache,
 * would show what the source held when the tab closed. A push marks them
 * stale instead, reading nothing, and the tab reads them again when it
 * opens. It imports nothing the first screen does not already hold, so the
 * thread's layout holds it without loading the Entity surface's code.
 */
import { useEffect } from "react";
import type { QueryClient } from "@tanstack/react-query";
import type { Live } from "@hercule/client-core";

/** The key of the blocks the source of the entity `entityId` shows of it. */
export const entityBlocksKey = (entityId: string) => ["external-entity-blocks", entityId] as const;

/**
 * The prefix of every read of the change review of the entity `entityId`.
 * Not under `queryKeys.externalEntity()`, so a push about any other entity
 * never reads the source of this one again.
 */
export const entityReviewKey = (entityId: string) => ["entity-review", entityId] as const;

/**
 * Marks the source reads of each entity of `entityIds` stale, or of every
 * entity when `entityIds` is undefined, without reading anything: a read
 * kept for a tab that is closed is read again when the tab opens, and a tab
 * that is open reads again only on its own push or on Refresh. With
 * `closedOnly`, only the reads no tab shows now are marked.
 */
const markSourcesStale = (
  queryClient: QueryClient,
  entityIds: readonly string[] | undefined,
  closedOnly: boolean,
): void => {
  const prefixes =
    entityIds === undefined
      ? [["external-entity-blocks"], ["entity-review"]]
      : entityIds.flatMap((id) => [entityBlocksKey(id), entityReviewKey(id)]);
  for (const queryKey of prefixes) {
    void queryClient.invalidateQueries({
      queryKey,
      type: closedOnly ? "inactive" : "all",
      refetchType: "none",
    });
  }
};

/**
 * While `listening`, marks the source reads of every entity an
 * `externalEntity` push names stale. A push that names none, such as the
 * first one of every subscription, says pushes may have been missed: it
 * marks the reads of every tab that is closed, and an open tab keeps what it
 * shows, as it does for that push itself. When the caller unmounts, which
 * closes every tab with it, every source read is marked, since no push will
 * say when one changes.
 */
export const useSourceStaleness = (
  live: Live,
  queryClient: QueryClient,
  listening: boolean,
): void => {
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
};

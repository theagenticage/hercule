/**
 * The cache keys of every read from a linked thing's source, and how a push
 * about a thing whose tab is closed marks them stale. It imports nothing but
 * types, so the thread's layout can hold it without loading the Entity
 * surface's code.
 */
import type { QueryClient } from "@tanstack/react-query";

/** The key of the blocks the source of the entity `entityId` shows of it. */
export const entityBlocksKey = (entityId: string) => ["external-entity-blocks", entityId] as const;

/** The prefix of every read of the change review of the entity `entityId`. */
export const entityReviewKey = (entityId: string) => ["entity-review", entityId] as const;

/**
 * Marks the source reads of each entity of `entityIds` stale, or of every
 * entity when `entityIds` is undefined, without reading anything: a read
 * kept for a tab that is closed is read again when the tab opens, and a tab
 * that is open reads again only on its own push or on Refresh. With
 * `closedOnly`, only the reads no tab shows now are marked.
 */
export const markSourcesStale = (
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

/**
 * What only the side pane itself draws: the entries of "Open a surface" and
 * the "+" menu, the names of a work's checkouts, and the key that tells two
 * tabs apart. It is the subpath `@hercule/client-core/side-pane-surfaces`,
 * not part of the library's index, because only the side pane reads it, and
 * the pane loads with `import()`: the first screen's chunk stays without it.
 * The pane's layout and its changes are in `side-pane.ts`.
 */
import type { Resource, TaskLinkedEntity } from "@hercule/contract";
import { SIDE_PANE_SURFACES, type SidePaneTab, type SidePaneWorkspace } from "./side-pane";
import { formatRepoName } from "./workspaces";

/** One entry of "Open a surface" and the "+" menu: the tab it opens, and the key that opens it. */
export interface SidePaneSurface {
  readonly tab: SidePaneTab;
  /** The key that opens the tab while the chooser or the menu shows; undefined for none. */
  readonly key: string | undefined;
}

/**
 * Returns the entries of "Open a surface" and the "+" menu for a thread in
 * `workspace`, in their order: one Changes tab per checkout, the first with
 * the key C, then one Entity tab per entity of `promoted`, the entities the
 * Thread Card promotes, the first with the key P, then
 * `SIDE_PANE_SURFACES`. A thread with no workspace has no Changes.
 */
export const listSidePaneSurfaces = (
  workspace: SidePaneWorkspace | undefined,
  promoted: readonly Pick<TaskLinkedEntity, "id">[],
): readonly SidePaneSurface[] => [
  ...(workspace?.checkouts ?? []).map((checkout, index) => ({
    tab: { kind: "changes" as const, workspaceId: workspace!.id, checkoutId: checkout.checkoutId },
    key: index === 0 ? "C" : undefined,
  })),
  ...promoted.map((entity, index) => ({
    tab: { kind: "entity" as const, entityId: entity.id },
    key: index === 0 ? "P" : undefined,
  })),
  ...SIDE_PANE_SURFACES,
];

/**
 * Returns the name of each entity of `entities` by its id, its identifier,
 * such as `#1291` or `SHOP-142`, which an Entity tab reads as.
 */
export const nameEntityTabs = (
  entities: readonly Pick<TaskLinkedEntity, "id" | "identifier">[],
): ReadonlyMap<string, string> => new Map(entities.map((entity) => [entity.id, entity.identifier]));

/**
 * Returns the name of each checkout of `workspace` by its id, its repo's
 * name, when the workspace has more than one checkout, and an empty map
 * otherwise: a Changes tab names its checkout only when the work spans
 * several.
 */
export const nameChangesCheckouts = (
  workspace: SidePaneWorkspace | undefined,
  resources: readonly Resource[],
): ReadonlyMap<string, string> =>
  workspace === undefined || workspace.checkouts.length < 2
    ? new Map()
    : new Map(
        workspace.checkouts.map((checkout) => [
          checkout.checkoutId,
          formatRepoName(resources.find((resource) => resource.id === checkout.resourceId)),
        ]),
      );

/** Returns a text that tells `tab` from every other tab of a pane, such as React's list key. */
export const keySidePaneTab = (tab: SidePaneTab): string => {
  switch (tab.kind) {
    case "subagents":
    case "artifacts":
      return tab.kind;
    case "changes":
      return `changes:${tab.workspaceId}:${tab.checkoutId}`;
    case "entity":
      return `entity:${tab.entityId}`;
  }
};

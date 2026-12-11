/**
 * The state of a thread's side pane, apart from where an app keeps it:
 * whether the pane is open and maximized, which tabs it holds, which one it
 * shows, and how wide it is. Each change is a function from one layout to the
 * next, so the web app and the desktop app change the pane by the same rules
 * and differ only in where they store the result.
 *
 * The desktop app keeps one layout per work key (`resolveWorkKey`), so the
 * sibling threads of one piece of work share one pane (spec 17 §Change views).
 */
import type { Checkout, Id, Session } from "@hercule/contract";

/**
 * One tab of the side pane: the thread's subagents, the changes of one
 * checkout of a workspace, one linked External Entity, or the artifacts of
 * the thread's workspace.
 */
export type SidePaneTab =
  | { readonly kind: "subagents" }
  | { readonly kind: "changes"; readonly workspaceId: Id; readonly checkoutId: Id }
  | { readonly kind: "entity"; readonly entityId: Id }
  | { readonly kind: "artifacts" };

/** The Subagents tab, the only one of its kind a pane holds. */
export const SUBAGENTS_TAB: SidePaneTab = { kind: "subagents" };

/** The Artifacts tab, the only one of its kind a pane holds. */
export const ARTIFACTS_TAB: SidePaneTab = { kind: "artifacts" };

/** What the side pane reads of a thread's workspace: its id and its checkouts. */
export interface SidePaneWorkspace {
  readonly id: Id;
  readonly checkouts: readonly Pick<Checkout, "checkoutId" | "resourceId">[];
}

/**
 * The tabs "Open a surface" and the "+" menu offer for every thread, with
 * their keys. `listSidePaneSurfaces` puts a thread's Changes and the
 * entities its Thread Card promotes before them.
 */
export const SIDE_PANE_SURFACES: readonly {
  readonly tab: SidePaneTab;
  /** The key that opens the tab while the chooser or the menu shows. */
  readonly key: string;
}[] = [
  { tab: SUBAGENTS_TAB, key: "S" },
  { tab: ARTIFACTS_TAB, key: "A" },
];

/** The name of each kind of tab. */
const TAB_NAMES: Readonly<Record<SidePaneTab["kind"], string>> = {
  subagents: "Subagents",
  changes: "Changes",
  entity: "Entity",
  artifacts: "Artifacts",
};

/**
 * Returns the name `tab` shows, such as "Subagents". A Changes tab adds its
 * checkout's name when `checkoutNames` holds one (`nameChangesCheckouts`),
 * as in "Changes · web". An Entity tab is its entity's identifier when
 * `entityNames` holds it (`nameEntityTabs`), as in "#1291".
 */
export const nameSidePaneTab = (
  tab: SidePaneTab,
  checkoutNames?: ReadonlyMap<string, string>,
  entityNames?: ReadonlyMap<string, string>,
): string => {
  if (tab.kind === "entity") return entityNames?.get(tab.entityId) ?? TAB_NAMES.entity;
  const checkoutName = tab.kind === "changes" ? checkoutNames?.get(tab.checkoutId) : undefined;
  return checkoutName === undefined
    ? TAB_NAMES[tab.kind]
    : `${TAB_NAMES[tab.kind]} · ${checkoutName}`;
};

/** Whether the side pane is open and maximized, the tabs it holds, and the one it shows. */
export interface SidePaneLayout {
  readonly open: boolean;
  /** The tabs in the order they were opened. An open pane with none shows "Open a surface". */
  readonly tabs: readonly SidePaneTab[];
  /** The tab the pane shows; one of `tabs`, or undefined when there are none. */
  readonly shown: SidePaneTab | undefined;
  /** Whether the pane takes the whole main area instead of sharing it with the main pane. */
  readonly maximized: boolean;
}

/** The layout of a side pane that has not been opened yet. */
export const CLOSED_SIDE_PANE: SidePaneLayout = {
  open: false,
  tabs: [],
  shown: undefined,
  maximized: false,
};

/** The narrowest the user can drag the pane. */
export const MIN_SIDE_PANE_WIDTH = 300;

/** The narrowest the pane may leave the main pane beside it. */
export const MIN_MAIN_PANE_WIDTH = 520;

/**
 * Returns the key a session's side pane is kept under: its Task, else its
 * workspace, else the session itself. Sibling threads of one piece of work
 * share it, so they share one pane.
 */
export const resolveWorkKey = (session: Pick<Session, "id" | "taskId" | "workspaceId">): string =>
  session.taskId ?? session.workspaceId ?? session.id;

/** Checks whether `a` and `b` are the same tab: the same kind, of the same checkout or entity. */
export const isSameSidePaneTab = (a: SidePaneTab, b: SidePaneTab): boolean => {
  switch (a.kind) {
    case "subagents":
    case "artifacts":
      return b.kind === a.kind;
    case "changes":
      return (
        b.kind === "changes" && a.workspaceId === b.workspaceId && a.checkoutId === b.checkoutId
      );
    case "entity":
      return b.kind === "entity" && a.entityId === b.entityId;
  }
};

/**
 * Returns `layout` with the pane open on `tab`, adding the tab when the pane
 * does not hold it yet. Opening an entity's tab never replaces another's.
 */
export const openSidePaneTab = (layout: SidePaneLayout, tab: SidePaneTab): SidePaneLayout => {
  const held = layout.tabs.find((each) => isSameSidePaneTab(each, tab));
  return {
    ...layout,
    open: true,
    tabs: held === undefined ? [...layout.tabs, tab] : layout.tabs,
    shown: held ?? tab,
  };
};

/**
 * Returns `layout` without `tab`. Closing the last tab closes the pane.
 * Closing the shown tab shows the last of the tabs that remain.
 */
export const closeSidePaneTab = (layout: SidePaneLayout, tab: SidePaneTab): SidePaneLayout => {
  const tabs = layout.tabs.filter((each) => !isSameSidePaneTab(each, tab));
  if (tabs.length === 0) return CLOSED_SIDE_PANE;
  const closesShown = layout.shown !== undefined && isSameSidePaneTab(layout.shown, tab);
  return { ...layout, tabs, shown: closesShown ? tabs.at(-1) : layout.shown };
};

/** Returns `layout` with the pane closed, and back to the split for the next time it opens. */
export const closeSidePane = (layout: SidePaneLayout): SidePaneLayout => ({
  ...layout,
  open: false,
  maximized: false,
});

/**
 * Returns `layout` with the pane closed if it was open, or open if it was
 * closed. A pane that holds no tab opens on "Open a surface".
 */
export const toggleSidePane = (layout: SidePaneLayout): SidePaneLayout =>
  layout.open ? closeSidePane(layout) : { ...layout, open: true };

/**
 * Returns `layout` with the pane closed if it already shows `tab`, and
 * otherwise open on `tab`. The tally pill toggles the Subagents tab this way.
 */
export const toggleSidePaneTab = (layout: SidePaneLayout, tab: SidePaneTab): SidePaneLayout =>
  layout.open && layout.shown !== undefined && isSameSidePaneTab(layout.shown, tab)
    ? closeSidePane(layout)
    : openSidePaneTab(layout, tab);

/**
 * Returns `layout` with the pane closed if it shows a Changes tab of
 * `workspace`, and otherwise open on one: the Changes tab of `workspace` it
 * already holds, else the one of the workspace's first checkout. View ›
 * Toggle Changes (⌘⇧D) toggles it this way. Returns `layout` unchanged when
 * there is no workspace or it has no checkout.
 */
export const toggleChangesTab = (
  layout: SidePaneLayout,
  workspace: SidePaneWorkspace | undefined,
): SidePaneLayout => {
  const first = workspace?.checkouts[0];
  if (workspace === undefined || first === undefined) return layout;
  const isOwnChanges = (tab: SidePaneTab): boolean =>
    tab.kind === "changes" && tab.workspaceId === workspace.id;
  if (layout.open && layout.shown !== undefined && isOwnChanges(layout.shown)) {
    return closeSidePane(layout);
  }
  return openSidePaneTab(
    layout,
    layout.tabs.find(isOwnChanges) ?? {
      kind: "changes",
      workspaceId: workspace.id,
      checkoutId: first.checkoutId,
    },
  );
};

/**
 * Returns `layout` maximized if it was in the split, and back in the split if
 * it was maximized. A closed pane opens maximized.
 */
export const toggleSidePaneMaximized = (layout: SidePaneLayout): SidePaneLayout =>
  layout.open
    ? { ...layout, maximized: !layout.maximized }
    : { ...layout, open: true, maximized: true };

/** Checks whether `value` is a tab, with the fields its kind needs. */
const isSidePaneTab = (value: unknown): value is SidePaneTab => {
  if (typeof value !== "object" || value === null) return false;
  const tab = value as Record<string, unknown>;
  switch (tab["kind"]) {
    case "subagents":
    case "artifacts":
      return true;
    case "changes":
      return typeof tab["workspaceId"] === "string" && typeof tab["checkoutId"] === "string";
    case "entity":
      return typeof tab["entityId"] === "string";
    default:
      return false;
  }
};

/**
 * Reads one stored tab: a tab, or the name of a surface as an older version
 * stored it (`"subagents"`). Returns undefined for anything else.
 */
const readStoredTab = (value: unknown): SidePaneTab | undefined =>
  value === "subagents" ? SUBAGENTS_TAB : isSidePaneTab(value) ? value : undefined;

/**
 * Parses a stored layout. Returns `CLOSED_SIDE_PANE` for nothing stored and
 * for anything that is not a layout, so a bad value closes the pane instead
 * of breaking the thread, and for a layout whose tabs it knows none of. An
 * open pane stored with no tab at all, which showed "Open a surface", reads
 * back as that. It reads a layout an older version stored too, whose tabs
 * were surface names under `surfaces`, drops each tab it does not know, and
 * keeps a tab stored twice once.
 */
export const parseSidePaneLayout = (raw: string | null): SidePaneLayout => {
  if (raw === null) return CLOSED_SIDE_PANE;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return CLOSED_SIDE_PANE;
  }
  if (typeof value !== "object" || value === null) return CLOSED_SIDE_PANE;
  const { open, tabs, surfaces, shown, maximized } = value as Record<string, unknown>;
  const stored = tabs ?? surfaces;
  if (typeof open !== "boolean" || !Array.isArray(stored)) return CLOSED_SIDE_PANE;
  // A tab the stored list holds twice is kept once, where it first appears.
  const known = stored
    .flatMap((each) => readStoredTab(each) ?? [])
    .filter((tab, index, all) => all.findIndex((each) => isSameSidePaneTab(each, tab)) === index);
  if (known.length === 0) {
    return open && stored.length === 0
      ? { ...CLOSED_SIDE_PANE, open, maximized: maximized === true }
      : CLOSED_SIDE_PANE;
  }
  const shownTab = readStoredTab(shown);
  const kept =
    shownTab === undefined ? undefined : known.find((each) => isSameSidePaneTab(each, shownTab));
  return { open, tabs: known, shown: kept ?? known.at(-1), maximized: open && maximized === true };
};

/**
 * Returns the width of the pane until the user drags it, for the tab it
 * shows: 420px for Subagents and for "Open a surface", and 620px for a
 * Changes or an Entity tab, which draw diffs.
 */
export const findDefaultSidePaneWidth = (shown: SidePaneTab | undefined): number =>
  shown === undefined || shown.kind === "subagents" ? 420 : 620;

/**
 * Parses the stored width. Returns undefined for nothing stored and for
 * anything that is not a width the user could have dragged to, so the pane
 * takes its default width (`findDefaultSidePaneWidth`).
 */
export const parseSidePaneWidth = (raw: string | null): number | undefined => {
  const width = Number(raw);
  return raw === null || !Number.isFinite(width) || width < MIN_SIDE_PANE_WIDTH
    ? undefined
    : Math.round(width);
};

/**
 * Returns the pane's width to draw: `width`, made no narrower than
 * `MIN_SIDE_PANE_WIDTH` and narrow enough to leave the main pane
 * `MIN_MAIN_PANE_WIDTH`. `available` is the width the main pane and the side
 * pane share; undefined, before it is measured, leaves `width` as it is.
 * When the window is too narrow for both minimums, the pane keeps its own.
 */
export const fitSidePaneWidth = (width: number, available: number | undefined): number => {
  const widest = available === undefined ? width : available - MIN_MAIN_PANE_WIDTH;
  return Math.max(MIN_SIDE_PANE_WIDTH, Math.min(width, widest));
};

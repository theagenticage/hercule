/**
 * The order of the desktop sidebar's rows, and the user's choices about it.
 *
 * Rows are ordered by how much they need the user: a row that waits on the
 * user first, then one that holds a result the user has not seen, then the
 * rest, and a row whose agents are still working last. Inside a tier a row is
 * placed by a time that moves only when an agent ends a turn or a group
 * starts, never while an agent streams, so rows do not jump under the
 * pointer.
 */
import type { SettingsState, SidebarGrouping, SidebarShow } from "@hercule/contract";
import type { AttentionTier, GroupRow, RowAttention } from "./group-row";
import { compareText } from "../compare-text";

/** The user's sidebar choices, each at its default when the user has not set it. */
export interface SidebarPreferences {
  /** How the rows are grouped: by what each needs (`state`, the default) or under their project. */
  readonly grouping: SidebarGrouping;
  /** Which rows show: all of them (the default), all but working ones, or only those that need the user. */
  readonly show: SidebarShow;
  /** Whether the Working shelf is unfolded. It starts folded. */
  readonly workingOpen: boolean;
  /** Whether the Snoozed shelf is unfolded. It starts folded. */
  readonly snoozedOpen: boolean;
  /**
   * The projects the thread rows are narrowed to, as saved, `null` for the
   * threads in no project. Empty, the default, is every project. It may name
   * a deleted project: `decideShownProjects` drops those.
   */
  readonly projects: readonly (string | null)[];
}

/** The sidebar choices of a user who has set none. This is the only place the defaults are written. */
export const DEFAULT_SIDEBAR_PREFERENCES: SidebarPreferences = {
  grouping: "state",
  show: "all",
  workingOpen: false,
  snoozedOpen: false,
  projects: [],
};

/** Returns the sidebar choices in the user settings, with the default for each one that is unset. */
export const readSidebarPreferences = (user: SettingsState["user"]): SidebarPreferences => ({
  grouping: user["ui.sidebar.grouping"] ?? DEFAULT_SIDEBAR_PREFERENCES.grouping,
  show: user["ui.sidebar.show"] ?? DEFAULT_SIDEBAR_PREFERENCES.show,
  workingOpen: user["ui.sidebar.workingOpen"] ?? DEFAULT_SIDEBAR_PREFERENCES.workingOpen,
  snoozedOpen: user["ui.sidebar.snoozedOpen"] ?? DEFAULT_SIDEBAR_PREFERENCES.snoozedOpen,
  projects: user["ui.sidebar.projects"] ?? DEFAULT_SIDEBAR_PREFERENCES.projects,
});

const TIER_RANK: Readonly<Record<AttentionTier, number>> = {
  waiting: 0,
  unread: 1,
  rest: 2,
  working: 3,
};

/**
 * Returns `rows` sorted by `place`'s rank, then newest first by its date, then
 * by key.
 */
const sortRows = (
  rows: readonly GroupRow[],
  place: (attention: RowAttention) => { readonly rank: number; readonly newestAt: number },
): readonly GroupRow[] =>
  rows
    .map((row) => ({ row, ...place(row.attention) }))
    .toSorted(
      (a, b) => a.rank - b.rank || b.newestAt - a.newestAt || compareText(a.row.key, b.row.key),
    )
    .map(({ row }) => row);

/**
 * Returns `rows` in the order a project's section picks and draws them: by
 * tier, then newest first, then by key. Unread rows go by their newest unseen
 * turn end, every other tier by `recencyAt`. Picking the first few rows and
 * drawing all of them use this one order, so a row that is drawn first is
 * never dropped by the pick.
 */
export const orderByTier = (rows: readonly GroupRow[]): readonly GroupRow[] =>
  sortRows(rows, ({ tier, recencyAt, unreadAt }) => ({
    rank: TIER_RANK[tier],
    newestAt: tier === "unread" ? (unreadAt ?? recencyAt) : recencyAt,
  }));

/**
 * Returns `rows` in the order of the By state grouping's Threads list: the
 * unread rows first, newest unseen turn end first, then every other row, the
 * waiting ones among them, newest `recencyAt` first, and ties by key. A row
 * that waits and is also unread counts as unread.
 */
export const orderUnreadFirst = (rows: readonly GroupRow[]): readonly GroupRow[] =>
  sortRows(rows, ({ recencyAt, unreadAt }) =>
    unreadAt === null ? { rank: 1, newestAt: recencyAt } : { rank: 0, newestAt: unreadAt },
  );

/**
 * Returns the rows `show` keeps, in their order. `hideWorking` drops the rows
 * in the `working` tier, so a working row that waits or is unread stays.
 * `needsMe` keeps only the `waiting` and `unread` tiers. The row with the key
 * `openKey` always stays, so the thread the user is in never disappears.
 */
export const filterRowsByShow = (
  rows: readonly GroupRow[],
  show: SidebarShow,
  openKey: string | null,
): readonly GroupRow[] =>
  show === "all"
    ? rows
    : rows.filter((row) => {
        if (row.key === openKey) return true;
        const { tier } = row.attention;
        return show === "hideWorking"
          ? tier !== "working"
          : tier === "waiting" || tier === "unread";
      });

/** The project the rail zoomed the sidebar in on: its id, or `null` for the threads in no project. */
export interface ProjectZoom {
  readonly projectId: string | null;
}

/**
 * Returns the projects the sidebar's thread rows are narrowed to, `null` among
 * them for the threads in no project, or `null` for every project.
 *
 * A zoom shows its one project, whatever the filter holds. Without one, the
 * filter decides, and an empty filter is every project. A project that no
 * longer exists (not in `listedProjectIds`) is dropped from both, so a zoom
 * on it falls back to the filter, and a filter of only such projects shows
 * every project.
 */
export const decideShownProjects = (
  filter: readonly (string | null)[],
  zoom: ProjectZoom | null,
  listedProjectIds: ReadonlySet<string>,
): ReadonlySet<string | null> | null => {
  const exists = (projectId: string | null): boolean =>
    projectId === null || listedProjectIds.has(projectId);
  if (zoom !== null && exists(zoom.projectId)) return new Set([zoom.projectId]);
  const shown = new Set(filter.filter(exists));
  return shown.size === 0 ? null : shown;
};

/**
 * Returns the rows in the projects `shown` holds, in their order, or `rows`
 * itself when `shown` is `null`. The row that holds the session `selectedId`
 * always stays, so the thread the user is in never disappears.
 */
export const narrowRowsByProject = (
  rows: readonly GroupRow[],
  shown: ReadonlySet<string | null> | null,
  selectedId: string | null,
): readonly GroupRow[] =>
  shown === null ? rows : rows.filter((row) => isRowShown(row, shown, selectedId));

const isRowShown = (
  row: GroupRow,
  shown: ReadonlySet<string | null>,
  selectedId: string | null,
): boolean =>
  shown.has(row.projectId) || row.members.some((member) => member.sessionId === selectedId);

/**
 * Returns how many rows not marked Done a narrowing to the projects in
 * `shown` hides. The open thread's row, which `narrowRowsByProject` keeps,
 * is not hidden.
 */
export const countHiddenRows = (
  rows: readonly GroupRow[],
  shown: ReadonlySet<string | null>,
  selectedId: string | null,
): number => {
  let hidden = 0;
  for (const row of rows) {
    if (row.doneAt === null && !isRowShown(row, shown, selectedId)) hidden++;
  }
  return hidden;
};

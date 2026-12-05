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
import type { GroupMember, GroupRow } from "./group-row";

/** The user's three sidebar choices, each at its default when the user has not set it. */
export interface SidebarPreferences {
  /** How the rows are grouped: by what each needs (`state`, the default) or under their project. */
  readonly grouping: SidebarGrouping;
  /** Which rows show: all of them (the default), all but working ones, or only those that need the user. */
  readonly show: SidebarShow;
  /** Whether the Working shelf is unfolded. It starts folded. */
  readonly workingOpen: boolean;
}

/** Returns the sidebar choices in the user settings, with the default for each one that is unset. */
export const readSidebarPreferences = (user: SettingsState["user"]): SidebarPreferences => ({
  grouping: user["ui.sidebar.grouping"] ?? "state",
  show: user["ui.sidebar.show"] ?? "all",
  workingOpen: user["ui.sidebar.workingOpen"] ?? false,
});

/**
 * How much a row needs the user, the most first: `waiting` (a counted session
 * waits), `unread` (a result the user has not seen), `rest`, and `working`
 * (the agents are working, and nothing waits or is unread).
 */
export type AttentionTier = "waiting" | "unread" | "rest" | "working";

const TIER_RANK: Readonly<Record<AttentionTier, number>> = {
  waiting: 0,
  unread: 1,
  rest: 2,
  working: 3,
};

/** What decides a row's place in the sidebar. Times are milliseconds since the epoch. */
export interface RowAttention {
  readonly tier: AttentionTier;
  /**
   * The later of when the group last started and when its counted sessions,
   * and its ended Agent sessions while the row is live, last ended a turn.
   */
  readonly recencyAt: number;
  /** The newest turn end among the sessions that make the row unread, or `null` when the row is not unread. */
  readonly unreadAt: number | null;
}

/** Returns the time in `at` as milliseconds, or `-Infinity` for none. */
const parseTime = (at: string | null): number => (at === null ? -Infinity : Date.parse(at));

/**
 * Describes a row's place in the order: its tier, and the two times the tiers
 * order by. A row is live while it has a counted session. A Done Thread never
 * counts toward either time, and an ended Agent session counts only while the
 * row is live, the same rule that makes a row unread.
 */
export const describeRowAttention = (row: GroupRow): RowAttention => {
  const live = row.members.some((member) => member.counted);
  const counts = (member: GroupMember): boolean =>
    member.counted || (live && member.kind === "agent");
  const turnEnds = row.members.filter(counts).map((member) => parseTime(member.turnEndedAt));
  const unreadEnds = row.members
    .filter((member) => member.unread && counts(member))
    .map((member) => parseTime(member.turnEndedAt));
  const tier: AttentionTier =
    row.ask !== null
      ? "waiting"
      : row.unread
        ? "unread"
        : row.pose === "working"
          ? "working"
          : "rest";
  return {
    tier,
    recencyAt: Math.max(Date.parse(row.lastStartedAt), ...turnEnds),
    unreadAt: row.unread ? Math.max(...unreadEnds) : null,
  };
};

/** Compares two strings by code unit, returning a negative, zero or positive number as `sort` expects. */
export const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Returns `rows` sorted by `place`'s rank, then newest first by its date, then
 * by key.
 */
const sortRows = (
  rows: readonly GroupRow[],
  place: (attention: RowAttention) => { readonly rank: number; readonly newestAt: number },
): readonly GroupRow[] =>
  rows
    .map((row) => ({ row, ...place(describeRowAttention(row)) }))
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
export const orderRowsByAttention = (rows: readonly GroupRow[]): readonly GroupRow[] =>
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
export const orderRowsUnreadFirst = (rows: readonly GroupRow[]): readonly GroupRow[] =>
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
        const { tier } = describeRowAttention(row);
        return show === "hideWorking"
          ? tier !== "working"
          : tier === "waiting" || tier === "unread";
      });

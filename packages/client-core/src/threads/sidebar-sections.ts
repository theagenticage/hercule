/**
 * Applies the user's choices to a `SessionPresentation`: which rows the
 * desktop sidebar shows, in which order, how many more each section hides
 * behind its "more" row, and which lines an unfolded row draws.
 *
 * - Waiting on you shows the first 3 entries of `listWaiting`. No choice
 *   below changes it.
 * - Pinned, below it in both groupings, holds the groups the user pinned
 *   (`GroupRow.pinnedAt`), the one pinned first at the top, so a new pin goes
 *   to the bottom and no pinned row moves by itself. A pinned group is in no
 *   other list of the body, whatever its agents do, and the Show choice never
 *   hides it. While it waits it is in Waiting on you as well. A pinned group
 *   that is snoozed or done is on that shelf instead, and comes back to
 *   Pinned when it wakes or is reopened.
 * - The By state grouping (the default) follows Waiting on you with one
 *   Threads list of every group that is not done and not working, with no
 *   cap: the groups with a result the user has not seen first, the one that
 *   ended a turn last first, then every other group by `recencyAt`, newest
 *   first. A waiting group is in Waiting on you instead, unless it is open
 *   or also holds an unseen result. The groups whose agents work and
 *   have nothing for the user are in the Working shelf below, which is
 *   folded until the user unfolds it. A folded shelf shows only the open row.
 * - The By project grouping follows it with one section per project. A
 *   project shows at most 5 groups, picked and drawn in the order of
 *   `orderByTier`: waiting, then unread, then the rest, then working,
 *   and the most recent first inside a tier. The groups in no project are
 *   capped the same way. A section the user expanded shows every group, and
 *   says it can be collapsed again once the cap would hide some.
 * - The Show choice, in both groupings, drops the live groups that work with
 *   nothing for the user (`hideWorking`), or every live group that neither
 *   waits nor holds an unseen result (`needsMe`), and with `needsMe` it also
 *   closes the Done shelf, which `hideWorking` never touches. The
 *   group that holds the open session is always shown, so a project's list
 *   shows at most one more group than the cap, and a shelf that holds it
 *   shows it alone.
 * - A snoozed group (`isRowSnoozed`) is in none of the lists above: it is in
 *   the Snoozed shelf between the body and the Done shelf, the soonest wake
 *   first, then those snoozed until news, the latest snoozed first. The shelf
 *   is folded until the user unfolds it, and a folded shelf shows only the
 *   open row. Every Show choice keeps it, but `needsMe`, which closes it
 *   as it closes the Done shelf, for the open row.
 * - A group is in the lists above until it is done: every Thread marked Done
 *   and every Agent session ended. The Done shelf at the bottom lists the
 *   done groups, closed until the user opens it, then 10 at a time and 25
 *   more on each press, the most recently done first.
 * - An unfolded row draws a line for each session, with the quiet ones
 *   folded into one "n quiet" line.
 *
 * The order never depends on a session's `activityAt`, which moves while an
 * agent streams, so no row moves until an agent ends a turn or a group
 * starts.
 */
import { compareText } from "../compare-text";
import type { Waiting } from "../waiting";
import type { GroupMember, GroupRow } from "./group-row";
import { decideGroupProjectId, type DraftPlace } from "./groups";
import { orderGroupProjectIds } from "./session-groups";
import type { SessionPresentation } from "./session-presentation";
import { isRowSnoozed } from "./snooze";
import {
  filterRowsByShow,
  narrowRowsByProject,
  orderByTier,
  orderUnreadFirst,
  type SidebarPreferences,
} from "./sidebar-order";

/** How many entries Waiting on you shows before it is expanded. */
const WAITING_LIMIT = 3;

/** How many done groups the Done shelf shows when the user opens it. */
export const DONE_SHELF_LIMIT = 10;

/** How many more done groups each press of the shelf's "Show 25 more" row shows. */
export const DONE_SHELF_STEP = 25;

/** How many groups a project picks by priority before it is expanded. */
const PROJECT_LIMIT = 5;

/** Which sections the user has expanded to show every group. */
export interface ExpandedSections {
  /** Whether Waiting on you shows every entry. */
  readonly waiting: boolean;
  /** The expanded projects, by id. `null` stands for the groups that belong to no project. */
  readonly projectIds: ReadonlySet<string | null>;
}

/** What the user chose, which `selectSidebar` applies to the presentation. */
export interface SidebarChoices {
  /** The time now, in epoch milliseconds, which decides whether a snooze has ended. */
  readonly now: number;
  /** The entries of Waiting on you, as `listWaiting` returns them. */
  readonly waiting: readonly Waiting[];
  /**
   * The session id of the session the user has open, or `null`. It may belong
   * to a Done Thread, which is why its group's shelf row always shows.
   */
  readonly selectedId: string | null;
  /**
   * The session the unread latch holds, or `null`: the open session the user
   * marked unread, while its transcript is on screen. It is the one open session whose unread mark
   * is drawn, until the user leaves it.
   */
  readonly unreadLatchId: string | null;
  /** Where the draft being written will go, or `null`. */
  readonly draft: DraftPlace | null;
  /** The sections whose "more" row the user pressed. */
  readonly expanded: ExpandedSections;
  /** How many done groups the Done shelf shows, or `null` while it is closed. */
  readonly doneShelfLimit: number | null;
  /** The keys of the groups the user unfolded. */
  readonly unfolded: ReadonlySet<string>;
  /** The keys of the groups whose "n quiet" line the user pressed. */
  readonly quietShown: ReadonlySet<string>;
  /** The session last open in each group, by the group's key. */
  readonly lastOpen: ReadonlyMap<string, string>;
  /** How the user chose to group and filter the rows. */
  readonly preferences: SidebarPreferences;
  /**
   * The projects the thread rows are narrowed to, as `decideShownProjects`
   * returns them, or `null` for every project. Waiting on you is never narrowed.
   */
  readonly shownProjects: ReadonlySet<string | null> | null;
}

/** One line of an unfolded row: a session, or the "n quiet" line that stands for several. */
export type SidebarLine =
  | {
      readonly kind: "member";
      readonly member: GroupMember;
      /** Whether the line is drawn unread: `GroupMember.unread`, except for the open session unless the user marked it unread. */
      readonly unread: boolean;
    }
  | { readonly kind: "quiet"; readonly count: number };

/** A group's row as the sidebar shows it, with the choices applied. */
export interface SidebarRow {
  readonly row: GroupRow;
  /**
   * The session a click opens: the open session while the group holds it,
   * else the session last open in the group while the group still holds it,
   * else the group's lead.
   */
  readonly openId: string;
  /** Whether the session `openId` has a colleague in the Office, which decides where a click opens it. */
  readonly seated: boolean;
  /**
   * Whether the row is drawn unread: one of its sessions is unread
   * (`GroupMember.unread`) and is not the open session, so the open session
   * alone never marks the row but a partner beside it does. The one exception
   * is the open session the user marked unread (`unreadLatchId`).
   */
  readonly unread: boolean;
  /** Whether the row is unfolded: the user unfolded it, and it has more than one session. */
  readonly unfolded: boolean;
  /** The lines under the row, or none while it is folded. */
  readonly lines: readonly SidebarLine[];
}

/** The Waiting on you section. */
export interface WaitingSection {
  /** The sessions and assistants it shows, newest activity first. */
  readonly rows: readonly Waiting[];
  /** How many entries it hides: the number on its "more" row, or 0 for none. */
  readonly hiddenCount: number;
  /** Whether the user expanded it and the cap would hide some entries, so a "Show fewer" row collapses it again. */
  readonly canCollapse: boolean;
}

/** A project's section: the rows it shows, and what it hides. */
export interface ProjectSection {
  /** `null` for the groups that belong to no project. */
  readonly projectId: string | null;
  /** Whether the draft being written sits in this project, so its row is drawn first. */
  readonly holdsDraft: boolean;
  /** The groups it shows, in the order of the group rows. */
  readonly rows: readonly SidebarRow[];
  /** How many groups it hides: the number on its "more" row, or 0 for none. */
  readonly hiddenCount: number;
  /** Whether the user expanded it and the cap would hide some groups, so a "Show fewer" row collapses it again. */
  readonly canCollapse: boolean;
  /**
   * How many counted sessions of the section's groups wait on the user, shown
   * or hidden: the number in the header's "2 need you". The rows only say it one
   * at a time, so a capped project would otherwise hide a session that needs
   * the user.
   */
  readonly waitingCount: number;
}

/** A row of the Done shelf: a group that is done, with the time it was. */
export type DoneShelfRow = SidebarRow & { readonly doneAt: string };

/** The Done shelf at the bottom of the desktop sidebar. */
export interface DoneShelf {
  /** How many groups are done and not hidden by the Show choice: the number in the shelf's header. */
  readonly count: number;
  /**
   * Whether the shelf is open: the user opened it and the Show choice does
   * not close it. A closed shelf shows at most the open row, and its heading
   * draws no "Archive all", so that never archives a row the shelf hides.
   */
  readonly open: boolean;
  /** The groups the shelf shows, the most recently done first. */
  readonly rows: readonly DoneShelfRow[];
  /** How many done groups the open shelf hides behind its "more" row, or 0 for none. */
  readonly hiddenCount: number;
}

/** The Threads list of the By state grouping: every group that is not done and not working. */
export interface ThreadsSection {
  /** Whether a Draft Thread is being written, so its row is drawn first. */
  readonly holdsDraft: boolean;
  /** The groups, in the order of `orderUnreadFirst`. */
  readonly rows: readonly SidebarRow[];
}

/** The Working shelf of the By state grouping: the groups whose agents work and have nothing for the user. */
export interface WorkingShelf {
  /** How many groups the shelf holds, shown or hidden: the number in its header. */
  readonly count: number;
  /** Whether the user unfolded the shelf. */
  readonly open: boolean;
  /** The groups it shows, the most recent first: all of them while it is open, else only the open row. */
  readonly rows: readonly SidebarRow[];
}

/** The Snoozed shelf, between the body and the Done shelf of the sidebar. */
export interface SnoozedShelf {
  /** How many groups are snoozed and not hidden by the Show choice: the number in the shelf's header. */
  readonly count: number;
  /** Whether the shelf is unfolded: the user unfolded it and the Show choice does not close it. */
  readonly open: boolean;
  /**
   * The groups the shelf shows: all of them while it is open, else only the
   * open row. The soonest wake first, then those snoozed until news, the
   * latest snoozed first, and ties by key.
   */
  readonly rows: readonly SidebarRow[];
}

/**
 * What the sidebar draws between Pinned and the Snoozed shelf, which
 * depends on how the user groups the rows (`SidebarPreferences.grouping`).
 */
export type SidebarBody =
  | {
      readonly grouping: "state";
      readonly threads: ThreadsSection;
      /** `null` when no group works, because the shelf is then not drawn. */
      readonly working: WorkingShelf | null;
    }
  | {
      readonly grouping: "project";
      /** One section per project, in the order described at `buildProjectSections`. */
      readonly projects: readonly ProjectSection[];
    };

/** What the sidebar draws, top to bottom: Waiting on you, Pinned, the body, the Snoozed shelf, the Done shelf. */
export interface SidebarView {
  /** `null` when nothing is waiting, because the section is then not drawn. */
  readonly waiting: WaitingSection | null;
  /** The pinned groups that are neither snoozed nor done, the one pinned first at the top. */
  readonly pinned: readonly SidebarRow[];
  readonly body: SidebarBody;
  /** `null` when the shelf has nothing to draw: no group is snoozed, or `needsMe` closes the shelf and the open row is not in it. */
  readonly snoozed: SnoozedShelf | null;
  readonly doneShelf: DoneShelf;
  /** The key of the group that holds the open session, shown or not, or `null` when it is in none. */
  readonly openGroupKey: string | null;
}

/**
 * Returns a project's capped rows: the first few of `ordered`, plus the open
 * row, which is `undefined` when the open session is in none.
 */
const pickProjectRows = (
  ordered: readonly GroupRow[],
  openRow: GroupRow | undefined,
): readonly GroupRow[] => ordered.filter((row, index) => index < PROJECT_LIMIT || row === openRow);

/**
 * Returns the project sections, in the order the sidebar lists them:
 *
 * - the groups with no project last, even when they hold the draft;
 * - otherwise the project that holds the draft being written first;
 * - otherwise in the order of `orderGroupProjectIds`: by when the project's
 *   newest group started, newest first, and projects that tie by project id.
 *
 * `rows` is every group that is not done, which decides the projects' order
 * whatever the Show choice is; `shownRows` is those the Show choice keeps. A
 * project with none of them is not listed. The draft's project is listed even
 * when it holds no group yet. A draft for a project the list does not hold
 * sits with the groups of no project, as that project's groups do.
 */
const buildProjectSections = (
  rows: readonly GroupRow[],
  shownRows: readonly GroupRow[],
  { listedProjectIds }: SessionPresentation,
  { draft, expanded }: SidebarChoices,
  openRow: GroupRow | undefined,
  showRow: (row: GroupRow) => SidebarRow,
): readonly ProjectSection[] => {
  const draftProjectId =
    draft === null ? undefined : decideGroupProjectId(draft.projectId, listedProjectIds);
  const rowsByProject = new Map<string | null, GroupRow[]>();
  for (const row of shownRows) {
    const held = rowsByProject.get(row.projectId);
    if (held === undefined) rowsByProject.set(row.projectId, [row]);
    else held.push(row);
  }
  const projectIds = [...orderGroupProjectIds(rows)];
  if (draftProjectId !== undefined && !projectIds.includes(draftProjectId))
    projectIds.push(draftProjectId);

  // The sort is stable, so projects the two rules do not separate keep their newest-first order.
  return projectIds
    .filter((projectId) => projectId === draftProjectId || rowsByProject.has(projectId))
    .toSorted(
      (a, b) =>
        Number(a === null) - Number(b === null) ||
        Number(b === draftProjectId) - Number(a === draftProjectId),
    )
    .map((projectId) => {
      const held = orderByTier(rowsByProject.get(projectId) ?? []);
      const capped = pickProjectRows(held, openRow);
      const isExpanded = expanded.projectIds.has(projectId);
      const shown = isExpanded ? held : capped;
      return {
        projectId,
        holdsDraft: projectId === draftProjectId,
        rows: shown.map(showRow),
        hiddenCount: held.length - shown.length,
        canCollapse: isExpanded && capped.length < held.length,
        waitingCount: held.reduce(
          (sum, row) => sum + row.members.filter((member) => member.dot === "waiting").length,
          0,
        ),
      };
    });
};

/**
 * Returns the body of the By state grouping from `rows`, the groups that are
 * not done and that the Show choice keeps:
 *
 * - the Threads list holds every group that neither works nor waits, and a
 *   waiting group that is open or unread, in the order of
 *   `orderUnreadFirst`, with no cap;
 * - the Working shelf holds the groups whose agents work, the most recent
 *   first, and is `null` when there are none. While it is folded it shows
 *   only the open row.
 */
const buildStateBody = (
  rows: readonly GroupRow[],
  { draft, preferences }: SidebarChoices,
  openRow: GroupRow | undefined,
  showRow: (row: GroupRow) => SidebarRow,
): SidebarBody => {
  // The Working shelf is in the order of a project's list: every row in it has the same tier.
  const working = orderByTier(rows.filter((row) => row.attention.tier === "working"));
  const { workingOpen } = preferences;
  // A waiting group is listed in Waiting on you, so Threads leaves it out,
  // and nothing shows twice. It stays when it also holds an unseen result,
  // which Waiting on you does not show, and when it is open, because the
  // open row always shows.
  const inThreads = (row: GroupRow): boolean => {
    const { tier } = row.attention;
    return tier === "waiting" ? row.unread || row === openRow : tier !== "working";
  };
  return {
    grouping: "state",
    threads: {
      holdsDraft: draft !== null,
      rows: orderUnreadFirst(rows.filter(inThreads)).map(showRow),
    },
    working:
      working.length === 0
        ? null
        : {
            count: working.length,
            open: workingOpen,
            rows: working.filter((row) => workingOpen || row === openRow).map(showRow),
          },
  };
};

/**
 * Returns the Done shelf: every done group, the most recently done first,
 * with ties in key order.
 *
 * - `rows` is the done groups the Show choice keeps.
 * - `limit` is how many the shelf shows, or `null` while it is closed.
 * - The open row is always shown, even when the shelf is closed or the group
 *   is beyond `limit`, so the open session always has a row.
 * - `hiddenCount` counts the groups past `limit`. A closed shelf hides them
 *   all behind its header, not behind a "more" row, so it is 0 then.
 */
const buildDoneShelf = (
  rows: readonly GroupRow[],
  limit: number | null,
  openRow: GroupRow | undefined,
  showRow: (row: GroupRow) => SidebarRow,
): DoneShelf => {
  const done = rows.flatMap((row) => (row.doneAt === null ? [] : [{ row, doneAt: row.doneAt }]));
  const toShelfRow = ({ row, doneAt }: (typeof done)[number]): DoneShelfRow => ({
    ...showRow(row),
    doneAt,
  });
  // A closed shelf shows at most the open row, so it needs no order.
  if (limit === null) {
    return {
      count: done.length,
      open: false,
      rows: done.filter((each) => each.row === openRow).map(toShelfRow),
      hiddenCount: 0,
    };
  }
  const sorted = done.toSorted(
    (a, b) => Date.parse(b.doneAt) - Date.parse(a.doneAt) || compareText(a.row.key, b.row.key),
  );
  const shown = sorted.filter((each, index) => index < limit || each.row === openRow);
  return {
    count: sorted.length,
    open: true,
    rows: shown.map(toShelfRow),
    hiddenCount: sorted.length - shown.length,
  };
};

/**
 * Orders the shelf: timed snoozes first, the soonest wake first; then those
 * until news, the latest snoozed first; ties by key.
 */
const compareSnoozes = (a: GroupRow, b: GroupRow): number => {
  const [first, second] = [a.snooze!, b.snooze!];
  return (
    Number(first.until === null) - Number(second.until === null) ||
    (first.until === null
      ? Date.parse(second.at) - Date.parse(first.at)
      : Date.parse(first.until) - Date.parse(second.until!)) ||
    compareText(a.key, b.key)
  );
};

/**
 * Returns the Snoozed shelf, or `null` when it would draw nothing.
 *
 * - `rows` is the snoozed groups (`isRowSnoozed`), so each has a snooze.
 * - `open` is whether the shelf is unfolded. A folded shelf shows only the
 *   open row, so the open session always has a row.
 */
const buildSnoozedShelf = (
  rows: readonly GroupRow[],
  open: boolean,
  openRow: GroupRow | undefined,
  showRow: (row: GroupRow) => SidebarRow,
): SnoozedShelf | null => {
  if (rows.length === 0) return null;
  const sorted = rows.toSorted(compareSnoozes);
  return {
    count: sorted.length,
    open,
    rows: sorted.filter((row) => open || row === openRow).map(showRow),
  };
};

/** Orders the pinned rows: the one pinned first at the top, ties by key. */
const comparePins = (a: GroupRow, b: GroupRow): number =>
  Date.parse(a.pinnedAt!) - Date.parse(b.pinnedAt!) || compareText(a.key, b.key);

/**
 * Checks whether the sidebar draws `member`'s unread mark: it is unread, and it
 * is not the open session, unless the user marked it unread while it was open.
 */
const drawsUnread = (
  member: GroupMember,
  selectedId: string | null,
  unreadLatchId: string | null,
): boolean =>
  member.unread && (member.sessionId !== selectedId || member.sessionId === unreadLatchId);

/**
 * Returns the lines an unfolded row draws, one per session in the group's
 * order, with the quiet ones folded into one "n quiet" line when more than
 * two are quiet and at least one other line would still show. A session is
 * quiet when it neither waits nor works; a Done Thread and an ended Agent
 * session are quiet. A group whose sessions are all quiet shows every line,
 * because a lone "n quiet" line would only make the user press again.
 *
 * The open session always has a line of its own and is not counted among the
 * quiet ones, and neither is a session whose line carries the unread mark.
 * `quietShown` is true when the user pressed the "n quiet" line, which shows
 * every session.
 */
const listLines = (
  row: GroupRow,
  selectedId: string | null,
  unreadLatchId: string | null,
  quietShown: boolean,
): readonly SidebarLine[] => {
  const quiet = new Set(
    row.members
      .filter(
        (member) => member.dot === "quiet" && member.sessionId !== selectedId && !member.unread,
      )
      .map((member) => member.sessionId),
  );
  const folds = quiet.size > 2 && !quietShown && quiet.size < row.members.length;
  const lines = (
    folds ? row.members.filter((member) => !quiet.has(member.sessionId)) : row.members
  ).map((member): SidebarLine => ({
    kind: "member",
    member,
    unread: drawsUnread(member, selectedId, unreadLatchId),
  }));
  return folds ? [...lines, { kind: "quiet", count: quiet.size }] : lines;
};

/**
 * Returns the id of the session a click on `row` opens: the open session
 * when the group holds it, else the session last open in the group while the
 * group still holds it, else the group's lead.
 */
const pickOpenId = (
  row: GroupRow,
  selectedId: string | null,
  lastOpen: ReadonlyMap<string, string>,
): string =>
  [selectedId, lastOpen.get(row.key)].find(
    (id): id is string => id != null && row.members.some((member) => member.sessionId === id),
  ) ?? row.leadId;

/**
 * Returns what the desktop sidebar draws for `presentation` under the user's
 * `choices`, top to bottom: Waiting on you (`waiting` is `listWaiting`'s
 * output, a Done Thread's entry included, because a question never hides),
 * the pinned groups, the body, which is the Threads list and the Working shelf
 * or one section per project (`preferences.grouping`), the Snoozed shelf and
 * the Done shelf.
 *
 * Every decision is made here: which rows show, their order, the session a
 * row opens and whether the Office seats it, which lines an unfolded row
 * draws. The desktop only lays the result out.
 */
export const selectSidebar = (
  presentation: SessionPresentation,
  choices: SidebarChoices,
): SidebarView => {
  const {
    waiting,
    selectedId,
    doneShelfLimit,
    unfolded,
    quietShown,
    lastOpen,
    preferences,
    unreadLatchId,
  } = choices;
  const { seatedIds } = presentation;
  const groupRows = narrowRowsByProject(presentation.groupRows, choices.shownProjects, selectedId);
  const openRow =
    selectedId === null
      ? undefined
      : groupRows.find((row) => row.members.some((member) => member.sessionId === selectedId));
  const showRow = (row: GroupRow): SidebarRow => {
    const openId = pickOpenId(row, selectedId, lastOpen);
    const isUnfolded = row.summary !== null && unfolded.has(row.key);
    return {
      row,
      openId,
      seated: seatedIds.has(openId),
      unread: row.members.some((member) => drawsUnread(member, selectedId, unreadLatchId)),
      unfolded: isUnfolded,
      lines: isUnfolded ? listLines(row, selectedId, unreadLatchId, quietShown.has(row.key)) : [],
    };
  };
  const keepShown = (rows: readonly GroupRow[]): readonly GroupRow[] =>
    filterRowsByShow(rows, preferences.show, openRow?.key ?? null);
  const live = groupRows.filter((row) => row.doneAt === null);
  const isSnoozed = (row: GroupRow): boolean => isRowSnoozed(row, choices.now);
  // The Show choice never touches the rows that stay awake, but for `needsMe` it
  // closes the Snoozed shelf, which keeps the open row, as the Done shelf does.
  const shownSnoozed = live.filter(
    (row) => isSnoozed(row) && (preferences.show !== "needsMe" || row === openRow),
  );
  const awake = live.filter((row) => !isSnoozed(row));
  const shownLive = keepShown(awake.filter((row) => row.pinnedAt === null));
  const shownWaiting = choices.expanded.waiting ? waiting : waiting.slice(0, WAITING_LIMIT);
  return {
    waiting:
      waiting.length === 0
        ? null
        : {
            rows: shownWaiting,
            hiddenCount: waiting.length - shownWaiting.length,
            canCollapse: choices.expanded.waiting && waiting.length > WAITING_LIMIT,
          },
    pinned: awake
      .filter((row) => row.pinnedAt !== null)
      .toSorted(comparePins)
      .map(showRow),
    body:
      preferences.grouping === "state"
        ? buildStateBody(shownLive, choices, openRow, showRow)
        : {
            grouping: "project",
            projects: buildProjectSections(
              live,
              shownLive,
              presentation,
              choices,
              openRow,
              showRow,
            ),
          },
    snoozed: buildSnoozedShelf(
      shownSnoozed,
      preferences.show !== "needsMe" && preferences.snoozedOpen,
      openRow,
      showRow,
    ),
    doneShelf: buildDoneShelf(
      // Only "Only what needs me" touches the Done shelf: it hides it, but for
      // the open row. A done group that still runs keeps its working pose, so
      // "Hide working" must not take it out of its shelf.
      groupRows.filter(
        (row) => row.doneAt !== null && (preferences.show !== "needsMe" || row === openRow),
      ),
      preferences.show === "needsMe" ? null : doneShelfLimit,
      openRow,
      showRow,
    ),
    openGroupKey: openRow?.key ?? null,
  };
};

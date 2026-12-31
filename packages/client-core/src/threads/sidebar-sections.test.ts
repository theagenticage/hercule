/**
 * Tests what `selectSidebar` does with the user's sidebar choices:
 *
 * - By state: one Threads list, unread rows first and then the rest by when
 *   they last ended a turn or started, with no cap, and a Working shelf that
 *   is folded until the user unfolds it;
 * - By project: the cap picks and the section draws in the order of
 *   attention, and the projects keep their order whatever the Show choice is;
 * - the Show choice, in both groupings and on the Done shelf, which always
 *   keeps the open row;
 * - the projects shown, in both groupings and with every Show choice, on the
 *   Working, Snoozed and Done shelves too, never on Waiting on you, and
 *   always keeping the open row;
 * - the order does not move while an agent streams.
 *
 * Rows come from `prepareSessionPresentation`, as the sidebar gets them, from
 * Threads in no workspace, so each Thread is a group of its own.
 */
import type { OpenRequest, Session } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { ANTHROPIC_IDENTITY, buildProviderAccount } from "../providers.testing";
import type { Waiting } from "../waiting";
import { prepareSessionPresentation } from "./session-presentation";
import type { SidebarPreferences } from "./sidebar-order";
import {
  selectSidebar,
  type ProjectSection,
  type SidebarChoices,
  type SidebarRow,
  type SidebarView,
} from "./sidebar-sections";
import {
  MOSS,
  OPS_PROJECT,
  PRIMARY,
  THREAD_3F1,
  WEBSHOP,
  WEBSHOP_PROJECT,
  buildSession,
} from "./workspaces.testing";

/** Returns a timestamp `minute` minutes after 09:00. */
const at = (minute: number): string =>
  new Date(Date.parse("2026-09-10T09:00:00.000Z") + minute * 60_000).toISOString();

const ask: OpenRequest = {
  requestId: "r-1",
  itemId: "tool-1",
  decisions: ["allow", "deny"],
  kind: "command_approval",
  detail: { command: "git push" },
};

const BUSY: Partial<Session> = { status: "busy" };
const WAITING: Partial<Session> = { openRequests: [ask] };

/** The fields of a session whose agent ended a turn at minute `ended`, which the user saw through minute `seen`. */
const turn = (ended: number, seen: number): Partial<Session> => ({
  lastTurnEndedAt: at(ended),
  seenThroughAt: at(seen),
});

/** The fields of a Thread the user marked Done at minute `minute`. */
const done = (minute: number): Partial<Session> => ({ done: { at: at(minute), by: "user" } });

/** Returns a Thread in no workspace, so a group of its own, created at `created` minutes. */
const thread = (id: string, created: number, over: Partial<Session> = {}): Session =>
  buildSession({
    id,
    projectId: WEBSHOP_PROJECT.id,
    createdAt: at(created),
    lastActivityAt: at(created),
    ...over,
  });

const BY_STATE: SidebarPreferences = {
  grouping: "state",
  show: "all",
  workingOpen: false,
  snoozedOpen: false,
  projects: [],
};
const BY_PROJECT: SidebarPreferences = { ...BY_STATE, grouping: "project" };

/** The time the tests select at: minute 60 after 09:00. */
const NOW = Date.parse("2026-09-10T09:00:00.000Z") + 60 * 60_000;

/** Returns the sidebar view of `sessions` under `choices`. */
const select = (sessions: readonly Session[], choices: Partial<SidebarChoices> = {}): SidebarView =>
  selectSidebar(
    prepareSessionPresentation({
      listedSessions: sessions,
      openSession: null,
      projects: [WEBSHOP_PROJECT, OPS_PROJECT],
      workspaces: [PRIMARY, THREAD_3F1],
      resources: [WEBSHOP],
      runners: [MOSS],
      accounts: [buildProviderAccount(ANTHROPIC_IDENTITY)],
    }),
    {
      now: NOW,
      waiting: [],
      selectedId: null,
      unreadLatchId: null,
      draft: null,
      expanded: { waiting: false, projectIds: new Set() },
      doneShelfLimit: null,
      unfolded: new Set(),
      quietShown: new Set(),
      lastOpen: new Map(),
      preferences: BY_STATE,
      shownProjects: null,
      ...choices,
    },
  );

/** Returns the By state body of `view`. Fails when the view is grouped by project. */
const readStateBody = (view: SidebarView) => {
  if (view.body.grouping !== "state") throw new Error("The view is grouped by project.");
  return view.body;
};

/** Returns the project sections of `view`. Fails when the view is grouped by state. */
const readProjects = (view: SidebarView): readonly ProjectSection[] => {
  if (view.body.grouping !== "project") throw new Error("The view is grouped by state.");
  return view.body.projects;
};

/** Returns the leads of `rows`, in order. */
const leads = (rows: readonly SidebarRow[]): string[] => rows.map(({ row }) => row.leadId);

describe("selectSidebar", () => {
  it("draws the unread latch on the open session's row and member line, and keeps order stable while streaming", () => {
    const sameGroup = (session: Session): Session => ({ ...session, workspaceId: "w-1" });
    const grouped = [
      sameGroup(thread("open", 0, turn(10, 1))),
      sameGroup(thread("partner", 1, turn(5, 5))),
    ];
    const readGroup = (unreadLatchId: string | null) =>
      readStateBody(
        select(grouped, {
          selectedId: "open",
          unreadLatchId,
          unfolded: new Set(["workspace:w-1"]),
        }),
      ).threads.rows[0]!;
    const lineMarks = (group: SidebarRow) =>
      group.lines.map((line) => (line.kind === "member" ? line.unread : null));

    expect(readGroup(null).unread).toBe(false);
    expect(lineMarks(readGroup(null))).toEqual([false, false]);
    expect(readGroup("open").unread).toBe(true);
    expect(lineMarks(readGroup("open"))).toEqual([true, false]);

    const listOrders = (sessions: readonly Session[]) => ({
      state: leads(readStateBody(select(sessions)).threads.rows),
      project: readProjects(select(sessions, { preferences: BY_PROJECT })).flatMap((section) =>
        leads(section.rows),
      ),
    });
    const base = [thread("a", 0), thread("b", 1), thread("c", 2)];
    const streaming = base.map((session) =>
      session.id === "a" ? { ...session, lastActivityAt: at(60) } : session,
    );
    expect(listOrders(streaming)).toEqual(listOrders(base));
    expect(listOrders(base).state).toEqual(["c", "b", "a"]);
  });

  it("orders By state Threads: unread first, then recency with key tie-breaking, no cap, excluding working/done/waiting unless open or unread", () => {
    const threadsOf = (sessions: readonly Session[], choices: Partial<SidebarChoices> = {}) =>
      leads(readStateBody(select(sessions, choices)).threads.rows);

    const sameGroup = (session: Session): Session => ({ ...session, workspaceId: "w-1" });
    expect(
      threadsOf([
        sameGroup(thread("lead", 0, { status: "busy", openRequests: [ask] })),
        sameGroup(thread("partner", 1, turn(5, 2))),
        thread("newer-read", 30),
      ]),
    ).toEqual(["lead", "newer-read"]);

    expect(
      threadsOf([
        thread("rest-new", 9),
        thread("unread-old", 0, turn(10, 1)),
        thread("rest-turn", 1, turn(12, 12)),
        thread("unread-new", 2, turn(20, 1)),
        thread("rest-old", 3),
      ]),
    ).toEqual(["unread-new", "unread-old", "rest-turn", "rest-new", "rest-old"]);

    const waitingPair = [thread("old-waiting", 0, WAITING), thread("new-idle", 5)];
    expect(threadsOf(waitingPair)).toEqual(["new-idle"]);
    expect(threadsOf(waitingPair, { selectedId: "old-waiting" })).toEqual([
      "new-idle",
      "old-waiting",
    ]);

    const tied = [thread("b", 0), thread("a", 0), thread("c", 0)];
    expect(threadsOf(tied)).toEqual(threadsOf(tied.toReversed()));
    expect(threadsOf(tied)).toEqual(["a", "b", "c"]);

    expect(
      threadsOf(Array.from({ length: 12 }, (_, index) => thread(`s-${String(index)}`, index))),
    ).toHaveLength(12);

    expect(
      threadsOf([thread("idle", 0), thread("working", 1, BUSY), thread("gone", 2, done(5))]),
    ).toEqual(["idle"]);

    const workingMixed = [
      thread("working-unread", 0, { ...BUSY, ...turn(5, 1) }),
      thread("working-waiting", 1, { ...BUSY, ...WAITING }),
    ];
    expect(threadsOf(workingMixed)).toEqual(["working-unread"]);
    expect(readStateBody(select(workingMixed)).working).toBeNull();

    const draft = { projectId: OPS_PROJECT.id, workspaceId: null, createsWorkspace: false };
    expect(readStateBody(select([thread("a", 0)], { draft })).threads.holdsDraft).toBe(true);
    expect(readStateBody(select([thread("a", 0)])).threads.holdsDraft).toBe(false);
  });

  it("manages the Working shelf: hidden when empty, folded by default with open row visible, ordered by recency when unfolded", () => {
    const sessions = [
      thread("idle", 0),
      thread("older", 1, BUSY),
      thread("newer", 5, BUSY),
      thread("turned", 2, { ...BUSY, lastTurnEndedAt: at(9) }),
    ];

    expect(readStateBody(select([thread("idle", 0)])).working).toBeNull();

    const folded = readStateBody(select(sessions)).working;
    expect(folded).toMatchObject({ count: 3, open: false });
    expect(folded?.rows).toEqual([]);

    const foldedWithOpen = readStateBody(select(sessions, { selectedId: "older" })).working;
    expect(foldedWithOpen?.count).toBe(3);
    expect(leads(foldedWithOpen?.rows ?? [])).toEqual(["older"]);

    const unfolded = readStateBody(
      select(sessions, { preferences: { ...BY_STATE, workingOpen: true } }),
    ).working;
    expect(unfolded?.open).toBe(true);
    expect(leads(unfolded?.rows ?? [])).toEqual(["turned", "newer", "older"]);
  });

  it("orders By project sections by attention with a 5-row cap, keeps open rows, preserves project order, and drops empty projects", () => {
    const byProject = (
      sessions: readonly Session[],
      choices: Partial<SidebarChoices> = {},
    ): readonly ProjectSection[] =>
      readProjects(select(sessions, { preferences: BY_PROJECT, ...choices }));
    const shownIn = (sections: readonly ProjectSection[], projectId: string): string[] =>
      leads(sections.find((section) => section.projectId === projectId)?.rows ?? []);

    const attention = byProject([
      thread("idle-1", 1),
      thread("idle-2", 2),
      thread("idle-3", 3),
      thread("idle-4", 4),
      thread("idle-5", 5),
      thread("working", 9, BUSY),
      thread("unread-old", 0, turn(7, 1)),
      thread("waiting-old", 0, WAITING),
    ]);
    expect(shownIn(attention, WEBSHOP_PROJECT.id)).toEqual([
      "waiting-old",
      "unread-old",
      "idle-5",
      "idle-4",
      "idle-3",
    ]);
    expect(attention[0]?.hiddenCount).toBe(3);

    const withOpen = shownIn(
      byProject(
        [
          ...Array.from({ length: 6 }, (_, index) => thread(`idle-${String(index)}`, index + 1)),
          thread("working", 20, BUSY),
        ],
        { selectedId: "working" },
      ),
      WEBSHOP_PROJECT.id,
    );
    expect(withOpen).toEqual(["idle-5", "idle-4", "idle-3", "idle-2", "idle-1", "working"]);

    // webshop's newest group works, so Hide working drops it; its older group is older than ops'.
    const projectOrderSessions = [
      thread("webshop-working", 9, BUSY),
      thread("webshop-idle", 0),
      thread("ops-idle", 5, { projectId: OPS_PROJECT.id }),
    ];
    const order = (show: SidebarPreferences["show"]) =>
      byProject(projectOrderSessions, { preferences: { ...BY_PROJECT, show } }).map(
        (section) => section.projectId,
      );
    expect(order("all")).toEqual([WEBSHOP_PROJECT.id, OPS_PROJECT.id]);
    expect(order("hideWorking")).toEqual([WEBSHOP_PROJECT.id, OPS_PROJECT.id]);

    const filteredProjects = byProject(
      [
        thread("webshop-idle", 0),
        thread("ops-unread", 1, { projectId: OPS_PROJECT.id, ...turn(5, 1) }),
      ],
      { preferences: { ...BY_PROJECT, show: "needsMe" } },
    );
    expect(filteredProjects.map((section) => section.projectId)).toEqual([OPS_PROJECT.id]);
  });

  it("applies the Show filter across groupings, keeps open rows and Waiting on you, and filters the Done shelf", () => {
    const sessions = [
      thread("waiting", 1, WAITING),
      thread("unread", 2, turn(5, 1)),
      thread("rest", 3),
      thread("working", 4, BUSY),
      thread("working-unread", 5, { ...BUSY, ...turn(6, 1) }),
    ];
    const withShow = (
      grouping: SidebarPreferences["grouping"],
      show: SidebarPreferences["show"],
    ) => ({
      preferences: { ...BY_STATE, grouping, show },
    });
    const shownLeads = (view: SidebarView): string[] =>
      view.body.grouping === "state"
        ? [...leads(view.body.threads.rows), ...leads(view.body.working?.rows ?? [])]
        : view.body.projects.flatMap((section) => leads(section.rows));

    const hideState = select(sessions, withShow("state", "hideWorking"));
    const hideProject = select(sessions, withShow("project", "hideWorking"));
    expect(shownLeads(hideState).toSorted()).toEqual(["rest", "unread", "working-unread"]);
    expect(readStateBody(hideState).working).toBeNull();
    expect(shownLeads(hideProject).toSorted()).toEqual([
      "rest",
      "unread",
      "waiting",
      "working-unread",
    ]);

    const needsState = select(sessions, withShow("state", "needsMe"));
    const needsProject = select(sessions, withShow("project", "needsMe"));
    expect(shownLeads(needsState).toSorted()).toEqual(["unread", "working-unread"]);
    expect(readStateBody(needsState).working).toBeNull();
    expect(shownLeads(needsProject).toSorted()).toEqual(["unread", "waiting", "working-unread"]);

    const hiddenOpen = select(sessions, {
      ...withShow("state", "hideWorking"),
      selectedId: "working",
    });
    const needingOpen = select(sessions, { ...withShow("state", "needsMe"), selectedId: "rest" });
    const groupedOpen = select(sessions, {
      ...withShow("project", "needsMe"),
      selectedId: "rest",
    });
    expect(leads(readStateBody(hiddenOpen).working?.rows ?? [])).toEqual(["working"]);
    expect(leads(readStateBody(needingOpen).threads.rows)).toContain("rest");
    expect(shownLeads(groupedOpen)).toContain("rest");

    const doneSessions = [
      thread("gone-1", 0, done(10)),
      thread("gone-2", 1, done(11)),
      thread("idle", 2),
    ];
    const doneHide = select(doneSessions, {
      ...withShow("state", "hideWorking"),
      doneShelfLimit: 10,
    });
    expect(doneHide.doneShelf).toMatchObject({ count: 2, open: true });
    expect(leads(doneHide.doneShelf.rows)).toEqual(["gone-2", "gone-1"]);

    const doneBusy = select([thread("gone-busy", 0, { ...done(10), status: "busy" })], {
      ...withShow("state", "hideWorking"),
      doneShelfLimit: 10,
    });
    expect(leads(doneBusy.doneShelf.rows)).toEqual(["gone-busy"]);

    const doneNeedsOpen = select(doneSessions, {
      ...withShow("state", "needsMe"),
      doneShelfLimit: 10,
      selectedId: "gone-1",
    });
    expect(doneNeedsOpen.doneShelf).toMatchObject({ count: 1, open: false });
    expect(leads(doneNeedsOpen.doneShelf.rows)).toEqual(["gone-1"]);

    const doneNeedsEmpty = select(doneSessions, {
      ...withShow("state", "needsMe"),
      doneShelfLimit: 10,
    });
    expect(doneNeedsEmpty.doneShelf).toMatchObject({ count: 0, rows: [] });

    const entry: Waiting = {
      kind: "session",
      sessionId: "waiting",
      requestId: "r-1",
      title: "A thread",
      groupKey: "session:waiting",
      groupName: "A thread",
      askerLabel: null,
      question: "Run git push?",
      newestRequestId: "r-1",
      openRequestIds: ["r-1"],
      notificationBody: "Run git push?",
      activityAt: at(1),
    };
    for (const show of ["all", "hideWorking", "needsMe"] as const) {
      const view = select(sessions, { ...withShow("state", show), waiting: [entry] });
      expect(view.waiting?.rows, show).toEqual([entry]);
    }
  });

  it("narrows every list but Waiting on you to the projects shown, keeping the open row", () => {
    const asleep: Partial<Session> = { snoozedAt: at(5), snoozeId: "call-1" };
    const ops = (id: string, created: number, over: Partial<Session> = {}): Session =>
      thread(id, created, { projectId: OPS_PROJECT.id, ...over });
    const sessions = [
      ops("ops-idle", 0),
      ops("ops-busy", 1, BUSY),
      ops("ops-unread", 2, turn(10, 1)),
      ops("ops-asleep", 3, asleep),
      ops("ops-gone", 4, done(12)),
      thread("web-idle", 5),
      thread("web-busy", 6, BUSY),
      thread("web-asleep", 7, asleep),
      thread("web-gone", 8, done(13)),
      thread("loose", 9, { projectId: null }),
    ];
    const entry: Waiting = {
      kind: "session",
      sessionId: "web-idle",
      requestId: "r-1",
      title: "A thread",
      groupKey: "session:web-idle",
      groupName: "A thread",
      askerLabel: null,
      question: "Run git push?",
      newestRequestId: "r-1",
      openRequestIds: ["r-1"],
      notificationBody: "Run git push?",
      activityAt: at(1),
    };
    const readLists = (view: SidebarView) => ({
      body:
        view.body.grouping === "state"
          ? {
              threads: leads(view.body.threads.rows),
              working: leads(view.body.working?.rows ?? []),
            }
          : readProjects(view).map((section) => [section.projectId, leads(section.rows)]),
      snoozed: leads(view.snoozed?.rows ?? []),
      done: leads(view.doneShelf.rows),
      doneCount: view.doneShelf.count,
    });
    const asleepAndGone = { snoozed: ["ops-asleep"], done: ["ops-gone"], doneCount: 1 };
    const noShelves = { snoozed: [], done: [], doneCount: 0 };
    const cases = [
      [
        BY_STATE,
        "all",
        { body: { threads: ["ops-unread", "ops-idle"], working: ["ops-busy"] }, ...asleepAndGone },
      ],
      [
        BY_STATE,
        "hideWorking",
        { body: { threads: ["ops-unread", "ops-idle"], working: [] }, ...asleepAndGone },
      ],
      [BY_STATE, "needsMe", { body: { threads: ["ops-unread"], working: [] }, ...noShelves }],
      [
        BY_PROJECT,
        "all",
        { body: [[OPS_PROJECT.id, ["ops-unread", "ops-idle", "ops-busy"]]], ...asleepAndGone },
      ],
      [
        BY_PROJECT,
        "hideWorking",
        { body: [[OPS_PROJECT.id, ["ops-unread", "ops-idle"]]], ...asleepAndGone },
      ],
      [BY_PROJECT, "needsMe", { body: [[OPS_PROJECT.id, ["ops-unread"]]], ...noShelves }],
    ] as const;

    for (const [preferences, show, expected] of cases) {
      const name = `${preferences.grouping}, ${show}`;
      const choices = {
        preferences: { ...preferences, show, workingOpen: true, snoozedOpen: true },
        doneShelfLimit: 10,
        waiting: [entry],
        shownProjects: new Set([OPS_PROJECT.id]),
      };
      const narrowed = select(sessions, choices);
      expect(readLists(narrowed), name).toEqual(expected);
      expect(narrowed.waiting?.rows, name).toEqual([entry]);

      const open = select(sessions, { ...choices, selectedId: "web-idle" });
      const openLeads =
        open.body.grouping === "state"
          ? leads(open.body.threads.rows)
          : readProjects(open).flatMap((section) => leads(section.rows));
      expect(openLeads, name).toContain("web-idle");
    }
  });

  it("manages the Snoozed shelf across groupings, ordering, folding, open rows, and Show filters", () => {
    const snoozed = (snoozedAt: number, until?: number): Partial<Session> => ({
      snoozedAt: at(snoozedAt),
      snoozeId: "call-1",
      ...(until === undefined ? {} : { snoozedUntil: at(until) }),
    });
    const ASLEEP = snoozed(5);
    const bodyLeads = (view: SidebarView): string[] =>
      view.body.grouping === "state"
        ? [...leads(view.body.threads.rows), ...leads(view.body.working?.rows ?? [])]
        : readProjects(view).flatMap((section) => leads(section.rows));

    for (const [name, preferences] of [
      ["By state", BY_STATE],
      ["By project", BY_PROJECT],
    ] as const) {
      const view = select(
        [thread("awake", 0), thread("asleep", 1, ASLEEP), thread("busy", 2, BUSY)],
        {
          preferences: { ...preferences, snoozedOpen: true, workingOpen: true },
        },
      );
      expect(bodyLeads(view).toSorted(), name).toEqual(["awake", "busy"]);
      expect(leads(view.snoozed!.rows), name).toEqual(["asleep"]);
      expect(view.snoozed!.count, name).toBe(1);
    }

    expect(select([thread("a", 0)]).snoozed).toBeNull();

    const ordered = select(
      [
        thread("news-old", 0, snoozed(5)),
        thread("late", 1, snoozed(5, 200)),
        thread("news-new", 2, snoozed(8)),
        thread("soon-b", 3, snoozed(5, 100)),
        thread("soon-a", 4, snoozed(5, 100)),
      ],
      { preferences: { ...BY_STATE, snoozedOpen: true } },
    );
    expect(leads(ordered.snoozed!.rows)).toEqual([
      "soon-a",
      "soon-b",
      "late",
      "news-new",
      "news-old",
    ]);

    const pair = [thread("a", 0, ASLEEP), thread("b", 1, ASLEEP)];
    expect(select(pair).snoozed).toMatchObject({ count: 2, open: false, rows: [] });
    expect(leads(select(pair, { selectedId: "b" }).snoozed!.rows)).toEqual(["b"]);

    const openSnoozed = select([thread("a", 0, ASLEEP), thread("b", 1)], { selectedId: "a" });
    expect(bodyLeads(openSnoozed)).toEqual(["b"]);
    expect(openSnoozed.openGroupKey).not.toBeNull();

    const open = { snoozedOpen: true };
    expect(
      leads(
        select(pair, { preferences: { ...BY_STATE, ...open, show: "hideWorking" } }).snoozed!.rows,
      ),
    ).toEqual(["a", "b"]);
    const needsMe = { ...BY_STATE, ...open, show: "needsMe" } as const;
    expect(select(pair, { preferences: needsMe }).snoozed).toBeNull();
    expect(select(pair, { preferences: needsMe, selectedId: "a" }).snoozed).toMatchObject({
      count: 1,
      open: false,
      rows: [{ row: { leadId: "a" } }],
    });
  });

  it("keeps pinned groups in Pinned, in the order they were pinned, until they are snoozed or done", () => {
    const pinned = (minute: number): Partial<Session> => ({ pinnedAt: at(minute) });
    const listBody = (view: SidebarView): string[] =>
      view.body.grouping === "state"
        ? [...leads(view.body.threads.rows), ...leads(view.body.working?.rows ?? [])]
        : readProjects(view).flatMap((section) => leads(section.rows));
    const sessions = [
      thread("newest-pin", 0, pinned(9)),
      thread("busy", 1, { ...BUSY, ...pinned(7) }),
      thread("waits", 2, { ...WAITING, ...pinned(8) }),
      thread("asleep", 3, { ...pinned(1), snoozedAt: at(10), snoozeId: "call-1" }),
      thread("gone", 4, { ...pinned(2), ...done(10) }),
      thread("loose", 5),
    ];

    for (const grouping of ["state", "project"] as const) {
      const preferences = { ...BY_STATE, grouping, workingOpen: true, snoozedOpen: true };
      const view = select(sessions, { preferences, doneShelfLimit: 10 });
      expect(leads(view.pinned), grouping).toEqual(["busy", "waits", "newest-pin"]);
      expect(listBody(view), grouping).toEqual(["loose"]);
      expect(leads(view.snoozed!.rows), grouping).toEqual(["asleep"]);
      expect(leads(view.doneShelf.rows), grouping).toEqual(["gone"]);

      for (const show of ["hideWorking", "needsMe"] as const) {
        const filtered = select(sessions, { preferences: { ...preferences, show } });
        expect(leads(filtered.pinned), show).toEqual(["busy", "waits", "newest-pin"]);
      }
    }

    // One pinned Thread pins the row it shares, and the earliest pin places it.
    const shared = { workspaceId: "w-1" };
    const grouped = select([
      thread("lead", 0, shared),
      thread("early", 1, { ...shared, ...pinned(3) }),
      thread("late", 2, { ...shared, ...pinned(9) }),
      thread("alone", 3, pinned(5)),
    ]);
    expect(leads(grouped.pinned)).toEqual(["lead", "alone"]);
  });
});

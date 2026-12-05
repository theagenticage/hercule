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

describe("the open session's unread mark", () => {
  it("is drawn for the open session the user marked unread, on its row and on its line", () => {
    const sameGroup = (session: Session): Session => ({ ...session, workspaceId: "w-1" });
    const sessions = [
      sameGroup(thread("open", 0, turn(10, 1))),
      sameGroup(thread("partner", 1, turn(5, 5))),
    ];
    const readGroup = (unreadLatchId: string | null) =>
      readStateBody(
        select(sessions, {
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
  });
});

describe("By state", () => {
  const threadsOf = (sessions: readonly Session[], choices: Partial<SidebarChoices> = {}) =>
    leads(readStateBody(select(sessions, choices)).threads.rows);

  it("dates a row that waits and is also unread by its unseen turn end, so a newer read row does not outrank it", () => {
    const sameGroup = (session: Session): Session => ({ ...session, workspaceId: "w-1" });
    const sessions = [
      sameGroup(thread("lead", 0, { status: "busy", openRequests: [ask] })),
      sameGroup(thread("partner", 1, turn(5, 2))),
      thread("newer-read", 30),
    ];

    expect(threadsOf(sessions)).toEqual(["lead", "newer-read"]);
  });

  it("lists unread rows first, newest unseen turn end first, then every other row by when it last ended a turn or started", () => {
    const sessions = [
      thread("rest-new", 9),
      thread("unread-old", 0, turn(10, 1)),
      thread("rest-turn", 1, turn(12, 12)),
      thread("unread-new", 2, turn(20, 1)),
      thread("rest-old", 3),
    ];

    expect(threadsOf(sessions)).toEqual([
      "unread-new",
      "unread-old",
      "rest-turn",
      "rest-new",
      "rest-old",
    ]);
  });

  it("leaves a row that waits to Waiting on you, unless it is open or unread", () => {
    const sessions = [thread("old-waiting", 0, WAITING), thread("new-idle", 5)];

    expect(threadsOf(sessions)).toEqual(["new-idle"]);
    expect(threadsOf(sessions, { selectedId: "old-waiting" })).toEqual(["new-idle", "old-waiting"]);
  });

  it("breaks a tie by key, whatever order the sessions were listed in", () => {
    const sessions = [thread("b", 0), thread("a", 0), thread("c", 0)];

    expect(threadsOf(sessions)).toEqual(threadsOf(sessions.toReversed()));
    expect(threadsOf(sessions)).toEqual(["a", "b", "c"]);
  });

  it("shows every row of the list, with no cap", () => {
    const sessions = Array.from({ length: 12 }, (_, index) => thread(`s-${String(index)}`, index));

    expect(threadsOf(sessions)).toHaveLength(12);
  });

  it("keeps working rows and done rows out of the list", () => {
    const sessions = [thread("idle", 0), thread("working", 1, BUSY), thread("gone", 2, done(5))];

    expect(threadsOf(sessions)).toEqual(["idle"]);
  });

  it("lists a working row that holds an unseen result in the list, and one that waits in neither list", () => {
    const sessions = [
      thread("working-unread", 0, { ...BUSY, ...turn(5, 1) }),
      thread("working-waiting", 1, { ...BUSY, ...WAITING }),
    ];

    expect(threadsOf(sessions)).toEqual(["working-unread"]);
    expect(readStateBody(select(sessions)).working).toBeNull();
  });

  it("holds the draft in the list, whichever project it is for", () => {
    const draft = { projectId: OPS_PROJECT.id, workspaceId: null, createsWorkspace: false };

    expect(readStateBody(select([thread("a", 0)], { draft })).threads.holdsDraft).toBe(true);
    expect(readStateBody(select([thread("a", 0)])).threads.holdsDraft).toBe(false);
  });

  describe("the Working shelf", () => {
    const sessions = [
      thread("idle", 0),
      thread("older", 1, BUSY),
      thread("newer", 5, BUSY),
      thread("turned", 2, { ...BUSY, lastTurnEndedAt: at(9) }),
    ];

    it("is not drawn when no row works", () => {
      expect(readStateBody(select([thread("idle", 0)])).working).toBeNull();
    });

    it("starts folded, showing nothing but always carrying how many rows work", () => {
      const { working } = readStateBody(select(sessions));

      expect(working).toMatchObject({ count: 3, open: false });
      expect(working?.rows).toEqual([]);
    });

    it("shows only the open row while folded", () => {
      const { working } = readStateBody(select(sessions, { selectedId: "older" }));

      expect(working?.count).toBe(3);
      expect(leads(working?.rows ?? [])).toEqual(["older"]);
    });

    it("lists its rows by recency while unfolded, whichever way they became recent", () => {
      const { working } = readStateBody(
        select(sessions, { preferences: { ...BY_STATE, workingOpen: true } }),
      );

      expect(working?.open).toBe(true);
      expect(leads(working?.rows ?? [])).toEqual(["turned", "newer", "older"]);
    });
  });
});

describe("By project", () => {
  const byProject = (
    sessions: readonly Session[],
    choices: Partial<SidebarChoices> = {},
  ): readonly ProjectSection[] =>
    readProjects(select(sessions, { preferences: BY_PROJECT, ...choices }));

  const shownIn = (sections: readonly ProjectSection[], projectId: string): string[] =>
    leads(sections.find((section) => section.projectId === projectId)?.rows ?? []);

  it("picks its five rows and draws them by attention: waiting, unread, the rest, working, newest first", () => {
    const sessions = [
      thread("idle-1", 1),
      thread("idle-2", 2),
      thread("idle-3", 3),
      thread("idle-4", 4),
      thread("idle-5", 5),
      thread("working", 9, BUSY),
      thread("unread-old", 0, turn(7, 1)),
      thread("waiting-old", 0, WAITING),
    ];

    const sections = byProject(sessions);

    expect(shownIn(sections, WEBSHOP_PROJECT.id)).toEqual([
      "waiting-old",
      "unread-old",
      "idle-5",
      "idle-4",
      "idle-3",
    ]);
    expect(sections[0]?.hiddenCount).toBe(3);
  });

  it("draws the open row in its place in the order, even when the pick would drop it", () => {
    const sessions = [
      ...Array.from({ length: 6 }, (_, index) => thread(`idle-${String(index)}`, index + 1)),
      thread("working", 20, BUSY),
    ];

    const shown = shownIn(byProject(sessions, { selectedId: "working" }), WEBSHOP_PROJECT.id);

    expect(shown).toEqual(["idle-5", "idle-4", "idle-3", "idle-2", "idle-1", "working"]);
  });

  it("keeps the projects in the order of their newest group, whatever the Show choice drops", () => {
    // webshop's newest group works, so Hide working drops it; its older group is older than ops'.
    const sessions = [
      thread("webshop-working", 9, BUSY),
      thread("webshop-idle", 0),
      thread("ops-idle", 5, { projectId: OPS_PROJECT.id }),
    ];
    const order = (show: SidebarPreferences["show"]) =>
      byProject(sessions, { preferences: { ...BY_PROJECT, show } }).map(
        (section) => section.projectId,
      );

    expect(order("all")).toEqual([WEBSHOP_PROJECT.id, OPS_PROJECT.id]);
    expect(order("hideWorking")).toEqual([WEBSHOP_PROJECT.id, OPS_PROJECT.id]);
  });

  it("lists no project that the Show choice leaves without a row", () => {
    const sessions = [
      thread("webshop-idle", 0),
      thread("ops-unread", 1, { projectId: OPS_PROJECT.id, ...turn(5, 1) }),
    ];

    const sections = byProject(sessions, { preferences: { ...BY_PROJECT, show: "needsMe" } });

    expect(sections.map((section) => section.projectId)).toEqual([OPS_PROJECT.id]);
  });
});

describe("the Show choice", () => {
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

  it("drops the working rows for Hide working, in both groupings, and the shelf with them", () => {
    const byState = select(sessions, withShow("state", "hideWorking"));
    const byProject = select(sessions, withShow("project", "hideWorking"));

    // By state lists the waiting row in Waiting on you only.
    expect(shownLeads(byState).toSorted()).toEqual(["rest", "unread", "working-unread"]);
    expect(readStateBody(byState).working).toBeNull();
    expect(shownLeads(byProject).toSorted()).toEqual([
      "rest",
      "unread",
      "waiting",
      "working-unread",
    ]);
  });

  it("keeps only the rows that wait or hold an unseen result for Only what needs me, in both groupings", () => {
    const byState = select(sessions, withShow("state", "needsMe"));
    const byProject = select(sessions, withShow("project", "needsMe"));

    expect(shownLeads(byState).toSorted()).toEqual(["unread", "working-unread"]);
    expect(readStateBody(byState).working).toBeNull();
    expect(shownLeads(byProject).toSorted()).toEqual(["unread", "waiting", "working-unread"]);
  });

  it("always shows the open row, in a shelf of its own when it is a working one", () => {
    const hidden = select(sessions, { ...withShow("state", "hideWorking"), selectedId: "working" });
    const needing = select(sessions, { ...withShow("state", "needsMe"), selectedId: "rest" });
    const grouped = select(sessions, { ...withShow("project", "needsMe"), selectedId: "rest" });

    expect(leads(readStateBody(hidden).working?.rows ?? [])).toEqual(["working"]);
    expect(leads(readStateBody(needing).threads.rows)).toContain("rest");
    expect(shownLeads(grouped)).toContain("rest");
  });

  describe("on the Done shelf", () => {
    const doneSessions = [
      thread("gone-1", 0, done(10)),
      thread("gone-2", 1, done(11)),
      thread("idle", 2),
    ];

    it("leaves it as it is for Hide working", () => {
      const view = select(doneSessions, {
        ...withShow("state", "hideWorking"),
        doneShelfLimit: 10,
      });

      expect(view.doneShelf).toMatchObject({ count: 2, open: true });
      expect(leads(view.doneShelf.rows)).toEqual(["gone-2", "gone-1"]);
    });

    it("keeps a done group that still runs on the shelf for Hide working, whose pose is working", () => {
      const view = select([thread("gone-busy", 0, { ...done(10), status: "busy" })], {
        ...withShow("state", "hideWorking"),
        doneShelfLimit: 10,
      });

      expect(leads(view.doneShelf.rows)).toEqual(["gone-busy"]);
    });

    it("keeps only the open row for Only what needs me, and closes the shelf the user had opened", () => {
      const view = select(doneSessions, {
        ...withShow("state", "needsMe"),
        doneShelfLimit: 10,
        selectedId: "gone-1",
      });

      expect(view.doneShelf).toMatchObject({ count: 1, open: false });
      expect(leads(view.doneShelf.rows)).toEqual(["gone-1"]);
    });

    it("draws no shelf for Only what needs me when no done row is open", () => {
      const view = select(doneSessions, { ...withShow("state", "needsMe"), doneShelfLimit: 10 });

      expect(view.doneShelf).toMatchObject({ count: 0, rows: [] });
    });
  });

  it("leaves Waiting on you as it is, whichever choice is made", () => {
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

      expect(view.waiting?.rows).toEqual([entry]);
    }
  });
});

describe("the order", () => {
  /** Returns the rows each grouping lists for `sessions`, as lead lists. */
  const listOrders = (sessions: readonly Session[]) => ({
    state: leads(readStateBody(select(sessions)).threads.rows),
    project: readProjects(select(sessions, { preferences: BY_PROJECT })).flatMap((section) =>
      leads(section.rows),
    ),
  });

  it("does not move a row when only a session's activity time changes, as it does while an agent streams", () => {
    const sessions = [thread("a", 0), thread("b", 1), thread("c", 2)];
    const streaming = sessions.map((session) =>
      session.id === "a" ? { ...session, lastActivityAt: at(60) } : session,
    );

    expect(listOrders(streaming)).toEqual(listOrders(sessions));
    expect(listOrders(sessions).state).toEqual(["c", "b", "a"]);
  });
});

describe("the Snoozed shelf", () => {
  /** The fields of a Thread snoozed at minute `snoozed`, until minute `until` or until news. */
  const snoozed = (snoozedAt: number, until?: number): Partial<Session> => ({
    snoozedAt: at(snoozedAt),
    snoozeId: "call-1",
    ...(until === undefined ? {} : { snoozedUntil: at(until) }),
  });
  const ASLEEP = snoozed(5);
  const read = (view: SidebarView) => view.snoozed;
  const bodyLeads = (view: SidebarView): string[] =>
    view.body.grouping === "state"
      ? [...leads(view.body.threads.rows), ...leads(view.body.working?.rows ?? [])]
      : readProjects(view).flatMap((section) => leads(section.rows));

  it.each([
    ["By state", BY_STATE],
    ["By project", BY_PROJECT],
  ])("takes a snoozed row out of the body and into the shelf, %s", (_name, preferences) => {
    const sessions = [thread("awake", 0), thread("asleep", 1, ASLEEP), thread("busy", 2, BUSY)];
    const view = select(sessions, {
      preferences: { ...preferences, snoozedOpen: true, workingOpen: true },
    });

    expect(bodyLeads(view).toSorted()).toEqual(["awake", "busy"]);
    expect(leads(read(view)!.rows)).toEqual(["asleep"]);
    expect(read(view)!.count).toBe(1);
  });

  it("is absent when no row is snoozed", () => {
    expect(read(select([thread("a", 0)]))).toBeNull();
  });

  it("orders the shelf: the soonest wake first, then until news, the latest snoozed first, ties by key", () => {
    const view = select(
      [
        thread("news-old", 0, snoozed(5)),
        thread("late", 1, snoozed(5, 200)),
        thread("news-new", 2, snoozed(8)),
        thread("soon-b", 3, snoozed(5, 100)),
        thread("soon-a", 4, snoozed(5, 100)),
      ],
      { preferences: { ...BY_STATE, snoozedOpen: true } },
    );

    expect(leads(read(view)!.rows)).toEqual(["soon-a", "soon-b", "late", "news-new", "news-old"]);
  });

  it("hands each shelf row its snooze for the wake line", () => {
    const view = select([thread("a", 0, snoozed(5, 100))], {
      preferences: { ...BY_STATE, snoozedOpen: true },
    });

    expect(read(view)!.rows[0]!.snooze).toEqual({ until: at(100), at: at(5) });
  });

  it("is folded at first, and then shows only the open row but counts them all", () => {
    const sessions = [thread("a", 0, ASLEEP), thread("b", 1, ASLEEP)];

    expect(read(select(sessions))).toMatchObject({ count: 2, open: false, rows: [] });
    expect(leads(read(select(sessions, { selectedId: "b" }))!.rows)).toEqual(["b"]);
  });

  it("keeps the open row out of the body when the open thread is snoozed", () => {
    const view = select([thread("a", 0, ASLEEP), thread("b", 1)], { selectedId: "a" });

    expect(bodyLeads(view)).toEqual(["b"]);
    expect(view.openGroupKey).not.toBeNull();
  });

  it("is kept by hideWorking and closed by needsMe, which keeps the open row", () => {
    const sessions = [thread("a", 0, ASLEEP), thread("b", 1, ASLEEP)];
    const open = { snoozedOpen: true };

    expect(
      leads(
        read(select(sessions, { preferences: { ...BY_STATE, ...open, show: "hideWorking" } }))!
          .rows,
      ),
    ).toEqual(["b", "a"].toSorted());
    const needsMe = { ...BY_STATE, ...open, show: "needsMe" } as const;
    expect(read(select(sessions, { preferences: needsMe }))).toBeNull();
    expect(read(select(sessions, { preferences: needsMe, selectedId: "a" }))).toMatchObject({
      count: 1,
      open: false,
      rows: [{ row: { leadId: "a" } }],
    });
  });

  it("does not snooze a row with one awake member", () => {
    const sameGroup = { workspaceId: "w-1" };
    const sessions = [thread("a", 0, { ...ASLEEP, ...sameGroup }), thread("b", 1, sameGroup)];
    const view = select(sessions);

    expect(read(view)).toBeNull();
    expect(bodyLeads(view)).toEqual(["a"]);
  });

  it("does not snooze a row whose members were snoozed in separate calls", () => {
    const sameGroup = { workspaceId: "w-1" };
    const view = select([
      thread("a", 0, { ...ASLEEP, ...sameGroup }),
      thread("b", 1, { ...snoozed(5), snoozeId: "call-2", ...sameGroup }),
    ]);

    expect(read(view)).toBeNull();
    expect(bodyLeads(view)).toEqual(["a"]);
  });

  it("snoozes a row whose every counted member is snoozed", () => {
    const sameGroup = { workspaceId: "w-1" };
    const view = select([
      thread("a", 0, { ...ASLEEP, ...sameGroup }),
      thread("b", 1, { ...snoozed(6), ...sameGroup }),
    ]);

    expect(read(view)!.count).toBe(1);
    expect(bodyLeads(view)).toEqual([]);
  });

  it("never snoozes a row that waits on the user", () => {
    const view = select([thread("a", 0, { ...ASLEEP, ...WAITING })], { preferences: BY_PROJECT });

    expect(read(view)).toBeNull();
    expect(bodyLeads(view)).toEqual(["a"]);
  });

  it("treats a snooze whose end passed as awake, and one that ends later as asleep", () => {
    const view = select([thread("over", 0, snoozed(5, 30)), thread("ahead", 1, snoozed(5, 120))]);

    expect(bodyLeads(view)).toEqual(["over"]);
    expect(read(view)!.count).toBe(1);
  });

  it("leaves a done row to the Done shelf", () => {
    const view = select([thread("a", 0, { ...ASLEEP, ...done(10) })], { doneShelfLimit: 10 });

    expect(read(view)).toBeNull();
    expect(view.doneShelf.count).toBe(1);
  });
});

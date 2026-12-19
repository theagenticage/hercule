/**
 * Tests `prepareSessionPresentation` and `selectSidebar`, which decide
 * everything the desktop shows about the user's Threads and Agent sessions.
 * The tests check that:
 *
 * - the sessions of one workspace form one group, led by its first Thread,
 *   which starts and ends by rules the list order and the Done shelf rely on;
 * - a group's row has the status of its most urgent counted session, the
 *   second line of the session that asked first, and dots and words for
 *   every session, a Done Thread and an ended Agent session included;
 * - Waiting on you, the foot's counts and the Office's seats cover every
 *   Thread and Agent session, grouped or not;
 * - the choices (the cap, the open session, the draft, the Done shelf, the
 *   unfolded rows) pick and order the rows and their lines.
 */
import type { OpenRequest, Project, Session } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { ANTHROPIC_IDENTITY, OPENAI_IDENTITY, buildProviderAccount } from "../providers.testing";
import type { Waiting } from "../waiting";
import type { DraftPlace } from "./groups";
import { findGroupRow, findWorkspaceGroupRow } from "./group-row";
import { prepareSessionPresentation } from "./session-presentation";
import {
  DONE_SHELF_LIMIT,
  selectSidebar,
  type ExpandedSections,
  type ProjectSection,
  type SidebarChoices,
  type SidebarView,
} from "./sidebar-sections";
import { listWorkspaceSessionTabs, type SessionTab } from "./siblings";
import {
  MOSS,
  OPS_PROJECT,
  PRIMARY,
  THREAD_3F1,
  WEBSHOP,
  WEBSHOP_PROJECT,
  buildProject,
  buildSession,
} from "./workspaces.testing";

/** Returns a timestamp `minute` minutes after 09:00. */
const at = (minute: number): string =>
  new Date(Date.parse("2026-09-10T09:00:00.000Z") + minute * 60_000).toISOString();

const ask = (requestId: string, command = "git push"): OpenRequest => ({
  requestId,
  itemId: "tool-1",
  decisions: ["allow", "deny"],
  kind: "command_approval",
  detail: { command },
});

/** Returns a Thread of workspace `w-1`, created at minute 0 unless `over` says otherwise. */
const thread = (id: string, over: Partial<Session> = {}): Session =>
  buildSession({ id, workspaceId: "w-1", title: `Thread ${id}`, createdAt: at(0), ...over });

/** Returns an Agent's session of workspace `w-1`, created at minute 1 unless `over` says otherwise. */
const agent = (id: string, over: Partial<Session> = {}): Session =>
  buildSession({
    id,
    agentId: "a-1",
    workspaceId: "w-1",
    title: `Agent ${id}`,
    createdAt: at(1),
    ...over,
  });

/** Returns a Thread in no workspace, so a group of its own, in webshop, started at minute `minute`. */
const lone = (id: string, minute: number, over: Partial<Session> = {}): Session =>
  buildSession({
    id,
    projectId: WEBSHOP_PROJECT.id,
    createdAt: at(minute),
    lastActivityAt: at(minute),
    ...over,
  });

const done = (minute: number): Pick<Session, "done"> => ({ done: { at: at(minute), by: "user" } });

const ACCOUNTS = [
  buildProviderAccount(ANTHROPIC_IDENTITY),
  buildProviderAccount(OPENAI_IDENTITY),
] satisfies Parameters<typeof prepareSessionPresentation>[0]["accounts"];

const ON_CODEX = { providerAccountId: OPENAI_IDENTITY.id, harnessId: OPENAI_IDENTITY.harnessId };

const prepare = (
  sessions: readonly Session[],
  over: Partial<Parameters<typeof prepareSessionPresentation>[0]> = {},
) =>
  prepareSessionPresentation({
    listedSessions: sessions,
    openSession: null,
    projects: [WEBSHOP_PROJECT, OPS_PROJECT],
    workspaces: [PRIMARY, THREAD_3F1],
    resources: [WEBSHOP],
    runners: [MOSS],
    accounts: ACCOUNTS,
    ...over,
  });

const describeOnly = (
  sessions: readonly Session[],
  over: Partial<Parameters<typeof prepareSessionPresentation>[0]> = {},
) => {
  const { groupRows } = prepare(sessions, over);
  expect(groupRows).toHaveLength(1);
  return groupRows[0]!;
};

const COLLAPSED: ExpandedSections = { waiting: false, projectIds: new Set() };

type ProjectView = SidebarView & { readonly projects: readonly ProjectSection[] };

const select = (
  sessions: readonly Session[],
  choices: Partial<SidebarChoices> = {},
  reads: Partial<Parameters<typeof prepareSessionPresentation>[0]> = {},
): ProjectView => {
  const view = selectSidebar(prepare(sessions, reads), {
    now: Date.parse("2026-09-10T10:00:00.000Z"),
    waiting: [],
    selectedId: null,
    unreadLatchId: null,
    draft: null,
    expanded: COLLAPSED,
    doneShelfLimit: null,
    unfolded: new Set(),
    quietShown: new Set(),
    lastOpen: new Map(),
    preferences: {
      grouping: "project",
      show: "all",
      workingOpen: false,
      snoozedOpen: false,
      projects: [],
    },
    shownProjects: null,
    ...choices,
  });
  if (view.body.grouping !== "project") throw new Error("These tests group by project.");
  return { ...view, projects: view.body.projects };
};

const listShown = (view: ProjectView): Record<string, string[]> =>
  Object.fromEntries(
    view.projects.map((project) => [
      project.projectId ?? "none",
      project.rows.map(({ row }) => row.leadId),
    ]),
  );

describe("prepareSessionPresentation", () => {
  it("groups sessions by workspace with oldest Thread as lead, orders groups, and computes start and done timestamps", () => {
    const solo = describeOnly([thread("s-1", { workspaceId: null })]);
    expect([solo.key, solo.leadId, solo.members.map((m) => m.sessionId)]).toEqual([
      "session:s-1",
      "s-1",
      ["s-1"],
    ]);

    const grouped = describeOnly([
      agent("s-agent"),
      thread("s-partner", { createdAt: at(2) }),
      thread("s-also", { createdAt: at(2) }),
      thread("s-lead", done(9)),
    ]);
    expect(grouped).toMatchObject({
      key: "workspace:w-1",
      leadId: "s-lead",
      title: "Thread s-lead",
    });
    expect(grouped.members.map((m) => m.sessionId)).toEqual([
      "s-lead",
      "s-agent",
      "s-also",
      "s-partner",
    ]);

    expect(prepare([agent("s-1"), agent("s-2", { workspaceId: null })]).groupRows).toEqual([]);

    expect(
      prepare([
        thread("s-old", { workspaceId: "w-old" }),
        thread("s-b", { workspaceId: "w-b", createdAt: at(5) }),
        thread("s-a", { workspaceId: "w-a", createdAt: at(5) }),
      ]).groupRows.map((row) => row.key),
    ).toEqual(["workspace:w-a", "workspace:w-b", "workspace:w-old"]);

    const startCases = [
      ["the lead's creation", [{}, { createdAt: at(7) }], at(0)],
      [
        "the latest reopen of any Thread",
        [{ reopenedAt: at(3) }, { createdAt: at(2), reopenedAt: at(6) }],
        at(6),
      ],
    ] as const;
    for (const [label, [lead, partner], lastStartedAt] of startCases) {
      expect(
        describeOnly([thread("s-lead", lead), thread("s-partner", partner)]).lastStartedAt,
        label,
      ).toBe(lastStartedAt);
    }

    const doneCases: readonly (readonly [string, readonly Session[], string | null])[] = [
      ["one Thread not Done", [thread("s-1", done(4)), thread("s-2")], null],
      ["live Agent session", [thread("s-1", done(4)), agent("s-agent", { status: "busy" })], null],
      [
        "all Threads Done and Agents exited",
        [
          thread("s-1", done(8)),
          thread("s-2", { createdAt: at(2), ...done(4) }),
          agent("s-agent", { status: "exited" }),
        ],
        at(8),
      ],
    ];
    for (const [label, sessions, doneAt] of doneCases) {
      expect(describeOnly(sessions).doneAt, label).toBe(doneAt);
    }
  });

  it("derives group row status, asker second line, activity tie-breaking, unread state, doneIds, and project", () => {
    const loneRow = describeOnly([
      thread("s-1", { workspaceId: PRIMARY.id, status: "busy", lastActivityAt: at(5) }),
    ]);
    expect(loneRow).toMatchObject({
      leadId: "s-1",
      title: "Thread s-1",
      pose: "working",
      status: "working",
      activityAt: at(5),
      ask: null,
      branch: "main",
      machine: "moss",
      summary: null,
      threadIds: ["s-1"],
    });
    expect(describeOnly([thread("s-1", { openRequests: [ask("r-1")] })])).toMatchObject({
      status: "approval",
      ask: { askerLabel: null, question: "Run git push?" },
    });
    expect(describeOnly([thread("s-1", { ...done(30), status: "idle" })])).toMatchObject({
      status: "age",
      doneAt: at(30),
    });

    // Urgency order: waiting > working > queued > idle
    const statusOf = (...partners: Partial<Session>[]) =>
      describeOnly([
        thread("s-1", { status: "idle" }),
        ...partners.map((over, index) =>
          thread(`s-p${String(index)}`, { createdAt: at(index + 1), ...over }),
        ),
      ]).status;
    expect(statusOf({ status: "queued" })).toBe("queued");
    expect(statusOf({ status: "queued" }, { status: "busy" })).toBe("working");
    expect(statusOf({ status: "busy" }, { openRequests: [ask("r-1")] })).toBe("approval");

    // Earliest asker wins among multiple waiting sessions
    const question = {
      requestId: "r-q",
      itemId: "tool-2",
      kind: "question",
      detail: {
        questions: [
          { question: "Which storage?", header: "Storage", options: [], multiSelect: false },
        ],
      },
    } as unknown as OpenRequest;
    expect(
      describeOnly([
        thread("s-lead", { lastActivityAt: at(9), openRequests: [question] }),
        thread("s-partner", {
          createdAt: at(2),
          lastActivityAt: at(0),
          openRequests: [ask("r-1")],
        }),
      ]),
    ).toMatchObject({
      status: "approval",
      activityAt: at(0),
      ask: { askerLabel: "Thread s-partner", question: "Run git push?" },
    });
    expect(
      describeOnly([
        thread("s-lead", { lastActivityAt: at(0), openRequests: [question] }),
        thread("s-partner", {
          createdAt: at(2),
          lastActivityAt: at(9),
          openRequests: [ask("r-1")],
        }),
      ]),
    ).toMatchObject({
      status: "question",
      activityAt: at(0),
      ask: { askerLabel: null, question: "Which storage?" },
    });

    // Activity tie-break, Done lead / exited agent ignored, waiting agent counts
    expect(
      describeOnly([
        thread("s-1", { status: "idle", lastActivityAt: at(2) }),
        thread("s-2", { status: "idle", lastActivityAt: at(9), createdAt: at(1) }),
      ]).activityAt,
    ).toBe(at(9));
    expect(
      describeOnly([
        thread("s-1", { status: "idle", lastActivityAt: at(2) }),
        thread("s-2", { status: "idle", lastActivityAt: at(2), createdAt: at(1) }),
      ]).activityAt,
    ).toBe(at(2));

    const ignoredDone = describeOnly([
      thread("s-lead", { ...done(30), status: "idle", openRequests: [ask("r-1")] }),
      thread("s-partner", { createdAt: at(2), status: "busy" }),
      agent("s-gone", { status: "exited", exitedAt: at(5) }),
    ]);
    expect(ignoredDone).toMatchObject({ title: "Thread s-lead", status: "working", ask: null });
    expect(ignoredDone.members.map((m) => [m.sessionId, m.counted, m.dot])).toEqual([
      ["s-lead", false, "quiet"],
      ["s-gone", false, "quiet"],
      ["s-partner", true, "working"],
    ]);

    const waitingAgent = describeOnly([
      thread("s-1", { status: "idle" }),
      agent("s-agent", { openRequests: [ask("r-1")] }),
    ]);
    expect(waitingAgent).toMatchObject({ pose: "waiting", status: "approval" });
    expect(waitingAgent.summary?.dots).toEqual(["waiting", "quiet"]);

    // Unread rules
    const UNREAD = { seenThroughAt: at(2), lastTurnEndedAt: at(3) };
    const readRow = describeOnly([thread("s-1"), thread("s-2", { createdAt: at(2) })]);
    const unreadRow = describeOnly([thread("s-1"), thread("s-2", { createdAt: at(2), ...UNREAD })]);
    expect(readRow.unread).toBe(false);
    expect(unreadRow.unread).toBe(true);
    expect(unreadRow.members.map((m) => m.unread)).toEqual([false, true]);
    expect([unreadRow.pose, unreadRow.status, unreadRow.ask, unreadRow.summary?.dots]).toEqual([
      readRow.pose,
      readRow.status,
      readRow.ask,
      readRow.summary?.dots,
    ]);

    const doneUnread = describeOnly([thread("s-1", { ...done(30), ...UNREAD }), thread("s-2")]);
    expect(doneUnread.members[0]).toMatchObject({ counted: false, unread: false });
    expect(doneUnread.unread).toBe(false);

    const exitedAgentUnread = describeOnly([
      thread("s-1"),
      agent("s-gone", { status: "exited", exitedAt: at(5), ...UNREAD }),
    ]);
    expect(exitedAgentUnread.unread).toBe(true);
    expect(exitedAgentUnread.members.map((m) => m.unread)).toEqual([false, true]);
    expect(
      describeOnly([
        thread("s-1", done(30)),
        agent("s-gone", { status: "exited", exitedAt: at(5), ...UNREAD }),
      ]).unread,
    ).toBe(false);

    // doneIds, second line asker label, project inheritance
    const forDone = describeOnly([
      thread("s-lead", done(30)),
      thread("s-partner", { createdAt: at(2), status: "idle" }),
      agent("s-agent", { status: "busy" }),
    ]);
    expect(forDone.doneIds).toEqual(["s-partner"]);
    expect(forDone.threadIds).toEqual(["s-lead", "s-partner"]);

    const reviewer = (over: Partial<Session> = {}): Session =>
      agent("s-review", { role: "review", ...ON_CODEX, ...over });
    expect(describeOnly([thread("s-1"), reviewer({ openRequests: [ask("r-1")] })]).ask).toEqual({
      askerLabel: "review",
      question: "Run git push?",
    });
    expect(
      describeOnly([
        thread("s-1", { openRequests: [ask("r-1")] }),
        reviewer({ openRequests: [ask("r-2", "ls")], lastActivityAt: at(9) }),
      ]).ask,
    ).toEqual({ askerLabel: null, question: "Run git push?" });

    const projectCases: readonly (readonly [string, Partial<Session>, Project[], string | null])[] =
      [
        [
          "lead's project",
          { projectId: WEBSHOP_PROJECT.id },
          [WEBSHOP_PROJECT],
          WEBSHOP_PROJECT.id,
        ],
        ["no project", {}, [WEBSHOP_PROJECT], null],
        ["deleted project", { projectId: "p-deleted" }, [buildProject("p-other", "other")], null],
      ];
    for (const [label, leadOver, projects, projectId] of projectCases) {
      expect(describeOnly([thread("s-1", leadOver)], { projects }).projectId, label).toBe(
        projectId,
      );
    }
    expect(
      describeOnly([
        thread("s-1", { projectId: WEBSHOP_PROJECT.id }),
        thread("s-2", { projectId: "p-ops", createdAt: at(2) }),
      ]).projectId,
    ).toBe(WEBSHOP_PROJECT.id);
  });

  it("summarizes group dots, overflow counts, hover card urgency order, waitingSessions, counts, and Office seats", () => {
    const buildCrew = (count: number, busy: number, waiting: number): Session[] =>
      Array.from({ length: count }, (_, index) =>
        thread(`s-${String(index)}`, {
          createdAt: at(index),
          status: index >= 1 && index <= busy ? "busy" : "idle",
          openRequests: index > busy && index <= busy + waiting ? [ask(`r-${String(index)}`)] : [],
        }),
      );

    const dotCases: readonly (readonly [string, Session[], object])[] = [
      [
        "2 sessions",
        buildCrew(2, 1, 0),
        { dots: ["working", "quiet"], hiddenCount: 0, label: "2 threads: 1 working, 1 quiet" },
      ],
      [
        "3 sessions by urgency",
        buildCrew(3, 1, 1),
        { dots: ["waiting", "working", "quiet"], hiddenCount: 0 },
      ],
      [
        "10 sessions with +7",
        buildCrew(10, 3, 1),
        {
          dots: ["waiting", "working", "working"],
          hiddenCount: 7,
          label: "10 threads: 1 waiting on you, 3 working, 6 quiet",
        },
      ],
      [
        "queued + done + exited",
        [
          thread("s-1", { status: "queued" }),
          thread("s-2", { ...done(30), createdAt: at(2) }),
          agent("s-agent", { status: "exited", exitedAt: at(5) }),
        ],
        { dots: ["working"], hiddenCount: 0, label: "3 sessions: 1 working, 1 done, 1 ended" },
      ],
      [
        "Done lead waiting + idle partner",
        [
          thread("s-lead", { ...done(30), openRequests: [ask("r-1")] }),
          thread("s-partner", { createdAt: at(2), status: "idle" }),
        ],
        { dots: ["quiet"], hiddenCount: 0, label: "2 threads: 1 quiet, 1 done" },
      ],
      [
        "Done Threads excluded from +n",
        [
          ...buildCrew(4, 3, 0),
          ...[5, 6, 7].map((i) => thread(`s-${String(i)}`, { ...done(30), createdAt: at(i) })),
        ],
        {
          dots: ["working", "working", "working"],
          hiddenCount: 1,
          label: "7 threads: 3 working, 1 quiet, 3 done",
        },
      ],
      [
        "all Done still has summary",
        [thread("s-1", done(30)), thread("s-2", { ...done(31), createdAt: at(2) })],
        { dots: [], hiddenCount: 0, label: "2 threads: 2 done" },
      ],
    ];
    for (const [label, sessions, summary] of dotCases) {
      expect(describeOnly(sessions).summary, label).toMatchObject(summary);
    }

    expect(
      describeOnly([
        thread("s-lead", { status: "idle" }),
        thread("s-done", { ...done(30), createdAt: at(2) }),
        thread("s-working", { createdAt: at(3), status: "busy" }),
        thread("s-quiet", { createdAt: at(4), status: "idle" }),
        thread("s-waiting", { createdAt: at(5), openRequests: [ask("r-1")] }),
      ]).summary?.membersByUrgency.map((m) => m.sessionId),
    ).toEqual(["s-waiting", "s-working", "s-lead", "s-done", "s-quiet"]);

    // waitingSessions
    const lead = (over: Partial<Session> = {}): Session =>
      thread("s-lead", { title: "Fix checkout", ...over });
    const reviewer = (over: Partial<Session> = {}): Session =>
      agent("s-review", {
        title: "Adversarial review of the 3-D Secure fix",
        role: "review",
        createdAt: at(5),
        ...over,
      });

    expect(
      prepare([
        lone("s-idle", 0),
        lone("s-1", 1, {
          title: "Fix the login bug",
          lastActivityAt: at(7),
          openRequests: [
            { ...ask("r-1", "git push"), subagentId: "agent-1" },
            ask("r-2", "pnpm test"),
            {
              ...ask("r-3", "make deploy"),
              subagentId: "agent-2",
              subagentName: "Review the diff",
            },
          ],
        }),
      ]).waitingSessions,
    ).toEqual([
      {
        kind: "session",
        sessionId: "s-1",
        title: "Fix the login bug",
        groupKey: "session:s-1",
        groupName: "Fix the login bug",
        askerLabel: null,
        requestId: "r-1",
        question: "Run git push?",
        newestRequestId: "r-3",
        openRequestIds: ["r-1", "r-2", "r-3"],
        notificationBody: "Review the diff asks: Run make deploy?\n+2 more waiting",
        activityAt: at(7),
      },
    ]);

    expect(
      prepare([
        thread("s-1", { openRequests: [{ ...ask("r-1", "pnpm test"), subagentId: "agent-1" }] }),
      ]).waitingSessions[0]?.notificationBody,
    ).toBe("A subagent asks: Run pnpm test?");

    const secondReviewer = reviewer({
      id: "s-review-2",
      role: "Review",
      createdAt: at(6),
      openRequests: [ask("r-2")],
    });
    expect(
      prepare([lead(), reviewer({ openRequests: [ask("r-1")] })]).waitingSessions,
    ).toMatchObject([
      {
        sessionId: "s-review",
        groupKey: "workspace:w-1",
        groupName: "Fix checkout",
        askerLabel: "review",
      },
    ]);
    expect(
      prepare([lead({ openRequests: [ask("r-1")] }), reviewer()]).waitingSessions,
    ).toMatchObject([{ sessionId: "s-lead", groupName: "Fix checkout", askerLabel: null }]);
    expect(prepare([lead(), reviewer(), secondReviewer]).waitingSessions).toMatchObject([
      { sessionId: "s-review-2", askerLabel: "Review 2" },
    ]);
    expect(
      prepare([
        lead({ ...done(9), openRequests: [ask("r-1")] }),
        reviewer(),
        agent("s-loose", { workspaceId: null, openRequests: [ask("r-2", "ls")] }),
      ]).waitingSessions,
    ).toMatchObject([
      { sessionId: "s-lead", groupName: "Fix checkout" },
      { sessionId: "s-loose", groupKey: "session:s-loose", groupName: "Agent s-loose" },
    ]);

    // Foot counts and Office seats
    expect(
      prepare([
        thread("s-working", { status: "busy" }),
        thread("s-waiting", { openRequests: [ask("r-1")] }),
        thread("s-idle"),
        agent("s-agent", { workspaceId: null, status: "busy" }),
        thread("s-done", { ...done(4), status: "busy", openRequests: [ask("r-2")] }),
        thread("s-asleep", { status: "exited", resumable: true }),
        thread("s-away", { status: "exited" }),
      ]).counts,
    ).toEqual({ working: 2, waiting: 1, idle: 1 });

    const seated = prepare([
      thread("s-lead", done(30)),
      thread("s-partner", { createdAt: at(2), status: "idle" }),
      agent("s-agent", { status: "busy" }),
      agent("s-gone", { createdAt: at(3), status: "exited", exitedAt: at(5) }),
      agent("s-loose", { workspaceId: null, status: "busy" }),
    ]);
    expect([...seated.seatedIds].toSorted()).toEqual(["s-agent", "s-loose", "s-partner"]);
    expect(seated.sessions.map((s) => s.id)).toContain("s-gone");
    expect(seated.groupRows[0]?.members.filter((m) => m.seated).length).toBe(2);
  });

  it("merges openSession into presentation, ignoring archived and non-thread/agent sessions", () => {
    const OLD_DONE = lone("s-old", 1, { projectId: OPS_PROJECT.id, ...done(2) });
    const view = select([], { selectedId: "s-old" }, { openSession: OLD_DONE });
    expect(view.doneShelf.rows.map(({ row }) => row.key)).toEqual(["session:s-old"]);
    expect(view.openGroupKey).toBe("session:s-old");
    expect(select([], { selectedId: "s-old" }).openGroupKey).toBeNull();
    expect(prepare([], { openSession: OLD_DONE }).sessions).toEqual([OLD_DONE]);

    const reopened = lone("s-old", 1, { projectId: OPS_PROJECT.id, reopenedAt: at(9) });
    const dedup = prepare([reopened], { openSession: OLD_DONE });
    expect(dedup.groupRows.map((row) => row.doneAt)).toEqual([null]);
    expect(dedup.counts).toEqual({ working: 0, waiting: 0, idle: 1 });

    const asking = { ...OLD_DONE, openRequests: [ask("r-1")] };
    const step = lone("s-step", 1, {
      kind: "run",
      agentId: "a-1",
      runId: "run-1",
      stepId: "build",
    });
    expect(prepare([], { openSession: asking }).waitingSessions).toHaveLength(1);
    expect(prepare([], { openSession: step }).groupRows).toEqual([]);

    const archived = { ...OLD_DONE, archived: { at: at(3), by: "user" } } as const;
    const archivedView = select([], { selectedId: "s-old" }, { openSession: archived });
    expect(prepare([], { openSession: archived }).sessions).toEqual([]);
    expect(archivedView.doneShelf.rows).toEqual([]);
    expect(archivedView.openGroupKey).toBeNull();
  });

  it("selects Waiting on you, project sections, caps, expansion, collapse, and waitingCount", () => {
    const waiting = (sessionId: string): Waiting => ({
      kind: "session",
      sessionId,
      requestId: `r-${sessionId}`,
      title: "A thread",
      groupKey: `session:${sessionId}`,
      groupName: "A thread",
      askerLabel: null,
      question: "Run git push?",
      newestRequestId: `r-${sessionId}`,
      openRequestIds: [`r-${sessionId}`],
      notificationBody: "Run git push?",
      activityAt: at(0),
    });

    expect(select([lone("s-1", 0)]).waiting).toBeNull();
    const fiveWaiting = ["a", "b", "c", "d", "e"].map(waiting);
    const collapsedW = select([], { waiting: fiveWaiting }).waiting;
    const expandedW = select([], {
      waiting: fiveWaiting,
      expanded: { ...COLLAPSED, waiting: true },
    }).waiting;
    expect(collapsedW?.rows.map((r) => r.sessionId)).toEqual(["a", "b", "c"]);
    expect(collapsedW?.hiddenCount).toBe(2);
    expect(collapsedW?.canCollapse).toBe(false);
    expect(expandedW).toMatchObject({ hiddenCount: 0, canCollapse: true, rows: { length: 5 } });
    expect(
      select([], {
        waiting: ["a", "b", "c"].map(waiting),
        expanded: { ...COLLAPSED, waiting: true },
      }).waiting?.canCollapse,
    ).toBe(false);

    // Project assignment, draft pinning, and start-time sorting
    expect(
      listShown(
        select([
          lone("s-lead", 0, { workspaceId: "w-1" }),
          lone("s-partner", 1, { workspaceId: "w-1", projectId: OPS_PROJECT.id }),
          lone("s-gone", 5, { projectId: "p-deleted" }),
          lone("s-none", 4, { projectId: null }),
        ]),
      ),
    ).toEqual({ [WEBSHOP_PROJECT.id]: ["s-lead"], none: ["s-gone", "s-none"] });

    const twoProj = [lone("s-w", 5), lone("s-o", 1, { projectId: OPS_PROJECT.id })];
    const place = (projectId: string | null): DraftPlace => ({
      projectId,
      workspaceId: null,
      createsWorkspace: false,
    });
    const listed = (draft: DraftPlace, over: readonly Session[] = twoProj) =>
      select(over, { draft }).projects.map((p) => [p.projectId, p.holdsDraft]);
    expect(listed(place(OPS_PROJECT.id))).toEqual([
      [OPS_PROJECT.id, true],
      [WEBSHOP_PROJECT.id, false],
    ]);
    expect(listed(place(null))).toEqual([
      [WEBSHOP_PROJECT.id, false],
      [OPS_PROJECT.id, false],
      [null, true],
    ]);
    expect(listed(place("p-deleted")).at(-1)).toEqual([null, true]);
    expect(listed(place(OPS_PROJECT.id), [])).toEqual([[OPS_PROJECT.id, true]]);

    const partnerOrder = [
      lone("s-old", 0, { workspaceId: "w-old" }),
      lone("s-new", 5),
      lone("s-partner", 9, { workspaceId: "w-old" }),
    ];
    expect(listShown(select(partnerOrder))[WEBSHOP_PROJECT.id]).toEqual(["s-new", "s-old"]);
    expect(
      listShown(
        select(partnerOrder.map((s) => (s.id === "s-partner" ? { ...s, reopenedAt: at(12) } : s))),
      )[WEBSHOP_PROJECT.id],
    ).toEqual(["s-old", "s-new"]);

    // Project cap, urgency picking, open 6th row, expand/collapse, waitingCount
    const buildIdle = (count: number): Session[] =>
      Array.from({ length: count }, (_, index) => lone(`s-${String(index)}`, index));
    const shownIn = (view: ProjectView): string[] =>
      view.projects[0]?.rows.map(({ row }) => row.leadId) ?? [];

    const capped = select(buildIdle(8));
    expect(shownIn(capped)).toEqual(["s-7", "s-6", "s-5", "s-4", "s-3"]);
    expect(capped.projects[0]?.hiddenCount).toBe(3);

    expect(
      shownIn(
        select(
          buildIdle(8).map((s) => {
            if (s.id === "s-0") return { ...s, openRequests: [ask("r-0")] };
            if (s.id === "s-1") return { ...s, status: "busy" as const };
            return s;
          }),
        ),
      ),
    ).toEqual(["s-0", "s-7", "s-6", "s-5", "s-4"]);

    const withBusyAgent = [
      ...buildIdle(7),
      agent("s-agent", { workspaceId: "w-1", status: "busy", createdAt: at(0) }),
    ].map((s) => (s.id === "s-6" ? { ...s, workspaceId: "w-1" } : s));
    expect(shownIn(select(withBusyAgent))).toEqual(["s-5", "s-4", "s-3", "s-2", "s-1"]);

    const withOpenPartner = select(
      [
        ...buildIdle(8).filter((s) => s.id !== "s-0"),
        lone("s-0", 0, { workspaceId: "w-1" }),
        lone("s-partner", 1, { workspaceId: "w-1" }),
      ],
      { selectedId: "s-partner" },
    );
    expect(shownIn(withOpenPartner)).toEqual(["s-7", "s-6", "s-5", "s-4", "s-3", "s-0"]);
    expect(withOpenPartner.projects[0]?.hiddenCount).toBe(2);

    const expandWebshop = { waiting: false, projectIds: new Set([WEBSHOP_PROJECT.id]) };
    const expanded = select(buildIdle(8), { expanded: expandWebshop });
    expect(shownIn(expanded)).toHaveLength(8);
    expect(expanded.projects[0]).toMatchObject({ hiddenCount: 0, canCollapse: true });
    expect(capped.projects[0]?.canCollapse).toBe(false);
    expect(select(buildIdle(5), { expanded: expandWebshop }).projects[0]?.canCollapse).toBe(false);
    expect(
      select(buildIdle(6), { selectedId: "s-0", expanded: expandWebshop }).projects[0]?.canCollapse,
    ).toBe(false);

    const noProject = buildIdle(7).map((s) => ({ ...s, projectId: null }));
    expect(select(noProject).projects[0]).toMatchObject({ projectId: null, hiddenCount: 2 });
    expect(
      select(noProject, { expanded: { waiting: false, projectIds: new Set([null]) } }).projects[0],
    ).toMatchObject({ projectId: null, canCollapse: true });

    const waitingTwo = buildIdle(8).map((s) =>
      s.id === "s-0" || s.id === "s-1" ? { ...s, openRequests: [ask(`r-${s.id}`)] } : s,
    );
    const withWaitingAgent = [
      ...waitingTwo,
      agent("s-agent", { workspaceId: "w-1", openRequests: [ask("r-agent")], createdAt: at(20) }),
    ].map((s) => (s.id === "s-3" ? { ...s, workspaceId: "w-1" } : s));
    const withDoneWaiting = [
      ...waitingTwo,
      lone("s-done", 30, { ...done(31), workspaceId: "w-9", openRequests: [ask("r-done")] }),
      lone("s-partner", 31, { workspaceId: "w-9" }),
    ];
    expect(select(waitingTwo).projects[0]?.waitingCount).toBe(2);
    expect(select(withWaitingAgent).projects[0]?.waitingCount).toBe(3);
    expect(select(withDoneWaiting).projects[0]?.waitingCount).toBe(2);
  });

  it("handles row openId, seated flag, unfolding, quiet-line folding, and sidebar unread marks", () => {
    const crew = [
      thread("s-lead"),
      thread("s-second", { createdAt: at(2) }),
      agent("s-review", { role: "review", status: "busy" }),
    ];
    const openIdOf = (choices: Partial<SidebarChoices>) =>
      select(crew, choices).projects[0]?.rows[0]?.openId;
    const lastOpen = (id: string) => new Map([["workspace:w-1", id]]);
    expect(openIdOf({})).toBe("s-lead");
    expect(openIdOf({ lastOpen: lastOpen("s-review") })).toBe("s-review");
    expect(openIdOf({ lastOpen: lastOpen("s-gone") })).toBe("s-lead");
    expect(openIdOf({ selectedId: "s-second", lastOpen: lastOpen("s-review") })).toBe("s-second");

    const seatedCrew = [thread("s-lead", done(5)), agent("s-review", { status: "busy" })];
    expect(select(seatedCrew, { lastOpen: lastOpen("s-lead") }).projects[0]?.rows[0]?.seated).toBe(
      false,
    );
    expect(
      select(seatedCrew, { lastOpen: lastOpen("s-review") }).projects[0]?.rows[0]?.seated,
    ).toBe(true);

    expect(
      select(crew, { unfolded: new Set(["workspace:w-1"]) }).projects[0]?.rows[0]?.unfolded,
    ).toBe(true);
    expect(select(crew).projects[0]?.rows[0]?.unfolded).toBe(false);
    expect(
      select([thread("s-1")], { unfolded: new Set(["workspace:w-1"]) }).projects[0]?.rows[0]
        ?.unfolded,
    ).toBe(false);

    // Unfolded lines and quiet folding
    const buildRow = (quiet: number, extra: Session[] = []): Session[] => [
      thread("s-lead", { status: "busy" }),
      ...Array.from({ length: quiet }, (_, i) =>
        thread(`s-q${String(i)}`, { createdAt: at(i + 1) }),
      ),
      ...extra,
    ];
    const listLines = (
      sessions: readonly Session[],
      opts: { selectedId?: string | null; quietShown?: boolean } = {},
    ): string[] => {
      const view = select(sessions, {
        selectedId: opts.selectedId ?? null,
        unfolded: new Set(["workspace:w-1"]),
        quietShown: opts.quietShown ? new Set(["workspace:w-1"]) : new Set(),
        doneShelfLimit: DONE_SHELF_LIMIT,
      });
      const row = view.projects[0]?.rows[0] ?? view.doneShelf.rows[0];
      return (
        row?.lines.map((line) =>
          line.kind === "member" ? line.member.sessionId : `quiet:${String(line.count)}`,
        ) ?? []
      );
    };

    expect(listLines(buildRow(0))).toEqual([]);
    expect(
      listLines([
        thread("s-lead", { status: "busy" }),
        agent("s-agent", { status: "busy" }),
        thread("s-partner", { createdAt: at(2), status: "busy" }),
      ]),
    ).toEqual(["s-lead", "s-agent", "s-partner"]);
    expect(listLines(buildRow(2))).toEqual(["s-lead", "s-q0", "s-q1"]);
    expect(listLines(buildRow(3))).toEqual(["s-lead", "quiet:3"]);

    const allIdle = buildRow(3).map((s) => ({ ...s, status: "idle" as const }));
    const allDone = allIdle.map((s, i) => ({ ...s, ...done(10 + i) }));
    expect(listLines(allIdle)).toEqual(["s-lead", "s-q0", "s-q1", "s-q2"]);
    expect(listLines(allDone)).toEqual(["s-lead", "s-q0", "s-q1", "s-q2"]);

    const withDoneAndEnded = buildRow(1, [
      thread("s-done", { ...done(30), createdAt: at(5) }),
      agent("s-ended", { status: "exited", exitedAt: at(6), createdAt: at(6) }),
    ]);
    expect(listLines(withDoneAndEnded)).toEqual(["s-lead", "quiet:3"]);
    expect(listLines(withDoneAndEnded, { quietShown: true })).toEqual([
      "s-lead",
      "s-q0",
      "s-done",
      "s-ended",
    ]);

    expect(listLines(buildRow(4), { selectedId: "s-q1" })).toEqual(["s-lead", "s-q1", "quiet:3"]);
    expect(listLines(buildRow(4), { selectedId: "s-lead" })).toEqual(["s-lead", "quiet:4"]);
    expect(listLines(buildRow(3), { selectedId: "s-q2" })).toEqual([
      "s-lead",
      "s-q0",
      "s-q1",
      "s-q2",
    ]);
    expect(listLines(allIdle, { selectedId: "s-q2" })).toEqual(["s-q2", "quiet:3"]);

    // Unread marks in sidebar rows and lines
    const UNREAD = { seenThroughAt: at(2), lastTurnEndedAt: at(3) };
    const selectRow = (sessions: readonly Session[], selectedId: string | null = null) =>
      select(sessions, { selectedId, unfolded: new Set(["workspace:w-1"]) }).projects[0]!.rows[0]!;
    const unreadLines = (row: ReturnType<typeof selectRow>): string[] =>
      row.lines.flatMap((l) => (l.kind === "member" && l.unread ? [l.member.sessionId] : []));

    const unreadGroup = [
      thread("s-lead"),
      thread("s-partner", { createdAt: at(1) }),
      thread("s-unread", { createdAt: at(1), ...UNREAD }),
    ];
    expect(selectRow(unreadGroup).unread).toBe(true);
    expect(unreadLines(selectRow(unreadGroup))).toEqual(["s-unread"]);
    expect(selectRow(unreadGroup, "s-unread").unread).toBe(false);
    expect(unreadLines(selectRow(unreadGroup, "s-unread"))).toEqual([]);
    expect(selectRow(unreadGroup, "s-lead").unread).toBe(true);
    expect(unreadLines(selectRow(unreadGroup, "s-lead"))).toEqual(["s-unread"]);

    const endedAgentRow = selectRow([
      thread("s-lead"),
      agent("s-gone", { status: "exited", exitedAt: at(5), ...UNREAD }),
    ]);
    expect(endedAgentRow.unread).toBe(true);
    expect(unreadLines(endedAgentRow)).toEqual(["s-gone"]);

    const doneThreadRow = selectRow([
      thread("s-lead"),
      thread("s-done", { ...done(30), ...UNREAD }),
    ]);
    expect(doneThreadRow.unread).toBe(false);
    expect(unreadLines(doneThreadRow)).toEqual([]);

    const unreadNotFolded = selectRow([
      thread("s-lead", { status: "busy" }),
      ...Array.from({ length: 3 }, (_, i) =>
        thread(`s-q${String(i)}`, { createdAt: at(i + 1), ...(i === 1 ? UNREAD : {}) }),
      ),
    ]);
    expect(unreadNotFolded.lines.map((l) => l.kind)).not.toContain("quiet");
    expect(unreadLines(unreadNotFolded)).toEqual(["s-q1"]);
  });

  it("manages the Done shelf, lookup helpers, and tab/line parity", () => {
    const lead = (id: string, minute: number, over: Partial<Session> = {}) =>
      lone(id, minute, { workspaceId: `w-${id}`, ...over });

    const shelfView = select(
      [
        lead("s-a", 0, done(20)),
        lone("s-a2", 1, { workspaceId: "w-s-a", ...done(21) }),
        agent("s-agent", { workspaceId: "w-s-a", status: "exited", createdAt: at(2) }),
        lead("s-b", 3, done(22)),
        lone("s-b2", 4, { workspaceId: "w-s-b" }),
        lead("s-c", 5, done(23)),
        agent("s-c-agent", { workspaceId: "w-s-c", status: "busy", createdAt: at(6) }),
        lone("s-d", 7, done(24)),
      ],
      { doneShelfLimit: DONE_SHELF_LIMIT },
    );
    expect(shelfView.doneShelf.count).toBe(2);
    expect(shelfView.doneShelf.rows.map(({ row }) => row.leadId)).toEqual(["s-d", "s-a"]);
    expect(shelfView.doneShelf.rows[1]).toMatchObject({
      doneAt: at(21),
      row: { title: "A thread", threadIds: ["s-a", "s-a2"] },
    });
    expect(shelfView.doneShelf.rows[1]?.row.members.map((m) => m.sessionId)).toEqual([
      "s-a",
      "s-a2",
      "s-agent",
    ]);
    expect(listShown(shelfView)[WEBSHOP_PROJECT.id]).toEqual(["s-b", "s-c"]);
    expect(select([lone("s-1", 0, done(9))]).projects).toEqual([]);

    expect(
      select([lone("s-1", 0, done(10)), lone("s-2", 1, done(30)), lone("s-3", 2, done(30))], {
        doneShelfLimit: DONE_SHELF_LIMIT,
      }).doneShelf.rows.map(({ row }) => row.leadId),
    ).toEqual(["s-2", "s-3", "s-1"]);

    const fiveDone = Array.from({ length: 5 }, (_, i) => lone(`s-${String(i)}`, i, done(10 + i)));
    expect(select(fiveDone).doneShelf).toEqual({ count: 5, open: false, rows: [], hiddenCount: 0 });
    const openTwo = select(fiveDone, { doneShelfLimit: 2 }).doneShelf;
    expect(openTwo.rows.map(({ row }) => row.leadId)).toEqual(["s-4", "s-3"]);
    expect(openTwo.hiddenCount).toBe(3);

    const openDoneSessions = [
      lone("s-old", 0, { workspaceId: "w-old", ...done(10) }),
      lone("s-old-partner", 1, { workspaceId: "w-old", ...done(11) }),
      lone("s-new", 2, done(30)),
    ];
    expect(
      select(openDoneSessions, { selectedId: "s-old-partner" }).doneShelf.rows.map(
        ({ row }) => row.leadId,
      ),
    ).toEqual(["s-old"]);
    const openBeyond = select(openDoneSessions, {
      doneShelfLimit: 1,
      selectedId: "s-old-partner",
    }).doneShelf;
    expect(openBeyond.rows.map(({ row }) => row.leadId)).toEqual(["s-new", "s-old"]);
    expect(openBeyond.hiddenCount).toBe(0);

    // findGroupRow & findWorkspaceGroupRow
    const lookupSessions = [thread("s-lead"), agent("s-agent"), lone("s-lone", 5)];
    const orphan = agent("s-orphan", { workspaceId: "w-2" });
    const { groupRows } = prepare([...lookupSessions, orphan]);
    expect(findGroupRow(groupRows, lookupSessions[0]!)?.leadId).toBe("s-lead");
    expect(findGroupRow(groupRows, lookupSessions[1]!)?.leadId).toBe("s-lead");
    expect(findGroupRow(groupRows, lookupSessions[2]!)?.key).toBe("session:s-lone");
    expect(
      findGroupRow(
        groupRows,
        buildSession({ id: "s-step", kind: "run", runId: "r-1", workspaceId: "w-1" }),
      ),
    ).toBeUndefined();
    expect(findGroupRow(groupRows, orphan)).toBeUndefined();
    expect(findGroupRow(groupRows, thread("s-unlisted"))).toBeUndefined();

    expect(
      findWorkspaceGroupRow(groupRows, "w-1")?.members.map(({ sessionId }) => sessionId),
    ).toEqual(["s-lead", "s-agent"]);
    expect(findWorkspaceGroupRow(groupRows, "w-2")).toBeUndefined();
    expect(findWorkspaceGroupRow(groupRows, "w-3")).toBeUndefined();

    // Header tab and row line parity
    const paritySessions = [
      thread("s-lead", { role: "build", status: "busy", ...done(40) }),
      agent("s-reviewer", { role: "review", openRequests: [ask("r-1")] }),
      agent("s-ended", { role: "review", status: "exited", exitedAt: at(6), createdAt: at(6) }),
      thread("s-codex", { ...ON_CODEX, createdAt: at(3) }),
    ];
    const workspace = { ...THREAD_3F1, id: "w-1", sessionIds: paritySessions.map(({ id }) => id) };
    const parityMembers = prepare(paritySessions).groupRows[0]!.members;
    for (const session of paritySessions) {
      const tabs = listWorkspaceSessionTabs(session, paritySessions, {
        workspaces: [workspace],
        runners: [MOSS],
        accounts: ACCOUNTS,
      });
      const tab = tabs.find(({ sessionId }) => sessionId === session.id)!;
      const member = parityMembers.find(({ sessionId }) => sessionId === session.id)!;
      const asTab: SessionTab = member;
      expect(asTab, session.id).toMatchObject(tab);
    }
    expect(parityMembers.map(({ label }) => label)).toEqual([
      "build",
      "review",
      "Thread s-codex",
      "review 2",
    ]);
  });
});

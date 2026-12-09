/**
 * Tests the tab strip above a thread. It appears only when there is something
 * to switch between, it keeps the workspace's thread order rather than
 * sorting by activity, and a draft that joins the workspace is the last tab.
 * It also tests the label each tab shows: a role, numbered when it repeats.
 */
import type { ProviderAccount, Session, Workspace } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import type { Pose } from "./pose";
import {
  buildSiblingTabs,
  describeHiddenTabs,
  describeSessionTab,
  isWaitingOnUser,
  labelWorkspaceSessions,
  listSessionsOfWorkspace,
  listWorkspaceSessionTabs,
  listWorkspaceSessions,
  type SessionTab,
} from "./siblings";
import { AT, MOSS, THREAD_3F1, buildSession } from "./workspaces.testing";

const tabOf = (over: Partial<Session> & { id: string }, pose: Pose = "idle"): SessionTab =>
  describeSessionTab({
    session: buildSession(over),
    label: "x",
    pose,
    runner: undefined,
    account: undefined,
  });

const SESSIONS = [
  buildSession({ id: "s-runbook", title: "Write the retry runbook", status: "busy" }),
  buildSession({ id: "s-flaky", title: "Fix flaky webhook tests" }),
];

describe("siblings", () => {
  it("builds sibling tabs in workspace order, appends joining drafts, and omits single-thread or missing sessions", () => {
    expect(
      buildSiblingTabs({ workspace: undefined, sessions: SESSIONS, activeSessionId: "s-flaky" }),
    ).toEqual([]);
    expect(
      buildSiblingTabs({
        workspace: { ...THREAD_3F1, sessionIds: ["s-flaky"] },
        sessions: SESSIONS,
        activeSessionId: "s-flaky",
      }),
    ).toEqual([]);

    expect(
      buildSiblingTabs({ workspace: THREAD_3F1, sessions: SESSIONS, activeSessionId: "s-flaky" }),
    ).toEqual([
      { sessionId: "s-flaky", title: "Fix flaky webhook tests", mark: "idle", active: true },
      { sessionId: "s-runbook", title: "Write the retry runbook", mark: "working", active: false },
    ]);

    const withDraft = buildSiblingTabs({
      workspace: { ...THREAD_3F1, sessionIds: ["s-flaky"] },
      sessions: SESSIONS,
      activeSessionId: null,
      draft: true,
    });
    expect(withDraft.map((tab) => tab.title)).toEqual(["Fix flaky webhook tests", "New thread"]);
    expect(withDraft.at(-1)).toEqual({
      sessionId: null,
      title: "New thread",
      mark: "draft",
      active: true,
    });

    const skipped = buildSiblingTabs({
      workspace: { ...THREAD_3F1, sessionIds: ["s-flaky", "s-gone", "s-runbook"] },
      sessions: SESSIONS,
      activeSessionId: "s-flaky",
    });
    expect(skipped.map((tab) => tab.sessionId)).toEqual(["s-flaky", "s-runbook"]);
  });

  it("lists workspace session tabs with order, metadata, exited/step/duplicate handling, and role numbering", () => {
    const FLAKY = SESSIONS[1]!;
    const RUNBOOK = SESSIONS[0]!;
    const IN_3F1 = { workspaceId: THREAD_3F1.id };
    const HELD = SESSIONS.map((session) => ({ ...session, ...IN_3F1 }));
    const INSTANCES = [
      { id: "i-claude", harnessId: "claude-code/claude-code", snapshots: [] },
    ] as unknown as readonly ProviderAccount[];
    const reads = (workspaces: readonly Workspace[] = [THREAD_3F1]) => ({
      workspaces,
      runners: [MOSS],
      accounts: INSTANCES,
    });
    const listIds = (tabs: readonly SessionTab[]): string[] => tabs.map((tab) => tab.sessionId);

    expect(listIds(listWorkspaceSessionTabs(FLAKY, SESSIONS, reads()))).toEqual(["s-flaky"]);
    expect(listIds(listWorkspaceSessionTabs({ ...FLAKY, ...IN_3F1 }, SESSIONS, reads([])))).toEqual(
      ["s-flaky"],
    );

    const open = buildSession({ id: "s-open", ...IN_3F1, title: "Open", status: "busy" });
    const finished = buildSession({
      id: "s-finished",
      ...IN_3F1,
      title: "Finished",
      done: { at: AT, by: "user" },
      lastActivityAt: AT,
    });
    const pairWorkspace = { ...THREAD_3F1, sessionIds: ["s-open", "s-finished"] };
    expect(listWorkspaceSessionTabs(open, [finished], reads([pairWorkspace]))).toEqual([
      {
        sessionId: "s-open",
        kind: "thread",
        label: "Open",
        title: "Open",
        hasRoleLabel: false,
        accessibleName: "Open, working",
        pose: "working",
        status: "working",
        activityAt: AT,
        done: false,
        harnessId: "claude-code/claude-code",
        model: "claude-sonnet-5",
      },
      expect.objectContaining({ sessionId: "s-finished", done: true, status: "age" }),
    ]);

    const openUpdated = { ...FLAKY, ...IN_3F1, title: "Fix the flaky webhook tests" };
    const ordered = listWorkspaceSessionTabs(openUpdated, HELD, reads());
    expect(listIds(ordered)).toEqual(["s-flaky", "s-runbook"]);
    expect(ordered[0]?.title).toBe("Fix the flaky webhook tests");

    expect(
      listIds(
        listWorkspaceSessionTabs(
          { ...FLAKY, ...IN_3F1 },
          HELD,
          reads([{ ...THREAD_3F1, sessionIds: ["s-flaky", "s-gone", "s-runbook"] }]),
        ),
      ),
    ).toEqual(["s-flaky", "s-runbook"]);

    expect(
      listIds(
        listWorkspaceSessionTabs(
          { ...FLAKY, ...IN_3F1, status: "exited" as const },
          HELD,
          reads([{ ...THREAD_3F1, sessionIds: ["s-runbook"] }]),
        ),
      ),
    ).toEqual(["s-runbook", "s-flaky"]);

    const first = { ...RUNBOOK, ...IN_3F1, title: "First read" };
    expect(
      listWorkspaceSessionTabs(
        { ...FLAKY, ...IN_3F1 },
        [first, { ...first, title: "Second read" }],
        reads(),
      ).map((tab) => tab.title),
    ).toEqual([FLAKY.title, "First read"]);

    const step = buildSession({ id: "s-step", kind: "run", runId: "r-1", stepId: "implement" });
    expect(listWorkspaceSessionTabs(step, [], reads())[0]?.label).toBe("implement");

    const at = (minute: number): string => `2026-09-10T09:0${String(minute)}:00.000Z`;
    const ended = buildSession({
      id: "s-ended",
      kind: "agent",
      agentId: "a-1",
      ...IN_3F1,
      role: "review",
      status: "exited",
      createdAt: at(1),
    });
    const openReview = buildSession({ id: "s-open", ...IN_3F1, role: "Review", createdAt: at(2) });
    expect(
      listWorkspaceSessionTabs(
        openReview,
        [ended],
        reads([{ ...THREAD_3F1, sessionIds: ["s-open"] }]),
      ).map((tab) => tab.label),
    ).toEqual(["Review 2"]);
  });

  it("labels workspace sessions by role (numbered case-insensitively), step id, or full title", () => {
    const at = (minute: number): string =>
      `2026-09-10T09:${String(minute).padStart(2, "0")}:00.000Z`;
    const labelsOf = (sessions: readonly Session[]): string[] => {
      const labels = labelWorkspaceSessions(sessions);
      return sessions.map((session) => labels.get(session.id) ?? "missing");
    };

    expect(
      labelsOf([
        buildSession({ id: "s-lead", kind: "thread", role: "build", createdAt: at(0) }),
        buildSession({ id: "s-agent", role: "review", title: "Check the diff", createdAt: at(1) }),
      ]),
    ).toEqual(["build", "review"]);

    expect(
      labelsOf([
        buildSession({ id: "s-late", role: "Review", createdAt: at(3) }),
        buildSession({ id: "s-first", role: "review", createdAt: at(1) }),
        buildSession({ id: "s-other", role: "tests", createdAt: at(2) }),
        buildSession({ id: "s-third", role: "REVIEW", createdAt: at(4) }),
      ]),
    ).toEqual(["Review 2", "review", "tests", "REVIEW 3"]);

    const first = buildSession({ id: "s-a", role: "review", createdAt: at(1) });
    const second = buildSession({ id: "s-b", role: "review", createdAt: at(1) });
    expect(labelsOf([second, first])).toEqual(["review 2", "review"]);
    expect(labelsOf([first, second])).toEqual(["review", "review 2"]);

    expect(
      labelsOf([
        buildSession({ id: "s-1", role: null, title: "Fix flaky webhook tests" }),
        buildSession({ id: "s-2", role: "  ", title: "Fix flaky webhook tests" }),
      ]),
    ).toEqual(["Fix flaky webhook tests", "Fix flaky webhook tests"]);

    const step = buildSession({
      id: "s-step",
      kind: "run",
      title: "Ticket to pull request \u00b7 implement",
      role: "review",
      runId: "r-1",
      stepId: "implement",
    });
    expect(labelsOf([step])).toEqual(["implement"]);
  });

  it("lists workspace sessions and deduplicates sessions belonging to a workspace", () => {
    expect(listWorkspaceSessions(undefined, SESSIONS)).toEqual([]);
    expect(
      listWorkspaceSessions(
        { ...THREAD_3F1, sessionIds: ["s-flaky", "s-gone", "s-runbook"] },
        SESSIONS,
      ),
    ).toEqual([SESSIONS[1], SESSIONS[0]]);

    const live = buildSession({ id: "s-live", workspaceId: "w-1" });
    const exited = buildSession({ id: "s-exited", workspaceId: "w-1", status: "exited" });
    const elsewhere = buildSession({ id: "s-elsewhere", workspaceId: "w-2" });
    expect(listSessionsOfWorkspace("w-1", [live, elsewhere, exited])).toEqual([live, exited]);

    const partner = buildSession({ id: "s-partner", workspaceId: "w-1", kind: "agent" });
    expect(listSessionsOfWorkspace("w-1", [partner, partner])).toEqual([partner]);
  });

  it("describes session tabs, waiting state, and hidden tab summaries", () => {
    const describeTab = (
      over: Partial<Session> & { id: string },
      label: string,
      pose: Pose = "idle",
    ) =>
      describeSessionTab({
        session: buildSession(over),
        label,
        pose,
        runner: undefined,
        account: undefined,
      });

    expect(describeTab({ id: "s-1", role: "review", title: "Check" }, "review").hasRoleLabel).toBe(
      true,
    );
    expect(describeTab({ id: "s-2", role: "  ", title: "Same" }, "Same").hasRoleLabel).toBe(false);
    expect(describeTab({ id: "s-3", role: null, title: "Same" }, "Same").hasRoleLabel).toBe(false);
    expect(describeTab({ id: "s-1", role: "build", title: "build" }, "build").hasRoleLabel).toBe(
      true,
    );

    const stepTab = describeTab(
      {
        id: "s-step",
        kind: "run",
        runId: "r-1",
        stepId: "implement",
        title: "Flow \u00b7 implement",
      },
      "implement",
      "working",
    );
    expect(stepTab).toMatchObject({
      kind: "run",
      hasRoleLabel: true,
      accessibleName: "implement, Flow \u00b7 implement, working",
    });

    expect(
      describeTab({ id: "s-1", role: "review", title: "Check the diff" }, "review 2", "waiting")
        .accessibleName,
    ).toBe("review 2, Check the diff, waiting on you");
    expect(
      describeTab({ id: "s-1", title: "Fix tests" }, "Fix tests", "asleep").accessibleName,
    ).toBe("Fix tests, asleep");
    expect(
      describeTab(
        { id: "s-1", title: "Fix tests", done: { at: AT, by: "user" } },
        "Fix tests",
        "idle",
      ),
    ).toMatchObject({ done: true, accessibleName: "Fix tests, done" });
    expect(describeTab({ id: "s-1", kind: "agent", agentId: "a-1" }, "x").kind).toBe("agent");

    const done = { at: AT, by: "user" } as const;
    expect(isWaitingOnUser(tabOf({ id: "s-1", done }, "waiting"))).toBe(true);
    expect(isWaitingOnUser(tabOf({ id: "s-2" }, "working"))).toBe(false);

    const threads = (count: number, pose: Pose = "idle") =>
      Array.from({ length: count }, (_, index) => tabOf({ id: `s-${String(index)}` }, pose));
    const agent = tabOf({ id: "s-agent", kind: "agent", agentId: "a-1" }, "idle");
    expect(describeHiddenTabs(threads(1))).toBe("1 more thread");
    expect(describeHiddenTabs([...threads(5), tabOf({ id: "s-ask" }, "waiting")])).toBe(
      "6 more threads, 1 waiting on you",
    );
    expect(describeHiddenTabs([...threads(2), agent])).toBe("3 more sessions");
    expect(describeHiddenTabs([agent])).toBe("1 more session");
  });
});

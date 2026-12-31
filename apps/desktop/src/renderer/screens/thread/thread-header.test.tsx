/**
 * Tests the thread header against the stubbed controller: the work's name and
 * tabs, selecting by session id, role labels and numbering, `+` workspace
 * links, right-end actions inside/outside split, Mark done / Reopen / Archive,
 * step session crumbs, and the side pane toggle.
 */
import type { JSX } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, screen, within } from "@testing-library/react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import userEvent from "@testing-library/user-event";
import type { Run, Session, Workflow } from "@hercule/contract";
import { buildSession, buildWorkspace } from "@hercule/client-core/threads/testing";
import {
  buildErrorBody,
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_ACCOUNT,
  FIXTURE_SUBAGENT,
  FIXTURE_THREAD_IDS,
  neverAnswer,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  stubIntersectionObserver,
  THREAD_FIXTURES,
  type Call,
  type Handler,
} from "../../app/testing";
import { sessionQuery, threadAndAgentSessionsQuery } from "../../app/queries";
import { forgetSidePaneLayouts } from "../side-pane/use-side-pane";
import { renderThreadPart } from "./testing";
import { ThreadHeader } from "./thread-header";

function HeaderOfThread({ sessionId }: { readonly sessionId: string }): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const session = useSuspenseQuery(sessionQuery(controller.client, sessionId)).data;
  return <ThreadHeader session={session} />;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  forgetSidePaneLayouts();
});

const readTabStrip = (): HTMLElement =>
  screen.getByRole("navigation", { name: "Sessions in this workspace" });

const readLinkNames = (): readonly (string | null)[] =>
  within(readTabStrip())
    .getAllByRole("link")
    .map((link) => link.getAttribute("aria-label") ?? link.getAttribute("title"));

const readEndButtons = (): readonly (string | null)[] =>
  within(screen.getByRole("group", { name: "Thread actions" }))
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.title);

const MARK_DONE_PATH = "/api/v1/sessions/mark-done";
const REOPEN_PATH = "/api/v1/sessions/reopen";
const DONE_AT = { at: "2026-09-10T09:00:00.000Z", by: "user" } as const;

const answerDoneMoves = (): Record<string, Handler> => ({
  [`POST ${MARK_DONE_PATH}`]: { body: [] },
  [`POST ${REOPEN_PATH}`]: { body: [] },
});

const readDoneMoves = (calls: readonly Call[]): readonly string[] =>
  calls
    .filter((call) => call.method === "POST" && /\/sessions\/(mark-done|reopen)$/.test(call.path))
    .map((call) => `${call.path} ${(call.body as { sessionIds: string[] }).sessionIds.join(",")}`);

const buildWorktreeHandlers = (
  change: (session: Session) => Session,
  agents: readonly Session[] = [],
): Record<string, Handler> => ({
  ...buildSidebarHandlers({
    ...SIDEBAR_FIXTURE,
    threads: SIDEBAR_FIXTURE.threads.map((each) =>
      each.id === FIXTURE_THREAD_IDS.flaky || each.id === FIXTURE_THREAD_IDS.runbook
        ? change(each)
        : each,
    ),
    agentSessions: agents,
  }),
  ...answerDoneMoves(),
});

describe("the thread header", () => {
  it("draws the work name, ordered tabs selected by session id (even off-route), syncing marker, and + workspace link", async () => {
    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.waiting });

    expect(readLinkNames()).toEqual([
      "Fix flaky webhook tests, working",
      "Write the retry runbook, waiting on you",
      "New thread in this workspace",
    ]);
    const open = within(readTabStrip()).getByRole("link", {
      name: "Write the retry runbook, waiting on you",
    });
    const other = within(readTabStrip()).getByRole("link", {
      name: "Fix flaky webhook tests, working",
    });
    expect(open.getAttribute("aria-current")).toBe("page");
    expect(other.getAttribute("aria-current")).toBeNull();
    expect(other.getAttribute("href")).toBe(`/threads/${FIXTURE_THREAD_IDS.flaky}`);
    expect(within(readTabStrip()).getByText("webshop")).toBeTruthy();
    const name = readTabStrip().querySelector("[data-work-name]")!;
    expect(name.textContent).toBe("Fix flaky webhook tests");
    expect(name.getAttribute("title")).toBe("Fix flaky webhook tests");
    expect(screen.getByRole("status").textContent).toBe("");
    cleanup();

    // Selects open tab by session.id even when rendered on another route (e.g. Office drawer).
    const runbook = SIDEBAR_FIXTURE.threads.find((each) => each.id === FIXTURE_THREAD_IDS.runbook)!;
    await renderThreadPart(() => <ThreadHeader session={runbook} />, {
      thread: THREAD_FIXTURES.delegating,
    });
    expect(
      within(readTabStrip())
        .getByRole("link", { name: "Write the retry runbook, waiting on you" })
        .getAttribute("aria-current"),
    ).toBe("page");
  });

  it("renders Agent sessions, Done threads, numbered roles across exited sessions, and age/queued suffixes", async () => {
    const { runbook, flaky } = FIXTURE_THREAD_IDS;
    const base = SIDEBAR_FIXTURE.threads.find((each) => each.id === runbook)!;
    const reviewer = buildSession({
      ...base,
      id: "01a06d02-7400-7000-8000-0000000000a1",
      kind: "agent",
      title: "Adversarial review of MwsResult endpoints",
      role: "review",
      status: "busy",
      openRequests: [],
      createdAt: "2026-09-10T09:06:00.000Z",
      lastActivityAt: "2026-09-10T09:06:00.000Z",
    });
    const ended = buildSession({
      ...base,
      id: "01a06d02-7400-7000-8000-0000000000a2",
      kind: "agent",
      title: "Map the webhook handlers",
      role: "review",
      status: "exited",
      exitedAt: "2026-09-10T09:07:00.000Z",
      openRequests: [],
      createdAt: "2026-09-10T09:07:00.000Z",
      lastActivityAt: "2026-09-10T09:07:00.000Z",
    });
    await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.waiting,
      handlers: buildWorktreeHandlers(
        (session) => (session.id === flaky ? { ...session, done: DONE_AT } : session),
        [reviewer, ended],
      ),
    });

    expect(readLinkNames()).toEqual([
      "Fix flaky webhook tests, done",
      "Write the retry runbook, waiting on you",
      "review, Adversarial review of MwsResult endpoints, working",
      "review 2, Map the webhook handlers, can't be reached",
      "New thread in this workspace",
    ]);
    const roleTab = within(readTabStrip()).getByRole("link", { name: /^review, / });
    expect(roleTab.getAttribute("href")).toBe(`/threads/${reviewer.id}`);
    expect(
      within(roleTab).getByTitle("Adversarial review of MwsResult endpoints").textContent,
    ).toBe("review");
    cleanup();

    // Idle lone thread shows age description & + link; queued shows queued description.
    vi.useFakeTimers({ now: new Date("2026-09-10T09:25:00.000Z"), toFake: ["Date"] });
    const { session } = THREAD_FIXTURES.finished;
    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.finished });
    expect(
      within(readTabStrip()).getByRole("link", {
        name: "Bump the Bun pin, idle",
        description: "22 minutes ago",
      }),
    ).toBeTruthy();
    expect(
      within(readTabStrip())
        .getByRole("link", { name: "New thread in this workspace" })
        .getAttribute("href"),
    ).toBe(`/?project=${session.projectId!}&workspace=${SIDEBAR_FIXTURE.workspaces[0]!.id}`);
    cleanup();

    await renderThreadPart(HeaderOfThread, {
      thread: { ...THREAD_FIXTURES.finished, session: { ...session, status: "queued" } },
    });
    expect(
      within(readTabStrip()).getByRole("link", {
        name: "Bump the Bun pin, working",
        description: "queued",
      }),
    ).toBeTruthy();
  });

  it("uses the work's project (or No project) for crumb and + link when a partner of another project is open", async () => {
    const { flaky, runbook } = FIXTURE_THREAD_IDS;
    const workspaceId = SIDEBAR_FIXTURE.threads.find((each) => each.id === flaky)!.workspaceId!;
    const [webshop, ops] = SIDEBAR_FIXTURE.projects;
    const partner = buildSession({
      ...SIDEBAR_FIXTURE.threads.find((each) => each.id === runbook)!,
      id: "01a06d02-7400-7000-8000-0000000000c1",
      kind: "agent",
      title: "Check the pager rota",
      role: "oncall",
      projectId: ops!.id,
      status: "busy",
      openRequests: [],
      createdAt: "2026-09-10T09:06:00.000Z",
      lastActivityAt: "2026-09-10T09:06:00.000Z",
    });

    await renderThreadPart(() => <ThreadHeader session={partner} />, {
      thread: THREAD_FIXTURES.waiting,
      handlers: buildWorktreeHandlers((session) => session, [partner]),
    });
    expect(within(readTabStrip()).getByText(webshop!.name)).toBeTruthy();
    expect(within(readTabStrip()).queryByText(ops!.name)).toBeNull();
    expect(
      within(readTabStrip())
        .getByRole("link", { name: "New thread in this workspace" })
        .getAttribute("href"),
    ).toBe(`/?project=${webshop!.id}&workspace=${workspaceId}`);
    cleanup();

    await renderThreadPart(() => <ThreadHeader session={partner} />, {
      thread: THREAD_FIXTURES.waiting,
      handlers: buildWorktreeHandlers((session) => ({ ...session, projectId: null }), [partner]),
    });
    expect(within(readTabStrip()).getByText("No project")).toBeTruthy();
    expect(
      within(readTabStrip())
        .getByRole("link", { name: "New thread in this workspace" })
        .getAttribute("href"),
    ).toBe(`/?workspace=${workspaceId}`);
  });

  it("omits + when workspace is provisioning or absent, and places end actions inside split vs banner", async () => {
    const [primary, ...others] = SIDEBAR_FIXTURE.workspaces;
    await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.finished,
      handlers: {
        "GET /api/v1/workspaces": {
          body: { items: [{ ...primary!, status: "provisioning" }, ...others] },
        },
      },
    });
    expect(readLinkNames()).toEqual(["Bump the Bun pin, idle"]);
    expect(readEndButtons()).toEqual(["Copy link", "More"]);
    expect(screen.getByRole("button", { name: "More" }).getAttribute("aria-haspopup")).toBe("menu");
    expect(within(screen.getByRole("banner")).getByRole("button", { name: "More" })).toBeTruthy();
    cleanup();

    await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.failed,
      inThreadSplit: true,
    });
    expect(readLinkNames()).toEqual(["Sketch the pricing page, idle"]);
    expect(within(readTabStrip()).getByText("No project")).toBeTruthy();
    expect(readEndButtons()).toEqual(["Copy link", "Thread card", "Side pane", "More"]);
    expect(within(screen.getByRole("banner")).queryByRole("button", { name: "More" })).toBeNull();
  });
});

describe("Done in the thread header's More", () => {
  const chooseDoneEntry = async (name: string): Promise<void> => {
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(screen.getByRole("menuitem", { name, hidden: true }));
  };

  it("marks undone threads done in row order (partial or all) and becomes Reopen once all are done", async () => {
    const { flaky, runbook } = FIXTURE_THREAD_IDS;
    const partial = await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.waiting,
      handlers: buildWorktreeHandlers((session) =>
        session.id === flaky ? { ...session, done: DONE_AT } : session,
      ),
    });
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    expect(
      screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent),
    ).toEqual(["Mark done", "Pin", "Archive…"]);
    await userEvent.click(screen.getByRole("menuitem", { name: "Mark done", hidden: true }));
    expect(readDoneMoves(partial.calls)).toEqual([`${MARK_DONE_PATH} ${runbook}`]);
    cleanup();

    const noneDone = await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.waiting,
      handlers: buildWorktreeHandlers((session) => session),
    });
    await chooseDoneEntry("Mark done");
    expect(readDoneMoves(noneDone.calls)).toEqual([`${MARK_DONE_PATH} ${flaky},${runbook}`]);
    cleanup();

    const allDone = await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.waiting,
      handlers: buildWorktreeHandlers((session) => ({ ...session, done: DONE_AT })),
    });
    expect(screen.queryByRole("menuitem", { name: "Mark done", hidden: true })).toBeNull();
    await chooseDoneEntry("Reopen");
    expect(readDoneMoves(allDone.calls)).toEqual([`${REOPEN_PATH} ${flaky},${runbook}`]);
  });

  it("disables More with no menu for an orphan Agent session that has no row", async () => {
    const base = THREAD_FIXTURES.finished.session;
    const orphan = buildSession({
      ...base,
      id: "01a06d02-7400-7000-8000-0000000000b1",
      kind: "agent",
      title: "Survey the lockfile",
      role: "survey",
      workspaceId: "01a06d02-7200-7000-8000-0000000000b1",
      createdAt: "2026-09-10T09:08:00.000Z",
    });
    await renderThreadPart(HeaderOfThread, {
      thread: { ...THREAD_FIXTURES.finished, session: orphan },
      handlers: buildSidebarHandlers({
        ...SIDEBAR_FIXTURE,
        threads: [...SIDEBAR_FIXTURE.threads, orphan],
      }),
    });

    expect(screen.getByTitle("More").getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByRole("menuitem", { hidden: true })).toBeNull();
  });
});

describe("a step session's header", () => {
  const AT = "2026-10-11T09:30:00.000Z";
  const RUN_ID = "01a06d02-7900-7000-8000-0000000000a1";
  const WORKFLOW_ID = "01a06d02-7800-7000-8000-0000000000a1";
  const WORKSPACE_ID = "01a06d02-7d00-7000-8000-0000000000a1";
  const PLAN_ID = "01a06d02-7a00-7000-8000-0000000000a1";
  const IMPLEMENT_ID = "01a06d02-7a00-7000-8000-0000000000a2";
  const AGENT_ID = "01a06d02-7b00-7000-8000-0000000000a1";
  const { runnerId, permissionProfileId, providerAccountId } = THREAD_FIXTURES.finished.session;

  const PLAN_SESSION: Session = buildSession({
    runnerId,
    permissionProfileId,
    providerAccountId,
    id: PLAN_ID,
    kind: "run",
    agentId: AGENT_ID,
    title: "Ticket to pull request · plan",
    runId: RUN_ID,
    stepId: "plan",
    workspaceId: WORKSPACE_ID,
  });

  const IMPLEMENT_SESSION: Session = buildSession({
    runnerId,
    permissionProfileId,
    providerAccountId,
    id: IMPLEMENT_ID,
    kind: "run",
    agentId: AGENT_ID,
    title: "Ticket to pull request · implement",
    status: "busy",
    runId: RUN_ID,
    stepId: "implement",
    workspaceId: WORKSPACE_ID,
  });

  const RUN: Run = {
    id: RUN_ID,
    workflowId: WORKFLOW_ID,
    plan: {
      name: "Ticket to pull request",
      steps: [
        { id: "plan", kind: "agent", agent: AGENT_ID, prompt: "Plan." },
        { id: "implement", kind: "agent", agent: AGENT_ID, prompt: "Build." },
      ],
      edges: [{ from: "plan", to: "implement" }],
    },
    inputs: {},
    origin: { kind: "manual", actor: "user" },
    workspaceId: WORKSPACE_ID,
    subscriptions: [],
    createdAt: AT,
    status: "running",
    startedAt: AT,
    steps: [
      {
        stepId: "plan",
        iteration: 1,
        status: "completed",
        startedAt: AT,
        finishedAt: AT,
        output: {},
      },
      {
        stepId: "implement",
        iteration: 1,
        status: "running",
        startedAt: AT,
        sessionId: IMPLEMENT_ID,
      },
    ],
    edgeTraversals: [1],
  };

  const WORKFLOW: Workflow = {
    id: WORKFLOW_ID,
    enabled: true,
    source: "name: Ticket to pull request\n",
    createdAt: AT,
    updatedAt: AT,
  };

  const buildRunHandlers = (
    over: Readonly<Record<string, Handler>> = {},
  ): Readonly<Record<string, Handler>> => {
    const sidebar = buildSidebarHandlers(SIDEBAR_FIXTURE);
    const answerSessions = sidebar["GET /api/v1/sessions"] as (call: Call) => unknown;
    return {
      "GET /api/v1/sessions": (call) =>
        !new URLSearchParams(call.search).getAll("kind").includes("thread")
          ? { body: { items: [PLAN_SESSION, IMPLEMENT_SESSION] } }
          : (answerSessions(call) as { body: unknown }),
      "GET /api/v1/workspaces": {
        body: {
          items: [
            ...SIDEBAR_FIXTURE.workspaces,
            buildWorkspace({
              id: WORKSPACE_ID,
              runnerId,
              kind: "ephemeral",
              sessionIds: [PLAN_ID, IMPLEMENT_ID],
            }),
          ],
        },
      },
      "GET /api/v1/settings": { body: { controller: {}, user: { timezone: "UTC" } } },
      [`GET /api/v1/runs/${RUN_ID}`]: { body: RUN },
      [`GET /api/v1/workflows/${WORKFLOW_ID}`]: { body: WORKFLOW },
      ...over,
    };
  };

  const renderStepHeader = (over?: Readonly<Record<string, Handler>>) => {
    vi.useFakeTimers({ now: new Date("2026-10-11T10:00:00.000Z"), toFake: ["Date"] });
    return renderThreadPart(HeaderOfThread, {
      thread: { ...THREAD_FIXTURES.finished, session: IMPLEMENT_SESSION },
      handlers: buildRunHandlers(over),
    });
  };

  const readStepLinkNames = (): readonly (string | null)[] =>
    within(readTabStrip())
      .getAllByRole("link")
      .map((link) => link.getAttribute("aria-label") ?? link.textContent);

  it("draws Workflows/workflow/run crumbs and step tabs without +, Done, or work name, and reflects completed run state", async () => {
    await renderStepHeader();
    const strip = readTabStrip();
    expect(
      (await within(strip).findByRole("link", { name: "Workflows" })).getAttribute("href"),
    ).toBe("/workflows");
    expect(
      within(strip).getByRole("link", { name: "Ticket to pull request" }).getAttribute("href"),
    ).toBe(`/workflows/${WORKFLOW_ID}`);
    expect(
      within(strip).getByRole("link", { name: "Run Today 09:30, Running" }).getAttribute("href"),
    ).toBe(`/runs/${RUN_ID}`);
    expect(readStepLinkNames()).toEqual([
      "Workflows",
      "Ticket to pull request",
      "Run Today 09:30, Running",
      "plan, Ticket to pull request · plan, idle",
      "implement, Ticket to pull request · implement, working",
    ]);
    const open = within(strip).getByRole("link", {
      name: "implement, Ticket to pull request · implement, working",
    });
    expect(open.getAttribute("aria-current")).toBe("page");
    expect(within(open).getByTitle("Ticket to pull request · implement").textContent).toBe(
      "implement",
    );
    expect(within(strip).queryByRole("link", { name: "New thread in this workspace" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Mark done", hidden: true })).toBeNull();
    expect(strip.querySelector("[data-work-name]")).toBeNull();
    cleanup();

    const finishedRun: Run = {
      ...RUN,
      status: "completed",
      finishedAt: "2026-10-11T09:40:00.000Z",
      steps: RUN.steps.map((record) => ({
        stepId: record.stepId,
        iteration: 1,
        status: "completed",
        startedAt: AT,
        finishedAt: "2026-10-11T09:40:00.000Z",
        output: {},
      })),
    };
    await renderStepHeader({ [`GET /api/v1/runs/${RUN_ID}`]: { body: finishedRun } });
    expect(
      await within(readTabStrip()).findByRole("link", { name: "Run Today 09:30, Completed" }),
    ).toBeTruthy();
  });

  it("includes threads in a run workspace as tabs, but excludes step sessions from a thread workspace", async () => {
    const bunPin = FIXTURE_THREAD_IDS.bunPin;
    const answerThreads = buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      threads: SIDEBAR_FIXTURE.threads.map((each) =>
        each.id === bunPin ? { ...each, workspaceId: WORKSPACE_ID } : each,
      ),
    })["GET /api/v1/sessions"] as (call: Call) => unknown;
    await renderStepHeader({
      "GET /api/v1/workspaces": {
        body: {
          items: [
            ...SIDEBAR_FIXTURE.workspaces,
            buildWorkspace({
              id: WORKSPACE_ID,
              runnerId,
              kind: "ephemeral",
              sessionIds: [PLAN_ID, IMPLEMENT_ID, bunPin],
            }),
          ],
        },
      },
      "GET /api/v1/sessions": (call) =>
        !new URLSearchParams(call.search).getAll("kind").includes("thread")
          ? { body: { items: [PLAN_SESSION, IMPLEMENT_SESSION] } }
          : (answerThreads(call) as { body: unknown }),
    });
    await within(readTabStrip()).findByRole("link", { name: "Workflows" });
    expect(readStepLinkNames().slice(-3)).toEqual([
      "plan, Ticket to pull request · plan, idle",
      "implement, Ticket to pull request · implement, working",
      "Bump the Bun pin, idle",
    ]);
    cleanup();

    const stepInThreadWorkspace: Session = {
      ...IMPLEMENT_SESSION,
      workspaceId: SIDEBAR_FIXTURE.workspaces[1]!.id,
    };
    await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.waiting,
      handlers: {
        ...buildRunHandlers(),
        "GET /api/v1/sessions": (call) =>
          !new URLSearchParams(call.search).getAll("kind").includes("thread")
            ? { body: { items: [stepInThreadWorkspace] } }
            : (
                buildSidebarHandlers(SIDEBAR_FIXTURE)["GET /api/v1/sessions"] as (call: Call) => {
                  body: unknown;
                }
              )(call),
        "GET /api/v1/workspaces": {
          body: {
            items: SIDEBAR_FIXTURE.workspaces.map((workspace, index) =>
              index === 1
                ? { ...workspace, sessionIds: [...workspace.sessionIds, IMPLEMENT_ID] }
                : workspace,
            ),
          },
        },
      },
    });
    expect(readLinkNames()).toEqual([
      "Fix flaky webhook tests, working",
      "Write the retry runbook, waiting on you",
      "New thread in this workspace",
    ]);
  });

  it("handles slow workflow reads, deleted workflows (no link), and deleted runs (keeps Workflows and tabs)", async () => {
    await renderStepHeader({ [`GET /api/v1/workflows/${WORKFLOW_ID}`]: neverAnswer });
    expect(
      await within(readTabStrip()).findByRole("link", { name: "Run Today 09:30, Running" }),
    ).toBeTruthy();
    expect(
      within(readTabStrip()).getByRole("link", { name: "Ticket to pull request" }),
    ).toBeTruthy();
    cleanup();

    await renderStepHeader({
      [`GET /api/v1/workflows/${WORKFLOW_ID}`]: {
        status: 404,
        body: buildErrorBody("not_found", "no such workflow"),
      },
    });
    await within(readTabStrip()).findByRole("link", { name: "Workflows" });
    expect(
      within(readTabStrip()).queryByRole("link", { name: "Ticket to pull request" }),
    ).toBeNull();
    expect(within(readTabStrip()).getByText("deleted")).toBeTruthy();
    cleanup();

    await renderStepHeader({
      [`GET /api/v1/runs/${RUN_ID}`]: {
        status: 404,
        body: buildErrorBody("not_found", "no such run"),
      },
    });
    await within(readTabStrip()).findByRole("link", { name: "Workflows" });
    expect(readStepLinkNames()).toEqual([
      "Workflows",
      "plan, Ticket to pull request · plan, idle",
      "implement, Ticket to pull request · implement, working",
    ]);
  });
});

describe("the side pane's toggle", () => {
  const openApp = (path: string) => {
    stubElementSize(800, 800);
    stubIntersectionObserver();
    stubApi({
      ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, accounts: [FIXTURE_ACCOUNT] }),
      ...buildThreadHandlers(THREAD_FIXTURES.delegating),
    });
    return renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }), {
      path,
    });
  };

  it("toggles the side pane on a thread page and is drawn on a subagent page", async () => {
    await openApp(`/threads/${FIXTURE_THREAD_IDS.flaky}`);
    const toggle = await screen.findByRole("button", { name: "Side pane" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.title).toBe("Show the side pane");

    await userEvent.click(toggle);
    expect(toggle.title).toBe("Hide the side pane");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(await screen.findByRole("complementary", { name: "Side pane" })).toBeTruthy();
    cleanup();

    await openApp(`/threads/${FIXTURE_THREAD_IDS.flaky}/subagents/${FIXTURE_SUBAGENT.id}`);
    expect(await screen.findByRole("button", { name: "Side pane" })).toBeTruthy();
  });
});

describe("Archiving from the thread header", () => {
  const ARCHIVE_PATH = "/api/v1/sessions/archive";
  const ARCHIVED_AT = "2026-11-02T12:00:00.000Z";

  const readArchiveRequests = (calls: readonly Call[]): readonly unknown[] =>
    calls.filter((call) => call.path === ARCHIVE_PATH).map((call) => call.body);

  const findArchiveEntry = async (): Promise<HTMLElement> => {
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    return screen.getByRole("menuitem", { name: "Archive…", hidden: true });
  };

  it("focuses Keep it on confirmation, sends nothing on cancel, and disables Archive while a session works", async () => {
    const { calls } = await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.finished });
    await userEvent.click(await findArchiveEntry());

    const dialog = await screen.findByRole("dialog", { name: "Archive Bump the Bun pin?" });
    const keep = within(dialog).getByRole("button", { name: "Keep it" });
    expect(document.activeElement).toBe(keep);
    await userEvent.click(keep);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(readArchiveRequests(calls)).toEqual([]);
    cleanup();

    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.waiting });
    const entry = await findArchiveEntry();
    expect(entry.getAttribute("aria-disabled")).toBe("true");
    expect(entry.title).toBe("Fix flaky webhook tests is working. Stop it first.");
    await userEvent.click(entry);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("archives every thread of the row snapshot as it was when confirmation opened", async () => {
    const { flaky, runbook } = FIXTURE_THREAD_IDS;
    const { calls, queryClient, client } = await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.waiting,
      handlers: {
        ...buildWorktreeHandlers((session) => ({ ...session, status: "idle" })),
        [`POST ${ARCHIVE_PATH}`]: { body: [] },
      },
    });
    await userEvent.click(await findArchiveEntry());
    const dialog = await screen.findByRole("dialog");

    // Live update moves the lead to another workspace while confirmation is open.
    act(() => {
      queryClient.setQueryData(threadAndAgentSessionsQuery(client).queryKey, (sessions) =>
        sessions?.map((session) =>
          session.id === flaky
            ? { ...session, workspaceId: "01a06d02-7200-7000-8000-0000000000c1" }
            : session,
        ),
      );
    });
    await userEvent.click(within(dialog).getByRole("button", { name: "Archive" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(readArchiveRequests(calls)).toEqual([{ sessionIds: [flaky, runbook] }]);
  });

  it("shows the archive date in place of More on an archived thread and links + to the project alone", async () => {
    const finished = THREAD_FIXTURES.finished;
    const archived: Session = {
      ...finished.session,
      done: DONE_AT,
      archived: { at: ARCHIVED_AT, by: "user" },
    };
    await renderThreadPart(HeaderOfThread, {
      thread: { ...finished, session: archived },
      inThreadSplit: true,
      handlers: buildSidebarHandlers({
        ...SIDEBAR_FIXTURE,
        threads: SIDEBAR_FIXTURE.threads.filter((each) => each.id !== archived.id),
      }),
    });

    expect(await screen.findByText("Archived 2 Nov")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "More" })).toBeNull();
    expect(readEndButtons()).toEqual(["Copy link", "Thread card", "Side pane"]);
    expect(readLinkNames()).toEqual(["Bump the Bun pin, done", "New thread in this project"]);

    const plus = within(readTabStrip()).getByRole("link", { name: "New thread in this project" });
    const search = new URL(plus.getAttribute("href")!, "http://hercule.test").searchParams;
    expect(search.get("project")).toBe(finished.session.projectId);
    expect(search.has("workspace")).toBe(false);
  });
});

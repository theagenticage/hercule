/**
 * Tests the thread header against the stubbed controller: the work's name and
 * the tabs, which are the lines of the work's sidebar row, how each tab is
 * named and ends, the link to a new thread in the workspace, the right end
 * (Copy link, the dock pill and More) in the thread's split and outside it,
 * Mark done and Reopen in More, the crumbs of a run's step session, and the
 * side pane's toggle, on the thread's page and on a subagent's page. The fit of the tabs in the room needs a layout, which
 * jsdom has none of, so it is not tested here.
 */
import type { JSX } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, within } from "@testing-library/react";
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

/** Renders the header of the thread `sessionId`, from its session's read, as the thread's page does. */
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

/** Returns the header's first pill: the project and the workspace's tabs. */
const readTabStrip = (): HTMLElement =>
  screen.getByRole("navigation", { name: "Sessions in this workspace" });

/** Returns the accessible name of every link in the tab strip, in order. */
const readLinkNames = (): readonly (string | null)[] =>
  within(readTabStrip())
    .getAllByRole("link")
    .map((link) => link.getAttribute("aria-label") ?? link.getAttribute("title"));

/** Returns the name of each button of the header's right end, in order. */
const readEndButtons = (): readonly (string | null)[] =>
  within(screen.getByRole("group", { name: "Thread actions" }))
    .getAllByRole("button")
    .map((button) => button.getAttribute("aria-label") ?? button.title);

const MARK_DONE_PATH = "/api/v1/sessions/mark-done";
const REOPEN_PATH = "/api/v1/sessions/reopen";
const DONE_AT = { at: "2026-09-10T09:00:00.000Z", by: "user" } as const;

/** Returns the stubbed controller's answers to the two Done moves, which change nothing. */
const answerDoneMoves = (): Record<string, Handler> => ({
  [`POST ${MARK_DONE_PATH}`]: { body: [] },
  [`POST ${REOPEN_PATH}`]: { body: [] },
});

/** Returns the bodies of the Done moves the app sent, as "<path> <session ids>", oldest first. */
const readDoneMoves = (calls: readonly Call[]): readonly string[] =>
  calls
    .filter((call) => call.method === "POST" && /\/sessions\/(mark-done|reopen)$/.test(call.path))
    .map((call) => `${call.path} ${(call.body as { sessionIds: string[] }).sessionIds.join(",")}`);

/**
 * Returns the sidebar's handlers with `change` applied to the thread
 * `FIXTURE_THREAD_IDS.flaky` and `FIXTURE_THREAD_IDS.runbook`, which share a
 * worktree, and with `agents` the Agent sessions of that worktree.
 */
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
  it("draws the work's name, and a tab per line of the work's row, in the row's order, with the open one selected", async () => {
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
    expect(open.classList.contains("is-on")).toBe(true);
    expect(other.getAttribute("aria-current")).toBeNull();
    expect(other.classList.contains("is-on")).toBe(false);
    expect(other.getAttribute("href")).toBe(`/threads/${FIXTURE_THREAD_IDS.flaky}`);
    // A working or waiting thread ends in its mark, which the name already
    // says, so the tab holds only its title and describes nothing.
    for (const tab of [open, other]) {
      expect(tab.querySelector("svg")).not.toBeNull();
      expect(tab.querySelector("small")).toBeNull();
      expect(tab.getAttribute("aria-describedby")).toBeNull();
    }
    expect(within(readTabStrip()).getByText("webshop")).toBeTruthy();
    // The row is named by its lead, which is the work's name, with its title as the tooltip.
    const name = readTabStrip().querySelector("[data-work-name]")!;
    expect(name.textContent).toBe("Fix flaky webhook tests");
    expect(name.getAttribute("title")).toBe("Fix flaky webhook tests");
  });

  it("selects the open tab by the session's id, not by the route", async () => {
    // The route is the flaky thread's, as the Office's drawer draws this header on a route that is no thread's.
    const runbook = SIDEBAR_FIXTURE.threads.find((each) => each.id === FIXTURE_THREAD_IDS.runbook)!;
    function HeaderOfRunbook(): JSX.Element {
      return <ThreadHeader session={runbook} />;
    }
    await renderThreadPart(HeaderOfRunbook, { thread: THREAD_FIXTURES.delegating });

    const flaky = within(readTabStrip()).getByRole("link", {
      name: "Fix flaky webhook tests, working",
    });
    const open = within(readTabStrip()).getByRole("link", {
      name: "Write the retry runbook, waiting on you",
    });
    expect(open.classList.contains("is-on")).toBe(true);
    expect(open.getAttribute("aria-current")).toBe("page");
    expect(flaky.classList.contains("is-on")).toBe(false);
  });

  it("draws the Agent sessions, an ended one too, and a Done thread with its mark, all named by role", async () => {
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
      role: "explore",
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
      "explore, Map the webhook handlers, can't be reached",
      "New thread in this workspace",
    ]);
    const done = within(readTabStrip()).getByRole("link", {
      name: "Fix flaky webhook tests, done",
    });
    expect(done.querySelector(".mark--done")).not.toBeNull();
    // A Done thread says its state with its mark and ends in nothing.
    expect(done.querySelector("small")).toBeNull();
    const role = within(readTabStrip()).getByRole("link", { name: /^review, / });
    expect(role.querySelector(".ptab-title")?.textContent).toBe("review");
    expect(role.querySelector(".ptab-title")?.getAttribute("title")).toBe(
      "Adversarial review of MwsResult endpoints",
    );
    expect(role.getAttribute("href")).toBe(`/threads/${reviewer.id}`);
  });

  it("draws the syncing marker in the free space after the pill, empty while nothing syncs", async () => {
    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.waiting });

    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    // It is in the room of the pill, which is how it follows the pill without changing the fit.
    expect(status.closest(".thread-tabs-room")).not.toBeNull();
  });

  it("draws a thread alone in its workspace as the crumb, its title as the work's name, and its tab, ending in the age it was last active", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-10T09:25:00.000Z"), toFake: ["Date"] });
    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.finished });

    expect(readLinkNames()).toEqual(["Bump the Bun pin, idle", "New thread in this workspace"]);
    expect(readTabStrip().querySelector("[data-work-name]")?.textContent).toBe("Bump the Bun pin");
    const tab = within(readTabStrip()).getByRole("link", {
      name: "Bump the Bun pin, idle",
      description: "22 minutes ago",
    });
    expect(tab.querySelector("small")?.textContent).toBe("22m");
    expect(tab.querySelector("svg")).not.toBeNull();
  });

  it("labels a thread with a role by it, names the tab starting with the role, and keeps the title as its tooltip", async () => {
    const { finished } = THREAD_FIXTURES;
    await renderThreadPart(HeaderOfThread, {
      thread: { ...finished, session: { ...finished.session, role: "review" } },
    });

    const tab = within(readTabStrip()).getByRole("link", {
      name: "review, Bump the Bun pin, idle",
    });
    const text = tab.querySelector(".ptab-title");
    expect(text?.textContent).toBe("review");
    expect(text?.getAttribute("title")).toBe("Bump the Bun pin");
    expect(text?.classList.contains("is-title")).toBe(false);
  });

  it("cuts a title with no role at 160px, which only a title-only label is", async () => {
    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.finished });

    expect(
      within(readTabStrip())
        .getByRole("link", { name: "Bump the Bun pin, idle" })
        .querySelector(".ptab-title")
        ?.classList.contains("is-title"),
    ).toBe(true);
  });

  it("numbers a role among every session of the workspace, an exited one included, as the sidebar does", async () => {
    const { waiting } = THREAD_FIXTURES;
    const open = { ...waiting.session, role: "review" };
    const earlier = buildSession({
      ...waiting.session,
      id: "01a06d02-7400-7000-8000-0000000000ff",
      title: "Review the webhook change",
      role: "review",
      status: "exited",
      openRequests: [],
      createdAt: "2026-09-10T09:00:00.000Z",
    });
    await renderThreadPart(HeaderOfThread, {
      thread: { ...waiting, session: open },
      handlers: buildSidebarHandlers({
        ...SIDEBAR_FIXTURE,
        threads: [
          earlier,
          ...SIDEBAR_FIXTURE.threads.map((each) => (each.id === open.id ? open : each)),
        ],
      }),
    });

    // The earlier thread is the first "review", and is a line of the row too.
    expect(readLinkNames()).toEqual([
      "review, Review the webhook change, can't be reached",
      "Fix flaky webhook tests, working",
      "review 2, Write the retry runbook, waiting on you",
      "New thread in this workspace",
    ]);
  });

  it("ends a tab in a word when the thread's sidebar row would", async () => {
    const { finished } = THREAD_FIXTURES;
    await renderThreadPart(HeaderOfThread, {
      thread: { ...finished, session: { ...finished.session, status: "queued" } },
    });

    const tab = within(readTabStrip()).getByRole("link", {
      name: "Bump the Bun pin, working",
      description: "queued",
    });
    expect(tab.querySelector("small")?.textContent).toBe("queued");
  });

  it("links + to a new thread in the thread's workspace", async () => {
    const { session } = THREAD_FIXTURES.finished;
    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.finished });

    const primary = SIDEBAR_FIXTURE.workspaces[0]!;
    expect(session.workspaceId).toBe(primary.id);
    expect(
      within(readTabStrip())
        .getByRole("link", { name: "New thread in this workspace" })
        .getAttribute("href"),
    ).toBe(`/?project=${session.projectId!}&workspace=${primary.id}`);
  });

  describe("when a partner of another project is open", () => {
    const { flaky, runbook } = FIXTURE_THREAD_IDS;
    const workspaceId = SIDEBAR_FIXTURE.threads.find((each) => each.id === flaky)!.workspaceId!;
    const [webshop, ops] = SIDEBAR_FIXTURE.projects;

    /** Returns an Agent session of the lead's worktree, in the ops project. */
    const buildOpsPartner = (): Session =>
      buildSession({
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

    /** Renders the header of `partner`, whose work is the row of the threads in the worktree. */
    const renderPartnerHeader = (
      partner: Session,
      change: (session: Session) => Session,
    ): ReturnType<typeof renderThreadPart> => {
      function HeaderOfPartner(): JSX.Element {
        return <ThreadHeader session={partner} />;
      }
      return renderThreadPart(HeaderOfPartner, {
        thread: THREAD_FIXTURES.waiting,
        handlers: buildWorktreeHandlers(change, [partner]),
      });
    };

    it("shows the work's project, and links + with it, not the partner's", async () => {
      await renderPartnerHeader(buildOpsPartner(), (session) => session);

      const strip = readTabStrip();
      expect(within(strip).getByText(webshop!.name)).toBeTruthy();
      expect(within(strip).queryByText(ops!.name)).toBeNull();
      expect(
        within(strip)
          .getByRole("link", { name: "New thread in this workspace" })
          .getAttribute("href"),
      ).toBe(`/?project=${webshop!.id}&workspace=${workspaceId}`);
    });

    it("shows No project when the work's lead has none, and links + with no project", async () => {
      await renderPartnerHeader(buildOpsPartner(), (session) => ({ ...session, projectId: null }));

      const strip = readTabStrip();
      expect(within(strip).getByText("No project")).toBeTruthy();
      expect(within(strip).queryByText(ops!.name)).toBeNull();
      expect(
        within(strip)
          .getByRole("link", { name: "New thread in this workspace" })
          .getAttribute("href"),
      ).toBe(`/?workspace=${workspaceId}`);
    });
  });

  it("draws no + while the thread's workspace is not ready, because a new thread could not join it", async () => {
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
  });

  it("draws a thread in no project and no workspace with its one tab and no +", async () => {
    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.failed });

    expect(readLinkNames()).toEqual(["Sketch the pricing page, idle"]);
    expect(within(readTabStrip()).getByText("No project")).toBeTruthy();
  });

  it("draws More as a button that opens a menu, and no Open in editor", async () => {
    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.finished });

    const more = screen.getByRole("button", { name: "More" });
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    expect(screen.queryByRole("button", { name: "Open in editor" })).toBeNull();
    expect(readLinkNames()).toEqual(["Bump the Bun pin, idle", "New thread in this workspace"]);
  });

  it("ends in Copy link, the dock pill and More, drawn by the thread's split", async () => {
    await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.finished,
      inThreadSplit: true,
    });

    expect(readEndButtons()).toEqual(["Copy link", "Thread card", "Side pane", "More"]);
    // The split draws the end over the header, outside it, so it never moves when the pane opens.
    expect(within(screen.getByRole("banner")).queryByRole("button", { name: "More" })).toBeNull();
  });

  it("ends in Copy link and More, with no dock pill, outside a thread's split, as in the Office's drawer", async () => {
    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.finished });

    expect(readEndButtons()).toEqual(["Copy link", "More"]);
    expect(within(screen.getByRole("banner")).getByRole("button", { name: "More" })).toBeTruthy();
  });
});

describe("Done in the thread header's More", () => {
  /** Opens More and chooses its first entry, `name`: "Mark done" or "Reopen". */
  const chooseDoneEntry = async (name: string): Promise<void> => {
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    await userEvent.click(screen.getByRole("menuitem", { name, hidden: true }));
  };

  it("lists Mark done above Archive…", async () => {
    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.waiting });

    await userEvent.click(screen.getByRole("button", { name: "More" }));

    expect(
      screen.getAllByRole("menuitem", { hidden: true }).map((item) => item.textContent),
    ).toEqual(["Mark done", "Archive…"]);
  });

  it("marks every thread of the row that is not done, and only those, with one request", async () => {
    const { flaky, runbook } = FIXTURE_THREAD_IDS;
    const { calls } = await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.waiting,
      // The lead was marked done elsewhere, as `hercule session done` does.
      handlers: buildWorktreeHandlers((session) =>
        session.id === flaky ? { ...session, done: DONE_AT } : session,
      ),
    });

    await chooseDoneEntry("Mark done");

    expect(readDoneMoves(calls)).toEqual([`${MARK_DONE_PATH} ${runbook}`]);
  });

  it("marks both threads of a row with none done, in the row's order", async () => {
    const { flaky, runbook } = FIXTURE_THREAD_IDS;
    const { calls } = await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.waiting,
      handlers: buildWorktreeHandlers((session) => session),
    });

    await chooseDoneEntry("Mark done");

    expect(readDoneMoves(calls)).toEqual([`${MARK_DONE_PATH} ${flaky},${runbook}`]);
  });

  it("becomes Reopen once every thread is done, and reopens every thread of the row", async () => {
    const { flaky, runbook } = FIXTURE_THREAD_IDS;
    const { calls } = await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.waiting,
      handlers: buildWorktreeHandlers((session) => ({ ...session, done: DONE_AT })),
    });

    expect(screen.queryByRole("menuitem", { name: "Mark done", hidden: true })).toBeNull();
    await chooseDoneEntry("Reopen");

    expect(readDoneMoves(calls)).toEqual([`${REOPEN_PATH} ${flaky},${runbook}`]);
  });

  it("is not offered for a session that has no row, such as an Agent session in a workspace with no thread", async () => {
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

    // Its More is drawn inert, with no menu.
    expect(screen.getByTitle("More").getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByRole("menuitem", { name: "Mark done", hidden: true })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Reopen", hidden: true })).toBeNull();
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
  // The ids the contract accepts, taken from a fixture thread on the fixture's runner.
  const { runnerId, permissionProfileId, providerAccountId } = THREAD_FIXTURES.finished.session;

  /** The run's first step session, which has finished its turn. */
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

  /** The step session whose header is drawn, at work. */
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

  /** The stubbed controller's answers for the run's workspace, its sessions, its run and its workflow. */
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

  /** Answers the workspace list with the run's workspace holding `sessionIds`. */
  const holdRunWorkspace = (sessionIds: readonly string[]): Record<string, Handler> => ({
    "GET /api/v1/workspaces": {
      body: {
        items: [
          ...SIDEBAR_FIXTURE.workspaces,
          buildWorkspace({ id: WORKSPACE_ID, runnerId, kind: "ephemeral", sessionIds }),
        ],
      },
    },
  });

  /** Renders the header of the implement step's session. */
  const renderStepHeader = (over?: Readonly<Record<string, Handler>>) => {
    vi.useFakeTimers({ now: new Date("2026-10-11T10:00:00.000Z"), toFake: ["Date"] });
    return renderThreadPart(HeaderOfThread, {
      thread: { ...THREAD_FIXTURES.finished, session: IMPLEMENT_SESSION },
      handlers: buildRunHandlers(over),
    });
  };

  const readStepStrip = (): HTMLElement =>
    screen.getByRole("navigation", { name: "Sessions in this workspace" });

  /** Returns every link of the strip in order, named by its `aria-label` or else its text. */
  const readStepLinkNames = (): readonly (string | null)[] =>
    within(readStepStrip())
      .getAllByRole("link")
      .map((link) => link.getAttribute("aria-label") ?? link.textContent);

  it("draws Workflows, the run's workflow and the run, then a tab per session of the run's workspace", async () => {
    await renderStepHeader();

    const strip = readStepStrip();
    const workflows = await within(strip).findByRole("link", { name: "Workflows" });
    expect(workflows.getAttribute("href")).toBe("/workflows");
    expect(
      within(strip).getByRole("link", { name: "Ticket to pull request" }).getAttribute("href"),
    ).toBe(`/workflows/${WORKFLOW_ID}`);
    const run = within(strip).getByRole("link", { name: "Run Today 09:30, Running" });
    expect(run.getAttribute("href")).toBe(`/runs/${RUN_ID}`);
    // The run's one step is at work, so its mark is drawn.
    expect(run.querySelector("svg")).not.toBeNull();
    expect(within(strip).queryByText("No project")).toBeNull();
    expect(readStepLinkNames()).toEqual([
      "Workflows",
      "Ticket to pull request",
      "Run Today 09:30, Running",
      "plan, Ticket to pull request · plan, idle",
      "implement, Ticket to pull request · implement, working",
    ]);
  });

  it("names the run's link with the run's state, so a finished run does not sound like a live one", async () => {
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
      await within(readStepStrip()).findByRole("link", { name: "Run Today 09:30, Completed" }),
    ).toBeTruthy();
  });

  it("labels each tab with its step's id, and keeps the full title as its tooltip", async () => {
    await renderStepHeader();
    await within(readStepStrip()).findByRole("link", { name: "Workflows" });

    const open = within(readStepStrip()).getByRole("link", {
      name: "implement, Ticket to pull request · implement, working",
    });
    expect(open.textContent).toBe("implement");
    expect(open.getAttribute("aria-current")).toBe("page");
    expect(open.querySelector(".ptab-title")?.getAttribute("title")).toBe(
      "Ticket to pull request · implement",
    );
    const other = within(readStepStrip()).getByRole("link", {
      name: "plan, Ticket to pull request · plan, idle",
    });
    expect(other.textContent).toContain("plan");
    expect(other.getAttribute("href")).toBe(`/threads/${PLAN_ID}`);
  });

  it("draws no +, because a new thread would not be a session of the run, and no Done or work name, because a run's sessions have no row", async () => {
    await renderStepHeader();
    await within(readStepStrip()).findByRole("link", { name: "Workflows" });

    expect(
      within(readStepStrip()).queryByRole("link", { name: "New thread in this workspace" }),
    ).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Mark done", hidden: true })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Reopen", hidden: true })).toBeNull();
    expect(readStepStrip().querySelector("[data-work-name]")).toBeNull();
  });

  it("lists a thread that works in the run's workspace as a tab, labelled with its title", async () => {
    const bunPin = FIXTURE_THREAD_IDS.bunPin;
    const answerThreads = buildSidebarHandlers({
      ...SIDEBAR_FIXTURE,
      threads: SIDEBAR_FIXTURE.threads.map((each) =>
        each.id === bunPin ? { ...each, workspaceId: WORKSPACE_ID } : each,
      ),
    })["GET /api/v1/sessions"] as (call: Call) => unknown;
    await renderStepHeader({
      ...holdRunWorkspace([PLAN_ID, IMPLEMENT_ID, bunPin]),
      "GET /api/v1/sessions": (call) =>
        !new URLSearchParams(call.search).getAll("kind").includes("thread")
          ? { body: { items: [PLAN_SESSION, IMPLEMENT_SESSION] } }
          : (answerThreads(call) as { body: unknown }),
    });
    await within(readStepStrip()).findByRole("link", { name: "Workflows" });

    const thread = within(readStepStrip()).getByRole("link", { name: "Bump the Bun pin, idle" });
    expect(thread.textContent).toContain("Bump the Bun pin");
    expect(readStepLinkNames().slice(-3)).toEqual([
      "plan, Ticket to pull request · plan, idle",
      "implement, Ticket to pull request · implement, working",
      "Bump the Bun pin, idle",
    ]);
  });

  it("does not add a step session to the tabs of a thread in the same workspace", async () => {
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

  it("opens without waiting on a workflow read that never answers, and still draws the crumbs", async () => {
    await renderStepHeader({ [`GET /api/v1/workflows/${WORKFLOW_ID}`]: neverAnswer });

    const strip = readStepStrip();
    expect(
      await within(strip).findByRole("link", { name: "Run Today 09:30, Running" }),
    ).toBeTruthy();
    expect(within(strip).getByRole("link", { name: "Ticket to pull request" })).toBeTruthy();
  });

  it("names a workflow that was deleted from the run's plan, with no link", async () => {
    await renderStepHeader({
      [`GET /api/v1/workflows/${WORKFLOW_ID}`]: {
        status: 404,
        body: buildErrorBody("not_found", "no such workflow"),
      },
    });

    const strip = readStepStrip();
    await within(strip).findByRole("link", { name: "Workflows" });
    expect(within(strip).queryByRole("link", { name: "Ticket to pull request" })).toBeNull();
    expect(within(strip).getByText("deleted")).toBeTruthy();
    expect(within(strip).getByText("Ticket to pull request", { selector: "span" })).toBeTruthy();
  });

  it("leaves a way back to Workflows when the run is gone, and keeps the tabs", async () => {
    await renderStepHeader({
      [`GET /api/v1/runs/${RUN_ID}`]: {
        status: 404,
        body: buildErrorBody("not_found", "no such run"),
      },
    });

    const strip = readStepStrip();
    await within(strip).findByRole("link", { name: "Workflows" });
    expect(readStepLinkNames()).toEqual([
      "Workflows",
      "plan, Ticket to pull request · plan, idle",
      "implement, Ticket to pull request · implement, working",
    ]);
  });
});

describe("the side pane's toggle", () => {
  // The Office's thread drawer draws no toggle; office-screen.integration.test.tsx checks that.

  /** Starts the app signed in at `path`, with the delegating thread's reads. */
  const openApp = (path: string) => {
    stubElementSize(800, 800);
    // The pane lists a running subagent, whose row watches whether it is on screen.
    stubIntersectionObserver();
    stubApi({
      ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, accounts: [FIXTURE_ACCOUNT] }),
      ...buildThreadHandlers(THREAD_FIXTURES.delegating),
    });
    return renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }), {
      path,
    });
  };

  it("shows and hides the thread's side pane, pressed while the pane is open", async () => {
    await openApp(`/threads/${FIXTURE_THREAD_IDS.flaky}`);
    const toggle = await screen.findByRole("button", { name: "Side pane" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.title).toBe("Show the side pane");

    await userEvent.click(toggle);

    expect(toggle.title).toBe("Hide the side pane");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.classList.contains("is-on")).toBe(true);
    expect(await screen.findByRole("complementary", { name: "Side pane" })).toBeTruthy();
  });

  it("is drawn on a subagent's page too", async () => {
    await openApp(`/threads/${FIXTURE_THREAD_IDS.flaky}/subagents/${FIXTURE_SUBAGENT.id}`);
    expect(await screen.findByRole("button", { name: "Side pane" })).toBeTruthy();
  });
});

describe("Archiving from the thread header", () => {
  const ARCHIVE_PATH = "/api/v1/sessions/archive";
  const ARCHIVED_AT = "2026-11-02T12:00:00.000Z";

  /** Returns the bodies of the archive requests the app sent. */
  const readArchiveRequests = (calls: readonly Call[]): readonly unknown[] =>
    calls.filter((call) => call.path === ARCHIVE_PATH).map((call) => call.body);

  /** Opens More and returns its "Archive…" entry. */
  const findArchiveEntry = async (): Promise<HTMLElement> => {
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    return screen.getByRole("menuitem", { name: "Archive…", hidden: true });
  };

  it("asks first, with Keep it focused, and sends nothing when the user keeps the thread", async () => {
    const { calls } = await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.finished });

    await userEvent.click(await findArchiveEntry());

    const dialog = await screen.findByRole("dialog", { name: "Archive Bump the Bun pin?" });
    expect(within(dialog).getByText(/^Its threads leave the sidebar for good/).textContent).toBe(
      "Its threads leave the sidebar for good and can never be resumed. Their transcripts stay readable. Hercule removes the workspace and everything in it once nobody has used it for 7 days, files you never committed included.",
    );
    const keep = within(dialog).getByRole("button", { name: "Keep it" });
    expect(document.activeElement).toBe(keep);
    expect(within(dialog).getByRole("button", { name: "Archive" }).className).toContain(
      "btn--danger",
    );

    await userEvent.click(keep);

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(readArchiveRequests(calls)).toEqual([]);
  });

  it("archives every Thread of the row in one request once the user confirms", async () => {
    const { flaky, runbook } = FIXTURE_THREAD_IDS;
    const { calls } = await renderThreadPart(HeaderOfThread, {
      thread: THREAD_FIXTURES.waiting,
      handlers: {
        ...buildWorktreeHandlers((session) => ({ ...session, status: "idle" })),
        [`POST ${ARCHIVE_PATH}`]: { body: [] },
      },
    });

    await userEvent.click(await findArchiveEntry());
    await userEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Archive" }),
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(readArchiveRequests(calls)).toEqual([{ sessionIds: [flaky, runbook] }]);
  });

  it("archives the row as it was when the confirmation opened, even when the row changes meanwhile", async () => {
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

    // A live update moves the lead to another workspace, so the open thread's row loses it.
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

    expect(readArchiveRequests(calls)).toEqual([{ sessionIds: [flaky, runbook] }]);
  });

  it("disables the entry while a session of the row works, with the reason as its tooltip", async () => {
    await renderThreadPart(HeaderOfThread, { thread: THREAD_FIXTURES.waiting });

    const entry = await findArchiveEntry();
    expect(entry.getAttribute("aria-disabled")).toBe("true");
    expect(entry.title).toBe("Fix flaky webhook tests is working. Stop it first.");

    await userEvent.click(entry);

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  describe("on an archived thread opened from a link", () => {
    /** The finished thread, archived, which the controller no longer lists. */
    const renderArchivedHeader = () => {
      const finished = THREAD_FIXTURES.finished;
      const archived: Session = {
        ...finished.session,
        done: DONE_AT,
        archived: { at: ARCHIVED_AT, by: "user" },
      };
      return renderThreadPart(HeaderOfThread, {
        thread: { ...finished, session: archived },
        inThreadSplit: true,
        handlers: {
          ...buildSidebarHandlers({
            ...SIDEBAR_FIXTURE,
            threads: SIDEBAR_FIXTURE.threads.filter((each) => each.id !== archived.id),
          }),
        },
      });
    };

    it("shows the day it was archived in place of More, and keeps the side pane toggle", async () => {
      await renderArchivedHeader();

      expect(await screen.findByText("Archived 2 Nov")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "More" })).toBeNull();
      expect(readEndButtons()).toEqual(["Copy link", "Thread card", "Side pane"]);
      expect(readLinkNames()).toEqual(["Bump the Bun pin, done", "New thread in this project"]);
    });

    it("starts a new thread in the project alone, without the archived thread's workspace", async () => {
      await renderArchivedHeader();

      const plus = await within(readTabStrip()).findByRole("link", {
        name: "New thread in this project",
      });

      const href = plus.getAttribute("href")!;
      const search = new URL(href, "http://hercule.test").searchParams;
      expect(search.get("project")).toBe(THREAD_FIXTURES.finished.session.projectId);
      expect(search.has("workspace")).toBe(false);
    });
  });
});

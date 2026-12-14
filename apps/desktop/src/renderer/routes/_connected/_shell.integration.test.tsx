/**
 * Tests the shell route's data and wiring: the loader's reads, the live
 * connection that keeps them current, File > New Thread, Go > Office and
 * Go > Workflows, what the shell sends main for the dock badge, the
 * notifications and the Go menu, and what it opens when main asks for a
 * thread or an assistant.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, type QueryClient } from "@tanstack/react-query";
import { invalidateWithoutCancelling } from "@hercule/client-core";
import type { OpenRequest, Session, SessionRequest } from "@hercule/contract";
import { ageClock } from "../../app/age-clock";
import { readThreadOpens } from "../../app/recent-threads";
import { projectsQuery, sessionQuery, threadAndAgentSessionsQuery } from "../../app/queries";
import {
  buildErrorBody,
  buildFixtureAssistant,
  buildFixtureAssistantSession,
  buildConversationHandlers,
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
  holdAnswer,
  renderApp,
  SIDEBAR_FIXTURE,
  startApp,
  stubApi,
  THREAD_FIXTURES,
  type Call,
  type Handler,
  type LiveStub,
} from "../../app/testing";

// The shell runs `invalidateWithoutCancelling` once for each query key a push
// lists, so its calls count the pushes the app has handled. The function
// itself is the real one.
vi.mock("@hercule/client-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hercule/client-core")>();
  return { ...actual, invalidateWithoutCancelling: vi.fn(actual.invalidateWithoutCancelling) };
});

// The Office draws a 3D scene, which jsdom cannot, so a stub stands in for it.
vi.mock("../../office/office-screen", () => ({ OfficeScreen: () => <p>The Office</p> }));

afterEach(() => {
  onlineManager.setOnline(true);
});

/** Counts the reads of one path, such as `/api/v1/sessions`, among `calls`. */
const countReads = (calls: readonly Call[], path: string): number =>
  calls.filter((call) => call.method === "GET" && call.path === path).length;

/** Checks whether `call` reads the thread list, not another listing of sessions. */
const readsThreads = (call: Call): boolean =>
  call.method === "GET" &&
  call.path === "/api/v1/sessions" &&
  new URLSearchParams(call.search).getAll("kind").includes("thread");

/** Counts the reads of the thread list among `calls`. */
const countThreadReads = (calls: readonly Call[]): number => calls.filter(readsThreads).length;

/** Ada, an assistant whose current session waits on the user's approval of `make deploy`. */
const ADA = buildFixtureAssistant({
  id: "01a06d02-7700-7000-8000-000000000001",
  name: "Ada",
  mainConversationId: "01a06d02-7800-7000-8000-000000000001",
});
const ADA_SESSION = buildFixtureAssistantSession(ADA, {
  id: "01a06d02-7400-7000-8000-000000000101",
  status: "busy",
  lastActivityAt: "2026-09-10T09:01:00.000Z",
  openRequests: [
    {
      requestId: "req-ada",
      itemId: "tool-ada",
      kind: "command_approval",
      decisions: ["allow", "deny"],
      detail: { command: "make deploy" },
    },
  ],
});

/** Checks whether `call` reads the current session of one conversation, as an assistant's pose needs. */
const readsConversation = (call: Call): boolean =>
  call.path === "/api/v1/sessions" && new URLSearchParams(call.search).has("conversationId");

/** Counts the reads of one conversation's current session among `calls`. */
const countConversationReads = (calls: readonly Call[], conversationId: string): number =>
  calls.filter(
    (call) =>
      readsConversation(call) &&
      new URLSearchParams(call.search).get("conversationId") === conversationId,
  ).length;

/** Milo, an assistant whose current session is idle. */
const MILO = buildFixtureAssistant({
  id: "01a06d02-7700-7000-8000-000000000003",
  name: "Milo",
  mainConversationId: "01a06d02-7800-7000-8000-000000000003",
});
const MILO_SESSION = buildFixtureAssistantSession(MILO, {
  id: "01a06d02-7400-7000-8000-000000000103",
  status: "idle",
});

/** The sidebar fixture's handlers, with Ada and her waiting session added. */
const WITH_ADA = {
  ...buildSidebarHandlers({
    ...SIDEBAR_FIXTURE,
    assistants: [{ assistant: ADA, session: ADA_SESSION }],
  }),
  // Ada's page reads her Conversation, which holds no message.
  ...buildConversationHandlers({ assistant: ADA, session: ADA_SESSION, messages: [] }),
};

/**
 * Starts the app signed in, at `path`, with the sidebar fixture and
 * `handlers` on top, and waits until the live connection holds the shell's
 * twelve subscriptions and every read has settled, including the reads the
 * first connection makes.
 */
const startShell = async ({
  handlers = {},
  path = "/",
}: { readonly handlers?: Readonly<Record<string, Handler>>; readonly path?: string } = {}) => {
  const calls = stubApi({ ...buildSidebarHandlers(SIDEBAR_FIXTURE), ...handlers });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const app = await renderApp(fake, { path });
  await waitForShellLive(app.live, app.context.queryClient);
  return { calls, fake, ...app };
};

/** Waits until the live connection holds the shell's twelve subscriptions and no read is running. */
const waitForShellLive = async (live: LiveStub, queryClient: QueryClient): Promise<void> => {
  await waitFor(() => {
    expect([...live.readTopics()].sort()).toEqual([
      "assistant",
      "connection",
      "externalEntity",
      "notification",
      "plugin",
      "provider",
      "run",
      "runner",
      "session",
      "signal",
      "task",
      "workspace",
    ]);
    expect(queryClient.isFetching()).toBe(0);
  });
};

describe("the shell's loader", () => {
  it("reads sidebar data and paginates Threads and Agent sessions of the last 14 days before rendering", async () => {
    const [first, ...rest] = SIDEBAR_FIXTURE.threads;
    const { calls, context } = await startShell({
      handlers: {
        "GET /api/v1/sessions": (call) => ({
          body:
            new URLSearchParams(call.search).get("cursor") === null
              ? { items: [first], nextCursor: "page-2" }
              : { items: rest },
        }),
      },
    });
    for (const path of [
      "/api/v1/sessions",
      "/api/v1/projects",
      "/api/v1/workspaces",
      "/api/v1/resources",
      "/api/v1/runners",
      "/api/v1/provider-accounts",
      "/api/v1/providers",
      "/api/v1/harnesses",
      "/api/v1/user",
      "/api/v1/assistants",
      "/api/v1/signals",
      "/api/v1/plugins",
    ]) {
      expect(countReads(calls, path), path).toBeGreaterThan(0);
    }
    const client = context.controller!.client;
    expect(context.queryClient.getQueryData(threadAndAgentSessionsQuery(client).queryKey)).toEqual(
      SIDEBAR_FIXTURE.threads,
    );
    const reads = calls.filter(readsThreads).slice(0, 2);
    expect(reads.map((call) => new URLSearchParams(call.search).get("cursor"))).toEqual([
      null,
      "page-2",
    ]);
    const [firstRead, secondRead] = reads.map((call) =>
      new URLSearchParams(call.search).get("doneSince"),
    );
    expect(secondRead).toBe(firstRead);
    expect(Date.now() - Date.parse(firstRead!)).toBeGreaterThanOrEqual(14 * 24 * 60 * 60 * 1000);
  });

  it("waits for each assistant's current session before the shell renders", async () => {
    const held = holdAnswer();
    const calls = stubApi({
      ...buildSidebarHandlers(SIDEBAR_FIXTURE),
      ...WITH_ADA,
      "GET /api/v1/sessions": (call) =>
        readsConversation(call) ? held.handler() : { body: { items: SIDEBAR_FIXTURE.threads } },
    });
    await startApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }));
    await waitFor(() => {
      expect(calls.some(readsConversation)).toBe(true);
    });
    // Rendered now, the shell would show Ada idle until her session arrived.
    expect(screen.queryByRole("navigation", { name: "Assistants" })).toBeNull();

    held.answer({ body: { items: [ADA_SESSION] } });

    const section = await screen.findByRole("navigation", { name: "Assistants" });
    expect(within(section).getByRole("link", { name: "Ada, waiting on you" })).toBeTruthy();
  });

  it("shows the sign-in screen, with the caches emptied, when the controller rejects the saved token", async () => {
    stubApi({
      ...buildSidebarHandlers(SIDEBAR_FIXTURE),
      "GET /api/v1/user": { status: 401, body: buildErrorBody("unauthenticated", "token revoked") },
    });
    const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "revoked" });
    const { router, context } = await renderApp(fake);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/login");
    });
    expect(fake.tokenWrites).toEqual([null]);
    expect(await screen.findByRole("textbox", { name: "Username" })).toBeTruthy();
    // The other reads succeeded before the controller rejected the token.
    // Kept, they would show as the sidebar of whoever signs in next.
    const client = context.controller!.client;
    expect(
      context.queryClient.getQueryData(threadAndAgentSessionsQuery(client).queryKey),
    ).toBeUndefined();
  });
});

describe("the shell's live connection", () => {
  it("re-reads sessions (even when navigator reports offline), runners, and provider accounts on pushes", async () => {
    const { calls, live } = await startShell();
    const threadsBefore = countThreadReads(calls);
    const runnersBefore = countReads(calls, "/api/v1/runners");
    const accountsBefore = countReads(calls, "/api/v1/provider-accounts");
    const providersBefore = countReads(calls, "/api/v1/providers");

    onlineManager.setOnline(false);
    act(() => {
      live.pushInvalidation("session", [FIXTURE_THREAD_IDS.flaky]);
      live.pushInvalidation("provider");
      live.pushInvalidation("runner", [SIDEBAR_FIXTURE.runners[0]!.id]);
    });
    await waitFor(() => {
      expect(countThreadReads(calls)).toBe(threadsBefore + 1);
      expect(countReads(calls, "/api/v1/provider-accounts")).toBe(accountsBefore + 1);
      expect(countReads(calls, "/api/v1/runners")).toBe(runnersBefore + 1);
    });
    expect(countReads(calls, "/api/v1/providers")).toBe(providersBefore);
  });

  it("keeps at most one read running and one waiting through a storm of pushes, and ends on the last state", async () => {
    // The controller's thread list changes with every push. A read returns
    // the list as it was when the read arrived, and is answered only when
    // the test says so.
    let version = 0;
    let holdReads = false;
    let running = 0;
    let mostRunning = 0;
    const held: Array<() => void> = [];
    const buildThreads = (at: number): readonly Session[] => [
      { ...SIDEBAR_FIXTURE.threads[0]!, title: `version ${String(at)}` },
    ];
    const answerThreads: Handler = (call) => {
      // The read of the live sessions that are not threads returns none, and is never held.
      if (!readsThreads(call)) return { body: { items: [] } };
      const listed = { body: { items: buildThreads(version) } };
      if (!holdReads) return listed;
      running += 1;
      mostRunning = Math.max(mostRunning, running);
      return new Promise((resolve) => {
        held.push(() => {
          running -= 1;
          resolve(listed);
        });
      });
    };
    const { calls, live, context } = await startShell({
      handlers: { "GET /api/v1/sessions": answerThreads },
    });
    const queryClient = context.queryClient;
    const threadsKey = threadAndAgentSessionsQuery(context.controller!.client).queryKey;
    holdReads = true;
    const before = countThreadReads(calls);

    // Counts the pushes the app has handled: each invalidates the `sessions`
    // prefix once.
    const invalidate = vi.mocked(invalidateWithoutCancelling);
    invalidate.mockClear();
    const countHandledPushes = () =>
      invalidate.mock.calls.filter(([, queryKey]) => JSON.stringify(queryKey) === '["sessions"]')
        .length;

    const PUSHES = 10;
    for (let push = 1; push <= PUSHES; push += 1) {
      version = push;
      act(() => {
        live.pushInvalidation("session");
      });
    }
    await waitFor(() => {
      expect(countHandledPushes()).toBe(PUSHES);
    });
    // The first push started a read, and every later one joined it.
    expect(countThreadReads(calls)).toBe(before + 1);
    expect(held).toHaveLength(1);

    // That read saw version 1. Once it is answered, one more read starts,
    // and sees the last version.
    act(() => {
      held.shift()!();
    });
    await waitFor(() => {
      expect(held).toHaveLength(1);
    });
    act(() => {
      held.shift()!();
    });
    await waitFor(() => {
      expect(queryClient.getQueryData<readonly Session[]>(threadsKey)?.[0]?.title).toBe(
        `version ${String(PUSHES)}`,
      );
    });
    await waitFor(() => {
      expect(queryClient.isFetching()).toBe(0);
    });
    expect(countThreadReads(calls)).toBe(before + 2);
    expect(mostRunning).toBe(1);
  });

  it("reads the projects, workspaces and resources again after a reconnect, and has the age clock read the time", async () => {
    const { calls, live } = await startShell();
    for (const path of ["/api/v1/projects", "/api/v1/workspaces", "/api/v1/resources"]) {
      expect(countReads(calls, path), path).toBe(path === "/api/v1/workspaces" ? 2 : 1);
    }
    const refresh = vi.spyOn(ageClock, "refresh");

    live.drop();
    await waitFor(() => {
      for (const path of ["/api/v1/projects", "/api/v1/workspaces", "/api/v1/resources"]) {
        expect(countReads(calls, path), path).toBe(path === "/api/v1/workspaces" ? 3 : 2);
      }
    });
    expect(refresh).toHaveBeenCalled();
    refresh.mockRestore();
  });

  it("empties caches and redirects to sign-in when the live token is rejected, so signing in again reads afresh", async () => {
    let revoked = false;
    const { calls, live, router, context } = await startShell({
      handlers: {
        "POST /api/v1/auth/ws-ticket": () =>
          revoked
            ? { status: 401, body: buildErrorBody("unauthenticated", "token revoked") }
            : { body: { ticket: "ws-ticket" } },
        "POST /api/v1/auth/login": {
          body: { token: "fresh-bearer", expiresAt: "2026-10-29T12:00:00.000Z" },
        },
      },
    });
    const projectsKey = projectsQuery(context.controller!.client).queryKey;
    expect(context.queryClient.getQueryData(projectsKey)).toBeDefined();

    revoked = true;
    live.drop();
    expect(await screen.findByRole("textbox", { name: "Username" })).toBeTruthy();
    expect(context.queryClient.getQueryData(projectsKey)).toBeUndefined();

    revoked = false;
    const projectReads = countReads(calls, "/api/v1/projects");
    const user = userEvent.setup();
    await user.type(screen.getByRole("textbox", { name: "Username" }), "rogier");
    await user.type(screen.getByLabelText("Password"), "hunter2");
    await user.click(screen.getByRole("button", { name: "Sign in" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/");
    });
    expect(countReads(calls, "/api/v1/projects")).toBe(projectReads + 1);
  });
});

describe("File > New Thread and Go menu commands", () => {
  it("opens the project picker, whose pick opens a Draft Thread in that project", async () => {
    const { fake, router } = await startShell({ path: `/threads/${FIXTURE_THREAD_IDS.runbook}` });

    fake.sendMenuCommand("newThread");
    const picker = await screen.findByRole("dialog", { name: "New thread in" });
    expect(router.state.location.pathname).toBe(`/threads/${FIXTURE_THREAD_IDS.runbook}`);

    await userEvent.click(within(picker).getByRole("button", { name: /^ops/ }));
    await waitFor(() => {
      expect(router.state.location.href).toBe(`/?project=${SIDEBAR_FIXTURE.projects[1]!.id}`);
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens Office and Workflows from menu commands and closes any open picker", async () => {
    const { fake, router } = await startShell({ path: `/threads/${FIXTURE_THREAD_IDS.runbook}` });
    fake.sendMenuCommand("newThread");
    await screen.findByRole("dialog", { name: "New thread in" });

    fake.sendMenuCommand("openOffice");
    expect(await screen.findByText("The Office")).toBeTruthy();
    expect(router.state.location.href).toBe("/office");
    expect(screen.queryByRole("dialog")).toBeNull();

    fake.sendMenuCommand("newThread");
    await screen.findByRole("dialog", { name: "New thread in" });
    fake.sendMenuCommand("openWorkflows");
    await waitFor(() => {
      expect(router.state.location.href).toBe("/workflows");
    });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("routes Office destinations to the drawer for active sessions and to their own screen for done or ended ones", async () => {
    const bunPin = SIDEBAR_FIXTURE.threads.find((each) => each.id === FIXTURE_THREAD_IDS.bunPin)!;
    const buildAgentSession = (id: string, over: Partial<Session>): Session => ({
      ...bunPin,
      id,
      title: "Reviewer",
      kind: "agent",
      agentId: "01a06d02-7c00-7000-8000-000000000001",
      ...over,
    });
    const working = buildAgentSession("01a06d02-7b00-7000-8000-0000000000a1", { status: "busy" });
    const ended = buildAgentSession("01a06d02-7b00-7000-8000-0000000000a2", { status: "exited" });
    const threads = SIDEBAR_FIXTURE.threads.map((thread) =>
      thread.id === FIXTURE_THREAD_IDS.backupsKey
        ? { ...thread, done: { at: "2026-09-10T09:03:00.000Z", by: "user" as const } }
        : thread,
    );
    const { context, fake, router } = await startShell({
      path: "/office",
      handlers: {
        ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, threads, agentSessions: [working, ended] }),
        ...buildThreadHandlers(THREAD_FIXTURES.finished),
      },
    });

    fake.openDestination({ kind: "thread", sessionId: FIXTURE_THREAD_IDS.bunPin });
    await waitFor(() => {
      expect(router.state.location.search).toEqual({ session: FIXTURE_THREAD_IDS.bunPin });
    });
    expect(router.state.location.pathname).toBe("/office");

    fake.openDestination({ kind: "thread", sessionId: working.id });
    await waitFor(() => {
      expect(router.state.location.search).toEqual({ session: working.id });
    });

    const client = context.controller!.client;
    context.queryClient.setQueryDefaults(sessionQuery(client, ended.id).queryKey, {
      gcTime: Infinity,
    });
    context.queryClient.setQueryData(sessionQuery(client, ended.id).queryKey, {
      ...ended,
      status: "busy",
    });
    fake.openDestination({ kind: "thread", sessionId: ended.id });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${ended.id}`);
    });

    await act(() => router.navigate({ to: "/office" }));
    fake.openDestination({ kind: "thread", sessionId: FIXTURE_THREAD_IDS.backupsKey });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${FIXTURE_THREAD_IDS.backupsKey}`);
    });
  });
});

describe("the Threads' turn ends", () => {
  it("sends each Thread with its last turn end to main, and again only when a turn end changes", async () => {
    let threads = SIDEBAR_FIXTURE.threads;
    const { fake, live } = await startShell({
      handlers: { "GET /api/v1/sessions": () => ({ body: { items: threads } }) },
    });
    const readFlaky = () =>
      fake.turnResultLists.at(-1)?.find((each) => each.sessionId === FIXTURE_THREAD_IDS.flaky);
    expect(fake.turnResultLists).toHaveLength(1);
    expect(fake.turnResultLists[0]!.map((each) => each.sessionId)).toEqual(
      SIDEBAR_FIXTURE.threads
        .filter((thread) => thread.kind === "thread" && thread.archived === undefined)
        .map((thread) => thread.id),
    );

    const update = (change: Partial<Session>): void => {
      threads = threads.map((thread) =>
        thread.id === FIXTURE_THREAD_IDS.flaky ? { ...thread, ...change } : thread,
      );
      act(() => {
        live.pushInvalidation("session", [FIXTURE_THREAD_IDS.flaky]);
      });
    };
    // A Request that opens ends no turn: the waiting list changes, this one does not.
    const waitingSends = fake.waitingLists.length;
    update({
      openRequests: [
        {
          requestId: "req-turn",
          itemId: "tool-turn",
          kind: "command_approval",
          decisions: ["allow", "deny"],
          detail: { command: "pnpm test" },
        },
      ],
    });
    await waitFor(() => {
      expect(fake.waitingLists.length).toBeGreaterThan(waitingSends);
    });
    expect(fake.turnResultLists).toHaveLength(1);

    update({ lastTurnEndedAt: "2026-12-12T09:05:00.000Z", lastTurnState: "failed" });
    await waitFor(() => {
      expect(readFlaky()).toEqual({
        sessionId: FIXTURE_THREAD_IDS.flaky,
        title: "Fix flaky webhook tests",
        lastTurn: { endedAt: "2026-12-12T09:05:00.000Z", state: "failed" },
        seen: false,
        snooze: null,
      });
    });
    expect(fake.turnResultLists).toHaveLength(2);
  });
});

/** The fixture's one waiting thread, as the shell sends it to main. */
const RUNBOOK_WAITING = {
  destination: { kind: "thread", sessionId: FIXTURE_THREAD_IDS.runbook },
  requestId: "req-1",
  openRequestIds: ["req-1"],
  title: "Write the retry runbook",
  body: "Run git push?",
};

describe("the threads and assistants waiting on the user", () => {
  it("sends waiting threads and assistants to main, newest first, and skips duplicate pushes", async () => {
    let threads = SIDEBAR_FIXTURE.threads;
    const { fake, live } = await startShell({
      handlers: {
        ...WITH_ADA,
        "GET /api/v1/sessions": (call) =>
          readsConversation(call)
            ? { body: { items: [ADA_SESSION] } }
            : { body: { items: threads } },
      },
    });

    const expected = [
      RUNBOOK_WAITING,
      {
        destination: { kind: "assistant", assistantId: ADA.id },
        requestId: "req-ada",
        openRequestIds: ["req-ada"],
        title: "Ada",
        body: "Run make deploy?",
      },
    ];
    expect(fake.waitingLists).toEqual([expected]);

    threads = threads.map((thread) =>
      thread.id === FIXTURE_THREAD_IDS.bunPin
        ? { ...thread, title: "Bump the Bun pin to 1.3" }
        : thread,
    );
    act(() => {
      live.pushInvalidation("session", [FIXTURE_THREAD_IDS.bunPin]);
    });
    await waitFor(() => {
      expect(fake.goMenus).toHaveLength(2);
    });
    expect(fake.waitingLists).toEqual([expected]);
  });

  it("updates main when Requests arrive, include subagent prompts, or are answered elsewhere", async () => {
    const buildCommandRequest = (requestId: string, command: string): SessionRequest => ({
      requestId,
      itemId: `tool-${requestId}`,
      kind: "command_approval",
      decisions: ["allow", "deny"],
      detail: { command },
    });
    let threads = SIDEBAR_FIXTURE.threads;
    const setFlakyRequests = (openRequests: readonly OpenRequest[]): void => {
      threads = threads.map((thread) =>
        thread.id === FIXTURE_THREAD_IDS.flaky ? { ...thread, openRequests } : thread,
      );
      act(() => {
        live.pushInvalidation("session", [FIXTURE_THREAD_IDS.flaky]);
      });
    };
    const { fake, live } = await startShell({
      handlers: { "GET /api/v1/sessions": () => ({ body: { items: threads } }) },
    });
    const FLAKY = { kind: "thread", sessionId: FIXTURE_THREAD_IDS.flaky };
    const readFlaky = () =>
      fake.waitingLists
        .at(-1)
        ?.find((each) => JSON.stringify(each.destination) === JSON.stringify(FLAKY));

    setFlakyRequests([
      buildCommandRequest("req-2", "pnpm test"),
      {
        ...buildCommandRequest("req-3", "git push"),
        subagentId: "agent-1",
        subagentName: "Review the diff",
      },
    ]);
    await waitFor(() => {
      expect(readFlaky()).toEqual({
        destination: FLAKY,
        requestId: "req-3",
        openRequestIds: ["req-2", "req-3"],
        title: "Fix flaky webhook tests",
        body: "Review the diff asks: Run git push?\n+1 more waiting",
      });
    });

    setFlakyRequests([]);
    await waitFor(() => {
      expect(fake.waitingLists.at(-1)).toEqual([RUNBOOK_WAITING]);
    });
  });

  it("includes the open Done thread the sidebar's read leaves out, while it still asks", async () => {
    const old: Session = {
      ...THREAD_FIXTURES.finished.session,
      id: "01a06d02-7400-7000-8000-0000000009d0",
      title: "Retire the old queue",
      status: "busy",
      done: { at: "2026-08-01T09:00:00.000Z", by: "user" },
      openRequests: [
        {
          requestId: "req-old",
          itemId: "tool-old",
          kind: "command_approval",
          decisions: ["allow", "deny"],
          detail: { command: "git push" },
        },
      ],
    };
    stubApi({
      ...buildSidebarHandlers(SIDEBAR_FIXTURE),
      ...buildThreadHandlers({ ...THREAD_FIXTURES.finished, session: old }),
    });
    const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
    await renderApp(fake, { path: `/threads/${old.id}` });

    await waitFor(() => {
      expect(fake.waitingLists.at(-1)).toContainEqual({
        destination: { kind: "thread", sessionId: old.id },
        requestId: "req-old",
        openRequestIds: ["req-old"],
        title: "Retire the old queue",
        body: "Run git push?",
      });
    });
  });
});

/** Returns the Go menu item that opens the thread `sessionId`, titled `title`. */
const buildThreadItem = (sessionId: string, title: string) => ({
  destination: { kind: "thread", sessionId },
  title,
});

describe("the Go menu", () => {
  it("sends sidebar threads and waiting assistants to main, and updates when threads change", async () => {
    let threads = SIDEBAR_FIXTURE.threads;
    const { fake, live } = await startShell({
      handlers: {
        ...WITH_ADA,
        "GET /api/v1/sessions": (call) =>
          readsConversation(call)
            ? { body: { items: [ADA_SESSION] } }
            : { body: { items: threads } },
      },
    });

    expect(fake.goMenus.at(-1)?.slice(0, 3)).toEqual([
      buildThreadItem(FIXTURE_THREAD_IDS.runbook, "Fix flaky webhook tests"),
      { destination: { kind: "assistant", assistantId: ADA.id }, title: "Ada" },
      buildThreadItem(FIXTURE_THREAD_IDS.bunPin, "Bump the Bun pin"),
    ]);

    threads = threads.map((thread) =>
      thread.id === FIXTURE_THREAD_IDS.bunPin
        ? { ...thread, title: "Bump the Bun pin to 1.3" }
        : thread,
    );
    act(() => {
      live.pushInvalidation("session", [FIXTURE_THREAD_IDS.bunPin]);
    });

    await waitFor(() => {
      expect(fake.goMenus).toHaveLength(2);
    });
    expect(fake.goMenus[1]?.map((item) => item.title)).toContain("Bump the Bun pin to 1.3");
  });

  it("opens threads and assistants main asks for, closing any picker and using the Office drawer when in Office", async () => {
    const { fake, router } = await startShell({ handlers: WITH_ADA });
    fake.sendMenuCommand("newThread");
    await screen.findByRole("dialog", { name: "New thread in" });

    fake.openDestination({ kind: "thread", sessionId: FIXTURE_THREAD_IDS.bunPin });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${FIXTURE_THREAD_IDS.bunPin}`);
    });
    expect(screen.queryByRole("dialog")).toBeNull();

    fake.openDestination({ kind: "assistant", assistantId: ADA.id });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/assistants/${ADA.id}`);
    });

    await act(() => router.navigate({ to: "/office" }));
    fake.openDestination({ kind: "assistant", assistantId: ADA.id });
    await waitFor(() => {
      expect(router.state.location.search).toEqual({ assistant: ADA.id });
    });
    expect(router.state.location.pathname).toBe("/office");
  });
});

describe("the assistants", () => {
  it("re-reads assistants on assistant pushes and scopes session pushes by conversationIds", async () => {
    const shell = await startShell({
      handlers: buildSidebarHandlers({
        ...SIDEBAR_FIXTURE,
        assistants: [
          { assistant: ADA, session: ADA_SESSION },
          { assistant: MILO, session: MILO_SESSION },
        ],
      }),
    });
    const countReadsOf = () => ({
      ada: countConversationReads(shell.calls, ADA.mainConversationId),
      milo: countConversationReads(shell.calls, MILO.mainConversationId),
    });
    const pushAndSettle = async (
      ids?: readonly string[],
      conversationIds?: Readonly<Record<string, string | null>>,
    ) => {
      const threadReads = countThreadReads(shell.calls);
      act(() => {
        shell.live.pushInvalidation(
          "session",
          ids,
          conversationIds === undefined ? {} : { conversationIds },
        );
      });
      await waitFor(() => {
        expect(countThreadReads(shell.calls)).toBe(threadReads + 1);
        expect(shell.context.queryClient.isFetching()).toBe(0);
      });
    };

    const assistantReads = countReads(shell.calls, "/api/v1/assistants");
    act(() => {
      shell.live.pushInvalidation("assistant", [ADA.id]);
    });
    await waitFor(() => {
      expect(countReads(shell.calls, "/api/v1/assistants")).toBe(assistantReads + 1);
    });

    const NEW_SESSION_ID = "01a06d02-7400-7000-8000-000000000999";
    let before = countReadsOf();
    await pushAndSettle([FIXTURE_THREAD_IDS.flaky, NEW_SESSION_ID], {
      [FIXTURE_THREAD_IDS.flaky]: null,
      [NEW_SESSION_ID]: null,
    });
    expect(countReadsOf()).toEqual(before);

    before = countReadsOf();
    await pushAndSettle([ADA_SESSION.id, FIXTURE_THREAD_IDS.flaky], {
      [ADA_SESSION.id]: ADA.mainConversationId,
      [FIXTURE_THREAD_IDS.flaky]: null,
    });
    expect(countReadsOf()).toEqual({ ada: before.ada + 1, milo: before.milo });

    before = countReadsOf();
    await pushAndSettle([NEW_SESSION_ID], { [NEW_SESSION_ID]: ADA.mainConversationId });
    expect(countReadsOf()).toEqual({ ada: before.ada + 1, milo: before.milo });

    before = countReadsOf();
    await pushAndSettle([FIXTURE_THREAD_IDS.flaky]);
    expect(countReadsOf()).toEqual({ ada: before.ada + 1, milo: before.milo + 1 });

    before = countReadsOf();
    await pushAndSettle();
    expect(countReadsOf()).toEqual({ ada: before.ada + 1, milo: before.milo + 1 });
  });

  it("show the screen's failure, not an idle assistant, when a new assistant's session cannot be read", async () => {
    const ben = buildFixtureAssistant({
      id: "01a06d02-7700-7000-8000-000000000002",
      name: "Ben",
      mainConversationId: "01a06d02-7800-7000-8000-000000000002",
    });
    let assistants = [ADA];
    const { live } = await startShell({
      handlers: {
        ...WITH_ADA,
        "GET /api/v1/assistants": () => ({ body: { items: assistants } }),
        "GET /api/v1/sessions": (call) => {
          const conversationId = new URLSearchParams(call.search).get("conversationId");
          if (conversationId === null) return { body: { items: SIDEBAR_FIXTURE.threads } };
          if (conversationId === ben.mainConversationId) {
            return { status: 500, body: buildErrorBody("internal", "The database is locked.") };
          }
          return { body: { items: [ADA_SESSION] } };
        },
      },
    });

    assistants = [ADA, ben];
    act(() => {
      live.pushInvalidation("assistant", [ben.id]);
    });

    expect(await screen.findByRole("heading", { name: "This screen did not load" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Ben, idle" })).toBeNull();
  });

  it("keep an assistant's pose when its session cannot be read again", async () => {
    let failing = false;
    const { calls, context, live } = await startShell({
      handlers: {
        ...WITH_ADA,
        "GET /api/v1/sessions": (call) => {
          if (!readsConversation(call)) return { body: { items: SIDEBAR_FIXTURE.threads } };
          return failing
            ? { status: 500, body: buildErrorBody("internal", "The database is locked.") }
            : { body: { items: [ADA_SESSION] } };
        },
      },
    });
    const section = screen.getByRole("navigation", { name: "Assistants" });
    expect(within(section).getByRole("link", { name: "Ada, waiting on you" })).toBeTruthy();
    const reads = calls.filter(readsConversation).length;

    failing = true;
    act(() => {
      live.pushInvalidation("session", [ADA_SESSION.id]);
    });

    await waitFor(() => {
      expect(calls.filter(readsConversation).length).toBeGreaterThan(reads);
      expect(context.queryClient.isFetching()).toBe(0);
    });
    expect(within(section).getByRole("link", { name: "Ada, waiting on you" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "This screen did not load" })).toBeNull();
  });
});

describe("the threads the user opens, for the command palette", () => {
  const runbook = FIXTURE_THREAD_IDS.runbook;

  it("records thread opens on their screen or Office drawer, ignores agent sessions, and survives storage errors", async () => {
    const before = Date.now();
    const { router } = await startShell({ path: `/threads/${runbook}`, handlers: WITH_ADA });
    expect(readThreadOpens(CONTROLLER_URL).get(runbook)).toBeGreaterThanOrEqual(before);

    await act(() => router.navigate({ to: "/office", search: { session: ADA_SESSION.id } }));
    expect(readThreadOpens(CONTROLLER_URL).has(ADA_SESSION.id)).toBe(false);

    const setItem = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await act(() => router.navigate({ to: "/office", search: { session: runbook } }));
      expect(logged).toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
      logged.mockRestore();
    }
  });
});

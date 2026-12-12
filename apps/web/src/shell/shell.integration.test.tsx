import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Assistant, ProviderAccount, Session, Workspace } from "@hercule/contract";
import { buildThreadsWorld } from "@hercule/client-core/threads/testing";
import {
  expectInDocumentOrder,
  buildCatalogFields,
  readCurrentNavItems,
  renderApp,
  stubApi,
  type Handler,
} from "../app/testing";

const ZONE = "Europe/Amsterdam";

const buildSettingsRoutes = (user: Record<string, unknown>) => ({
  "GET /api/v1/setup": { body: { complete: true } },
  "GET /api/v1/settings": {
    body: {
      controller: {},
      user: { "onboarding.completedSteps": ["timezone", "assistant"], ...user },
    },
  },
  // The Threads face reads the session list and the assistant list on every
  // path it mounts on; a test that cares about actual sessions or assistants
  // overrides these with its own list.
  "GET /api/v1/sessions": { body: { items: [] } },
  "GET /api/v1/assistants": { body: { items: [] } },
});

const buildShellRoutes = (user: Record<string, unknown> = {}): Readonly<Record<string, Handler>> =>
  buildSettingsRoutes({ timezone: ZONE, ...user });

const BASE_SESSION: Session = {
  id: "01a06d02-2000-7000-8000-000000000001",
  title: "Fix the login bug",
  kind: "thread",
  role: null,
  status: "idle",
  resumable: false,
  resumeHeld: false,
  toolCalls: 0,
  permissionProfileId: "01a06d02-3000-7000-8000-000000000001",
  agentId: null,
  conversationId: null,
  runId: null,
  stepId: null,
  providerAccountId: "01a06d02-1000-7000-8000-000000000001",
  harnessId: "claude-code/claude-code",
  runnerId: "01a06d02-beff-7037-9f5b-042822015952",
  workspaceId: null,
  projectId: null,
  requestedAccessMode: "approval-required",
  accessMode: "approval-required",
  nativeSessionId: null,
  modelSelection: { model: "claude-sonnet-5", options: {} },
  parentSessionId: null,
  openRequests: [],
  openPermissionRequests: [],
  createdAt: "2026-09-04T09:00:00.000Z",
  startedAt: "2026-09-04T09:00:00.000Z",
  exitedAt: null,
  lastActivityAt: "2026-09-04T09:05:00.000Z",
  unenforced: [],
  subagentCounts: { total: 0, running: 0 },
  mcpServers: [],
};

const buildSession = (overrides: Partial<Session> & { id: string }): Session => ({
  ...BASE_SESSION,
  ...overrides,
});

/** Three sessions, deliberately out of `lastActivityAt` order in the fixture. */
const THREE_SESSIONS: readonly Session[] = [
  buildSession({
    id: "01a06d02-2000-7000-8000-000000000001",
    title: "Fix the login bug",
    status: "busy",
    modelSelection: { model: "claude-sonnet-5", options: {} },
    lastActivityAt: "2026-09-05T09:05:00.000Z",
  }),
  buildSession({
    id: "01a06d02-2000-7000-8000-000000000002",
    title: "Write the changelog",
    status: "idle",
    modelSelection: { model: "claude-opus-5", options: {} },
    lastActivityAt: "2026-09-06T10:00:00.000Z",
  }),
  buildSession({
    id: "01a06d02-2000-7000-8000-000000000003",
    title: "Investigate the flaky test",
    status: "exited",
    modelSelection: { model: "claude-haiku-5", options: {} },
    lastActivityAt: "2026-09-04T08:00:00.000Z",
    exitedAt: "2026-09-04T08:10:00.000Z",
  }),
];

/** The same handlers as `buildShellRoutes`, with a real session list. */
const withThreads = (
  sessions: readonly Session[],
  user: Record<string, unknown> = {},
): Readonly<Record<string, Handler>> => ({
  ...buildShellRoutes(user),
  "GET /api/v1/sessions": { body: { items: sessions } },
});

const getOrchestrationNav = () => within(screen.getByRole("navigation", { name: "Hercule" }));

const getThreadsNav = () => within(screen.getByRole("navigation", { name: "Threads" }));

const readNavLabels = (): string[] =>
  getOrchestrationNav()
    .getAllByRole("link")
    .map((link) => link.textContent ?? "");

beforeEach(() => {
  window.sessionStorage.clear();
});

describe("the two-face sidebar", () => {
  it("shows the Hercule face on an orchestration screen, with its items in a fixed order", async () => {
    await renderApp({ path: "/tasks", api: stubApi(buildShellRoutes()).fetch, token: "held" });

    expect(readNavLabels()).toEqual([
      "Check-in",
      "Tasks",
      "Runs",
      "Workflows",
      "Fleet",
      "Connections",
      "Notifications",
      "Settings",
    ]);
  });

  it("highlights a screen's item on a page under that screen's path", async () => {
    await renderApp({
      path: "/workflows/new",
      api: stubApi({
        ...buildShellRoutes(),
        "GET /api/v1/workflow-actions": { body: [] },
        "GET /api/v1/event-kinds": { body: [] },
        "GET /api/v1/agents": { body: { items: [] } },
      }).fetch,
      token: "held",
    });

    expect(readCurrentNavItems()).toEqual(["Workflows"]);
  });

  it("switches face when the segmented switch is used", async () => {
    const user = userEvent.setup();
    await renderApp({ path: "/", api: stubApi(buildShellRoutes()).fetch, token: "held" });

    await user.click(screen.getByRole("radio", { name: /Hercule/ }));

    expect(readNavLabels()[0]).toBe("Check-in");
  });

  it("lets the screen choose the face again after the next navigation", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp({
      path: "/",
      api: stubApi(buildShellRoutes()).fetch,
      token: "held",
    });

    await user.click(screen.getByRole("radio", { name: /Hercule/ }));
    await user.click(getOrchestrationNav().getByRole("link", { name: "Check-in" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/check-in");
    });
    expect(readNavLabels()[0]).toBe("Check-in");

    await user.click(screen.getByRole("radio", { name: "Threads" }));
    expect(await getThreadsNav().findByText("No threads yet")).toBeDefined();
  });

  it("opens the marks legend on ?", async () => {
    const user = userEvent.setup();
    await renderApp({ path: "/tasks", api: stubApi(buildShellRoutes()).fetch, token: "held" });

    expect(screen.queryByLabelText("Marks legend")).toBeNull();
    await user.keyboard("?");

    expect(await screen.findByLabelText("Marks legend")).toBeDefined();
  });
});

describe("the theme selector", () => {
  /** The theme attribute on the document outlives a render, so remove it after each test. */
  afterEach(() => {
    delete document.documentElement.dataset.theme;
  });

  it("sits below Marks at the sidebar foot, and applies and saves the chosen theme", async () => {
    const user = userEvent.setup();
    await renderApp({ path: "/tasks", api: stubApi(buildShellRoutes()).fetch, token: "held" });

    // Before any choice, the system theme applies: the document has no theme attribute.
    expect(document.documentElement.dataset.theme).toBeUndefined();
    const marks = screen.getByRole("button", { name: /Marks/ });
    const theme = screen.getByRole("button", { name: "Theme System" });
    expectInDocumentOrder([marks, theme]);

    await user.click(theme);
    await user.click(screen.getByRole("radio", { name: "Dark" }));

    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem("hercule:theme")).toBe("dark");
  });
});

describe("the Threads face's session rows", () => {
  /** Every row link the face renders for a session, in DOM order. */
  const listRowLinks = (): HTMLElement[] =>
    getThreadsNav()
      .getAllByRole("link")
      .filter((link) => {
        const href = link.getAttribute("href") ?? "";
        return href.startsWith("/threads/") && href !== "/threads/new";
      });

  it("lists the sessions as rows linking to their thread, under Create new thread", async () => {
    await renderApp({ path: "/", api: stubApi(withThreads(THREE_SESSIONS)).fetch, token: "held" });

    for (const s of THREE_SESSIONS) {
      const row = await getThreadsNav().findByRole("link", { name: new RegExp(s.title) });
      expect(row.getAttribute("href")).toBe(`/threads/${s.id}`);
    }
    // Create new thread still comes before the rows.
    const create = getThreadsNav().getByRole("button", { name: /create new thread/i });
    expectInDocumentOrder([create, listRowLinks()[0]!]);
  });

  it("selects the row of the thread currently open, and no other", async () => {
    const current = THREE_SESSIONS[1]!;
    await renderApp({
      path: `/threads/${current.id}`,
      api: stubApi(withThreads(THREE_SESSIONS)).fetch,
      token: "held",
    });

    const currentRow = await getThreadsNav().findByRole("link", {
      name: new RegExp(current.title),
    });
    expect(currentRow.getAttribute("aria-current")).toBe("page");

    for (const s of THREE_SESSIONS) {
      if (s.id === current.id) continue;
      const row = getThreadsNav().getByRole("link", { name: new RegExp(s.title) });
      expect(row.getAttribute("aria-current")).not.toBe("page");
    }
  });

  it("draws the decision mark on a thread waiting on the user, working or idle, and on no other", async () => {
    const request = {
      requestId: "request-1",
      itemId: "item-1",
      kind: "command_approval",
      decisions: ["allow", "deny"],
      detail: { command: "pnpm migrate" },
    } as const;
    // The working thread's subagent asks; the idle thread's own agent asks.
    const waiting = [
      buildSession({
        id: "01a06d02-2000-7000-8000-000000000011",
        title: "Migrate the billing tables",
        status: "busy",
        openRequests: [{ ...request, subagentId: "agent-1" }],
      }),
      buildSession({
        id: "01a06d02-2000-7000-8000-000000000012",
        title: "Rename the invoice columns",
        status: "idle",
        openRequests: [request],
      }),
    ];
    await renderApp({
      path: "/",
      api: stubApi(withThreads([...THREE_SESSIONS, ...waiting])).fetch,
      token: "held",
    });

    const readMark = async (title: string): Promise<string | null | undefined> =>
      (await getThreadsNav().findByRole("link", { name: new RegExp(title) }))
        .querySelector("[data-mark]")
        ?.getAttribute("data-mark");
    for (const session of waiting) expect(await readMark(session.title)).toBe("decision");
    expect(await readMark(THREE_SESSIONS[0]!.title)).toBe("working");
    expect(await readMark(THREE_SESSIONS[1]!.title)).toBeUndefined();
  });

  it("shows the model slug in meta mode and hides it in plain mode", async () => {
    const target = THREE_SESSIONS[0]!;

    const metaRender = await renderApp({
      path: "/",
      api: stubApi(withThreads(THREE_SESSIONS, { "ui.threadRows": "meta" })).fetch,
      token: "held",
    });
    const metaRow = await getThreadsNav().findByRole("link", { name: new RegExp(target.title) });
    expect(metaRow.textContent).toContain(target.modelSelection.model);
    metaRender.unmount();

    await renderApp({
      path: "/",
      api: stubApi(withThreads(THREE_SESSIONS, { "ui.threadRows": "plain" })).fetch,
      token: "held",
    });
    const plainRow = await getThreadsNav().findByRole("link", { name: new RegExp(target.title) });
    expect(plainRow.textContent).not.toContain(target.modelSelection.model);
  });

  it("refetches the list when a session invalidation arrives", async () => {
    const api = stubApi(withThreads(THREE_SESSIONS));
    const { live } = await renderApp({ path: "/", api: api.fetch, token: "held" });
    await getThreadsNav().findByRole("link", { name: new RegExp(THREE_SESSIONS[0]!.title) });

    await waitFor(() => {
      expect(live.topics()).toContain("session");
    });
    const before = api.calls.filter((call) => call.path === "/api/v1/sessions").length;

    act(() => {
      live.push("session", { _tag: "invalidate", ids: [], kind: "updated" });
    });

    await waitFor(() => {
      const after = api.calls.filter((call) => call.path === "/api/v1/sessions").length;
      expect(after).toBeGreaterThan(before);
    });
  });
});

describe("the pulse at the sidebar foot", () => {
  const getPulseButton = () => screen.getByRole("button", { name: /Nothing to report yet/ });

  it("opens on click and remembers that for the browser session", async () => {
    const user = userEvent.setup();
    const first = await renderApp({
      path: "/tasks",
      api: stubApi(buildShellRoutes()).fetch,
      token: "held",
    });

    await user.click(getPulseButton());
    expect(getPulseButton().getAttribute("aria-expanded")).toBe("true");

    // Unmount the first render to stand in for a page reload, so only one
    // pulse is on screen.
    first.unmount();
    await renderApp({ path: "/runs", api: stubApi(buildShellRoutes()).fetch, token: "held" });
    expect(getPulseButton().getAttribute("aria-expanded")).toBe("true");
  });
});

describe("the top bar", () => {
  it("shows the screen title and the time in the user's zone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-07T07:14:00.000Z"));
    try {
      await renderApp({ path: "/runs", api: stubApi(buildShellRoutes()).fetch, token: "held" });

      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Runs");
      expect(screen.getByText("Monday 09:14")).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows times in UTC, with a warning, when this browser does not know the user's zone", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-07T07:14:00.000Z"));
    try {
      const api = stubApi(buildShellRoutes({ timezone: "Europe/Nowhere" }));
      await renderApp({ path: "/runs", api: api.fetch, token: "held" });

      expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Runs");
      expect(screen.getByText("Monday 07:14")).toBeDefined();
      expect(
        screen.getByRole("link", { name: /does not know the zone Europe\/Nowhere/ }),
      ).toBeDefined();
      expect(screen.getByRole("navigation", { name: "Hercule" })).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

/* ------------------------------------------------------------------ *
 * The Threads face groups threads by project, then by workspace, and
 * "Create new thread" opens the project picker (#72).
 *
 * The spec gives the copy but not how a test finds each element, so
 * these tests assume:
 * - a project's or workspace's group header shows its label as text,
 *   and the `+` beside it is a link whose accessible name says what it
 *   opens;
 * - a workspace that is not a main workspace is labelled with its first
 *   checkout's branch (`hercule/thread-3f1`), because a `Workspace` record
 *   has no name of its own.
 * ------------------------------------------------------------------ */

/** The webshop/ops fixture world that every workspace test suite shares, with
 * ids in the format the contract accepts. Only the threads in each workspace
 * are specific to this suite. */
const IDS = {
  moss: "01a06d02-beff-7037-9f5b-042822015952",
  webshopProject: "01a06d02-7000-7000-8000-000000000001",
  opsProject: "01a06d02-7000-7000-8000-000000000002",
  webshop: "01a06d02-7100-7000-8000-000000000001",
  infra: "01a06d02-7100-7000-8000-000000000002",
  primary: "01a06d02-7200-7000-8000-000000000001",
  primaryCheckout: "01a06d02-7300-7000-8000-000000000001",
  thread3f1: "01a06d02-7200-7000-8000-000000000002",
  thread3f1Checkout: "01a06d02-7300-7000-8000-000000000002",
  flakyThread: "01a06d02-7400-7000-8000-000000000001",
  runbookThread: "01a06d02-7400-7000-8000-000000000002",
};

const WORLD = buildThreadsWorld(IDS);
const MOSS = WORLD.MOSS;
const WEBSHOP = WORLD.WEBSHOP_PROJECT;
const OPS = WORLD.OPS_PROJECT;
const R_WEBSHOP = WORLD.WEBSHOP;
const R_INFRA = WORLD.INFRA;
const BUMP_THE_BUN_PIN = "01a06d02-7400-7000-8000-000000000003";
const W_PRIMARY: Workspace = { ...WORLD.PRIMARY, sessionIds: [BUMP_THE_BUN_PIN] };
const W_THREAD_3F1 = WORLD.THREAD_3F1;

const grouped: readonly Session[] = [
  buildSession({
    id: IDS.flakyThread,
    title: "Fix flaky webhook tests",
    projectId: WEBSHOP.id,
    workspaceId: W_THREAD_3F1.id,
    lastActivityAt: "2026-09-10T09:05:00.000Z",
  }),
  buildSession({
    id: IDS.runbookThread,
    title: "Write the retry runbook",
    projectId: WEBSHOP.id,
    workspaceId: W_THREAD_3F1.id,
    lastActivityAt: "2026-09-10T09:04:00.000Z",
  }),
  buildSession({
    id: BUMP_THE_BUN_PIN,
    title: "Bump the Bun pin",
    projectId: WEBSHOP.id,
    workspaceId: W_PRIMARY.id,
    lastActivityAt: "2026-09-10T09:03:00.000Z",
  }),
  buildSession({
    id: "01a06d02-7400-7000-8000-000000000004",
    title: "Tidy the promotion runbook",
    projectId: WEBSHOP.id,
    workspaceId: null,
    lastActivityAt: "2026-09-10T09:02:00.000Z",
  }),
  buildSession({
    id: "01a06d02-7400-7000-8000-000000000005",
    title: "Rotate the Hetzner backups key",
    projectId: OPS.id,
    workspaceId: null,
    lastActivityAt: "2026-09-10T09:01:00.000Z",
  }),
  buildSession({
    id: "01a06d02-7400-7000-8000-000000000006",
    title: "Nothing to do with a project",
    projectId: null,
    workspaceId: null,
    lastActivityAt: "2026-09-10T09:00:00.000Z",
  }),
];

const withProjects = (user: Record<string, unknown> = {}): Readonly<Record<string, Handler>> => ({
  ...buildShellRoutes(user),
  "GET /api/v1/sessions": { body: { items: grouped } },
  "GET /api/v1/projects": { body: { items: [WEBSHOP, OPS] } },
  "GET /api/v1/resources": { body: { items: [R_WEBSHOP, R_INFRA] } },
  "GET /api/v1/workspaces": { body: { items: [W_PRIMARY, W_THREAD_3F1] } },
  // What the draft route below loads; nothing here is what it asserts on.
  "GET /api/v1/runners": { body: { items: [MOSS] } },
  "GET /api/v1/provider-accounts": { body: [] },
  "GET /api/v1/profiles": { body: { items: [] } },
});

/** The Threads face's own text, whitespace collapsed, in DOM order. */
const readFaceText = (): string =>
  (screen.getByRole("navigation", { name: "Threads" }).textContent ?? "")
    .replace(/\s+/g, " ")
    .trim();

describe("the Threads face groups threads by project and workspace", () => {
  it("gives each project a header with its name, its thread count and a + that starts a draft in it", async () => {
    await renderApp({ path: "/", api: stubApi(withProjects()).fetch, token: "held" });

    // Wait for the project's + link: its name appears once, while the bare
    // word "webshop" also appears in the main workspace's label.
    await getThreadsNav().findByRole("link", { name: "New thread in webshop" });
    expect(readFaceText()).toContain("webshop 4");
    expect(readFaceText()).toContain("ops 1");

    const plus = getThreadsNav().getByRole("link", { name: "New thread in webshop" });
    expect(plus.getAttribute("href")).toBe(`/threads/new?project=${WEBSHOP.id}`);
  });

  it("groups a project's threads by workspace, and labels a main workspace with its repo and machine", async () => {
    await renderApp({ path: "/", api: stubApi(withProjects()).fetch, token: "held" });

    await getThreadsNav().findByText("hercule/thread-3f1");
    // The tooltip shows the whole label. The label is split in two so that a
    // narrow sidebar truncates the repo, not the machine: the machine is what
    // tells two main workspaces of one repo apart. The label does not use the
    // word "checkout".
    const label = getThreadsNav().getByTitle("webshop · moss");
    expect(label.textContent).toBe("webshop · moss");
    expect(label.firstElementChild?.textContent).toBe("webshop");
    expect(label.lastElementChild?.textContent).toBe(" · moss");
  });

  it("labels a main workspace that 500 newer workspaces push past the first page", async () => {
    // The main workspace is made when the repo is set up, so it is the oldest
    // record and the last one the controller's newest-first pages reach.
    const disposed = Array.from({ length: 500 }, (_, index): Workspace => ({
      ...W_THREAD_3F1,
      id: `01a06d02-7f00-7000-8000-${String(index).padStart(12, "0")}`,
      status: "deleted",
      sessionIds: [],
    }));
    const newestFirst = [W_THREAD_3F1, ...disposed, W_PRIMARY];
    const pageLikeTheController: Handler = (call) => {
      const params = new URLSearchParams(call.search);
      const start = Number(params.get("cursor") ?? "0");
      const end = start + Number(params.get("limit"));
      return {
        body: {
          items: newestFirst.slice(start, end),
          ...(end < newestFirst.length ? { nextCursor: String(end) } : {}),
        },
      };
    };
    await renderApp({
      path: "/",
      api: stubApi({ ...withProjects(), "GET /api/v1/workspaces": pageLikeTheController }).fetch,
      token: "held",
    });

    expect(await getThreadsNav().findByTitle("webshop · moss")).toBeTruthy();
  });

  it("offers a + on a workspace group that opens a draft in that workspace", async () => {
    await renderApp({ path: "/", api: stubApi(withProjects()).fetch, token: "held" });

    const plus = await getThreadsNav().findByRole("link", {
      name: "New thread in hercule/thread-3f1",
    });
    expect(plus.getAttribute("href")).toBe(
      `/threads/new?project=${WEBSHOP.id}&workspace=${W_THREAD_3F1.id}`,
    );
  });

  it("shows the draft being written under the group it will join", async () => {
    await renderApp({
      path: `/threads/new?project=${WEBSHOP.id}&workspace=${W_THREAD_3F1.id}`,
      api: stubApi(withProjects()).fetch,
      token: "held",
    });

    await getThreadsNav().findByText("hercule/thread-3f1");
    const text = readFaceText();
    expect(text).toContain("New thread draft");
    expect(text.indexOf("hercule/thread-3f1")).toBeLessThan(text.indexOf("New thread draft"));
    // The draft is the group's last row, just as it is the last thread tab.
    expect(text.indexOf("Fix flaky webhook tests")).toBeLessThan(text.indexOf("New thread draft"));
    expect(text.indexOf("New thread draft")).toBeLessThan(text.indexOf("webshop · moss"));
  });
});

describe("Create new thread opens the project picker", () => {
  it("opens the picker rather than navigating straight to a draft", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp({
      path: "/",
      api: stubApi(withProjects()).fetch,
      token: "held",
    });

    await user.click(getThreadsNav().getByText("Create new thread"));

    const picker = await screen.findByRole("dialog");
    expect((picker.textContent ?? "").replace(/\s+/g, " ")).toContain("New thread in");
    expect(router.state.location.pathname).toBe("/");
  });
});

/* ------------------------------------------------------------------
 * The Threads face's Assistants group. It follows the thread groups
 * and holds one row per assistant, oldest first, each linking to the
 * assistant's conversation.
 *
 * The spec gives the dot's tones but not how to find them. These tests
 * assume that the dot carries its presence in `data-presence`, that a
 * loaded session's dot is painted with the live colour (a `bg-live`
 * class), the way the fleet's connectivity dot is, and that the dot of
 * an assistant with no loaded session is not.
 * ------------------------------------------------------------------ */

const BASE_ASSISTANT: Assistant = {
  id: "01a06d02-a000-7000-8000-000000000001",
  name: "Ada",
  systemPrompt: "You are a helpful assistant.",
  providerAccountId: BASE_SESSION.providerAccountId,
  harnessId: null,
  permissionProfileId: BASE_SESSION.permissionProfileId,
  accessMode: "full-access",
  model: null,
  disallowedTools: [],
  unenforced: [],
  heartbeat: { enabled: false, schedule: "0 7-23 * * *", prompt: "Check in.", target: "web" },
  rotation: { contextFraction: 0.7, maxContextTokens: 200000, dailyAt: "04:00" },
  reply: "turn-end",
  mainConversationId: "01a06d02-c000-7000-8000-000000000001",
  createdAt: "2026-09-04T08:00:00.000Z",
  updatedAt: "2026-09-04T08:00:00.000Z",
};

const ADA = BASE_ASSISTANT;

const BOB: Assistant = {
  ...BASE_ASSISTANT,
  id: "01a06d02-a000-7000-8000-000000000002",
  name: "Bob",
  mainConversationId: "01a06d02-c000-7000-8000-000000000002",
  createdAt: "2026-09-04T09:00:00.000Z",
  updatedAt: "2026-09-04T09:00:00.000Z",
};

/** Ada's session, answering her web conversation. It is busy, so Ada is working. */
const ADA_SESSION = buildSession({
  id: "01a06d02-2000-7000-8000-00000000000a",
  title: "Answer Ada's conversation",
  status: "busy",
  kind: "assistant",
  agentId: ADA.id,
  conversationId: "01a06d02-c000-7000-8000-000000000001",
  lastActivityAt: "2026-09-06T11:00:00.000Z",
});

/** Bob's only session, which has exited and can be resumed, so Bob is asleep. */
const BOB_SESSION = buildSession({
  id: "01a06d02-2000-7000-8000-00000000000b",
  title: "Answer Bob's conversation",
  status: "exited",
  resumable: true,
  nativeSessionId: "native-bob",
  kind: "assistant",
  agentId: BOB.id,
  conversationId: "01a06d02-c000-7000-8000-000000000002",
  lastActivityAt: "2026-09-05T11:00:00.000Z",
  exitedAt: "2026-09-05T11:10:00.000Z",
});

const THREAD = THREE_SESSIONS[0]!;

/** The shell's routes with `assistants`, and `sessions` as the session list. */
const withAssistants = (
  assistants: readonly Assistant[],
  sessions: readonly Session[] = [THREAD, ADA_SESSION, BOB_SESSION],
): Readonly<Record<string, Handler>> => ({
  ...withThreads(sessions),
  // The server lists assistants oldest first.
  "GET /api/v1/assistants": { body: { items: assistants } },
});

/** Returns the face's assistant rows, the links to a conversation, in DOM order. */
const listAssistantRows = (): HTMLElement[] =>
  getThreadsNav()
    .getAllByRole("link")
    .filter((link) => (link.getAttribute("href") ?? "").startsWith("/assistants/"));

/** Returns the assistant row that links to `assistant`'s conversation, and fails when there is none. */
const getAssistantRow = (assistant: Assistant): HTMLElement => {
  const row = listAssistantRows().find(
    (link) => link.getAttribute("href") === `/assistants/${assistant.id}`,
  );
  if (row === undefined) throw new Error(`no row links to ${assistant.name}'s conversation`);
  return row;
};

/** Checks whether the row's dot is painted with the live colour. */
const hasLiveDot = (row: HTMLElement): boolean => row.querySelector('[class*="bg-live"]') !== null;

describe("the Threads face's Assistants group", () => {
  it("shows one row per assistant, oldest first, with its name and web", async () => {
    await renderApp({ path: "/", api: stubApi(withAssistants([ADA, BOB])).fetch, token: "held" });

    await getThreadsNav().findByText("Assistants");
    const rows = listAssistantRows();
    expect(rows.map((row) => row.getAttribute("href"))).toEqual([
      `/assistants/${ADA.id}`,
      `/assistants/${BOB.id}`,
    ]);
    expect(rows[0]!.textContent).toContain("Ada");
    expect(rows[0]!.textContent).toContain("web");
    expect(rows[1]!.textContent).toContain("Bob");
    expect(rows[1]!.textContent).toContain("web");
  });

  it("opens the assistant's conversation when its row is clicked", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp({
      path: "/",
      api: stubApi(withAssistants([ADA, BOB])).fetch,
      token: "held",
    });

    await getThreadsNav().findByText("Assistants");
    await user.click(getAssistantRow(BOB));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/assistants/${BOB.id}`);
    });
  });

  it("turns the dot asleep, without a reload, when a session nudge reports the assistant's session exited", async () => {
    let sessions: readonly Session[] = [THREAD, ADA_SESSION, BOB_SESSION];
    const api = stubApi({
      ...withAssistants([ADA, BOB]),
      "GET /api/v1/sessions": () => ({ body: { items: sessions } }),
    });
    const { live } = await renderApp({ path: "/", api: api.fetch, token: "held" });

    await getThreadsNav().findByText("Assistants");
    expect(hasLiveDot(getAssistantRow(ADA))).toBe(true);

    sessions = [
      THREAD,
      {
        ...ADA_SESSION,
        status: "exited",
        resumable: true,
        nativeSessionId: "native-ada",
        exitedAt: "2026-09-06T11:15:00.000Z",
      },
      BOB_SESSION,
    ];
    await waitFor(() => {
      expect(live.topics()).toContain("session");
    });
    act(() => {
      live.push("session", { _tag: "invalidate", ids: [ADA_SESSION.id], kind: "updated" });
    });

    await waitFor(() => {
      expect(hasLiveDot(getAssistantRow(ADA))).toBe(false);
    });
  });
});

/** An Anthropic account, signed in on moss when `signedIn` is true and never probed otherwise. */
const buildClaudeCode = (signedIn: boolean): ProviderAccount => {
  const snapshots: ProviderAccount["snapshots"] = signedIn
    ? [
        {
          runnerId: MOSS.id,
          harnessId: "claude-code/claude-code",
          probedAt: "2026-09-05T09:14:00.000Z",
          harnessVersion: "2.1.263",
          versionVerdict: "ok",
          auth: { status: "ok", identity: "rogier@example.com" },
          models: [],
        },
      ]
    : [];
  return {
    id: "01a06d02-1000-7000-8000-000000000001",
    providerId: "anthropic/anthropic",
    kind: "subscription-per-machine",
    label: null,
    identity: null,
    planLabel: null,
    defaultHarnessId: "claude-code/claude-code",
    expiresAt: null,
    usage: [],
    failure: null,
    snapshots,
    ...buildCatalogFields(snapshots),
    createdAt: "2026-09-05T09:00:00.000Z",
    updatedAt: "2026-09-05T09:00:00.000Z",
  };
};

describe("the Threads face with no threads", () => {
  const HINT = "A thread needs a runner with a signed-in account on it.";

  it("says what a thread needs while no runner has a signed-in account", async () => {
    const routes = {
      ...buildShellRoutes(),
      "GET /api/v1/runners": { body: { items: [MOSS] } },
      "GET /api/v1/provider-accounts": { body: [buildClaudeCode(false)] },
    };
    await renderApp({ path: "/", api: stubApi(routes).fetch, token: "held" });

    expect(await getThreadsNav().findByText(HINT)).toBeDefined();
  });
});

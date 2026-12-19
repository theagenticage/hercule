/**
 * Tests the sidebar as the signed-in app renders it, against the stubbed
 * controller: what it lists, how assistive technology reads it, what its
 * links open, how few rows a live push draws again, and where keyboard focus
 * goes when the list changes under it.
 *
 * jsdom lays nothing out, so every element reports a height and a width of
 * 0, and the virtualized list would mount no row. Each test stubs
 * `offsetHeight` and `offsetWidth`, which the list reads to size its visible
 * part, as a 272 x 800 sidebar.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describePose, planArchiveAll } from "@hercule/client-core";
import { buildInboxCounts } from "@hercule/client-core/inbox/testing";
import type { Runner, Session } from "@hercule/contract";
import {
  buildErrorBody,
  buildFixtureAssistant,
  FIXTURE_GITHUB_CONNECTION,
  buildFixtureAssistantSession,
  buildSidebarHandlers,
  buildThreadHandlers,
  BY_PROJECT_SETTINGS,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
  holdAnswer,
  NO_SIDEBAR_RECORDS,
  renderApp,
  SIDEBAR_FIXTURE,
  changeTextSize,
  stubApi,
  stubElementSize,
  stubResizeObserver,
  THREAD_FIXTURES,
  neverAnswer,
  type Answer,
  type Call,
  type Handler,
  type SidebarRecords,
} from "../app/testing";
import { showSidebarFace } from "../app/sidebar-face";
import { setSidebarZoom } from "../app/sidebar-zoom";
import { acknowledgeInboxArrival } from "../app/inbox-arrival";
import { buildDraftKey } from "../app/pending-submissions";
import {
  buildDiscussionsWikiHandlers,
  DISCUSSION_ID,
  WIKI_PAGE_ID,
} from "../app/testing-discussions-wiki";
import { readLengths } from "../app/text-size";
import { ITEM_HEIGHT_PROPERTIES } from "./sidebar-items";

/** Returns the height of a group row at the Text size in use, which the list places its rows by. */
const readGroupRowHeight = (): number => readLengths(ITEM_HEIGHT_PROPERTIES)["group-row"];

// Every thread row names its thread with `describePose`, so its calls count
// the rows that drew. `planArchiveAll` counts the times the Archive all plan
// was worked out. Both functions are the real ones.
vi.mock("@hercule/client-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hercule/client-core")>();
  return {
    ...actual,
    describePose: vi.fn(actual.describePose),
    planArchiveAll: vi.fn(actual.planArchiveAll),
  };
});

// The Office draws a 3D scene, which jsdom cannot, so a stub stands in for it.
vi.mock("../office/office-screen", () => ({ OfficeScreen: () => <p>The Office</p> }));

beforeEach(() => {
  // The face and the zoom outlive a test, as they outlive a screen in the app.
  showSidebarFace("threads");
  setSidebarZoom(null);
  stubElementSize(272, 800);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/**
 * `SIDEBAR_FIXTURE` with every thread in a workspace of its own, so each is
 * a group of one session and draws as a thread's row. The fixture itself
 * keeps "Write the retry runbook" and "Fix flaky webhook tests" in one
 * worktree, which is a group of two.
 */
const SINGLE_THREADS_FIXTURE: SidebarRecords = (() => {
  const worktree = SIDEBAR_FIXTURE.workspaces.find((each) =>
    each.sessionIds.includes(FIXTURE_THREAD_IDS.flaky),
  )!;
  const flakyWorktree = {
    ...worktree,
    id: "01a06d02-7200-7000-8000-0000000000f1",
    sessionIds: [FIXTURE_THREAD_IDS.flaky],
  };
  return {
    ...SIDEBAR_FIXTURE,
    threads: SIDEBAR_FIXTURE.threads.map((thread) =>
      thread.id === FIXTURE_THREAD_IDS.flaky
        ? { ...thread, workspaceId: flakyWorktree.id }
        : thread,
    ),
    workspaces: [
      ...SIDEBAR_FIXTURE.workspaces.map((each) =>
        each === worktree ? { ...each, sessionIds: [FIXTURE_THREAD_IDS.runbook] } : each,
      ),
      flakyWorktree,
    ],
  };
})();

/**
 * Starts the app signed in at `path`, with the controller holding `records`
 * and answering the thread list from `readThreads` when given, and returns
 * the thread list's `nav` with the app and its fake bridge. `handlers` replace the controller's
 * answers to the operations they name.
 */
const startSidebar = async ({
  records = SINGLE_THREADS_FIXTURE,
  readThreads,
  handlers = {},
  path = "/",
}: {
  readonly records?: SidebarRecords;
  readonly readThreads?: () => readonly Session[];
  readonly handlers?: Readonly<Record<string, Handler>>;
  readonly path?: string;
} = {}) => {
  const calls = stubApi({
    ...buildSidebarHandlers(records),
    ...BY_PROJECT_SETTINGS,
    ...(readThreads === undefined
      ? {}
      : { "GET /api/v1/sessions": () => ({ body: { items: readThreads() } }) }),
    ...handlers,
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const app = await renderApp(fake, { path });
  const nav = await screen.findByRole("navigation", { name: "Threads" });
  return { calls, nav, fake, ...app };
};

/** "Sketch the pricing page": idle, in no project. The base of the threads a test makes. */
const PLAIN_THREAD = SINGLE_THREADS_FIXTURE.threads[4]!;

/** The command approval "Write the retry runbook" waits on. */
const APPROVAL = SINGLE_THREADS_FIXTURE.threads[0]!.openRequests[0]!;

/**
 * Returns `count` threads titled "Thread 1" to "Thread <count>", the last the
 * newest, each created when it was last active, and each with `over` applied.
 * Their ids are UUIDv7s the contract accepts.
 */
const buildThreads = (count: number, over: Partial<Session> = {}): Session[] =>
  Array.from({ length: count }, (_, index) => {
    const at = new Date(Date.UTC(2026, 8, 10, 8, 0, index)).toISOString();
    return {
      ...PLAIN_THREAD,
      id: `01a06d02-7400-7000-8000-${String(1000 + index).padStart(12, "0")}`,
      title: `Thread ${String(index + 1)}`,
      createdAt: at,
      lastActivityAt: at,
      ...over,
    };
  }).reverse();

/** Returns the text of the sidebar's thread counts, such as "1 working · 1 waiting · 2 idle". */
const readCounts = (): string | null => document.querySelector(".side-sum")?.textContent ?? null;

/**
 * Returns the first element in the list item `item` that carries a
 * `data-key`: the item itself, or for a thread row, the link inside it.
 */
const findKeyed = (item: Element): Element | null =>
  item.matches("[data-key]") ? item : item.querySelector("[data-key]");

/** Returns the key of the list item that holds keyboard focus, or `null` when none does. */
const readFocusedKey = (): string | null =>
  document.activeElement?.closest("[data-key]")?.getAttribute("data-key") ?? null;

describe("the sidebar", () => {
  it("lists Waiting on you, projects, and No project with descriptions, second lines, aria-hidden graphics, and current-page marks", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-10T09:25:00.000Z"), toFake: ["Date"] });
    const { nav, router } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.runbook}` });

    expect(
      within(nav)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["Waiting on you 1", "webshop 1 needs you", "ops", "No project"]);
    expect(
      within(nav)
        .getAllByRole("link")
        .map((link) => link.getAttribute("aria-label") ?? link.getAttribute("title")),
    ).toEqual([
      "Write the retry runbook, waiting on you",
      "New thread in webshop",
      "Write the retry runbook, waiting on you",
      "Bump the Bun pin, idle",
      "Fix flaky webhook tests, working",
      "New thread in ops",
      "Rotate the backups key, can't be reached",
      "New thread in no project",
      "Sketch the pricing page, idle",
    ]);
    expect(readCounts()).toBe("1 working · 1 waiting · 2 idle");
    expect(screen.getByText("rogier")).toBeTruthy();

    // Hides every decorative SVG/avatar from assistive technology.
    const sidebar = nav.closest("aside")!;
    expect(sidebar.querySelectorAll("svg").length).toBeGreaterThan(0);
    expect(within(sidebar).queryAllByRole("img")).toEqual([]);

    // Marks the open thread as current in both Waiting on you and its project.
    const current = within(nav)
      .getAllByRole("link")
      .filter((link) => link.getAttribute("aria-current") === "page");
    expect(current.map((link) => link.getAttribute("aria-label"))).toEqual([
      "Write the retry runbook, waiting on you",
      "Write the retry runbook, waiting on you",
    ]);

    // Descriptions and second lines.
    const [waitingRow, projectRow] = within(nav).getAllByRole("link", {
      name: "Write the retry runbook, waiting on you",
    });
    expect(
      within(nav).getByRole("link", {
        name: "Write the retry runbook, waiting on you",
        description: "Run git push?",
      }),
    ).toBe(waitingRow);
    expect(
      within(nav).getByRole("link", {
        name: "Write the retry runbook, waiting on you",
        description:
          "Run git push? claude-sonnet-5 in webshop, workspace hercule/thread-3f1, on moss Approval",
      }),
    ).toBe(projectRow);
    expect(
      within(nav).getByRole("link", {
        name: "Bump the Bun pin, idle",
        description:
          "claude-sonnet-5 in webshop, webshop main workspace, on moss, branch main 22 minutes ago",
      }),
    ).toBeTruthy();

    // Project "+" and No project "+" navigate to new thread.
    const [webshop] = SINGLE_THREADS_FIXTURE.projects;
    await userEvent.click(within(nav).getByRole("link", { name: "New thread in webshop" }));
    await waitFor(() => {
      expect(router.state.location.search).toEqual({ project: webshop!.id });
    });
    await userEvent.click(within(nav).getByRole("link", { name: "New thread in no project" }));
    await waitFor(() => {
      expect(router.state.location.href).toBe("/");
    });
  });

  it("exposes action buttons, opens the project picker, and routes thread clicks through the Office drawer while Office is open", async () => {
    const { nav, router } = await startSidebar({
      path: `/threads/${FIXTURE_THREAD_IDS.flaky}`,
      handlers: buildThreadHandlers(THREAD_FIXTURES.finished),
    });

    const actions = document.querySelector(".side-actions")!;
    expect(
      [...actions.children]
        .filter((action) => !action.hasAttribute("popover"))
        .map((action) => [action.tagName, action.getAttribute("title") ?? action.textContent]),
    ).toEqual([
      ["BUTTON", "New thread ⌘N"],
      ["BUTTON", "Search ⌘K"],
      ["BUTTON", "Arrange threads"],
    ]);

    await userEvent.click(screen.getByRole("button", { name: "New thread ⌘N" }));
    expect(await screen.findByRole("dialog", { name: "New thread in" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");

    // Open Office -> thread links target /office?session=...
    await act(() => router.navigate({ to: "/office" }));
    expect(
      within(nav)
        .getByRole("link", { name: "Rotate the backups key, can't be reached" })
        .getAttribute("href"),
    ).toBe(`/office?session=${FIXTURE_THREAD_IDS.backupsKey}`);

    const bunPin = within(nav).getByRole("link", { name: "Bump the Bun pin, idle" });
    await userEvent.click(bunPin);
    await waitFor(() => {
      expect(router.state.location.search).toEqual({ session: FIXTURE_THREAD_IDS.bunPin });
    });
    expect(bunPin.getAttribute("aria-current")).toBe("page");

    // Leaving Office restores /threads/<id> links.
    await act(() => router.navigate({ to: "/" }));
    expect(
      within(nav).getByRole("link", { name: "Bump the Bun pin, idle" }).getAttribute("href"),
    ).toBe(`/threads/${FIXTURE_THREAD_IDS.bunPin}`);
  });

  it("draws Draft Thread first in its project (or No project), follows workspace picks, and marks unsent composer text", async () => {
    const [webshop] = SINGLE_THREADS_FIXTURE.projects;
    const [primary, thread3f1, flakyWorktree] = SINGLE_THREADS_FIXTURE.workspaces;
    const { nav, router } = await startSidebar({
      path: `/?project=${webshop!.id}&workspace=${thread3f1!.id}`,
    });

    const readDraftProject = (): readonly (string | null)[] => {
      const keys = [...nav.querySelectorAll(".side-item")].map(
        (item) => findKeyed(item)?.getAttribute("data-key") ?? null,
      );
      return keys.slice(
        keys.indexOf(`header:project:${webshop!.id}`),
        keys.indexOf(`group:workspace:${flakyWorktree!.id}`) + 1,
      );
    };
    const draft = await waitFor(() => {
      const row = nav.querySelector<HTMLElement>('[data-key="draft"]');
      expect(row).not.toBeNull();
      return row!;
    });
    expect(draft.getAttribute("aria-current")).toBe("page");
    expect(draft.textContent).toBe("New thread" + "Draft · moss");
    expect(readDraftProject()).toEqual([
      `header:project:${webshop!.id}`,
      "draft",
      `group:workspace:${thread3f1!.id}`,
      `group:workspace:${primary!.id}`,
      `group:workspace:${flakyWorktree!.id}`,
    ]);

    const { pendingSubmissions } = router.options.context.controller!;
    act(() => {
      pendingSubmissions.writePicks(buildDraftKey(webshop!.id, thread3f1!.id), {
        workspace: { kind: "primary", resourceId: SINGLE_THREADS_FIXTURE.resources[0]!.id },
      });
    });
    expect(nav.querySelector('[data-key="draft"]')?.textContent).toBe(
      "New thread" + "Draft · main",
    );

    // Unsent composer text updates aria-label and clears when emptied.
    const bunPin = () => within(nav).getByRole("link", { name: /^Bump the Bun pin/ });
    act(() => {
      pendingSubmissions.writeText(FIXTURE_THREAD_IDS.bunPin, "Also bump Node");
    });
    expect(bunPin().getAttribute("aria-label")).toBe("Bump the Bun pin, idle, unsent message");
    act(() => {
      pendingSubmissions.writeText(FIXTURE_THREAD_IDS.bunPin, "");
    });
    expect(bunPin().getAttribute("aria-label")).toBe("Bump the Bun pin, idle");
  });

  it("draws again only the row whose thread a live push changed", async () => {
    let threads: readonly Session[] = SINGLE_THREADS_FIXTURE.threads;
    const { nav, live } = await startSidebar({ readThreads: () => threads });
    await waitFor(() => {
      expect(live.readTopics()).toContain("session");
    });
    const drawn = vi.mocked(describePose);
    drawn.mockClear();

    threads = threads.map((session) =>
      session.id === FIXTURE_THREAD_IDS.flaky ? { ...session, status: "idle" } : session,
    );
    act(() => {
      live.pushInvalidation("session", [FIXTURE_THREAD_IDS.flaky]);
    });

    await within(nav).findByRole("link", { name: "Fix flaky webhook tests, idle" });
    expect(drawn.mock.calls).toEqual([["idle"]]);
    expect(readCounts()).toBe("0 working · 1 waiting · 3 idle");
  });

  it("draws only the new rows when a new thread pushes every row below it down", async () => {
    let threads: readonly Session[] = SINGLE_THREADS_FIXTURE.threads;
    const { nav, live } = await startSidebar({ readThreads: () => threads });
    await waitFor(() => {
      expect(live.readTopics()).toContain("session");
    });
    const drawn = vi.mocked(describePose);
    drawn.mockClear();

    const [arrived] = buildThreads(1, {
      title: "Pin the lockfile",
      status: "busy",
      openRequests: [APPROVAL],
      projectId: SINGLE_THREADS_FIXTURE.projects[0]!.id,
      createdAt: "2026-09-10T09:06:00.000Z",
      lastActivityAt: "2026-09-10T09:06:00.000Z",
    });
    threads = [arrived!, ...threads];
    act(() => {
      live.pushInvalidation("session", [arrived!.id]);
    });

    await waitFor(() => {
      expect(
        within(nav).getAllByRole("link", { name: "Pin the lockfile, waiting on you" }),
      ).toHaveLength(2);
    });
    expect(drawn.mock.calls).toEqual([["waiting"], ["waiting"]]);
    expect(within(nav).getByRole("heading", { name: "Waiting on you 2" })).toBeTruthy();
  });

  it("expands and collapses capped waiting and project sections with keyboard focus management", async () => {
    const webshop = SINGLE_THREADS_FIXTURE.projects[0]!;
    const threads = [
      ...buildThreads(5, { status: "busy", openRequests: [APPROVAL], projectId: webshop.id }),
      ...buildThreads(3, { projectId: webshop.id }).map((t, i) => ({
        ...t,
        id: `01a06d02-7400-7000-8000-${String(200 + i).padStart(12, "0")}`,
        title: `Idle ${String(i + 1)}`,
      })),
    ];
    const { nav } = await startSidebar({ records: { ...SINGLE_THREADS_FIXTURE, threads } });

    // Waiting section caps at 3 and focuses the first revealed row on expand.
    expect(nav.querySelectorAll("[data-key^='waiting:']")).toHaveLength(3);
    await userEvent.click(within(nav).getByRole("button", { name: "2 more waiting on you" }));
    expect(nav.querySelectorAll("[data-key^='waiting:']")).toHaveLength(5);
    expect(readFocusedKey()).toBe(`waiting:thread:${threads[3]!.id}`);

    // Project section caps at 5, expands on Enter, collapses via Show fewer back to the more row.
    const groupCount = () => nav.querySelectorAll("a[data-key^='group:']").length;
    expect(groupCount()).toBe(5);
    const more = within(nav).getByRole("button", { name: "3 more" });
    more.focus();
    await userEvent.keyboard("{Enter}");
    expect(groupCount()).toBe(8);

    const fewer = within(nav).getByRole("button", { name: `Show fewer in ${webshop.name}` });
    fewer.focus();
    await userEvent.keyboard("{Enter}");
    expect(groupCount()).toBe(5);
    expect(readFocusedKey()).toBe("more:project:" + webshop.id);
  });

  it("moves focus to Waiting on you when the focused waiting row is answered", async () => {
    let threads: readonly Session[] = [
      ...SINGLE_THREADS_FIXTURE.threads,
      { ...buildThreads(1)[0]!, status: "busy", openRequests: [APPROVAL] },
    ];
    const { nav, live } = await startSidebar({ readThreads: () => threads });
    await waitFor(() => {
      expect(live.readTopics()).toContain("session");
    });
    const [waitingRow] = within(nav).getAllByRole("link", {
      name: "Write the retry runbook, waiting on you",
    });
    act(() => {
      waitingRow!.focus();
    });
    expect(readFocusedKey()).toBe(`waiting:thread:${FIXTURE_THREAD_IDS.runbook}`);

    threads = threads.map((session) =>
      session.id === FIXTURE_THREAD_IDS.runbook ? { ...session, openRequests: [] } : session,
    );
    act(() => {
      live.pushInvalidation("session", [FIXTURE_THREAD_IDS.runbook]);
    });

    await waitFor(() => {
      expect(
        nav.querySelector(`[data-key='waiting:thread:${FIXTURE_THREAD_IDS.runbook}']`),
      ).toBeNull();
    });
    expect(readFocusedKey()).toBe("header:waiting");
    expect(document.activeElement?.textContent).toBe("Waiting on you 1");
  });

  it("mounts only the rows near the visible part of a long list, and keeps the focused row mounted", async () => {
    const webshop = SINGLE_THREADS_FIXTURE.projects[0]!;
    const threads = buildThreads(500, { projectId: webshop.id });
    const { nav } = await startSidebar({ records: { ...SINGLE_THREADS_FIXTURE, threads } });

    await userEvent.click(within(nav).getByRole("button", { name: "495 more" }));
    const focused = `group:session:${threads[5]!.id}`;
    expect(readFocusedKey()).toBe(focused);
    expect(nav.querySelectorAll(".side-item").length).toBeLessThanOrEqual(45);

    act(() => {
      Object.defineProperty(nav, "scrollTop", {
        configurable: true,
        value: 235 * readGroupRowHeight(),
      });
      fireEvent.scroll(nav);
    });
    await waitFor(() => {
      expect(within(nav).queryByRole("link", { name: "Thread 260, idle" })).not.toBeNull();
    });
    expect(nav.querySelectorAll(".side-item").length).toBeLessThanOrEqual(45);
    expect(readFocusedKey()).toBe(focused);
    expect(within(nav).queryByRole("link", { name: "Thread 495, idle" })).not.toBeNull();
  });

  it("places its rows by the heights of the Text size in use, and again when the Text size changes", async () => {
    const webshop = SINGLE_THREADS_FIXTURE.projects[0]!;
    const threads = buildThreads(500, { projectId: webshop.id });
    const { nav } = await startSidebar({ records: { ...SINGLE_THREADS_FIXTURE, threads } });
    await userEvent.click(within(nav).getByRole("button", { name: "495 more" }));
    const items = nav.querySelector<HTMLElement>(".virtual-list-items")!;
    const heightBefore = Number.parseFloat(items.style.height);
    const row = nav.querySelector<HTMLElement>(".side-thread")!;

    await changeTextSize(4, {
      [ITEM_HEIGHT_PROPERTIES["group-row"]]: `${String(readGroupRowHeight() + 4)}px`,
    });

    expect(Number.parseFloat(items.style.height) - heightBefore).toBe(501 * 4);
    expect(row.style.height).toBe("var(--side-height-thread-row)");
  });

  it("shows only the Draft Thread when empty on /, and 'No threads yet' when empty without a draft", async () => {
    const { nav, router } = await startSidebar({ records: NO_SIDEBAR_RECORDS });
    expect([...nav.querySelectorAll(".side-item")].map((item) => item.textContent)).toEqual([
      "No project",
      "New thread" + "Draft · No workspace",
    ]);
    expect(within(nav).queryByText("No threads yet")).toBeNull();
    expect(readCounts()).toBe("0 working · 0 waiting · 0 idle");

    await act(() =>
      router.navigate({
        to: "/threads/$sessionId",
        params: { sessionId: "01a06d02-7400-7000-8000-0000000000ff" },
      }),
    );
    expect(await within(nav).findByText("No threads yet")).toBeTruthy();
    expect(within(nav).queryAllByRole("link")).toEqual([]);
  });
});

describe("the sidebar's Done moves", () => {
  /** The path of the operation that marks threads done; here it marks "Bump the Bun pin". */
  const MARK_DONE_PATH = "/api/v1/sessions/mark-done";
  /** The path of the operation that reopens threads; here it reopens "Bump the Bun pin". */
  const REOPEN_PATH = "/api/v1/sessions/reopen";
  const MARK_DONE = `POST ${MARK_DONE_PATH}`;
  const REOPEN = `POST ${REOPEN_PATH}`;

  /**
   * Returns the controller's threads, as `readThreads` answers them, and the
   * Done moves on `initial`, which change those threads as the controller
   * would. `markDone` and `reopen` apply a list of ids and return the
   * controller's answer; `handleMarkDone` and `handleReopen` apply the ids
   * the request carries.
   */
  const buildDoneController = (initial: readonly Session[]) => {
    let threads = initial;
    const change = (ids: readonly string[], update: (session: Session) => Session): Answer => {
      threads = threads.map((session) => (ids.includes(session.id) ? update(session) : session));
      return { body: threads.filter((session) => ids.includes(session.id)) };
    };
    const markDone = (ids: readonly string[]): Answer =>
      change(ids, (session) => ({
        ...session,
        done: { at: "2026-09-10T09:30:00.000Z", by: "user" },
      }));
    const reopen = (ids: readonly string[]): Answer =>
      change(ids, (session) => {
        const { done, ...open } = session;
        void done;
        return { ...open, reopenedAt: "2026-09-10T09:31:00.000Z" };
      });
    return {
      readThreads: () => threads,
      markDone,
      reopen,
      handleMarkDone: (call: Call) => markDone(readSessionIds(call)),
      handleReopen: (call: Call) => reopen(readSessionIds(call)),
    };
  };

  /** Returns the ids a Done move's request carries. */
  const readSessionIds = (call: Call): readonly string[] =>
    (call.body as { readonly sessionIds: readonly string[] }).sessionIds;

  /** Returns the ids of every request sent to `path`, oldest first, each list sorted. */
  const readSentIds = (calls: readonly Call[], path: string): (readonly string[])[] =>
    calls.filter((call) => call.path === path).map((call) => [...readSessionIds(call)].sort());

  /** The threads of the fixture, with "Bump the Bun pin" marked Done when `done` is true. */
  const buildLoneThreads = (done: boolean): readonly Session[] =>
    SINGLE_THREADS_FIXTURE.threads.map((session) =>
      done && session.id === FIXTURE_THREAD_IDS.bunPin
        ? { ...session, done: { at: "2026-09-10T09:00:00.000Z", by: "user" as const } }
        : session,
    );

  /** Returns the button named `name` in the list item that holds the link `link`. */
  const findRowButton = (link: HTMLElement, name: string): HTMLElement =>
    within(link.closest<HTMLElement>(".side-item")!).getByRole("button", { name });

  it("takes the row off its project before the controller answers, says so with Undo, and puts it back from Undo", async () => {
    const controller = buildDoneController(buildLoneThreads(false));
    const held = holdAnswer();
    const { nav, calls } = await startSidebar({
      readThreads: controller.readThreads,
      handlers: { [MARK_DONE]: held.handler, [REOPEN]: controller.handleReopen },
    });
    const bunPin = within(nav).getByRole("link", { name: "Bump the Bun pin, idle" });

    await userEvent.click(findRowButton(bunPin, "Mark done"));

    expect(within(nav).queryByRole("link", { name: "Bump the Bun pin, idle" })).toBeNull();
    const toast = screen.getByText("Marked done").parentElement!;
    expect(toast.getAttribute("role")).toBe("status");
    expect(within(nav).getByRole("button", { name: "Done 1" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    held.answer(controller.markDone([FIXTURE_THREAD_IDS.bunPin]));

    // The pointer goes from the list to the toast, which user-event does not send as a leave.
    await userEvent.unhover(nav);
    await userEvent.click(within(toast).getByRole("button", { name: "Undo" }));

    expect(await within(nav).findByRole("link", { name: "Bump the Bun pin, idle" })).toBeTruthy();
    expect(screen.queryByText("Marked done")).toBeNull();
    expect(readSentIds(calls, MARK_DONE_PATH)).toEqual([[FIXTURE_THREAD_IDS.bunPin]]);
    expect(readSentIds(calls, REOPEN_PATH)).toEqual([[FIXTURE_THREAD_IDS.bunPin]]);
    expect(within(nav).queryByRole("button", { name: /^Done/ })).toBeNull();
  });

  it("shows the toast in the sidebar while it shows, and in the main pane, with a working Undo, once the sidebar is hidden", async () => {
    const controller = buildDoneController(buildLoneThreads(false));
    const { nav, calls, fake } = await startSidebar({
      readThreads: controller.readThreads,
      handlers: { [MARK_DONE]: controller.handleMarkDone, [REOPEN]: controller.handleReopen },
    });
    const sidebar = nav.closest<HTMLElement>("aside")!;
    const main = screen.getByRole("main");
    const bunPin = within(nav).getByRole("link", { name: "Bump the Bun pin, idle" });

    await userEvent.click(findRowButton(bunPin, "Mark done"));

    expect(within(sidebar).getByText("Marked done")).toBeTruthy();
    expect(within(main).queryByText("Marked done")).toBeNull();

    act(() => {
      fake.sendMenuCommand("toggleSidebar");
    });

    // Only one toast is ever drawn: the sidebar's has gone, the main pane's is up.
    expect(within(sidebar).queryByText("Marked done")).toBeNull();
    expect(screen.getAllByText("Marked done")).toHaveLength(1);
    await userEvent.click(
      within(within(main).getByText("Marked done").parentElement!).getByRole("button", {
        name: "Undo",
      }),
    );

    expect(screen.queryByText("Marked done")).toBeNull();
    await waitFor(() => {
      expect(readSentIds(calls, REOPEN_PATH)).toEqual([[FIXTURE_THREAD_IDS.bunPin]]);
    });
  });

  it("shows a failed Done move as an alert in the main pane when the sidebar is hidden, and in the sidebar again when it shows", async () => {
    const held = holdAnswer();
    const controller = buildDoneController(buildLoneThreads(false));
    const { nav, fake } = await startSidebar({
      readThreads: controller.readThreads,
      handlers: { [MARK_DONE]: held.handler },
    });
    const sidebar = nav.closest<HTMLElement>("aside")!;
    const main = screen.getByRole("main");
    await userEvent.click(
      findRowButton(within(nav).getByRole("link", { name: "Bump the Bun pin, idle" }), "Mark done"),
    );
    act(() => {
      fake.sendMenuCommand("toggleSidebar");
    });

    held.answer({ status: 409, body: buildErrorBody("invalid_state", "The thread is busy.") });

    const failure = /Couldn't mark the thread done: The thread is busy\./;
    expect((await within(main).findByText(failure)).closest("[role=alert]")).not.toBeNull();
    expect(within(sidebar).queryByText(failure)).toBeNull();

    act(() => {
      fake.sendMenuCommand("toggleSidebar");
    });

    expect((await within(sidebar).findByText(failure)).closest("[role=alert]")).not.toBeNull();
    expect(within(main).queryByText(failure)).toBeNull();
  });

  it("moves focus to the row's link when Done takes the row's Done button away but the row stays", async () => {
    const controller = buildDoneController(buildLoneThreads(false));
    const bunPin = controller.readThreads().find((each) => each.id === FIXTURE_THREAD_IDS.bunPin)!;
    // A busy Agent in the Thread's workspace keeps the group's row after the
    // Thread is Done, with no Thread left to mark.
    const helper: Session = {
      ...bunPin,
      id: "01a06d02-7b00-7000-8000-000000000001",
      title: "Helper",
      kind: "agent",
      agentId: "01a06d02-7c00-7000-8000-000000000001",
      status: "busy",
      openRequests: [],
    };
    const { nav } = await startSidebar({
      records: {
        ...SINGLE_THREADS_FIXTURE,
        workspaces: SINGLE_THREADS_FIXTURE.workspaces.map((each) =>
          each.id === bunPin.workspaceId
            ? { ...each, sessionIds: [...each.sessionIds, helper.id] }
            : each,
        ),
      },
      readThreads: () => [...controller.readThreads(), helper],
      handlers: { [MARK_DONE]: controller.handleMarkDone },
    });
    const row = within(nav).getByRole("link", { name: /^Bump the Bun pin, / });

    findRowButton(row, "Mark done").focus();
    await userEvent.keyboard("{Enter}");

    await waitFor(() => {
      expect(
        within(row.closest<HTMLElement>(".side-item")!).queryByRole("button", {
          name: "Mark done",
        }),
      ).toBeNull();
    });
    expect(within(nav).getByRole("link", { name: /^Bump the Bun pin, / })).toBe(row);
    expect(document.activeElement).toBe(row);
  });

  it("works out what Archive all archives only once the Done shelf is open, not when a live push changes the rows", async () => {
    let threads: readonly Session[] = buildLoneThreads(true);
    const { nav, live } = await startSidebar({ readThreads: () => threads });
    await waitFor(() => {
      expect(live.readTopics()).toContain("session");
    });
    const planned = vi.mocked(planArchiveAll);
    planned.mockClear();

    threads = threads.map((session) =>
      session.id === FIXTURE_THREAD_IDS.flaky ? { ...session, status: "idle" } : session,
    );
    act(() => {
      live.pushInvalidation("session", [FIXTURE_THREAD_IDS.flaky]);
    });
    await within(nav).findByRole("link", { name: "Fix flaky webhook tests, idle" });
    expect(planned).not.toHaveBeenCalled();

    await userEvent.click(within(nav).getByRole("button", { name: "Done 1" }));
    expect(await within(nav).findByRole("button", { name: "Archive all" })).toBeTruthy();
    expect(planned).toHaveBeenCalled();
  });

  it("keeps the Done shelf closed until its heading is pressed, and reopens a thread from it with an Undo that marks it done again", async () => {
    const controller = buildDoneController(buildLoneThreads(true));
    const { nav, calls } = await startSidebar({
      readThreads: controller.readThreads,
      handlers: { [REOPEN]: controller.handleReopen, [MARK_DONE]: controller.handleMarkDone },
    });
    const heading = within(nav).getByRole("button", { name: "Done 1" });
    expect(within(nav).queryByRole("link", { name: /^Bump the Bun pin/ })).toBeNull();

    await userEvent.click(heading);

    expect(heading.getAttribute("aria-expanded")).toBe("true");
    const doneRow = within(nav).getByRole("link", { name: "Bump the Bun pin, done" });
    expect(doneRow.querySelector(".side-detail")?.textContent).toMatch(/^Done /);

    await userEvent.click(findRowButton(doneRow, "Reopen"));

    expect(await within(nav).findByRole("link", { name: "Bump the Bun pin, idle" })).toBeTruthy();
    expect(within(nav).queryByRole("button", { name: /^Done/ })).toBeNull();
    expect(readSentIds(calls, REOPEN_PATH)).toEqual([[FIXTURE_THREAD_IDS.bunPin]]);
    const toast = screen.getByText("Reopened").parentElement!;
    expect(toast.getAttribute("role")).toBe("status");

    await userEvent.unhover(nav);
    await userEvent.click(within(toast).getByRole("button", { name: "Undo" }));

    // The shelf is still open, so the Thread is back on it.
    expect(await within(nav).findByRole("link", { name: "Bump the Bun pin, done" })).toBeTruthy();
    expect(within(nav).queryByRole("link", { name: "Bump the Bun pin, idle" })).toBeNull();
    expect(readSentIds(calls, MARK_DONE_PATH)).toEqual([[FIXTURE_THREAD_IDS.bunPin]]);
  });

  describe("on a group of three Threads, one of them already Done", () => {
    /** The ids of the group's Threads: the lead, a Done one, and a third. */
    const LEAD = FIXTURE_THREAD_IDS.bunPin;
    const FINISHED = "01a06d02-7400-7000-8000-0000000001a1";
    const THIRD = "01a06d02-7400-7000-8000-0000000001a2";

    /** The fixture with two more Threads in the workspace "Bump the Bun pin" works in, the first marked Done. */
    const buildGroupRecords = (): SidebarRecords => {
      const lead = SINGLE_THREADS_FIXTURE.threads.find((session) => session.id === LEAD)!;
      const sibling = (id: string, title: string, createdAt: string): Session => ({
        ...lead,
        id,
        title,
        createdAt,
        lastActivityAt: createdAt,
      });
      return {
        ...SINGLE_THREADS_FIXTURE,
        threads: [
          ...SINGLE_THREADS_FIXTURE.threads,
          {
            ...sibling(FINISHED, "Check the Bun pin", "2026-09-10T09:03:10.000Z"),
            done: { at: "2026-09-10T09:10:00.000Z", by: "user" },
          },
          sibling(THIRD, "Pin Bun in CI", "2026-09-10T09:03:20.000Z"),
        ],
        workspaces: SINGLE_THREADS_FIXTURE.workspaces.map((workspace) =>
          workspace.sessionIds.includes(LEAD)
            ? { ...workspace, sessionIds: [LEAD, FINISHED, THIRD] }
            : workspace,
        ),
      };
    };

    it("sends the ids of the two that are not Done, and Undo reopens exactly those two", async () => {
      const records = buildGroupRecords();
      const controller = buildDoneController(records.threads);
      const { nav, calls } = await startSidebar({
        records,
        readThreads: controller.readThreads,
        handlers: {
          [MARK_DONE]: controller.handleMarkDone,
          [REOPEN]: controller.handleReopen,
        },
      });
      const row = within(nav).getByRole("link", { name: /^Bump the Bun pin/ });

      await userEvent.click(findRowButton(row, "Mark done"));

      expect(readSentIds(calls, MARK_DONE_PATH)).toEqual([[LEAD, THIRD].sort()]);
      const toast = screen.getByText("Marked 2 done").parentElement!;

      await userEvent.unhover(nav);
      await userEvent.click(within(toast).getByRole("button", { name: "Undo" }));

      await waitFor(() => {
        expect(readSentIds(calls, REOPEN_PATH)).toEqual([[LEAD, THIRD].sort()]);
      });
      expect(await within(nav).findByRole("link", { name: /^Bump the Bun pin/ })).toBeTruthy();
    });
  });
});

describe("the sidebar's faces", () => {
  const getRail = (): HTMLElement => screen.getByRole("navigation", { name: "Rail" });
  const getTile = (name: string | RegExp): HTMLElement =>
    within(getRail()).getByRole("button", { name });
  // Work and Threads draw pressed while their face shows; a project's tile while the list zooms in on it.
  const readSelectedSegments = (): (string | null)[] =>
    within(getRail())
      .getAllByRole("button", { pressed: true })
      .map((tile) => tile.getAttribute("aria-label"));

  it("switches between Threads and Work from the rail, its keys and the View menu, with one tab stop, aria-controls and Arrange visibility", async () => {
    const { router, fake } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });
    const nav = screen.getByRole("navigation", { name: "Threads" });
    expect(nav.id).not.toBe("");
    expect(getTile("Threads").getAttribute("aria-controls")).toBe(nav.id);
    expect(getTile("Work").getAttribute("aria-controls")).toBe(nav.id);
    expect(readSelectedSegments()).toEqual(["Threads"]);
    expect(screen.queryByRole("button", { name: "Arrange threads" })).not.toBeNull();
    expect(
      [...getRail().querySelectorAll(":scope > button, :scope > a")].map((tile) =>
        tile.getAttribute("title"),
      ),
    ).toEqual([
      "Work ⌥⌘1",
      "Threads ⌥⌘2",
      "webshop, 1 waiting ⌥⌘3",
      "ops ⌥⌘4",
      "Inbox ⌥⌘5",
      "Customize the rail",
    ]);

    // The pressed tile is the rail's one tab stop; the arrow keys move the focus, not the face.
    const tiles = [...getRail().querySelectorAll<HTMLElement>(":scope > button, :scope > a")];
    expect(tiles.map((tile) => tile.tabIndex)).toEqual([-1, 0, -1, -1, -1, -1]);
    getTile("Threads").focus();
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(getTile("Work"));
    await userEvent.keyboard("{ArrowUp}");
    expect(document.activeElement).toBe(getTile("Customize the rail"));
    await userEvent.keyboard("{Home}");
    expect(document.activeElement).toBe(getTile("Work"));
    expect(readSelectedSegments()).toEqual(["Threads"]);
    await userEvent.keyboard("{Enter}");
    expect(readSelectedSegments()).toEqual(["Work"]);
    expect(router.state.location.pathname).toBe(`/threads/${FIXTURE_THREAD_IDS.flaky}`);
    expect(screen.queryByRole("button", { name: "Arrange threads" })).toBeNull();

    const workNav = screen.getByRole("navigation", { name: "Work" });
    expect(
      within(workNav)
        .getAllByRole("heading")
        .map((h) => h.textContent),
    ).toEqual(["Waiting on you 1", "Work", "System"]);

    // The View menu's commands and ⌥⌘1 to ⌥⌘9 switch faces too.
    fake.sendMenuCommand("showThreadsFace");
    expect(readSelectedSegments()).toEqual(["Threads"]);
    fake.sendMenuCommand("showOrchestrationFace");
    expect(readSelectedSegments()).toEqual(["Work"]);
    await userEvent.keyboard("{Alt>}{Meta>}2{/Meta}{/Alt}");
    expect(readSelectedSegments()).toEqual(["Threads"]);
    await userEvent.keyboard("{Alt>}{Meta>}5{/Meta}{/Alt}");
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/inbox");
    });
    await userEvent.keyboard("{Alt>}{Meta>}1{/Meta}{/Alt}");
    expect(readSelectedSegments()).toEqual(["Work"]);
  });

  it("links Work and System screens, respects Overview last-view preference, and marks active routes", async () => {
    const { router, live } = await startSidebar({
      path: `/threads/${FIXTURE_THREAD_IDS.flaky}`,
      handlers: buildDiscussionsWikiHandlers(),
    });
    await live.waitForFirstPushes();
    await userEvent.click(getTile("Work"));
    const nav = screen.getByRole("navigation", { name: "Work" });
    const work = within(nav).getByRole("heading", { name: "Work" }).closest("section")!;
    expect(
      within(work)
        .getAllByRole("link")
        .map((row) => row.textContent),
    ).toEqual([
      "Overview",
      "The office",
      "Inbox",
      "Notifications",
      "Workflows",
      "Discussions",
      "Wiki",
    ]);

    for (const [name, list, item] of [
      ["Workflows", "/workflows", "/workflows"],
      ["Discussions", "/discussions", `/discussions/${DISCUSSION_ID}`],
      ["Wiki", "/wiki", `/wiki/${WIKI_PAGE_ID}`],
      ["Fleet", "/fleet", `/fleet/${SINGLE_THREADS_FIXTURE.runners[0]!.id}`],
    ] as const) {
      const row = within(nav).getByRole("link", { name });
      await act(() => router.navigate({ to: list }));
      expect(row.getAttribute("aria-current"), `${name} list`).toBe("page");
      if (item !== list) {
        await act(() => router.navigate({ href: item }));
        expect(row.getAttribute("aria-current"), `${name} item`).toBe("page");
      }
    }

    // Overview vs Office current marks.
    const overview = within(nav).getByRole("link", { name: "Overview" });
    const office = within(nav).getByRole("link", { name: "The office" });
    await userEvent.click(overview);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/work");
    });
    expect([overview.getAttribute("aria-current"), office.getAttribute("aria-current")]).toEqual([
      "page",
      null,
    ]);
    await act(() => router.navigate({ to: "/office" }));
    expect([overview.getAttribute("aria-current"), office.getAttribute("aria-current")]).toEqual([
      null,
      "page",
    ]);
  });

  it("opens the Office from Overview when the Office was the view used last", async () => {
    localStorage.setItem(`overview-view:${CONTROLLER_URL}`, "office");
    const { router } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });
    await userEvent.click(getTile("Work"));
    const nav = screen.getByRole("navigation", { name: "Work" });

    await userEvent.click(within(nav).getByRole("link", { name: "Overview" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/office");
    });
    expect(within(nav).getByRole("link", { name: "Overview" }).getAttribute("aria-current")).toBe(
      null,
    );
  });

  it("shows the Inbox's waiting count on its tile and row, updates it live on a signal push, and tracks arrival acknowledgement", async () => {
    const INBOX_COUNT_ROUTE = "GET /api/v1/external-entities/inbox/count";
    let counts = { waiting: 0, newestArrival: 0 };
    acknowledgeInboxArrival(CONTROLLER_URL, "rogier", 4);
    const { live } = await startSidebar({
      handlers: { [INBOX_COUNT_ROUTE]: () => ({ body: buildInboxCounts(counts) }) },
    });
    await live.waitForFirstPushes();

    // At 0 waiting, no count.
    expect(within(getRail()).getByRole("link", { name: "Inbox" })).toBeTruthy();

    // A live signal push updates the count, which the Inbox's tile carries while it has one.
    counts = { waiting: 3, newestArrival: 5 };
    act(() => {
      live.pushInvalidation("signal", []);
    });
    expect(await within(getRail()).findByRole("link", { name: "Inbox, 3 waiting" })).toBeTruthy();
    expect(getTile("Work").getAttribute("aria-label")).toBe("Work");

    await userEvent.click(getTile("Work"));
    const nav = screen.getByRole("navigation", { name: "Work" });
    const inbox = within(nav).getByRole("link", { name: /^Inbox/ });
    expect(inbox.getAttribute("aria-label")).toBe("Inbox, 3 waiting, something new");

    act(() => acknowledgeInboxArrival(CONTROLLER_URL, "rogier", 5));
    expect(inbox.getAttribute("aria-label")).toBe("Inbox, 3 waiting");
  });

  it("marks Connections and active-runner Fleet problems, ignores retired runners, and keeps Connections cached past 5 min", async () => {
    const [RUNNER] = SINGLE_THREADS_FIXTURE.runners;
    const STOPPED: Runner["problems"] = [
      {
        kind: "exited",
        since: "2026-11-02T09:12:00.000Z",
        error: "Could not listen on 127.0.0.1:4939 (EADDRINUSE).",
      },
    ];
    let connectionReads = 0;
    await startSidebar({
      path: `/threads/${FIXTURE_THREAD_IDS.flaky}`,
      handlers: {
        "GET /api/v1/connections": () =>
          ++connectionReads === 1
            ? { body: { items: [{ ...FIXTURE_GITHUB_CONNECTION, status: "error" }] } }
            : neverAnswer(),
        "GET /api/v1/runners": {
          body: {
            items: [
              { ...RUNNER!, problems: STOPPED },
              {
                ...RUNNER!,
                id: "01a06d02-7200-7000-8000-0000000000f9",
                lifecycle: "retired",
                problems: STOPPED,
              },
            ],
          },
        },
      },
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });

    await act(() => vi.advanceTimersByTimeAsync(6 * 60_000));
    fireEvent.click(getTile("Work"));
    const nav = screen.getByRole("navigation", { name: "Work" });
    expect(
      within(within(nav).getByRole("link", { name: /Connections/ })).getByRole("img", {
        name: "A Connection needs attention",
      }),
    ).toBeTruthy();
    expect(
      within(within(nav).getByRole("link", { name: /Fleet/ })).getByRole("img", {
        name: "A machine needs attention",
      }),
    ).toBeTruthy();
  });

  it("keeps face on Office/Settings, switches to Threads on thread/draft open preserving waiting focus, and keeps Go menu synced", async () => {
    let threads: readonly Session[] = SINGLE_THREADS_FIXTURE.threads;
    const { router, fake, live } = await startSidebar({
      path: "/office",
      readThreads: () => threads,
    });
    await waitFor(() => {
      expect(live.readTopics()).toContain("session");
    });
    expect(readSelectedSegments()).toEqual(["Threads"]);

    const sentBefore = fake.goMenus.length;
    await userEvent.click(getTile("Work"));
    expect(fake.goMenus).toHaveLength(sentBefore);

    // Go menu still updates on live thread arrival while on Work face.
    const [newest] = buildThreads(1, { createdAt: "2026-09-10T09:10:00.000Z" });
    threads = [newest!, ...threads];
    act(() => {
      live.pushInvalidation("session", [newest!.id]);
    });
    await waitFor(() => {
      expect(fake.goMenus.at(-1)?.map((item) => item.title)).toContain("Thread 1");
    });

    // Settings keeps Work face.
    await act(() => router.navigate({ to: "/settings" }));
    expect(readSelectedSegments()).toEqual(["Work"]);

    // Opening a Waiting on you row from Work switches to Threads and keeps focus on the waiting row.
    const name = "Write the retry runbook, waiting on you";
    within(screen.getByRole("navigation", { name: "Work" }))
      .getByRole("link", { name })
      .focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => {
      expect(readSelectedSegments()).toEqual(["Threads"]);
    });
    expect(document.activeElement).toBe(
      screen
        .getByRole("navigation", { name: "Threads" })
        .querySelector(`[data-key="waiting:thread:${FIXTURE_THREAD_IDS.runbook}"]`),
    );

    // Opening a new Draft Thread from Work also switches to Threads.
    await userEvent.click(getTile("Work"));
    await act(() =>
      router.navigate({ to: "/", search: { project: SINGLE_THREADS_FIXTURE.projects[0]!.id } }),
    );
    expect(readSelectedSegments()).toEqual(["Threads"]);
  });
});

describe("the sidebar's assistants and 'From runs'", () => {
  const ADA = buildFixtureAssistant({
    id: "01a06d02-7700-7000-8000-000000000001",
    name: "Ada",
    mainConversationId: "01a06d02-7800-7000-8000-000000000001",
  });
  const MILO = buildFixtureAssistant({
    id: "01a06d02-7700-7000-8000-000000000002",
    name: "Milo",
    mainConversationId: "01a06d02-7800-7000-8000-000000000002",
  });
  const ADA_WAITING = buildFixtureAssistantSession(ADA, {
    id: "01a06d02-7400-7000-8000-000000000101",
    status: "busy",
    openRequests: [APPROVAL],
    lastActivityAt: "2026-09-10T08:00:00.000Z",
  });

  const buildRunSessions = (count: number): Session[] =>
    buildThreads(count, {
      status: "busy",
      openRequests: [APPROVAL],
      kind: "run",
      agentId: "01a06d02-7b00-7000-8000-000000000001",
      runId: "01a06d02-7900-7000-8000-000000000001",
    }).map((session) => ({
      ...session,
      id: session.id.replace("-7400-", "-7a00-"),
      title: session.title.replace("Thread", "Deploy · step"),
    }));

  it("lists assistants in the pinned section and waiting assistants in Waiting on you, and omits section when none exist", async () => {
    const { nav } = await startSidebar({
      records: {
        ...SINGLE_THREADS_FIXTURE,
        assistants: [
          { assistant: MILO, session: null },
          { assistant: ADA, session: ADA_WAITING },
        ],
      },
    });
    const section = screen.getByRole("navigation", { name: "Assistants" });
    expect(
      within(section)
        .getAllByRole("link")
        .map((l) => l.getAttribute("aria-label")),
    ).toEqual(["Ada, waiting on you", "Milo, idle"]);
    expect(readCounts()).toBe("1 working · 1 waiting · 2 idle");
    const waitingRow = nav.querySelector(`[data-key='waiting:assistant:${ADA.id}']`)!;
    expect(waitingRow.getAttribute("href")).toBe(`/assistants/${ADA.id}`);
    expect(waitingRow.textContent).toBe("Ada" + "Run git push?");
  });

  it("lists waiting run sessions under From runs capped at 3 with expand/collapse, excludes from Go menu, and routes to Office drawer on /office", async () => {
    const runSessions = buildRunSessions(5);
    const { nav, fake, router } = await startSidebar({
      records: { ...SINGLE_THREADS_FIXTURE, agentSessions: runSessions },
    });

    expect(screen.queryByRole("navigation", { name: "Assistants" })).toBeNull();
    expect(within(nav).getByRole("heading", { name: "Waiting on you 6" })).toBeTruthy();
    expect(within(nav).getByRole("heading", { name: "From runs" }).style.marginTop).toBe("7px");
    expect(nav.querySelectorAll("[data-key^='waiting-run:']")).toHaveLength(3);
    expect(fake.goMenus.at(-1)?.map((item) => item.title)).not.toContain("Deploy · step 5");

    await userEvent.click(within(nav).getByRole("button", { name: "2 more waiting on you" }));
    expect(nav.querySelectorAll("[data-key^='waiting-run:']")).toHaveLength(5);

    await userEvent.click(within(nav).getByRole("button", { name: "Show fewer waiting on you" }));
    expect(nav.querySelectorAll("[data-key^='waiting-run:']")).toHaveLength(3);
    expect(readFocusedKey()).toBe("more:waiting");

    await act(() => router.navigate({ to: "/office" }));
    expect(
      within(nav)
        .getByRole("link", { name: "Deploy · step 5, waiting on you" })
        .getAttribute("href"),
    ).toBe(`/office?session=${runSessions[0]!.id}`);
  });
});

describe("the sidebar's card of thread details", () => {
  /** Returns the text of the card beside the sidebar, empty while it is hidden. */
  const readCard = (): string => document.querySelector(".thread-hover")?.textContent ?? "";

  /**
   * Starts the sidebar, with the controller answering the thread list from
   * `readThreads` when given, then fakes the timers, so the hover delay runs
   * only when a test advances it. Returns the list, the live connection, and
   * the rows of "Bump the Bun pin" and "Fix flaky webhook tests".
   *
   * With `readThreads`, it first waits for the live connection to subscribe
   * to the threads, so a test can push a change to them.
   */
  const startHovering = async (readThreads?: () => readonly Session[]) => {
    const { nav, live } = await startSidebar(readThreads === undefined ? {} : { readThreads });
    if (readThreads !== undefined) {
      await waitFor(() => {
        expect(live.readTopics()).toContain("session");
      });
    }
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    return {
      nav,
      live,
      bunPin: within(nav).getByRole("link", { name: "Bump the Bun pin, idle" }),
      flaky: within(nav).getByRole("link", { name: "Fix flaky webhook tests, working" }),
    };
  };

  /** Returns the card's `top` style, such as "140px". */
  const readCardTop = (): string =>
    document.querySelector<HTMLElement>(".thread-hover")?.style.top ?? "";

  /** Moves the pointer onto `row`, and rests it there until the card shows. */
  const restOn = (row: HTMLElement): void => {
    fireEvent.pointerOver(row);
    act(() => {
      vi.advanceTimersByTime(400);
    });
  };

  it("shows after 400ms, switches rows immediately, cancels before 400ms, handles gaps/presses, and hides on leave/header/scroll/resize", async () => {
    const { nav, bunPin, flaky } = await startHovering();

    // Leaving before 400ms cancels.
    fireEvent.pointerOver(bunPin);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    fireEvent.pointerOut(bunPin, { relatedTarget: document.body });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(readCard()).toBe("");

    // Exact 400ms threshold + instant switch.
    fireEvent.pointerOver(bunPin);
    act(() => {
      vi.advanceTimersByTime(399);
    });
    expect(readCard()).toBe("");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(readCard()).toBe("Bump the Bun pin" + "webshop" + "moss" + "main" + "claude-sonnet-5");
    fireEvent.pointerOver(flaky);
    expect(readCard()).toContain("Fix flaky webhook tests");

    // Stays shown over gap between rows; cancels pending delay over gap.
    const gap = nav.querySelector(".virtual-list-items")!;
    fireEvent.pointerOver(gap);
    expect(readCard()).toContain("Fix flaky webhook tests");

    // Hides on all dismiss triggers: leave, project header, pointerDown, scroll, resize.
    const hides: ReadonlyArray<[string, () => void]> = [
      ["leave", () => fireEvent.pointerOut(bunPin, { relatedTarget: document.body })],
      ["header", () => fireEvent.pointerOver(within(nav).getByRole("heading", { name: "ops" }))],
      ["scroll", () => fireEvent.scroll(nav)],
      ["resize", () => fireEvent(window, new Event("resize"))],
    ];
    for (const [label, hide] of hides) {
      restOn(bunPin);
      expect(readCard(), label).toContain("Bump the Bun pin");
      hide();
      expect(readCard(), label).toBe("");
    }

    // Pressing a row hides and suppresses re-showing until moving to another row.
    restOn(bunPin);
    fireEvent.pointerDown(bunPin);
    expect(readCard()).toBe("");
    restOn(bunPin.querySelector(".side-name")!);
    expect(readCard()).toBe("");
    restOn(flaky);
    expect(readCard()).toContain("Fix flaky webhook tests");
  });

  it("hides the card when its thread leaves the list", async () => {
    let threads: readonly Session[] = SINGLE_THREADS_FIXTURE.threads;
    const { bunPin, live } = await startHovering(() => threads);
    restOn(bunPin);
    expect(readCard()).toContain("Bump the Bun pin");
    vi.useRealTimers();

    threads = threads.filter((session) => session.id !== FIXTURE_THREAD_IDS.bunPin);
    act(() => {
      live.pushInvalidation("session", [FIXTURE_THREAD_IDS.bunPin]);
    });

    await waitFor(() => {
      expect(readCard()).toBe("");
    });
  });

  it("keeps the card beside its row when a new thread arrives above the row", async () => {
    // jsdom lays nothing out, so each list item, and everything in it,
    // reports a top from the item's place among the items, a row's height
    // apart, and the card reports a height that fits the window, so its top
    // is not moved to keep it inside.
    const rowHeight = readGroupRowHeight();
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const item = this.closest(".side-item");
      const index = item === null ? 0 : [...item.parentElement!.children].indexOf(item);
      return DOMRect.fromRect({ x: 0, y: index * rowHeight, width: 272, height: rowHeight });
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("thread-hover") ? 100 : 800;
    });
    const bunPinThread = SINGLE_THREADS_FIXTURE.threads.find(
      (session) => session.id === FIXTURE_THREAD_IDS.bunPin,
    )!;
    let threads: readonly Session[] = SINGLE_THREADS_FIXTURE.threads;
    const { nav, bunPin, live } = await startHovering(() => threads);
    restOn(bunPin);
    const topBefore = readCardTop();
    expect(topBefore).toBe(`${String(bunPin.getBoundingClientRect().top)}px`);
    vi.useRealTimers();

    const [newest] = buildThreads(1, {
      projectId: bunPinThread.projectId,
      createdAt: "2026-09-10T09:10:00.000Z",
    });
    threads = [newest!, ...threads];
    act(() => {
      live.pushInvalidation("session", [newest!.id]);
    });

    await waitFor(() => {
      expect(within(nav).getByRole("link", { name: "Thread 1, idle" })).toBeTruthy();
    });
    const row = within(nav).getByRole("link", { name: "Bump the Bun pin, idle" });
    expect(readCardTop()).toBe(`${String(row.getBoundingClientRect().top)}px`);
    expect(readCardTop()).not.toBe(topBefore);
    expect(readCard()).toContain("Bump the Bun pin");
  });

  it("keeps the card inside the window when a live push adds sessions to the group it shows", async () => {
    // jsdom lays nothing out. Each list item, and everything in it, reports a
    // top from the item's place among the items, a row's height apart. The
    // card is 40px tall plus 130px for each session it lists, so a card that
    // grows by one session no longer fits in the window under its row.
    const resize = stubResizeObserver();
    const rowHeight = readGroupRowHeight();
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const item = this.closest(".side-item");
      const index = item === null ? 0 : [...item.parentElement!.children].indexOf(item);
      return DOMRect.fromRect({ x: 0, y: index * rowHeight, width: 272, height: rowHeight });
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains("thread-hover")
        ? 40 + 130 * this.querySelectorAll(".thread-hover-member").length
        : 800;
    });
    const bunPinThread = SINGLE_THREADS_FIXTURE.threads.find(
      (session) => session.id === FIXTURE_THREAD_IDS.bunPin,
    )!;
    let threads: readonly Session[] = SINGLE_THREADS_FIXTURE.threads;
    const { bunPin, live } = await startHovering(() => threads);
    const rowTop = bunPin.getBoundingClientRect().top;
    vi.stubGlobal("innerHeight", rowTop + 100);
    restOn(bunPin);
    expect(readCardTop()).toBe(`${String(rowTop)}px`);
    vi.useRealTimers();

    const [partner] = buildThreads(1, {
      projectId: bunPinThread.projectId,
      workspaceId: bunPinThread.workspaceId,
      createdAt: "2026-09-10T09:10:00.000Z",
    });
    threads = [...threads, partner!];
    act(() => {
      live.pushInvalidation("session", [partner!.id]);
    });
    await waitFor(() => {
      expect(document.querySelectorAll(".thread-hover-member")).toHaveLength(2);
    });
    // The card now measures 300px, and the browser reports its new size.
    act(() => {
      resize(document.querySelector(".thread-hover")!);
    });

    expect(readCardTop()).toBe(`${String(Math.max(8, rowTop + 100 - 8 - 300))}px`);
  });
});

describe("the sidebar's groups of sessions", () => {
  /** The main workspace of webshop, where the group of ten of `buildCrewRecords` works. */
  const [primary] = SINGLE_THREADS_FIXTURE.workspaces;

  /**
   * Returns the records of one group of ten Threads in webshop's main
   * workspace: "Migrate payouts", the lead, then "review", which waits on an
   * approval, "tests" and "docs", which work, and six that are idle.
   */
  const buildCrewRecords = (): SidebarRecords => {
    const crew = buildThreads(10, {
      projectId: SINGLE_THREADS_FIXTURE.projects[0]!.id,
      workspaceId: primary!.id,
    }).toReversed();
    const sessions = crew.map((session, index): Session => {
      if (index === 0) return { ...session, title: "Migrate payouts", status: "busy" };
      const role = ["review", "tests", "docs", "a", "b", "c", "d", "e", "f"][index - 1]!;
      return {
        ...session,
        role,
        title: `Session of ${role}`,
        status: index <= 3 ? "busy" : "idle",
        openRequests: index === 1 ? [APPROVAL] : [],
      };
    });
    return { ...NO_SIDEBAR_RECORDS, ...SINGLE_THREADS_FIXTURE, threads: sessions };
  };

  /** Returns the link of the group row named `name`, not the one Waiting on you draws for the same group. */
  const findRowOf = (nav: HTMLElement, name: string | RegExp): HTMLElement =>
    within(nav)
      .getAllByRole("link", { name })
      .find((link) => link.closest(".side-thread") !== null)!;

  it("unfolds/folds a group from dots, expands quiet sessions, opens a line, names the asker, and shows members in the hover card", async () => {
    const records = buildCrewRecords();
    const review = records.threads.find((session) => session.role === "review")!;
    const { nav, router } = await startSidebar({ records });

    // Asker named in Waiting on you and project row.
    const [waitingRow] = within(nav).getAllByRole("link", {
      name: /^Migrate payouts, waiting on you$/,
    });
    expect(waitingRow!.textContent).toBe("Migrate payouts" + "review asks · Run git push?");
    expect(findRowOf(nav, /^Migrate payouts, waiting on you$/).textContent).toContain(
      "review asks · Run git push?",
    );

    // Hover card lists up to 8 members and unfold hint.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    fireEvent.pointerOver(findRowOf(nav, /^Migrate payouts, waiting on you$/));
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const card = document.querySelector(".thread-hover")!;
    expect(
      [...card.querySelectorAll(".thread-hover-member-name")].map((name) => name.textContent),
    ).toEqual(["review", "Migrate payouts", "tests", "docs", "a", "b", "c", "d"]);
    expect(card.querySelector(".thread-hover-more")?.textContent).toBe("and 2 more");
    expect(card.textContent).toContain("Click the dots or press → to unfold");
    vi.useRealTimers();

    // Unfold via dots, expand quiet line, click review line, then fold.
    const dots = within(nav).getByRole("button", { name: /^10 threads: .*\. Unfold$/ });
    expect(dots.textContent).toBe("+7");
    await userEvent.click(dots);
    expect(dots.getAttribute("aria-expanded")).toBe("true");
    expect(
      [...nav.querySelectorAll(".side-member a")].map((l) => l.getAttribute("aria-label")),
    ).toEqual([
      "Migrate payouts, working",
      "review, Session of review, waiting on you",
      "tests, Session of tests, working",
      "docs, Session of docs, working",
    ]);

    await userEvent.click(within(nav).getByRole("button", { name: "6 quiet" }));
    expect(nav.querySelectorAll(".side-member a")).toHaveLength(10);

    const reviewLine = within(nav).getByRole("link", {
      name: "review, Session of review, waiting on you",
      description: "In Migrate payouts Approval",
    });
    await userEvent.click(reviewLine);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${review.id}`);
    });
    expect(reviewLine.getAttribute("aria-current")).toBe("page");

    await userEvent.click(dots);
    expect(dots.getAttribute("aria-expanded")).toBe("false");
    expect(nav.querySelectorAll(".side-member")).toHaveLength(0);
  });

  it("unfolds/folds with Right/Left arrows and returns focus from a line to the group row on Left", async () => {
    const { nav } = await startSidebar({ records: buildCrewRecords() });
    const row = findRowOf(nav, /^Migrate payouts, waiting on you$/);

    row.focus();
    expect(fireEvent.keyDown(row, { key: "ArrowLeft" })).toBe(true);
    expect(fireEvent.keyDown(row, { key: "ArrowRight" })).toBe(false);
    await waitFor(() => {
      expect(nav.querySelectorAll(".side-member a")).toHaveLength(4);
    });
    expect(fireEvent.keyDown(row, { key: "ArrowRight" })).toBe(true);

    // ArrowLeft from a member line folds the group and returns focus to the group row.
    const line = within(nav).getByRole("link", { name: "tests, Session of tests, working" });
    line.focus();
    expect(fireEvent.keyDown(line, { key: "ArrowLeft" })).toBe(false);
    await waitFor(() => {
      expect(nav.querySelectorAll(".side-member")).toHaveLength(0);
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(row);
    });
  });

  describe("on the Done shelf", () => {
    const buildDoneCrewRecords = (): { records: SidebarRecords; reviewer: Session } => {
      const [lead, second] = buildThreads(2, {
        projectId: SINGLE_THREADS_FIXTURE.projects[0]!.id,
        workspaceId: primary!.id,
        done: { at: "2026-09-10T09:20:00.000Z", by: "user" },
      }).toReversed();
      const [thread] = buildThreads(1, {
        projectId: SINGLE_THREADS_FIXTURE.projects[0]!.id,
        workspaceId: primary!.id,
      });
      const reviewer: Session = {
        ...thread!,
        id: "01a06d02-7b00-7000-8000-0000000000b1",
        title: "Review the payouts",
        role: "review",
        kind: "agent",
        agentId: "01a06d02-7c00-7000-8000-000000000001",
        status: "exited",
        createdAt: "2026-09-10T08:30:00.000Z",
      };
      return {
        records: {
          ...SINGLE_THREADS_FIXTURE,
          threads: [lead!, second!],
          agentSessions: [reviewer],
        },
        reviewer,
      };
    };

    it("unfolds/folds a Done group via arrows or button, shows its hover card, and opens an ended Agent session", async () => {
      const { records, reviewer } = buildDoneCrewRecords();
      const { nav, router } = await startSidebar({ records });
      await userEvent.click(within(nav).getByRole("button", { name: /^Done/ }));

      const row = within(nav).getByRole("link", { name: "Thread 1, 2 threads, done" });
      expect(row.textContent).toMatch(/^Thread 12 threads · done /);

      // Hover card shows all 3 members.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fireEvent.pointerOver(row);
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(document.querySelectorAll(".thread-hover .thread-hover-member")).toHaveLength(3);
      vi.useRealTimers();

      // ArrowRight unfolds keeping Reopen button, ArrowLeft folds.
      expect(fireEvent.keyDown(row, { key: "ArrowRight" })).toBe(false);
      await waitFor(() => {
        expect(nav.querySelectorAll(".side-member")).toHaveLength(3);
      });
      expect(within(nav).getByRole("button", { name: "Reopen" })).toBeTruthy();

      await userEvent.click(within(nav).getByRole("link", { name: /^review, / }));
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(`/threads/${reviewer.id}`);
      });

      expect(fireEvent.keyDown(row, { key: "ArrowLeft" })).toBe(false);
      await waitFor(() => {
        expect(nav.querySelectorAll(".side-member")).toHaveLength(0);
      });
    });
  });
});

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
  // The face outlives a test, as it outlives a screen in the app.
  showSidebarFace("threads");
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
  it("lists Waiting on you, then each project, each thread named by its title and its state", async () => {
    const { nav } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });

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
  });

  it("by state, lists Waiting on you, then one Threads list naming each row's project, then a Working shelf that unfolds from its heading", async () => {
    // The controller keeps what is saved, because the sidebar reads the settings again once a save is done.
    let user: Record<string, unknown> = {};
    const { nav } = await startSidebar({
      path: `/threads/${FIXTURE_THREAD_IDS.bunPin}`,
      handlers: {
        "GET /api/v1/settings": () => ({ body: { controller: {}, user } }),
        "PATCH /api/v1/settings": (call: Call) => {
          user = { ...user, ...(call.body as { user: Record<string, unknown> }).user };
          return { body: { controller: {}, user } };
        },
      },
    });

    expect(
      within(nav)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["Waiting on you 1", "Threads", "Working 1"]);
    const bunPin = within(nav).getByRole("link", { name: "Bump the Bun pin, idle" });
    expect(bunPin.textContent).toContain("webshop");
    expect(
      within(nav).getByRole("link", { name: "Sketch the pricing page, idle" }).textContent,
    ).toContain("No project");
    expect(within(nav).queryByRole("link", { name: /^Fix flaky webhook tests/ })).toBeNull();

    const shelf = within(nav).getByRole("button", { name: "Working 1" });
    expect(shelf.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(shelf);

    expect(shelf.getAttribute("aria-expanded")).toBe("true");
    expect(
      within(nav).getByRole("link", { name: "Fix flaky webhook tests, working" }).textContent,
    ).toContain("webshop");
  });

  it(`heads the threads in no project "No project", with an outline tile and a +, above those threads`, async () => {
    const { nav, router } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });

    const heading = within(nav).getByRole("heading", { name: "No project" });
    // `proj--none` draws the tile as an empty outline, in no project's tint.
    expect(heading.querySelector(".proj")?.className).toBe("proj proj--none");
    // The heading is the last section's, so every item below it is in its group.
    const items = [...nav.querySelectorAll(".side-item")];
    expect(
      items
        .slice(items.indexOf(heading) + 1)
        .map((item) => findKeyed(item)?.getAttribute("aria-label")),
    ).toEqual(["Sketch the pricing page, idle"]);
    await userEvent.click(within(heading).getByRole("link", { name: "New thread in no project" }));
    await waitFor(() => {
      expect(router.state.location.href).toBe("/");
    });
  });

  it("describes each row by its question, or by its model, its project, workspace, machine and branch, and its age", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-10T09:25:00.000Z"), toFake: ["Date"] });
    const { nav } = await startSidebar();

    const [waitingRow, projectRow] = within(nav).getAllByRole("link", {
      name: "Write the retry runbook, waiting on you",
    });
    expect(waitingRow!.getAttribute("aria-describedby")).not.toBeNull();
    expect(
      within(nav).getByRole("link", {
        name: "Write the retry runbook, waiting on you",
        description: "Run git push?",
      }),
    ).toBe(waitingRow);
    // In its project the row's second line is what it waits for, so the
    // description starts with it. A worktree's name is its branch, so the
    // branch is not named again.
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
    expect(
      within(nav).getByRole("link", {
        name: "Rotate the backups key, can't be reached",
        description: "claude-sonnet-5 in ops, no workspace, on moss 23 minutes ago",
      }),
    ).toBeTruthy();
  });

  it("says each row's state on its second line, before where it works, and the age only when it has none", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-10T09:25:00.000Z"), toFake: ["Date"] });
    const { nav } = await startSidebar();
    /** Returns the drawn text of the first and the second line of the row in a project named `name`. */
    const readLines = (name: RegExp): readonly [string, string] => {
      const row = within(nav).getAllByRole("link", { name }).at(-1)!;
      const line = row.querySelector(".side-line")!;
      // The age's words, such as "22 minutes ago", are in a hidden element.
      const detail = [...row.querySelector(".side-detail")!.childNodes]
        .filter((node) => !(node instanceof HTMLElement && node.hidden))
        .map((node) => node.textContent)
        .join("");
      return [line.textContent ?? "", detail];
    };

    // The title is the whole first line: no status slot follows it.
    expect(readLines(/^Fix flaky webhook tests/)).toEqual([
      "Fix flaky webhook tests",
      "Working · moss",
    ]);
    expect(readLines(/^Write the retry runbook/)).toEqual([
      "Write the retry runbook",
      "Approval · Run git push?",
    ]);
    expect(readLines(/^Bump the Bun pin/)).toEqual(["Bump the Bun pin", "main · 22m"]);
    expect(nav.querySelector(".side-line .side-end")).toBeNull();
    // The harness's mark left the second line; it stays in the hover card.
    expect(nav.querySelector(".side-detail svg")).toBeNull();
  });

  it("hides every face, mark and avatar from assistive technology", async () => {
    const { nav } = await startSidebar();
    const sidebar = nav.closest("aside")!;

    expect(sidebar.querySelectorAll("svg").length).toBeGreaterThan(0);
    expect(within(sidebar).queryAllByRole("img")).toEqual([]);
  });

  it("marks the open thread as the current page in both places it is listed", async () => {
    const { nav } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.runbook}` });

    const current = within(nav)
      .getAllByRole("link")
      .filter((link) => link.getAttribute("aria-current") === "page");
    expect(current.map((link) => link.getAttribute("aria-label"))).toEqual([
      "Write the retry runbook, waiting on you",
      "Write the retry runbook, waiting on you",
    ]);
    for (const link of current) expect(link.classList.contains("is-on")).toBe(true);
  });

  it("opens a new thread in a project from its +", async () => {
    const { nav, router } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });
    const [webshop, ops] = SINGLE_THREADS_FIXTURE.projects;

    const readHref = (name: string) => within(nav).getByRole("link", { name }).getAttribute("href");
    expect(readHref("New thread in webshop")).toBe(`/?project=${webshop!.id}`);
    expect(readHref("New thread in ops")).toBe(`/?project=${ops!.id}`);

    await userEvent.click(within(nav).getByRole("link", { name: "New thread in webshop" }));
    await waitFor(() => {
      expect(router.state.location.search).toEqual({ project: webshop!.id });
    });
    expect(router.state.location.pathname).toBe("/");
  });

  it("puts New thread, Search, the Office and Arrange threads in one row, each named", async () => {
    await startSidebar();

    const actions = document.querySelector(".side-actions")!;
    expect(
      // The Arrange threads menu sits in the row too, as a popover that takes no room.
      [...actions.children]
        .filter((action) => !action.hasAttribute("popover"))
        .map((action) => [action.tagName, action.getAttribute("title") ?? action.textContent]),
    ).toEqual([
      ["BUTTON", "New thread ⌘N"],
      ["BUTTON", "Search ⌘K"],
      ["A", "Office ⌘⇧O"],
      ["BUTTON", "Arrange threads"],
    ]);
  });

  it("opens the Office from its button, and marks the button as the current page while the Office is open", async () => {
    const { router } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });
    const office = screen.getByRole("link", { name: "Office ⌘⇧O" });
    expect(office.getAttribute("aria-current")).toBeNull();

    await userEvent.click(office);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/office");
    });
    expect(office.getAttribute("aria-current")).toBe("page");
    expect(office.classList.contains("is-on")).toBe(true);
    expect(await screen.findByText("The Office")).toBeTruthy();
  });

  it("opens a thread in the Office's drawer while the Office is open, and marks its row as the current page", async () => {
    const { nav, router } = await startSidebar({
      path: "/office",
      handlers: buildThreadHandlers(THREAD_FIXTURES.finished),
    });
    const bunPin = within(nav).getByRole("link", { name: "Bump the Bun pin, idle" });
    expect(bunPin.getAttribute("href")).toBe(`/office?session=${FIXTURE_THREAD_IDS.bunPin}`);

    await userEvent.click(bunPin);
    await waitFor(() => {
      expect(router.state.location.search).toEqual({ session: FIXTURE_THREAD_IDS.bunPin });
    });
    expect(router.state.location.pathname).toBe("/office");
    const current = within(nav)
      .getAllByRole("link")
      .filter((link) => link.getAttribute("aria-current") === "page");
    expect(current.map((link) => link.getAttribute("aria-label"))).toEqual([
      "Bump the Bun pin, idle",
    ]);
    expect(screen.getByRole("link", { name: "Office ⌘⇧O" }).getAttribute("aria-current")).toBe(
      "page",
    );
  });

  it("opens a thread that can't be reached in the Office's drawer while the Office is open", async () => {
    const { nav } = await startSidebar({ path: "/office" });

    // Every thread not marked Done has a colleague, asleep and away ones too.
    expect(
      within(nav)
        .getByRole("link", { name: "Rotate the backups key, can't be reached" })
        .getAttribute("href"),
    ).toBe(`/office?session=${FIXTURE_THREAD_IDS.backupsKey}`);
    // A waiting thread always has a colleague, in its row of Waiting on you
    // and in its project's.
    expect(
      within(nav)
        .getAllByRole("link", { name: "Write the retry runbook, waiting on you" })
        .map((link) => link.getAttribute("href")),
    ).toEqual([
      `/office?session=${FIXTURE_THREAD_IDS.runbook}`,
      `/office?session=${FIXTURE_THREAD_IDS.runbook}`,
    ]);
  });

  it("opens a thread on its own screen again once the Office is closed", async () => {
    const { nav, router } = await startSidebar({ path: "/office" });

    await act(() => router.navigate({ to: "/" }));
    expect(
      within(nav).getByRole("link", { name: "Bump the Bun pin, idle" }).getAttribute("href"),
    ).toBe(`/threads/${FIXTURE_THREAD_IDS.bunPin}`);
  });

  it("opens the project picker from New thread", async () => {
    await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });

    await userEvent.click(screen.getByRole("button", { name: "New thread ⌘N" }));
    expect(await screen.findByRole("dialog", { name: "New thread in" })).toBeTruthy();
  });

  it("draws the Draft Thread as the current, first row of its project, saying where it will work, and follows the pick", async () => {
    const [webshop] = SINGLE_THREADS_FIXTURE.projects;
    const [primary, thread3f1, flakyWorktree] = SINGLE_THREADS_FIXTURE.workspaces;
    const { nav, router } = await startSidebar({
      path: `/?project=${webshop!.id}&workspace=${thread3f1!.id}`,
    });

    /** Returns the key of each item from the draft's project heading to its last thread row, the working one. */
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
    // The worktree's branch was generated, so the row names only its machine.
    expect(draft.textContent).toBe("New thread" + "Draft · moss");
    // The draft's project comes first, and the draft is its first row.
    expect(readDraftProject()).toEqual([
      `header:project:${webshop!.id}`,
      "draft",
      `group:workspace:${thread3f1!.id}`,
      `group:workspace:${primary!.id}`,
      `group:workspace:${flakyWorktree!.id}`,
    ]);

    const { pendingSubmissions } = router.options.context.controller!;
    const key = buildDraftKey(webshop!.id, thread3f1!.id);
    act(() => {
      pendingSubmissions.writePicks(key, {
        workspace: { kind: "primary", resourceId: SINGLE_THREADS_FIXTURE.resources[0]!.id },
      });
    });
    // The repo's main workspace is on a branch the user chose, so the row names it.
    expect(nav.querySelector('[data-key="draft"]')?.textContent).toBe(
      "New thread" + "Draft · main",
    );
    expect(readDraftProject()[1]).toBe("draft");
  });

  it(`draws a Draft Thread in no project as the first row under "No project", which stays last`, async () => {
    const { nav } = await startSidebar();

    expect(
      within(nav)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["Waiting on you 1", "webshop 1 needs you", "ops", "No project"]);
    const heading = within(nav).getByRole("heading", { name: "No project" });
    const items = [...nav.querySelectorAll(".side-item")];
    expect(items.slice(items.indexOf(heading) + 1).map((item) => item.textContent)).toEqual([
      "New thread" + "Draft · moss",
      expect.stringContaining("Sketch the pricing page"),
    ]);
  });

  it("tints the draft's row, and a thread's row while its composer holds unsent text, with a pencil before the thread's title", async () => {
    const { nav, router } = await startSidebar();
    const { pendingSubmissions } = router.options.context.controller!;
    /** Returns whether `row` is tinted and has a pencil before its title. */
    const isMarkedUnsent = (row: Element): boolean =>
      row.classList.contains("is-unsent") && row.querySelector(".side-name svg") !== null;
    const draft = await waitFor(() => {
      const row = nav.querySelector('[data-key="draft"]');
      expect(row).not.toBeNull();
      return row!;
    });
    const bunPin = () => within(nav).getByRole("link", { name: /^Bump the Bun pin/ });

    // The draft's row says "Draft" on its second line in place of a pencil,
    // so its title starts where every other title does.
    expect(draft.classList.contains("is-unsent")).toBe(true);
    expect(draft.querySelector(".side-name svg")).toBeNull();
    expect(draft.querySelector(".side-state")?.textContent).toBe("Draft");
    expect(isMarkedUnsent(bunPin())).toBe(false);

    act(() => {
      pendingSubmissions.writeText(FIXTURE_THREAD_IDS.bunPin, "Also bump Node");
    });
    expect(isMarkedUnsent(bunPin())).toBe(true);
    expect(bunPin().getAttribute("aria-label")).toBe("Bump the Bun pin, idle, unsent message");

    act(() => {
      pendingSubmissions.writeText(FIXTURE_THREAD_IDS.bunPin, "");
    });
    expect(isMarkedUnsent(bunPin())).toBe(false);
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

    // A new thread in webshop waits on an approval: a row at the top of
    // Waiting on you and a row at the top of webshop, with every row below
    // each of them moving down.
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

  it("shows the 3 newest waiting threads, and shows the rest in place from the more row, focusing the first of them", async () => {
    const waiting = buildThreads(5, { status: "busy", openRequests: [APPROVAL] });
    const { nav } = await startSidebar({ records: { ...NO_SIDEBAR_RECORDS, threads: waiting } });

    const listWaitingRows = () =>
      [...nav.querySelectorAll("[data-key^='waiting:']")].map((row) => row.textContent);
    expect(listWaitingRows()).toEqual([
      "Thread 5Run git push?",
      "Thread 4Run git push?",
      "Thread 3Run git push?",
    ]);
    expect(within(nav).getByRole("heading", { name: "Waiting on you 5" })).toBeTruthy();

    await userEvent.click(within(nav).getByRole("button", { name: "2 more waiting on you" }));

    expect(listWaitingRows()).toHaveLength(5);
    expect(within(nav).queryByRole("button", { name: /more/ })).toBeNull();
    expect(readFocusedKey()).toBe(`waiting:thread:${waiting[3]!.id}`);
  });

  it("shows 5 threads of a project, and every thread once its more row is pressed", async () => {
    const webshop = SINGLE_THREADS_FIXTURE.projects[0]!;
    const threads = buildThreads(8, { projectId: webshop.id });
    const { nav } = await startSidebar({
      records: { ...SINGLE_THREADS_FIXTURE, threads },
    });

    expect(nav.querySelectorAll("a[data-key^='group:']")).toHaveLength(5);
    const more = within(nav).getByRole("button", { name: "3 more" });

    more.focus();
    await userEvent.keyboard("{Enter}");

    expect(nav.querySelectorAll("a[data-key^='group:']")).toHaveLength(8);
    expect(readFocusedKey()).toBe(`group:session:${threads[5]!.id}`);
  });

  it("collapses an expanded project again from its Show fewer row, and keeps working after another expand", async () => {
    const webshop = SINGLE_THREADS_FIXTURE.projects[0]!;
    const threads = buildThreads(8, { projectId: webshop.id });
    const { nav } = await startSidebar({
      records: { ...SINGLE_THREADS_FIXTURE, threads },
    });
    const groupCount = () => nav.querySelectorAll("a[data-key^='group:']").length;

    expect(within(nav).getByRole("button", { name: "3 more" }).getAttribute("aria-expanded")).toBe(
      "false",
    );
    await userEvent.click(within(nav).getByRole("button", { name: "3 more" }));
    expect(groupCount()).toBe(8);

    const fewer = within(nav).getByRole("button", { name: `Show fewer in ${webshop.name}` });
    expect(fewer.textContent).toBe("Show fewer");
    expect(fewer.getAttribute("aria-expanded")).toBe("true");
    fewer.focus();
    await userEvent.keyboard("{Enter}");

    expect(groupCount()).toBe(5);
    expect(within(nav).queryByRole("button", { name: /Show fewer/ })).toBeNull();
    expect(readFocusedKey()).toBe("more:project:" + webshop.id);

    await userEvent.click(within(nav).getByRole("button", { name: "3 more" }));
    expect(groupCount()).toBe(8);
  });

  it("mounts only the rows near the visible part of a long list, and keeps the focused row mounted", async () => {
    const webshop = SINGLE_THREADS_FIXTURE.projects[0]!;
    const threads = buildThreads(500, { projectId: webshop.id });
    const { nav } = await startSidebar({ records: { ...SINGLE_THREADS_FIXTURE, threads } });

    await userEvent.click(within(nav).getByRole("button", { name: "495 more" }));
    const focused = `group:session:${threads[5]!.id}`;
    expect(readFocusedKey()).toBe(focused);
    expect(nav.querySelectorAll(".side-item").length).toBeLessThanOrEqual(45);

    // Scroll far down the list, to about the 235th row: the rows there
    // mount, and the focused row, far above them, stays.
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

    // At the largest step each group row is 4px taller, as the stylesheet computes it. The
    // list holds the 500 threads and the fixture's own unprojected thread, 501 group rows.
    await changeTextSize(4, {
      [ITEM_HEIGHT_PROPERTIES["group-row"]]: `${String(readGroupRowHeight() + 4)}px`,
    });

    expect(Number.parseFloat(items.style.height) - heightBefore).toBe(501 * 4);
    // The rows draw at the same custom property, so the list and the rows agree.
    expect(row.style.height).toBe("var(--side-height-thread-row)");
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

  it("lists only the Draft Thread when there are no threads", async () => {
    const { nav } = await startSidebar({ records: NO_SIDEBAR_RECORDS });

    const items = [...nav.querySelectorAll(".side-item")].map((item) => item.textContent);
    expect(items).toEqual(["No project", "New thread" + "Draft · No workspace"]);
    expect(within(nav).queryByText("No threads yet")).toBeNull();
    expect(readCounts()).toBe("0 working · 0 waiting · 0 idle");
  });

  it("says so when there are no threads and no draft is open", async () => {
    // The last thread was deleted while it was open, so the thread screen
    // says it was not found, and no draft is being written.
    const { nav } = await startSidebar({
      records: NO_SIDEBAR_RECORDS,
      path: "/threads/01a06d02-7400-7000-8000-0000000000ff",
    });

    expect(screen.getByRole("heading", { name: "This thread was not found." })).toBeTruthy();
    expect(within(nav).getByText("No threads yet")).toBeTruthy();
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
  /** Returns the face switch's segment whose accessible name is, or matches, `name`. */
  const getSegment = (name: string | RegExp): HTMLElement =>
    within(screen.getByRole("tablist", { name: "Sidebar" })).getByRole("tab", { name });

  /** Returns the names of the segments that are selected. */
  const readSelectedSegments = (): (string | null)[] =>
    screen.getAllByRole("tab", { selected: true }).map((segment) => segment.textContent);

  it("draws the switch above New thread, on the Threads face for a thread", async () => {
    await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });

    const tablist = screen.getByRole("tablist", { name: "Sidebar" });
    const newThread = screen.getByRole("button", { name: "New thread ⌘N" });
    expect(
      tablist.compareDocumentPosition(newThread) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      within(tablist)
        .getAllByRole("tab")
        .map((segment) => segment.textContent),
    ).toEqual(["Threads", "Work"]);
    expect(readSelectedSegments()).toEqual(["Threads"]);
  });

  it("draws Arrange threads on the Threads face only", async () => {
    await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });
    expect(screen.queryByRole("button", { name: "Arrange threads" })).not.toBeNull();

    await userEvent.click(getSegment("Work"));

    expect(screen.queryByRole("button", { name: "Arrange threads" })).toBeNull();

    await userEvent.click(getSegment("Threads"));

    expect(screen.queryByRole("button", { name: "Arrange threads" })).not.toBeNull();
  });

  it("shows Waiting on you, Work and the System section on the Hercule face, without leaving the screen", async () => {
    const { router } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });

    await userEvent.click(getSegment("Work"));

    expect(readSelectedSegments()).toEqual(["Work"]);
    expect(router.state.location.pathname).toBe(`/threads/${FIXTURE_THREAD_IDS.flaky}`);
    expect(screen.queryByRole("navigation", { name: "Threads" })).toBeNull();
    const nav = screen.getByRole("navigation", { name: "Work" });
    expect(
      within(nav)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["Waiting on you 1", "Work", "System"]);
    expect(
      within(nav).getByRole("link", { name: "Write the retry runbook, waiting on you" }),
    ).toBeTruthy();
    // New thread, Search, the Office and the foot stay on both faces.
    expect(screen.getByRole("button", { name: "New thread ⌘N" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Office ⌘⇧O" })).toBeTruthy();
    expect(document.querySelector(".side-foot")).not.toBeNull();
  });

  it("lists Overview, The office, Inbox, Workflows, Discussions and Wiki, all but Inbox with no count, in Work, and marks Workflows while it is open", async () => {
    const { router } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });
    await userEvent.click(getSegment("Work"));
    const nav = screen.getByRole("navigation", { name: "Work" });
    const work = within(nav).getByRole("heading", { name: "Work" }).closest("section")!;

    expect(
      within(work)
        .getAllByRole("link")
        .map((row) => row.textContent),
    ).toEqual(["Overview", "The office", "Inbox", "Workflows", "Discussions", "Wiki"]);
    expect(within(work).getByRole("link", { name: "Overview" }).getAttribute("href")).toBe("/work");
    expect(within(work).getByRole("link", { name: "The office" }).getAttribute("href")).toBe(
      "/office",
    );
    expect(within(work).getByRole("link", { name: "Discussions" }).getAttribute("href")).toBe(
      "/discussions",
    );
    expect(within(work).getByRole("link", { name: "Wiki" }).getAttribute("href")).toBe("/wiki");
    const workflows = within(work).getByRole("link", { name: "Workflows" });
    expect(workflows.getAttribute("href")).toBe("/workflows");
    expect(workflows.getAttribute("aria-current")).toBeNull();

    await userEvent.click(workflows);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/workflows");
    });
    expect(workflows.getAttribute("aria-current")).toBe("page");
    expect(workflows.classList.contains("is-on")).toBe(true);
  });

  describe("the Work segment's count", () => {
    const INBOX_COUNT_ROUTE = "GET /api/v1/external-entities/inbox/count";

    it("shows the Inbox's waiting count in the plain grey of the Inbox row, and names it", async () => {
      await startSidebar({
        handlers: { [INBOX_COUNT_ROUTE]: { body: buildInboxCounts({ waiting: 7 }) } },
      });
      const segment = getSegment("Work, 7 waiting");
      const count = segment.querySelector(".count");
      expect(count?.textContent).toBe("7");
      expect(count?.classList.contains("count--you")).toBe(false);
    });

    it("hides the count at 0", async () => {
      await startSidebar({
        handlers: { [INBOX_COUNT_ROUTE]: { body: buildInboxCounts({ waiting: 0 }) } },
      });
      const segment = getSegment("Work");
      expect(segment.querySelector(".count")).toBeNull();
      expect(segment.getAttribute("aria-label")).toBeNull();
    });

    it("follows a live change of the Inbox's count while the Inbox is closed", async () => {
      let waiting = 2;
      const { live } = await startSidebar({
        handlers: { [INBOX_COUNT_ROUTE]: () => ({ body: buildInboxCounts({ waiting }) }) },
      });
      await live.waitForFirstPushes();
      expect(getSegment("Work, 2 waiting")).toBeTruthy();

      waiting = 3;
      act(() => {
        live.pushInvalidation("signal", []);
      });

      expect(await screen.findByRole("tab", { name: "Work, 3 waiting" })).toBeTruthy();
    });
  });

  describe("the Inbox row", () => {
    const INBOX_COUNT_ROUTE = "GET /api/v1/external-entities/inbox/count";

    /** Opens the Hercule face and returns the Inbox's link, with the Inbox's counts as `counts`. */
    const openInboxRow = async (counts: {
      readonly waiting: number;
      readonly newestArrival: number;
    }) => {
      const app = await startSidebar({
        handlers: {
          [INBOX_COUNT_ROUTE]: {
            body: buildInboxCounts(counts),
          },
        },
      });
      // With a count, the segment's name carries it: "Work, 22 waiting".
      await userEvent.click(getSegment(/^Work/));
      const nav = screen.getByRole("navigation", { name: "Work" });
      return { ...app, link: within(nav).getByRole("link", { name: /^Inbox/ }) };
    };

    it("shows the things someone waits on as a plain grey count", async () => {
      const { link } = await openInboxRow({ waiting: 22, newestArrival: 0 });
      const count = link.querySelector(".count");
      expect(count?.textContent).toBe("22");
      expect(count?.classList.contains("count--you")).toBe(false);
      expect(link.getAttribute("href")).toBe("/inbox");
      expect(link.getAttribute("aria-label")).toBe("Inbox, 22 waiting");
    });

    it("hides the count at 0", async () => {
      const { link } = await openInboxRow({ waiting: 0, newestArrival: 0 });
      expect(link.querySelector(".count")).toBeNull();
      expect(link.getAttribute("aria-label")).toBeNull();
    });

    it("shows one dot while an arrival is newer than the last one acknowledged, and none once it is acknowledged", async () => {
      acknowledgeInboxArrival(CONTROLLER_URL, "rogier", 4);
      const { link } = await openInboxRow({ waiting: 3, newestArrival: 5 });
      expect(link.querySelectorAll(".nav-new")).toHaveLength(1);
      expect(link.getAttribute("aria-label")).toBe("Inbox, 3 waiting, something new");

      act(() => acknowledgeInboxArrival(CONTROLLER_URL, "rogier", 5));

      expect(link.querySelector(".nav-new")).toBeNull();
      expect(link.getAttribute("aria-label")).toBe("Inbox, 3 waiting");
    });

    it("shows no dot when nothing ever arrived", async () => {
      const { link } = await openInboxRow({ waiting: 2, newestArrival: 0 });
      expect(link.querySelector(".nav-new")).toBeNull();
    });
  });

  it("marks Overview on Work only, and The office on the Office as before", async () => {
    const { router } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });
    await userEvent.click(getSegment("Work"));
    const nav = screen.getByRole("navigation", { name: "Work" });
    const overview = within(nav).getByRole("link", { name: "Overview" });
    const office = within(nav).getByRole("link", { name: "The office" });
    expect([overview, office].map((row) => row.getAttribute("aria-current"))).toEqual([null, null]);

    await userEvent.click(overview);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/work");
    });
    expect([overview, office].map((row) => row.getAttribute("aria-current"))).toEqual([
      "page",
      null,
    ]);

    await act(() => router.navigate({ to: "/office" }));

    expect([overview, office].map((row) => row.getAttribute("aria-current"))).toEqual([
      null,
      "page",
    ]);
  });

  it("opens the Office from Overview when the Office was the view used last", async () => {
    localStorage.setItem(`overview-view:${CONTROLLER_URL}`, "office");
    const { router } = await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });
    await userEvent.click(getSegment("Work"));
    const nav = screen.getByRole("navigation", { name: "Work" });

    await userEvent.click(within(nav).getByRole("link", { name: "Overview" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/office");
    });
    // The Office row is the selected one there, not Overview.
    expect(within(nav).getByRole("link", { name: "Overview" }).getAttribute("aria-current")).toBe(
      null,
    );
  });

  it.each([
    ["Discussions", "/discussions", `/discussions/${DISCUSSION_ID}`],
    ["Wiki", "/wiki", `/wiki/${WIKI_PAGE_ID}`],
  ])("marks %s while its list or one of its items is open", async (name, list, item) => {
    const { router } = await startSidebar({
      path: `/threads/${FIXTURE_THREAD_IDS.flaky}`,
      handlers: buildDiscussionsWikiHandlers(),
    });
    await userEvent.click(getSegment("Work"));
    const nav = screen.getByRole("navigation", { name: "Work" });
    const row = within(nav).getByRole("link", { name });
    expect(row.getAttribute("aria-current")).toBeNull();

    await act(() => router.navigate({ to: list }));
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(row.classList.contains("is-on")).toBe(true);

    await act(() => router.navigate({ to: item }));
    expect(router.state.location.pathname).toBe(item);
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(row.classList.contains("is-on")).toBe(true);
  });

  it("opens Fleet from its row, and marks the row on the Fleet page and on a machine's page", async () => {
    const { router, live } = await startSidebar({
      path: `/threads/${FIXTURE_THREAD_IDS.flaky}`,
    });
    await live.waitForFirstPushes();
    await userEvent.click(getSegment("Work"));
    const nav = screen.getByRole("navigation", { name: "Work" });

    const row = within(nav).getByRole("link", { name: "Fleet" });
    expect(row.getAttribute("href")).toBe("/fleet");
    expect(row.getAttribute("aria-current")).toBeNull();

    await userEvent.click(row);
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/fleet");
    });
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(row.classList.contains("is-on")).toBe(true);

    const runnerId = SINGLE_THREADS_FIXTURE.runners[0]!.id;
    await act(() => router.navigate({ to: "/fleet/$runnerId", params: { runnerId } }));
    expect(router.state.location.pathname).toBe(`/fleet/${runnerId}`);
    expect(row.getAttribute("aria-current")).toBe("page");
    expect(row.classList.contains("is-on")).toBe(true);
  });

  it("marks the Connections row while a Connection needs attention", async () => {
    await startSidebar({
      handlers: {
        "GET /api/v1/connections": {
          body: { items: [{ ...FIXTURE_GITHUB_CONNECTION, status: "error" }] },
        },
      },
    });
    await userEvent.click(getSegment("Work"));
    const nav = screen.getByRole("navigation", { name: "Work" });

    const row = within(nav).getByRole("link", { name: /Connections/ });
    expect(within(row).getByRole("img", { name: "A Connection needs attention" })).toBeTruthy();
    expect(within(nav).getByRole("link", { name: "Fleet" })).toBeTruthy();
  });

  describe("the Fleet row's dot", () => {
    const [RUNNER] = SINGLE_THREADS_FIXTURE.runners;
    const STOPPED: Runner["problems"] = [
      {
        kind: "exited",
        since: "2026-11-02T09:12:00.000Z",
        error: "Could not listen on 127.0.0.1:4939 (EADDRINUSE).",
      },
    ];

    /** Opens the Hercule face with the controller holding `runners`, and returns its Fleet row. */
    const openFleetRow = async (runners: readonly Runner[]): Promise<HTMLElement> => {
      await startSidebar({ handlers: { "GET /api/v1/runners": { body: { items: runners } } } });
      await userEvent.click(getSegment("Work"));
      return within(screen.getByRole("navigation", { name: "Work" })).getByRole("link", {
        name: /Fleet/,
      });
    };

    it("marks the row while a machine has a Runner Problem", async () => {
      const row = await openFleetRow([{ ...RUNNER!, problems: STOPPED }]);

      expect(within(row).getByRole("img", { name: "A machine needs attention" })).toBeTruthy();
    });

    it("leaves the row bare when no machine has one, and when only a retired machine does", async () => {
      const row = await openFleetRow([
        { ...RUNNER!, problems: [] },
        {
          ...RUNNER!,
          id: "01a06d02-7200-7000-8000-0000000000f9",
          lifecycle: "retired",
          problems: STOPPED,
        },
      ]);

      expect(within(row).queryByRole("img")).toBeNull();
    });
  });

  it("keeps the app on screen when the Hercule face opens long after the Connections were last drawn", async () => {
    // `setImmediate` stays real: fake-indexeddb, which holds the thread
    // copies, runs its transactions on it, and a faked one runs several
    // transaction steps in one go, so opening the copies fails.
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout", "Date"] });
    let connectionReads = 0;
    // The loader's read answers; any later read hangs, so a screen that waits
    // for one stays hidden.
    const readConnections: Handler = () =>
      ++connectionReads === 1 ? { body: { items: [FIXTURE_GITHUB_CONNECTION] } } : neverAnswer();
    await startSidebar({
      path: `/threads/${FIXTURE_THREAD_IDS.flaky}`,
      handlers: { "GET /api/v1/connections": readConnections },
    });

    // Nothing on the Threads face draws the Connections. Query removes a read
    // no component draws after five minutes, unless its options keep it.
    await act(() => vi.advanceTimersByTimeAsync(6 * 60_000));
    fireEvent.click(getSegment("Work"));

    // A suspended screen is hidden, and a hidden element has no role.
    const nav = screen.getByRole("navigation", { name: "Work" });
    expect(within(nav).getByRole("link", { name: /Connections/ })).toBeTruthy();
  });

  it("moves between the segments with the arrow keys, keeping one of them in the tab order", async () => {
    await startSidebar();
    const threads = getSegment("Threads");
    const orchestration = getSegment("Work");
    expect([threads.tabIndex, orchestration.tabIndex]).toEqual([0, -1]);

    threads.focus();
    await userEvent.keyboard("{ArrowRight}");
    expect(readSelectedSegments()).toEqual(["Work"]);
    expect(document.activeElement).toBe(getSegment("Work"));
    expect([getSegment("Threads").tabIndex, getSegment("Work").tabIndex]).toEqual([-1, 0]);

    await userEvent.keyboard("{ArrowRight}");
    expect(readSelectedSegments()).toEqual(["Work"]);

    await userEvent.keyboard("{ArrowLeft}");
    expect(readSelectedSegments()).toEqual(["Threads"]);
    expect(document.activeElement).toBe(getSegment("Threads"));
  });

  it("switches the face from View › Threads and View › Work", async () => {
    const { fake } = await startSidebar();

    fake.sendMenuCommand("showOrchestrationFace");
    expect(readSelectedSegments()).toEqual(["Work"]);
    fake.sendMenuCommand("showThreadsFace");
    expect(readSelectedSegments()).toEqual(["Threads"]);
  });

  it("keeps the face when the Office or Settings opens, and shows Threads when a thread opens", async () => {
    const { router } = await startSidebar();
    await userEvent.click(getSegment("Work"));

    await userEvent.click(screen.getByRole("link", { name: "Office ⌘⇧O" }));
    await screen.findByText("The Office");
    expect(readSelectedSegments()).toEqual(["Work"]);

    await act(() => router.navigate({ to: "/settings" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toMatch(/^\/settings\//);
    });
    expect(readSelectedSegments()).toEqual(["Work"]);

    const nav = screen.getByRole("navigation", { name: "Work" });
    await userEvent.click(
      within(nav).getByRole("link", { name: "Write the retry runbook, waiting on you" }),
    );
    await waitFor(() => {
      expect(readSelectedSegments()).toEqual(["Threads"]);
    });
  });

  it("shows the Threads face at launch on a screen that keeps the face", async () => {
    await startSidebar({ path: "/office" });

    expect(readSelectedSegments()).toEqual(["Threads"]);
  });

  it("opens a new Draft Thread on the Threads face, also from the new-thread screen", async () => {
    const { router } = await startSidebar();
    await userEvent.click(getSegment("Work"));

    // A new Draft Thread opens at "/" again, with other search parameters.
    await act(() =>
      router.navigate({ to: "/", search: { project: SINGLE_THREADS_FIXTURE.projects[0]!.id } }),
    );

    expect(readSelectedSegments()).toEqual(["Threads"]);
  });

  it("keeps the focus on a Waiting on you row opened from the Hercule face", async () => {
    await startSidebar({ path: `/threads/${FIXTURE_THREAD_IDS.flaky}` });
    await userEvent.click(getSegment("Work"));
    const name = "Write the retry runbook, waiting on you";
    within(screen.getByRole("navigation", { name: "Work" }))
      .getByRole("link", { name })
      .focus();

    await userEvent.keyboard("{Enter}");

    await waitFor(() => {
      expect(readSelectedSegments()).toEqual(["Threads"]);
    });
    // The thread's Waiting on you row, not its row under its project.
    const row = screen
      .getByRole("navigation", { name: "Threads" })
      .querySelector(`[data-key="waiting:thread:${FIXTURE_THREAD_IDS.runbook}"]`);
    expect(document.activeElement).toBe(row);
  });

  it("names the list the segments control", async () => {
    await startSidebar();
    const nav = screen.getByRole("navigation", { name: "Threads" });

    expect(nav.id).not.toBe("");
    for (const name of ["Threads", "Work"] as const) {
      expect(getSegment(name).getAttribute("aria-controls")).toBe(nav.id);
    }
  });

  it("sends the Go menu the threads face's rows while the Hercule face shows, and not again on a switch", async () => {
    let threads: readonly Session[] = SINGLE_THREADS_FIXTURE.threads;
    const { fake, live } = await startSidebar({ readThreads: () => threads });
    await waitFor(() => {
      expect(live.readTopics()).toContain("session");
    });
    const sent = fake.goMenus.length;

    await userEvent.click(getSegment("Work"));
    expect(fake.goMenus).toHaveLength(sent);

    // A thread that does not wait, so the Hercule face does not show it.
    const [newest] = buildThreads(1, { createdAt: "2026-09-10T09:10:00.000Z" });
    threads = [newest!, ...threads];
    act(() => {
      live.pushInvalidation("session", [newest!.id]);
    });

    await waitFor(() => {
      expect(fake.goMenus.at(-1)?.map((item) => item.title)).toContain("Thread 1");
    });
    expect(fake.goMenus.at(-1)).toHaveLength(SINGLE_THREADS_FIXTURE.threads.length + 1);
  });
});

describe("the sidebar's assistants", () => {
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
  /** Ada's current session, waiting on the user's approval of `git push`, older than every thread. */
  const ADA_WAITING = buildFixtureAssistantSession(ADA, {
    id: "01a06d02-7400-7000-8000-000000000101",
    status: "busy",
    openRequests: [APPROVAL],
    lastActivityAt: "2026-09-10T08:00:00.000Z",
  });

  it("lists every assistant, by name, in the pinned section between the threads and the foot", async () => {
    await startSidebar({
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
        .map((link) => link.getAttribute("aria-label")),
    ).toEqual(["Ada, waiting on you", "Milo, idle"]);
    expect(section.nextElementSibling?.classList.contains("side-foot")).toBe(true);
    // The foot counts threads only, not the waiting assistant.
    expect(readCounts()).toBe("1 working · 1 waiting · 2 idle");
  });

  it("lists a waiting assistant in Waiting on you, linked to its screen", async () => {
    const { nav } = await startSidebar({
      records: {
        ...SINGLE_THREADS_FIXTURE,
        assistants: [{ assistant: ADA, session: ADA_WAITING }],
      },
    });

    const row = nav.querySelector(`[data-key='waiting:assistant:${ADA.id}']`)!;
    expect(row.getAttribute("href")).toBe(`/assistants/${ADA.id}`);
    expect(row.textContent).toBe("Ada" + "Run git push?");
    expect(within(nav).getByText("Waiting on you").parentElement?.textContent).toBe(
      "Waiting on you 2",
    );
  });

  it("shows the section also when there are no threads", async () => {
    await startSidebar({
      records: { ...NO_SIDEBAR_RECORDS, assistants: [{ assistant: MILO, session: null }] },
    });
    expect(screen.getByRole("navigation", { name: "Assistants" })).toBeTruthy();
  });

  it("draws no section when there are no assistants", async () => {
    await startSidebar();
    expect(screen.queryByRole("navigation", { name: "Assistants" })).toBeNull();
  });
});

describe(`the sidebar's "From runs"`, () => {
  /**
   * Returns `count` sessions of one run's steps, each waiting on the user's
   * approval of `git push`, titled "Deploy · step 1" to "Deploy · step
   * <count>", the last the most recently active.
   */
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

  it("lists the runs' waiting sessions under Waiting on you's threads, capped at 3, the rest on the more row", async () => {
    const runSessions = buildRunSessions(5);
    const { nav, fake } = await startSidebar({
      records: { ...SINGLE_THREADS_FIXTURE, agentSessions: runSessions },
    });

    expect(within(nav).getByRole("heading", { name: "Waiting on you 6" })).toBeTruthy();
    const label = within(nav).getByRole("heading", { name: "From runs" });
    expect(label.tagName).toBe("H4");
    expect(label.style.marginTop).toBe("7px");
    expect(
      [...nav.querySelectorAll("[data-key^='waiting'], [data-key='label:waiting-runs']")].map(
        (row) => row.getAttribute("aria-label") ?? row.textContent,
      ),
    ).toEqual([
      "Write the retry runbook, waiting on you",
      "From runs",
      "Deploy · step 5, waiting on you",
      "Deploy · step 4, waiting on you",
      "Deploy · step 3, waiting on you",
    ]);
    const row = within(nav).getByRole("link", {
      name: "Deploy · step 5, waiting on you",
      description: "Run git push?",
    });
    expect(row.getAttribute("href")).toBe(`/threads/${runSessions[0]!.id}`);
    // The Go menu lists the user's own threads, never a run's session.
    expect(fake.goMenus.at(-1)?.map((item) => item.title)).not.toContain("Deploy · step 5");

    await userEvent.click(within(nav).getByRole("button", { name: "2 more waiting on you" }));

    expect(nav.querySelectorAll("[data-key^='waiting-run:']")).toHaveLength(5);

    await userEvent.click(within(nav).getByRole("button", { name: "Show fewer waiting on you" }));

    expect(nav.querySelectorAll("[data-key^='waiting-run:']")).toHaveLength(3);
    expect(readFocusedKey()).toBe("more:waiting");
  });

  it("opens a run's waiting session in the Office's drawer while the Office is open", async () => {
    const [runSession] = buildRunSessions(1);
    const { nav } = await startSidebar({
      path: "/office",
      records: { ...SINGLE_THREADS_FIXTURE, agentSessions: [runSession!] },
    });

    expect(
      within(nav)
        .getByRole("link", { name: "Deploy · step 1, waiting on you" })
        .getAttribute("href"),
    ).toBe(`/office?session=${runSession!.id}`);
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

  it("shows a thread's details once the pointer rests on its row for 400ms, and switches at once to another row", async () => {
    const { bunPin, flaky } = await startHovering();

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
  });

  it("shows no card when the pointer leaves the row before 400ms", async () => {
    const { bunPin } = await startHovering();

    fireEvent.pointerOver(bunPin);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    fireEvent.pointerOut(bunPin, { relatedTarget: document.body });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(readCard()).toBe("");
  });

  it.each<[string, (rows: { nav: HTMLElement; bunPin: HTMLElement }) => void]>([
    [
      "the pointer leaves the list",
      ({ bunPin }) => fireEvent.pointerOut(bunPin, { relatedTarget: document.body }),
    ],
    [
      "the pointer moves to a project's header",
      ({ nav }) => fireEvent.pointerOver(within(nav).getByRole("heading", { name: "ops" })),
    ],
    ["the row is pressed", ({ bunPin }) => fireEvent.pointerDown(bunPin)],
    ["the list scrolls", ({ nav }) => fireEvent.scroll(nav)],
    ["the window is resized", () => fireEvent(window, new Event("resize"))],
  ])("hides the card at once when %s", async (_, hide) => {
    const rows = await startHovering();
    restOn(rows.bunPin);
    expect(readCard()).toContain("Bump the Bun pin");

    hide(rows);
    expect(readCard()).toBe("");
  });

  it("keeps a card that shows in the space between two rows, and cancels one that waits for the delay", async () => {
    const { nav, bunPin } = await startHovering();
    const gap = nav.querySelector(".virtual-list-items")!;

    restOn(bunPin);
    fireEvent.pointerOver(gap);
    expect(readCard()).toContain("Bump the Bun pin");

    fireEvent.pointerOut(bunPin, { relatedTarget: document.body });
    fireEvent.pointerOver(bunPin);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    fireEvent.pointerOver(gap);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(readCard()).toBe("");
  });

  it("does not show the card again after a press while the pointer stays on the pressed row", async () => {
    const { bunPin, flaky } = await startHovering();
    restOn(bunPin);

    fireEvent.pointerDown(bunPin);
    // The pointer moves from the row's title to its second line, and rests.
    restOn(bunPin.querySelector(".side-name")!);
    restOn(bunPin.querySelector(".side-detail")!);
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

  it("draws the two sessions of a worktree as one row, with a button for its two dots", async () => {
    const { nav } = await startSidebar({ records: SIDEBAR_FIXTURE });

    const dots = within(nav).getByRole("button", {
      name: "2 threads: 1 waiting on you, 1 working. Unfold",
    });
    expect(dots.getAttribute("aria-expanded")).toBe("false");
    expect(dots.querySelectorAll(".side-dot")).toHaveLength(2);
    // The two sessions are one row: neither has a row of its own.
    expect(
      within(nav).queryByRole("link", { name: "Fix flaky webhook tests, working" }),
    ).toBeNull();
  });

  it("unfolds a group into a line per session from its dots, shows its quiet sessions from the quiet line, and folds it from the same button", async () => {
    const { nav } = await startSidebar({ records: buildCrewRecords() });

    const dots = within(nav).getByRole("button", { name: /^10 threads: .*\. Unfold$/ });
    expect(dots.querySelectorAll(".side-dot")).toHaveLength(3);
    expect(dots.textContent).toBe("+7");
    expect(nav.querySelectorAll(".side-member")).toHaveLength(0);

    await userEvent.click(dots);
    expect(dots.getAttribute("aria-expanded")).toBe("true");
    expect(dots.getAttribute("aria-label")).toMatch(/\. Fold$/);
    // The lines show the lead, then the partners that wait or work, in the
    // group's order, and the six idle ones as one line.
    expect(
      [...nav.querySelectorAll(".side-member a")].map((line) => line.getAttribute("aria-label")),
    ).toEqual([
      "Migrate payouts, working",
      "review, Session of review, waiting on you",
      "tests, Session of tests, working",
      "docs, Session of docs, working",
    ]);

    // Pressing the quiet line draws the six idle sessions as lines too.
    await userEvent.click(within(nav).getByRole("button", { name: "6 quiet" }));
    expect(nav.querySelectorAll(".side-member a")).toHaveLength(10);
    expect(within(nav).queryByRole("button", { name: "6 quiet" })).toBeNull();

    await userEvent.click(dots);
    expect(dots.getAttribute("aria-expanded")).toBe("false");
    expect(nav.querySelectorAll(".side-member")).toHaveLength(0);
  });

  it("describes a line by its group, and opens its session", async () => {
    const records = buildCrewRecords();
    const review = records.threads.find((session) => session.role === "review")!;
    const { nav, router } = await startSidebar({ records });
    await userEvent.click(within(nav).getByRole("button", { name: /^10 threads: .*\. Unfold$/ }));

    const line = within(nav).getByRole("link", {
      name: "review, Session of review, waiting on you",
      description: "In Migrate payouts Approval",
    });
    expect(line.getAttribute("title")).toBe("Session of review");
    await userEvent.click(line);

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(`/threads/${review.id}`);
    });
    // The open session is marked on its own line. Its group's row, which
    // opens the same session, is marked too.
    expect(line.getAttribute("aria-current")).toBe("page");
  });

  it("unfolds a group with the right arrow, folds it with the left arrow, and leaves the arrows alone elsewhere", async () => {
    const { nav } = await startSidebar({ records: buildCrewRecords() });
    const row = findRowOf(nav, /^Migrate payouts, waiting on you$/);

    row.focus();
    // Left on a folded row does nothing, so it reaches whatever else uses it.
    expect(fireEvent.keyDown(row, { key: "ArrowLeft" })).toBe(true);
    expect(nav.querySelectorAll(".side-member")).toHaveLength(0);
    expect(fireEvent.keyDown(row, { key: "ArrowRight" })).toBe(false);
    await waitFor(() => {
      expect(nav.querySelectorAll(".side-member a")).toHaveLength(4);
    });
    // Right on an unfolded row does nothing either.
    expect(fireEvent.keyDown(row, { key: "ArrowRight" })).toBe(true);
    expect(fireEvent.keyDown(row, { key: "ArrowLeft" })).toBe(false);
    await waitFor(() => {
      expect(nav.querySelectorAll(".side-member")).toHaveLength(0);
    });
  });

  it("folds the group from the left arrow on a line, and moves focus to the group's row", async () => {
    const { nav } = await startSidebar({ records: buildCrewRecords() });
    await userEvent.click(within(nav).getByRole("button", { name: /^10 threads: .*\. Unfold$/ }));
    const line = within(nav).getByRole("link", { name: "tests, Session of tests, working" });

    line.focus();
    expect(fireEvent.keyDown(line, { key: "ArrowLeft" })).toBe(false);

    await waitFor(() => {
      expect(nav.querySelectorAll(".side-member")).toHaveLength(0);
    });
    const row = findRowOf(nav, /^Migrate payouts, waiting on you$/);
    await waitFor(() => {
      expect(document.activeElement).toBe(row);
    });
  });

  it("names the asker on the row's second line and in Waiting on you", async () => {
    const { nav } = await startSidebar({ records: buildCrewRecords() });

    const [waitingRow] = within(nav).getAllByRole("link", {
      name: /^Migrate payouts, waiting on you$/,
    });
    expect(waitingRow!.textContent).toBe("Migrate payouts" + "review asks · Run git push?");
    expect(findRowOf(nav, /^Migrate payouts, waiting on you$/).textContent).toContain(
      "review asks · Run git push?",
    );
    expect([...nav.querySelectorAll(".side-asker")].map((asker) => asker.textContent)).toEqual([
      "review",
      "review",
    ]);
  });

  it("lists the sessions of a group in its card, and says how to unfold it", async () => {
    const { nav } = await startSidebar({ records: buildCrewRecords() });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    fireEvent.pointerOver(findRowOf(nav, /^Migrate payouts, waiting on you$/));
    act(() => {
      vi.advanceTimersByTime(400);
    });

    const card = document.querySelector(".thread-hover")!;
    // The most urgent first, then the group's order; eight at most.
    expect(
      [...card.querySelectorAll(".thread-hover-member-name")].map((name) => name.textContent),
    ).toEqual(["review", "Migrate payouts", "tests", "docs", "a", "b", "c", "d"]);
    expect(card.querySelector(".thread-hover-more")?.textContent).toBe("and 2 more");
    expect(card.textContent).toContain("Click the dots or press → to unfold");
  });

  describe("on the Done shelf", () => {
    /**
     * Returns the records of a Done group in webshop's main workspace: the
     * lead "Thread 1", a second Done Thread, and the reviewer, an Agent's
     * session that has ended.
     */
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

    it("unfolds a Done group into its sessions, so an ended Agent session's transcript can be opened", async () => {
      const { records, reviewer } = buildDoneCrewRecords();
      const { nav, router } = await startSidebar({ records });
      await userEvent.click(within(nav).getByRole("button", { name: /^Done/ }));

      const dots = within(nav).getByRole("button", {
        name: "3 sessions: 2 done, 1 ended. Unfold",
      });
      // Nothing on the shelf is counted, so the button has no dot, only its chevron.
      expect(dots.querySelectorAll(".side-dot")).toHaveLength(0);
      expect(dots.querySelectorAll(".side-dots-chevron")).toHaveLength(1);
      expect(nav.querySelectorAll(".side-member")).toHaveLength(0);

      await userEvent.click(dots);
      expect(dots.getAttribute("aria-expanded")).toBe("true");
      expect(dots.getAttribute("aria-label")).toBe("3 sessions: 2 done, 1 ended. Fold");
      expect(
        [...nav.querySelectorAll(".side-member a")].map((line) => line.getAttribute("aria-label")),
      ).toEqual(["Thread 1, done", "Thread 2, done", expect.stringMatching(/^review, /)]);

      await userEvent.click(within(nav).getByRole("link", { name: /^review, / }));
      await waitFor(() => {
        expect(router.state.location.pathname).toBe(`/threads/${reviewer.id}`);
      });
    });

    it("shows the sessions of a Done group in its card, and says how to unfold it", async () => {
      const { records } = buildDoneCrewRecords();
      const { nav } = await startSidebar({ records });
      await userEvent.click(within(nav).getByRole("button", { name: /^Done/ }));
      const row = within(nav).getByRole("link", { name: "Thread 1, 2 threads, done" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      fireEvent.pointerOver(row);
      act(() => {
        vi.advanceTimersByTime(400);
      });

      const card = document.querySelector(".thread-hover")!;
      expect(card.querySelectorAll(".thread-hover-member")).toHaveLength(3);
      expect(card.textContent).toContain("Click the dots or press → to unfold");
    });

    it("unfolds a Done group with the right arrow and folds it with the left arrow, and keeps its Reopen button and second line", async () => {
      const { records } = buildDoneCrewRecords();
      const { nav } = await startSidebar({ records });
      await userEvent.click(within(nav).getByRole("button", { name: /^Done/ }));
      const row = within(nav).getByRole("link", { name: "Thread 1, 2 threads, done" });

      expect(row.textContent).toMatch(/^Thread 12 threads · done /);
      expect(fireEvent.keyDown(row, { key: "ArrowLeft" })).toBe(true);
      expect(fireEvent.keyDown(row, { key: "ArrowRight" })).toBe(false);
      await waitFor(() => {
        expect(nav.querySelectorAll(".side-member")).toHaveLength(3);
      });
      expect(within(nav).getByRole("button", { name: "Reopen" })).toBeTruthy();
      expect(row.textContent).toMatch(/^Thread 12 threads · done /);

      expect(fireEvent.keyDown(row, { key: "ArrowLeft" })).toBe(false);
      await waitFor(() => {
        expect(nav.querySelectorAll(".side-member")).toHaveLength(0);
      });
    });
  });
});

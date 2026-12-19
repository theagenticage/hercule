/**
 * Tests how the user arranges the sidebar's thread list, as the signed-in app
 * renders it against the stubbed controller: the Arrange threads menu, with
 * its Projects filter, the Working shelf's fold and the rail's tiles, which
 * save settings, the rail's zoom on one project, and the hold that keeps rows
 * where they are while the pointer is over the list.
 *
 * jsdom has no popover API. The test setup's stubs keep a popover's open
 * state, and a click on a menu's button opens the menu, so its items are
 * drawn; jsdom still draws it closed, so they are found by role with
 * `hidden: true`, and a test cannot prove the browser shows it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Session } from "@hercule/contract";
import { buildInboxCounts } from "@hercule/client-core/inbox/testing";
import {
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
  holdAnswer,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  type Call,
  type SidebarRecords,
  type Handler,
} from "../app/testing";
import { showSidebarFace } from "../app/sidebar-face";
import { setSidebarZoom } from "../app/sidebar-zoom";

beforeEach(() => {
  // The face and the zoom outlive a test, as they outlive a screen in the app.
  showSidebarFace("threads");
  setSidebarZoom(null);
  stubElementSize(272, 800);
});

const SETTINGS = "/api/v1/settings";

/** The fields of a session whose agent ended a turn after the user last saw it. */
const UNREAD: Partial<Session> = {
  seenThroughAt: "2026-09-10T09:00:00.000Z",
  lastTurnEndedAt: "2026-09-10T09:10:00.000Z",
};

/**
 * The fixture with the "Fix flaky webhook tests" thread in a workspace of its
 * own, so no thread is in a group of two and each is a row: "Bump the Bun pin"
 * and "Sketch the pricing page" are idle, "Rotate the backups key" cannot be
 * reached, "Fix flaky webhook tests" works, and "Write the retry runbook" waits.
 */
const RECORDS: SidebarRecords = (() => {
  const shared = SIDEBAR_FIXTURE.workspaces.find((each) =>
    each.sessionIds.includes(FIXTURE_THREAD_IDS.flaky),
  )!;
  const alone = {
    ...shared,
    id: "01a06d02-7200-7000-8000-0000000000f1",
    sessionIds: [FIXTURE_THREAD_IDS.flaky],
  };
  return {
    ...SIDEBAR_FIXTURE,
    threads: SIDEBAR_FIXTURE.threads.map((thread) =>
      thread.id === FIXTURE_THREAD_IDS.flaky ? { ...thread, workspaceId: alone.id } : thread,
    ),
    workspaces: [
      ...SIDEBAR_FIXTURE.workspaces.map((each) =>
        each === shared ? { ...each, sessionIds: [FIXTURE_THREAD_IDS.runbook] } : each,
      ),
      alone,
    ],
  };
})();
const THREADS: readonly Session[] = RECORDS.threads;

/**
 * Starts the app with the controller holding `threads`, which `readThreads`
 * can change, and saved settings that `savedUser` holds, and returns the
 * thread list, the calls, and what drives the live connection. A settings
 * save answers with the settings it was sent, added to `savedUser`.
 */
const startSidebar = async ({
  savedUser = {},
  threads = () => THREADS,
  handlers = {},
  path,
}: {
  readonly path?: string;
  readonly savedUser?: Record<string, unknown>;
  readonly threads?: () => readonly Session[];
  readonly handlers?: Readonly<Record<string, Handler>>;
} = {}) => {
  let saved = savedUser;
  const calls = stubApi({
    ...buildSidebarHandlers(RECORDS),
    [`GET ${SETTINGS}`]: () => ({ body: { controller: {}, user: saved } }),
    [`PATCH ${SETTINGS}`]: (call: Call) => {
      saved = { ...saved, ...(call.body as { user: Record<string, unknown> }).user };
      return { body: { controller: {}, user: saved } };
    },
    "GET /api/v1/sessions": () => ({ body: { items: threads() } }),
    ...handlers,
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const app = await renderApp(fake, path === undefined ? {} : { path });
  const nav = await screen.findByRole("navigation", { name: "Threads" });
  await waitFor(() => {
    expect(app.live.readTopics()).toContain("session");
  });
  return { calls, nav, fake, ...app };
};

/** Returns the settings the app saved, oldest save first. */
const readSaves = (calls: readonly Call[]): readonly unknown[] =>
  calls
    .filter((call) => call.method === "PATCH" && call.path === SETTINGS)
    .map((call) => (call.body as { user: unknown }).user);

/**
 * Opens the Arrange threads menu, unless it is open, and returns it. jsdom
 * gives a menu it draws closed no name, so it is found by its Group by
 * heading.
 */
const getMenu = (): HTMLElement => {
  const findHeading = () => screen.queryByRole("group", { name: "Group by", hidden: true });
  if (findHeading() === null) {
    fireEvent.click(screen.getByRole("button", { name: "Arrange threads" }));
  }
  return findHeading()!.closest<HTMLElement>("[role=menu]")!;
};

/** Returns the names of the items with `role` in the Arrange threads menu that are checked. */
const readCheckedOf = (role: "menuitemradio" | "menuitemcheckbox"): readonly (string | null)[] =>
  within(getMenu())
    .getAllByRole(role, { hidden: true })
    .filter((choice) => choice.getAttribute("aria-checked") === "true")
    .map((choice) => choice.textContent);

/** Returns the names of the choices of the Arrange threads menu that are checked. */
const readChecked = (): readonly (string | null)[] => readCheckedOf("menuitemradio");

/** Returns the keys of the thread rows `nav` draws, top to bottom, each once. */
const readRowKeys = (nav: HTMLElement): readonly string[] => [
  ...new Set(
    [...nav.querySelectorAll<HTMLElement>("[data-key^='group:']")].map(
      (row) => row.dataset.key ?? "",
    ),
  ),
];

/** Tells whether the row `above` is drawn higher than the row `below`. */
const isDrawnAbove = (nav: HTMLElement, above: string, below: string): boolean => {
  const keys = readRowKeys(nav);
  return keys.indexOf(above) >= 0 && keys.indexOf(above) < keys.indexOf(below);
};

/** Returns the key of the row of the thread `id`, which has no workspace and so is a row of its own. */
const rowOf = (id: string): string => `group:session:${id}`;

/** The key of the row of "Bump the Bun pin", which is in webshop's main workspace. */
const BUN_PIN_ROW = "group:workspace:01a06d02-7200-7000-8000-000000000001";

describe("the Arrange threads menu", () => {
  it("checks active choices, saves grouping/show changes, ignores no-op clicks, and updates headings", async () => {
    const { calls, nav } = await startSidebar();
    const choose = (name: string) =>
      userEvent.click(within(getMenu()).getByRole("menuitemradio", { name, hidden: true }));

    expect(readChecked()).toEqual(["By state", "Everything", "All projects"]);
    expect(
      within(nav)
        .getAllByRole("heading")
        .map((h) => h.textContent),
    ).toEqual(["Waiting on you 1", "Threads", "Working 1"]);

    // Clicking already-checked choice writes nothing.
    await choose("By state");
    expect(readSaves(calls)).toEqual([]);

    await choose("By project");
    expect(readSaves(calls)).toEqual([{ "ui.sidebar.grouping": "project" }]);
    expect(readChecked()).toEqual(["By project", "Everything", "All projects"]);
    expect(
      within(nav)
        .getAllByRole("heading")
        .map((h) => h.textContent),
    ).toEqual(["Waiting on you 1", "webshop 1 needs you", "ops", "No project"]);

    await choose("Hide working");
    expect(readSaves(calls)).toEqual([
      { "ui.sidebar.grouping": "project" },
      { "ui.sidebar.show": "hideWorking" },
    ]);
    expect(readChecked()).toEqual(["By project", "Hide working", "All projects"]);
    expect(within(nav).queryByRole("button", { name: /^Working/ })).toBeNull();
  });

  it("starts from saved choices and offers Show everything when Only what needs me hides all threads", async () => {
    const { calls, nav } = await startSidebar({
      savedUser: { "ui.sidebar.grouping": "project", "ui.sidebar.show": "needsMe" },
      threads: () => THREADS.filter((thread) => thread.id !== FIXTURE_THREAD_IDS.runbook),
      path: "/settings",
    });
    expect(readChecked()).toEqual(["By project", "Only what needs me", "All projects"]);
    expect(within(nav).queryByText("No threads yet")).toBeNull();
    expect(within(nav).getByText(/Nothing needs you/)).toBeTruthy();

    await userEvent.click(within(nav).getByRole("button", { name: "Show everything" }));

    expect(readSaves(calls)).toEqual([{ "ui.sidebar.show": "all" }]);
    expect(within(nav).queryByText(/Nothing needs you/)).toBeNull();
  });

  it("reverts on save failure, and keeps a newer choice when an earlier save fails out of order", async () => {
    const first = holdAnswer();
    let saves = 0;
    let serverUser: Record<string, unknown> = {};
    await startSidebar({
      handlers: {
        [`GET ${SETTINGS}`]: () => ({ body: { controller: {}, user: serverUser } }),
        [`PATCH ${SETTINGS}`]: (call: Call) => {
          saves += 1;
          if (saves === 1) return { status: 500, body: { _tag: "Internal", message: "disk full" } };
          if (saves === 2) return first.handler();
          serverUser = { ...serverUser, ...(call.body as { user: Record<string, unknown> }).user };
          return { body: { controller: {}, user: serverUser } };
        },
      },
    });
    const choose = (name: string) =>
      userEvent.click(within(getMenu()).getByRole("menuitemradio", { name, hidden: true }));

    // Single failure reverts to saved state.
    await choose("By project");
    await screen.findByText(/Couldn't save the sidebar choice/);
    await waitFor(() => {
      expect(readChecked()).toEqual(["By state", "Everything", "All projects"]);
    });

    // Out-of-order earlier failure keeps the newer successful choice.
    await choose("Hide working");
    await choose("Only what needs me");
    expect(readChecked()).toEqual(["By state", "Only what needs me", "All projects"]);
    first.answer({ status: 500, body: { _tag: "Internal", message: "disk full" } });
    await waitFor(() => {
      expect(saves).toBe(3);
    });
    await waitFor(() => {
      expect(readChecked()).toEqual(["By state", "Only what needs me", "All projects"]);
    });
  });
});

const [WEBSHOP_ID, OPS_ID] = RECORDS.projects.map((project) => project.id) as [string, string];

/** Returns the rail. */
const getRail = (): HTMLElement => screen.getByRole("navigation", { name: "Rail" });

/** Returns the names of the rail's tiles, top to bottom, Customize the rail last. */
const readTiles = (): readonly (string | null)[] =>
  [...getRail().querySelectorAll(":scope > button, :scope > a")].map((tile) =>
    tile.getAttribute("aria-label"),
  );

/** Returns what the strip over the list says, or `null` while the list shows every project. */
const readStrip = (): string | null =>
  screen.queryByText(/hidden$/)?.closest("div")?.textContent ?? null;

/** Picks the project named `name` under Projects in the Arrange threads menu. */
const pickProject = (name: string) =>
  userEvent.click(
    within(getMenu()).getByRole("menuitemcheckbox", { name: new RegExp(`^${name}`), hidden: true }),
  );

/** Tells whether the thread list draws a link whose name starts with `title`. */
const isListed = (nav: HTMLElement, title: string): boolean =>
  within(nav).queryByRole("link", { name: new RegExp(`^${title}`) }) !== null;

describe("the Projects filter", () => {
  it("narrows the thread rows to the projects picked, says so over the list, saves the filter and clears it", async () => {
    const { calls, nav } = await startSidebar();
    expect(readStrip()).toBeNull();

    await pickProject("ops");
    expect(readSaves(calls)).toEqual([{ "ui.sidebar.projects": [OPS_ID] }]);
    expect(readChecked()).toEqual(["By state", "Everything"]);
    expect(readCheckedOf("menuitemcheckbox")).toEqual(["ops1"]);
    expect(readStrip()).toBe("Only ops · 4 hidden Clear");
    expect(isListed(nav, "Rotate the backups key")).toBe(true);
    expect(isListed(nav, "Bump the Bun pin")).toBe(false);
    // Waiting on you is never narrowed.
    expect(isListed(nav, "Write the retry runbook")).toBe(true);

    await pickProject("No project");
    expect(readSaves(calls).at(-1)).toEqual({ "ui.sidebar.projects": [OPS_ID, null] });
    expect(readStrip()).toBe("Only ops, No project · 3 hidden Clear");
    expect(isListed(nav, "Sketch the pricing page")).toBe(true);

    await userEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(readSaves(calls).at(-1)).toEqual({ "ui.sidebar.projects": [] });
    expect(readStrip()).toBeNull();
    expect(readChecked()).toEqual(["By state", "Everything", "All projects"]);
    expect(isListed(nav, "Bump the Bun pin")).toBe(true);
  });

  it("zooms in on a project from the rail, over the filter, and back out to the filter", async () => {
    const { calls, nav } = await startSidebar({ savedUser: { "ui.sidebar.projects": [OPS_ID] } });
    const webshop = within(getRail()).getByRole("button", { name: "webshop, 1 waiting" });
    expect(readStrip()).toBe("Only ops · 4 hidden Clear");

    await userEvent.click(webshop);
    expect(webshop.getAttribute("aria-pressed")).toBe("true");
    expect(readStrip()).toBe("Only webshop · 2 hidden Back to filter");
    expect(isListed(nav, "Bump the Bun pin")).toBe(true);
    expect(isListed(nav, "Rotate the backups key")).toBe(false);

    // Pressing the tile again zooms out, and so does the strip.
    await userEvent.click(webshop);
    expect(webshop.getAttribute("aria-pressed")).toBe("false");
    expect(readStrip()).toBe("Only ops · 4 hidden Clear");
    await userEvent.click(webshop);
    await userEvent.click(screen.getByRole("button", { name: "Back to filter" }));
    expect(readStrip()).toBe("Only ops · 4 hidden Clear");

    // From the Work face, a project's tile always zooms in, on the Threads face.
    await userEvent.click(within(getRail()).getByRole("button", { name: "Work" }));
    await userEvent.click(webshop);
    expect(within(getRail()).getByRole("button", { name: "Threads" }).ariaPressed).toBe("false");
    expect(readStrip()).toBe("Only webshop · 2 hidden Back to filter");

    // Changing the filter ends the zoom, so the change shows. The zoom is never saved.
    await pickProject("No project");
    expect(webshop.getAttribute("aria-pressed")).toBe("false");
    expect(readStrip()).toBe("Only ops, No project · 3 hidden Clear");
    expect(readSaves(calls)).toEqual([{ "ui.sidebar.projects": [OPS_ID, null] }]);
  });

  it("counts a deleted project in the saved filter as not there", async () => {
    const { nav } = await startSidebar({
      savedUser: { "ui.sidebar.projects": ["01a06d02-7200-7000-8000-00000000dead"] },
    });
    expect(readStrip()).toBeNull();
    expect(readChecked()).toEqual(["By state", "Everything", "All projects"]);
    expect(readCheckedOf("menuitemcheckbox")).toEqual([]);
    expect(isListed(nav, "Bump the Bun pin")).toBe(true);
  });

  it("zooms out to every project from Threads, and says Show all without a filter", async () => {
    const { nav } = await startSidebar();
    await userEvent.click(within(getRail()).getByRole("button", { name: "ops" }));
    expect(readStrip()).toBe("Only ops · 4 hidden Show all");

    await userEvent.click(within(getRail()).getByRole("button", { name: "Threads" }));
    expect(readStrip()).toBeNull();
    expect(isListed(nav, "Bump the Bun pin")).toBe(true);
  });
});

describe("the rail's zoom and a new thread", () => {
  it("starts the New thread picker on the project the rail zooms in on, without picking it", async () => {
    await startSidebar();
    await userEvent.click(screen.getByRole("button", { name: "New thread ⌘N" }));
    await screen.findByRole("dialog", { name: "New thread in" });
    expect(document.activeElement?.textContent).toMatch(/^webshop/);
    await userEvent.keyboard("{Escape}");

    await userEvent.click(within(getRail()).getByRole("button", { name: "ops" }));
    await userEvent.click(screen.getByRole("button", { name: "New thread ⌘N" }));
    const picker = await screen.findByRole("dialog", { name: "New thread in" });
    expect(document.activeElement?.textContent).toMatch(/^ops/);
    expect(picker.hasAttribute("open")).toBe(true);

    // ⌥⌘1 is the rail's, not the picker's ⌘1.
    await userEvent.keyboard("{Alt>}{Meta>}1{/Meta}{/Alt}");
    expect(picker.hasAttribute("open")).toBe(true);
  });
});

describe("the rail's tiles", () => {
  /**
   * Toggles the tile named `name` in the Customize the rail menu, which sits
   * in the rail, opening the menu first unless it is open. jsdom gives a menu
   * it draws closed no name.
   */
  const pin = (name: string) => {
    const findItem = () =>
      within(getRail()).queryByRole("menuitemcheckbox", { name, hidden: true });
    if (findItem() === null) {
      fireEvent.click(within(getRail()).getByRole("button", { name: "Customize the rail" }));
    }
    return userEvent.click(findItem()!);
  };

  it("pins and unpins tiles, moves a dragged tile, and moves the Inbox's count to Work without the Inbox's tile", async () => {
    const { calls } = await startSidebar({
      handlers: {
        "GET /api/v1/external-entities/inbox/count": {
          body: buildInboxCounts({ waiting: 2 }),
        },
      },
    });
    expect(await within(getRail()).findByRole("link", { name: "Inbox, 2 waiting" })).toBeTruthy();
    expect(readTiles()).toEqual([
      "Work",
      "Threads",
      "webshop, 1 waiting",
      "ops",
      "Inbox, 2 waiting",
      "Customize the rail",
    ]);

    await pin("Inbox");
    expect(readSaves(calls)).toEqual([
      {
        "ui.sidebar.rail": [`project:${WEBSHOP_ID}`, `project:${OPS_ID}`],
      },
    ]);
    expect(readTiles()).toEqual([
      "Work, 2 waiting",
      "Threads",
      "webshop, 1 waiting",
      "ops",
      "Customize the rail",
    ]);

    await pin("No project");
    expect(readTiles().at(-2)).toBe("No project");

    const dragged = within(getRail()).getByRole("button", { name: "No project" });
    const target = within(getRail()).getByRole("button", { name: "webshop, 1 waiting" });
    fireEvent.dragStart(dragged);
    fireEvent.dragOver(target);
    fireEvent.drop(target);
    await waitFor(() => {
      expect(readSaves(calls).at(-1)).toEqual({
        "ui.sidebar.rail": ["project:none", `project:${WEBSHOP_ID}`, `project:${OPS_ID}`],
      });
    });
    expect(readTiles()).toEqual([
      "Work, 2 waiting",
      "Threads",
      "No project",
      "webshop, 1 waiting",
      "ops",
      "Customize the rail",
    ]);
  });

  it("leaves the arrow keys inside the Customize menu to the menu", async () => {
    await startSidebar();
    fireEvent.click(within(getRail()).getByRole("button", { name: "Customize the rail" }));
    const items = within(getRail()).getAllByRole("menuitemcheckbox", { hidden: true });
    act(() => items[0]!.focus());
    await userEvent.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(items[1]);
  });

  it("draws the saved tiles, and opens a page from its tile", async () => {
    const { router } = await startSidebar({
      savedUser: { "ui.sidebar.rail": ["page:wiki"] },
    });
    expect(readTiles()).toEqual(["Work", "Threads", "Wiki", "Customize the rail"]);

    await userEvent.click(within(getRail()).getByRole("link", { name: "Wiki" }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe("/wiki");
    });
    expect(within(getRail()).getByRole("link", { name: "Wiki" }).ariaCurrent).toBe("page");
  });
});

describe("the Working shelf's fold", () => {
  it("starts from saved state and saves toggles immediately", async () => {
    const { calls, nav } = await startSidebar({ savedUser: { "ui.sidebar.workingOpen": true } });
    const shelf = within(nav).getByRole("button", { name: "Working 1" });
    expect(shelf.getAttribute("aria-expanded")).toBe("true");
    within(nav).getByRole("link", { name: "Fix flaky webhook tests, working" });

    await userEvent.click(shelf);
    expect(readSaves(calls)).toEqual([{ "ui.sidebar.workingOpen": false }]);
    expect(shelf.getAttribute("aria-expanded")).toBe("false");

    await userEvent.click(shelf);
    expect(readSaves(calls)).toEqual([
      { "ui.sidebar.workingOpen": false },
      { "ui.sidebar.workingOpen": true },
    ]);
    expect(shelf.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("the list while the pointer or focus is over it", () => {
  const PRICING = FIXTURE_THREAD_IDS.pricingPage;

  const startHeld = async () => {
    let threads: readonly Session[] = THREADS;
    const started = await startSidebar({ threads: () => threads });
    const push = (change: (session: Session) => Session, id: string) => {
      threads = threads.map((session) => (session.id === id ? change(session) : session));
      act(() => {
        started.live.pushInvalidation("session", [id]);
      });
    };
    return { ...started, push };
  };

  let focusIsVisible = true;
  beforeEach(() => {
    focusIsVisible = true;
    // oxlint-disable-next-line typescript/unbound-method -- called with `this` below
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector) {
      return selector === ":focus-visible"
        ? focusIsVisible && this === document.activeElement
        : matches.call(this, selector);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const markPricingUnread = (session: Session): Session => ({ ...session, ...UNREAD });

  it("defers row reorder and Go menu update while hovered or pressed, then applies on release", async () => {
    const { nav, push, fake } = await startHeld();
    const readGoMenuTitles = () => fake.goMenus.at(-1)?.map((item) => item.title);
    const before = readRowKeys(nav);
    const goBefore = readGoMenuTitles();
    expect(isDrawnAbove(nav, BUN_PIN_ROW, rowOf(PRICING))).toBe(true);

    // Hold during hover + mouse press even after unhover until pointerup.
    await userEvent.hover(nav);
    await userEvent.pointer({ keys: "[MouseLeft>]", target: nav });
    await userEvent.unhover(nav);
    push(markPricingUnread, PRICING);

    await within(nav).findByRole("link", { name: "Sketch the pricing page, idle, unread" });
    expect(readRowKeys(nav)).toEqual(before);
    expect(readGoMenuTitles()).toEqual(goBefore);

    act(() => {
      window.dispatchEvent(new Event("pointerup"));
    });
    await waitFor(() => {
      expect(isDrawnAbove(nav, rowOf(PRICING), BUN_PIN_ROW)).toBe(true);
    });
    expect(readGoMenuTitles()?.[1]).toBe("Sketch the pricing page");
  });

  it("holds while keyboard focus is inside, skips hold on click focus, and holds on first keydown", async () => {
    const { nav, push } = await startHeld();
    const before = readRowKeys(nav);

    // Keyboard focus holds until blur.
    within(nav).getByRole("link", { name: "Bump the Bun pin, idle" }).focus();
    push(markPricingUnread, PRICING);
    await within(nav).findByRole("link", { name: "Sketch the pricing page, idle, unread" });
    expect(readRowKeys(nav)).toEqual(before);

    act(() => {
      (document.activeElement as HTMLElement).blur();
    });
    await waitFor(() => {
      expect(isDrawnAbove(nav, rowOf(PRICING), BUN_PIN_ROW)).toBe(true);
    });

    // Click focus (not focus-visible) starts holding only once a key is pressed.
    const afterBlur = readRowKeys(nav);
    focusIsVisible = false;
    const link = within(nav).getByRole("link", { name: "Bump the Bun pin, idle" });
    link.focus();
    focusIsVisible = true;
    fireEvent.keyDown(link, { key: "ArrowDown" });
    push((s) => ({ ...s, ...UNREAD }), FIXTURE_THREAD_IDS.backupsKey);
    await within(nav).findByRole("link", { name: /^Rotate the backups key.*, unread$/ });
    expect(readRowKeys(nav)).toEqual(afterBlur);
  });

  it("applies arrivals, removals, Done/Undo, and external navigation immediately even while hovered", async () => {
    let threads: readonly Session[] = THREADS;
    const { nav, live, router } = await startSidebar({
      threads: () => threads,
      handlers: {
        "POST /api/v1/sessions/mark-done": (call: Call) => {
          const ids = (call.body as { sessionIds: readonly string[] }).sessionIds;
          threads = threads.map((session) =>
            ids.includes(session.id)
              ? { ...session, done: { at: "2026-09-10T09:30:00.000Z", by: "user" as const } }
              : session,
          );
          return { body: threads.filter((session) => ids.includes(session.id)) };
        },
        "POST /api/v1/sessions/reopen": (call: Call) => {
          const ids = (call.body as { sessionIds: readonly string[] }).sessionIds;
          threads = threads.map((session) => {
            if (!ids.includes(session.id)) return session;
            const { done, ...open } = session;
            void done;
            return open;
          });
          return { body: threads.filter((session) => ids.includes(session.id)) };
        },
      },
    });
    const gone = rowOf(FIXTURE_THREAD_IDS.backupsKey);
    const arrived: Session = {
      ...THREADS[4]!,
      id: "01a06d02-7400-7000-8000-000000009999",
      title: "Pin the lockfile",
      ...UNREAD,
    };

    await userEvent.hover(nav);

    // Arrival & removal apply immediately.
    threads = [arrived, ...THREADS.filter((session) => rowOf(session.id) !== gone)];
    act(() => {
      live.pushInvalidation("session", [arrived.id]);
    });
    await within(nav).findByRole("link", { name: /^Pin the lockfile/ });
    expect(readRowKeys(nav)).not.toContain(gone);

    // Done & Undo apply immediately while hovered.
    const bunPin = within(nav).getByRole("link", { name: "Bump the Bun pin, idle" });
    await userEvent.click(
      within(bunPin.closest<HTMLElement>(".side-item")!).getByRole("button", { name: "Mark done" }),
    );
    await waitFor(() => {
      expect(readRowKeys(nav)).not.toContain(BUN_PIN_ROW);
    });
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    await waitFor(() => {
      expect(readRowKeys(nav)).toContain(BUN_PIN_ROW);
    });

    // External navigation into folded Working shelf reveals row immediately.
    await act(async () => {
      await router.navigate({
        to: "/threads/$sessionId",
        params: { sessionId: FIXTURE_THREAD_IDS.flaky },
      });
    });
    const link = await within(nav).findByRole("link", { name: /^Fix flaky webhook tests/ });
    expect(link.getAttribute("aria-current")).toBe("page");
  });
});

/**
 * Tests how the user arranges the sidebar's thread list, as the signed-in app
 * renders it against the stubbed controller: the Arrange threads menu and the
 * Working shelf's fold, which save settings, and the hold that keeps rows
 * where they are while the pointer is over the list.
 *
 * jsdom has no popover API, so the menu is drawn open: its items are found by
 * role with `hidden: true`, and a test cannot prove the browser opens it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Session } from "@hercule/contract";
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

beforeEach(() => {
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
 * Returns the Arrange threads menu, drawn closed by jsdom, which gives a
 * closed menu no name, so it is found by its Group by heading.
 */
const getMenu = (): HTMLElement =>
  screen
    .getByRole("group", { name: "Group by", hidden: true })
    .closest<HTMLElement>("[role=menu]")!;

/** Returns the names of the choices of the Arrange threads menu that are checked. */
const readChecked = (): readonly (string | null)[] =>
  within(getMenu())
    .getAllByRole("menuitemradio", { hidden: true })
    .filter((choice) => choice.getAttribute("aria-checked") === "true")
    .map((choice) => choice.textContent);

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

    expect(readChecked()).toEqual(["By state", "Everything"]);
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
    expect(readChecked()).toEqual(["By project", "Everything"]);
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
    expect(readChecked()).toEqual(["By project", "Hide working"]);
    expect(within(nav).queryByRole("button", { name: /^Working/ })).toBeNull();
  });

  it("starts from saved choices and offers Show everything when Only what needs me hides all threads", async () => {
    const { calls, nav } = await startSidebar({
      savedUser: { "ui.sidebar.grouping": "project", "ui.sidebar.show": "needsMe" },
      threads: () => THREADS.filter((thread) => thread.id !== FIXTURE_THREAD_IDS.runbook),
      path: "/settings",
    });
    expect(readChecked()).toEqual(["By project", "Only what needs me"]);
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
      expect(readChecked()).toEqual(["By state", "Everything"]);
    });

    // Out-of-order earlier failure keeps the newer successful choice.
    await choose("Hide working");
    await choose("Only what needs me");
    expect(readChecked()).toEqual(["By state", "Only what needs me"]);
    first.answer({ status: 500, body: { _tag: "Internal", message: "disk full" } });
    await waitFor(() => {
      expect(saves).toBe(3);
    });
    await waitFor(() => {
      expect(readChecked()).toEqual(["By state", "Only what needs me"]);
    });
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

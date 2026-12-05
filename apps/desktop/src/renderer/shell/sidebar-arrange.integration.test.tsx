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
  it("checks the choices in force, and takes a choice by saving it and drawing the list that way", async () => {
    const { calls, nav } = await startSidebar();
    expect(readChecked()).toEqual(["By state", "Everything"]);
    expect(
      within(nav)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["Waiting on you 1", "Threads", "Working 1"]);

    await userEvent.click(
      within(getMenu()).getByRole("menuitemradio", { name: "By project", hidden: true }),
    );

    expect(readSaves(calls)).toEqual([{ "ui.sidebar.grouping": "project" }]);
    expect(readChecked()).toEqual(["By project", "Everything"]);
    expect(
      within(nav)
        .getAllByRole("heading")
        .map((heading) => heading.textContent),
    ).toEqual(["Waiting on you 1", "webshop 1 needs you", "ops", "No project"]);
  });

  it("saves the Show choice, and writes nothing for the choice already checked", async () => {
    const { calls, nav } = await startSidebar();
    const choose = (name: string) =>
      userEvent.click(within(getMenu()).getByRole("menuitemradio", { name, hidden: true }));

    await choose("By state");
    await choose("Hide working");

    expect(readSaves(calls)).toEqual([{ "ui.sidebar.show": "hideWorking" }]);
    expect(readChecked()).toEqual(["By state", "Hide working"]);
    expect(within(nav).queryByRole("button", { name: /^Working/ })).toBeNull();
  });

  it("says nothing needs the user when Only what needs me hides every thread, and offers to show everything", async () => {
    const { calls, nav } = await startSidebar({
      savedUser: { "ui.sidebar.show": "needsMe" },
      threads: () => THREADS.filter((thread) => thread.id !== FIXTURE_THREAD_IDS.runbook),
      // Away from the draft, which would hold a row of its own.
      path: "/settings",
    });
    expect(within(nav).queryByText("No threads yet")).toBeNull();
    expect(within(nav).getByText(/Nothing needs you/)).toBeTruthy();

    await userEvent.click(within(nav).getByRole("button", { name: "Show everything" }));

    expect(readSaves(calls)).toEqual([{ "ui.sidebar.show": "all" }]);
    expect(within(nav).queryByText(/Nothing needs you/)).toBeNull();
  });

  it("marks its button only while a choice other than the default is in force", async () => {
    const { nav } = await startSidebar();
    const button = screen.getByRole("button", { name: "Arrange threads" });
    expect(button.classList.contains("is-on")).toBe(false);

    await userEvent.click(
      within(getMenu()).getByRole("menuitemradio", { name: "Only what needs me", hidden: true }),
    );
    expect(button.classList.contains("is-on")).toBe(true);
    expect(within(nav).queryByRole("heading", { name: /^Waiting on you/ })).not.toBeNull();

    await userEvent.click(
      within(getMenu()).getByRole("menuitemradio", { name: "Everything", hidden: true }),
    );
    expect(button.classList.contains("is-on")).toBe(false);
  });

  it("starts from the choices the user saved", async () => {
    await startSidebar({
      savedUser: { "ui.sidebar.grouping": "project", "ui.sidebar.show": "hideWorking" },
    });

    expect(readChecked()).toEqual(["By project", "Hide working"]);
    expect(
      screen.getByRole("button", { name: "Arrange threads" }).classList.contains("is-on"),
    ).toBe(true);
  });

  it("tells the user when a choice could not be saved, and goes back to the saved one", async () => {
    await startSidebar({
      handlers: {
        [`PATCH ${SETTINGS}`]: { status: 500, body: { _tag: "Internal", message: "disk full" } },
      },
    });

    await userEvent.click(
      within(getMenu()).getByRole("menuitemradio", { name: "By project", hidden: true }),
    );

    await screen.findByText(/Couldn't save the sidebar choice/);
    await waitFor(() => {
      expect(readChecked()).toEqual(["By state", "Everything"]);
    });
  });

  it("keeps the later choice of a setting when an earlier save of it fails after the later one was made", async () => {
    const first = holdAnswer();
    let saves = 0;
    let serverUser: Record<string, unknown> = {};
    await startSidebar({
      handlers: {
        [`GET ${SETTINGS}`]: () => ({ body: { controller: {}, user: serverUser } }),
        [`PATCH ${SETTINGS}`]: (call: Call) => {
          saves += 1;
          if (saves === 1) return first.handler();
          serverUser = { ...serverUser, ...(call.body as { user: Record<string, unknown> }).user };
          return { body: { controller: {}, user: serverUser } };
        },
      },
    });
    const choose = (name: string) =>
      userEvent.click(within(getMenu()).getByRole("menuitemradio", { name, hidden: true }));

    await choose("Hide working");
    await choose("Only what needs me");
    expect(readChecked()).toEqual(["By state", "Only what needs me"]);

    first.answer({ status: 500, body: { _tag: "Internal", message: "disk full" } });

    await screen.findByText(/Couldn't save the sidebar choice/);
    await waitFor(() => {
      expect(saves).toBe(2);
    });
    // Settings have no live topic, so the choice shows because the settings are read again.
    await waitFor(() => {
      expect(readChecked()).toEqual(["By state", "Only what needs me"]);
    });
  });
});

describe("the Working shelf's fold", () => {
  it("is saved when the heading is pressed, and the shelf follows at once", async () => {
    const { calls, nav } = await startSidebar();
    const shelf = within(nav).getByRole("button", { name: "Working 1" });
    expect(shelf.getAttribute("aria-expanded")).toBe("false");

    await userEvent.click(shelf);

    expect(readSaves(calls)).toEqual([{ "ui.sidebar.workingOpen": true }]);
    expect(shelf.getAttribute("aria-expanded")).toBe("true");
    within(nav).getByRole("link", { name: "Fix flaky webhook tests, working" });

    await userEvent.click(shelf);

    expect(readSaves(calls)).toEqual([
      { "ui.sidebar.workingOpen": true },
      { "ui.sidebar.workingOpen": false },
    ]);
    expect(shelf.getAttribute("aria-expanded")).toBe("false");
  });

  it("starts as the user left it", async () => {
    const { nav } = await startSidebar({ savedUser: { "ui.sidebar.workingOpen": true } });

    expect(
      within(nav).getByRole("button", { name: "Working 1" }).getAttribute("aria-expanded"),
    ).toBe("true");
    within(nav).getByRole("link", { name: "Fix flaky webhook tests, working" });
  });
});

describe("the list while the pointer is over it", () => {
  const PRICING = FIXTURE_THREAD_IDS.pricingPage;

  /**
   * Starts with a controller whose threads `controller.change` replaces, and
   * returns it with a function that pushes the change to the app.
   */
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

  // Whether the browser would match `:focus-visible` on the focused element:
  // true for the focus a key press moves, false for the focus a click moves.
  // jsdom never matches that selector, so the answer is stubbed.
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

  /** Marks the pricing thread unread, which moves its row above the others. */
  const markPricingUnread = (session: Session): Session => ({ ...session, ...UNREAD });

  it("draws a change that would move a row only once the pointer has left, but shows the row's new mark at once", async () => {
    const { nav, push } = await startHeld();
    const before = readRowKeys(nav);
    expect(before).toContain(rowOf(PRICING));
    expect(isDrawnAbove(nav, BUN_PIN_ROW, rowOf(PRICING))).toBe(true);

    await userEvent.hover(nav);
    push(markPricingUnread, PRICING);

    await within(nav).findByRole("link", { name: "Sketch the pricing page, idle, unread" });
    expect(readRowKeys(nav)).toEqual(before);

    await userEvent.unhover(nav);

    await waitFor(() => {
      expect(readRowKeys(nav)).not.toEqual(before);
    });
    expect(isDrawnAbove(nav, rowOf(PRICING), BUN_PIN_ROW)).toBe(true);
  });

  it("draws the change at once when the pointer was never over the list", async () => {
    const { nav, push } = await startHeld();

    push(markPricingUnread, PRICING);

    await waitFor(() => {
      expect(isDrawnAbove(nav, rowOf(PRICING), BUN_PIN_ROW)).toBe(true);
    });
  });

  it("keeps the list while a press that began in it is still down, and draws the change when it ends", async () => {
    const { nav, push } = await startHeld();
    const before = readRowKeys(nav);

    await userEvent.pointer({ keys: "[MouseLeft>]", target: nav });
    await userEvent.unhover(nav);
    push(markPricingUnread, PRICING);
    await within(nav).findByRole("link", { name: "Sketch the pricing page, idle, unread" });
    expect(readRowKeys(nav)).toEqual(before);

    // The press ends away from the list, where the browser sends `pointerup` to the window.
    act(() => {
      window.dispatchEvent(new Event("pointerup"));
    });

    await waitFor(() => {
      expect(isDrawnAbove(nav, rowOf(PRICING), BUN_PIN_ROW)).toBe(true);
    });
  });

  it("keeps the list while the keyboard focus is inside it, and draws the change when the focus leaves", async () => {
    const { nav, push } = await startHeld();
    const before = readRowKeys(nav);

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
  });

  it("draws the change at once while the focus is one a click left on a row", async () => {
    const { nav, push } = await startHeld();
    focusIsVisible = false;

    within(nav).getByRole("link", { name: "Bump the Bun pin, idle" }).focus();
    push(markPricingUnread, PRICING);

    await waitFor(() => {
      expect(isDrawnAbove(nav, rowOf(PRICING), BUN_PIN_ROW)).toBe(true);
    });
  });

  it("holds the list from the first key press after a click left the focus on a row", async () => {
    const { nav, push } = await startHeld();
    const before = readRowKeys(nav);
    focusIsVisible = false;
    const link = within(nav).getByRole("link", { name: "Bump the Bun pin, idle" });
    link.focus();

    focusIsVisible = true;
    fireEvent.keyDown(link, { key: "ArrowDown" });
    push(markPricingUnread, PRICING);

    await within(nav).findByRole("link", { name: "Sketch the pricing page, idle, unread" });
    expect(readRowKeys(nav)).toEqual(before);
  });

  it("shows a row that arrives, and takes a row whose thread is gone away, at once, while the pointer is over the list", async () => {
    let threads: readonly Session[] = THREADS;
    const { nav, live } = await startSidebar({ threads: () => threads });
    const gone = rowOf(FIXTURE_THREAD_IDS.backupsKey);
    expect(readRowKeys(nav)).toContain(gone);
    const arrived: Session = {
      ...THREADS[4]!,
      id: "01a06d02-7400-7000-8000-000000009999",
      title: "Pin the lockfile",
      ...UNREAD,
    };

    await userEvent.hover(nav);
    threads = [arrived, ...THREADS.filter((session) => rowOf(session.id) !== gone)];
    act(() => {
      live.pushInvalidation("session", [arrived.id]);
    });

    await within(nav).findByRole("link", { name: /^Pin the lockfile/ });
    expect(readRowKeys(nav)).not.toContain(gone);
  });

  it("takes a thread marked Done away at once, and brings it back at once on Undo, while the pointer is over the list", async () => {
    let threads: readonly Session[] = THREADS;
    const { nav } = await startSidebar({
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
    await userEvent.hover(nav);

    const bunPin = within(nav).getByRole("link", { name: "Bump the Bun pin, idle" });
    await userEvent.click(
      within(bunPin.closest<HTMLElement>(".side-item")!).getByRole("button", {
        name: "Mark done",
      }),
    );

    await waitFor(() => {
      expect(readRowKeys(nav)).not.toContain(BUN_PIN_ROW);
    });

    // A click would move the pointer off the list and end the hold, so Undo is pressed without one.
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));

    await waitFor(() => {
      expect(readRowKeys(nav)).toContain(BUN_PIN_ROW);
    });
  });

  it("shows a thread that is opened from outside the list while the pointer is over it, even from the folded Working shelf", async () => {
    const { nav, router } = await startSidebar();
    expect(within(nav).queryByRole("link", { name: /^Fix flaky webhook tests/ })).toBeNull();
    await userEvent.hover(nav);

    await act(async () => {
      await router.navigate({
        to: "/threads/$sessionId",
        params: { sessionId: FIXTURE_THREAD_IDS.flaky },
      });
    });

    const link = await within(nav).findByRole("link", { name: /^Fix flaky webhook tests/ });
    expect(link.getAttribute("aria-current")).toBe("page");
  });

  it("sends the Go menu the list that is drawn, not the newest one", async () => {
    const { nav, push, fake } = await startHeld();
    const readGoMenuTitles = () => fake.goMenus.at(-1)?.map((item) => item.title);
    const before = readGoMenuTitles();

    await userEvent.hover(nav);
    push(markPricingUnread, PRICING);
    await within(nav).findByRole("link", { name: "Sketch the pricing page, idle, unread" });
    expect(readGoMenuTitles()).toEqual(before);

    await userEvent.unhover(nav);

    await waitFor(() => {
      expect(readGoMenuTitles()).not.toEqual(before);
    });
    expect(readGoMenuTitles()?.[1]).toBe("Sketch the pricing page");
  });
});

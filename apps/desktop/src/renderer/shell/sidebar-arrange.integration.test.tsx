/**
 * Tests how the user arranges the sidebar's thread list, as the signed-in app
 * renders it against the stubbed controller: the Arrange threads menu and the
 * Working shelf's fold, which save settings, and the hold that keeps rows
 * where they are while the pointer is over the list.
 *
 * jsdom has no popover API, so the menu is drawn open: its items are found by
 * role with `hidden: true`, and a test cannot prove the browser opens it.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Session } from "@hercule/contract";
import {
  buildSidebarHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_THREAD_IDS,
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
}: {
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
  const app = await renderApp(fake, {});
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

  it("marks its button only while a choice other than the default is in force", async () => {
    const { nav } = await startSidebar();
    const button = screen.getByRole("button", { name: "Arrange threads" });
    expect(button.classList.contains("is-on")).toBe(false);

    await userEvent.click(
      within(getMenu()).getByRole("menuitemradio", { name: "Only what needs me", hidden: true }),
    );
    expect(button.classList.contains("is-on")).toBe(true);
    expect(within(nav).queryByRole("heading", { name: "Threads" })).not.toBeNull();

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

  it("leaves out a row whose thread is gone, and a thread that is new waits for the pointer to leave", async () => {
    let threads: readonly Session[] = THREADS;
    const { nav, live } = await startSidebar({ threads: () => threads });
    const gone = rowOf(FIXTURE_THREAD_IDS.backupsKey);
    const rest = readRowKeys(nav).filter((key) => key !== gone);
    expect(rest).toHaveLength(readRowKeys(nav).length - 1);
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

    await waitFor(() => {
      expect(readRowKeys(nav)).toEqual(rest);
    });
    expect(within(nav).queryByRole("link", { name: /^Pin the lockfile/ })).toBeNull();

    await userEvent.unhover(nav);

    await waitFor(() => {
      expect(readRowKeys(nav)).toContain(rowOf(arrived.id));
    });
  });

  it("draws the newest list at once when the user marks a thread Done", async () => {
    let threads: readonly Session[] = THREADS;
    const { nav, live, calls } = await startSidebar({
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
      },
    });
    const before = readRowKeys(nav);

    await userEvent.hover(nav);
    threads = threads.map((session) =>
      session.id === PRICING ? markPricingUnread(session) : session,
    );
    act(() => {
      live.pushInvalidation("session", [PRICING]);
    });
    await within(nav).findByRole("link", { name: "Sketch the pricing page, idle, unread" });
    expect(readRowKeys(nav)).toEqual(before);

    const bunPin = within(nav).getByRole("link", { name: "Bump the Bun pin, idle" });
    await userEvent.click(
      within(bunPin.closest<HTMLElement>(".side-item")!).getByRole("button", {
        name: "Mark done",
      }),
    );

    await waitFor(() => {
      expect(readRowKeys(nav)).not.toContain(BUN_PIN_ROW);
    });
    expect(isDrawnAbove(nav, rowOf(PRICING), rowOf(FIXTURE_THREAD_IDS.backupsKey))).toBe(true);
    expect(calls.some((call) => call.path === "/api/v1/sessions/mark-done")).toBe(true);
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

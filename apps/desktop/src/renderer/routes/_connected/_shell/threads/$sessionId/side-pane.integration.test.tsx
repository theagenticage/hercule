/**
 * Tests the thread's side pane as the app mounts it beside the open page:
 * closed until opened, kept per work across the thread's pages and mounted
 * across its sibling threads, "Open a surface" while it holds no tab, its
 * maximize, its Subagents surface with each subagent's row and Stop,
 * its drag and keyboard resize, and durations that stand still while the
 * window is hidden.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  ARTIFACTS_TAB,
  SUBAGENTS_TAB,
  openSidePaneTab,
  resolveWorkKey,
  toggleSidePaneTab,
} from "@hercule/client-core";
import type { Subagent } from "@hercule/contract";
import {
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_ACCOUNT,
  FIXTURE_SUBAGENT,
  renderApp,
  setVisibility,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  stubIntersectionObserver,
  THREAD_FIXTURES,
} from "../../../../../app/testing";
import {
  forgetSidePaneLayouts,
  useSidePaneLayout,
} from "../../../../../screens/side-pane/use-side-pane";

/** A subagent the fixture subagent started, still running. */
const NESTED_SUBAGENT: Subagent = {
  id: "agent-2",
  sessionId: FIXTURE_SUBAGENT.sessionId,
  parentSubagentId: FIXTURE_SUBAGENT.id,
  description: "Read the retry helper",
  agentType: "Explore",
  status: "running",
  toolCalls: 0,
  startedAt: "2026-09-10T09:04:00.000Z",
};

/** A subagent that finished before the test starts. */
const FINISHED_SUBAGENT: Subagent = {
  id: "agent-3",
  sessionId: FIXTURE_SUBAGENT.sessionId,
  description: "List the webhook tests",
  agentType: "Explore",
  status: "completed",
  toolCalls: 2,
  result: "Twelve tests under test/webhooks.",
  startedAt: "2026-09-10T09:03:00.000Z",
  endedAt: "2026-09-10T09:03:30.000Z",
};

const THREAD = {
  ...THREAD_FIXTURES.delegating,
  subagents: [FINISHED_SUBAGENT, FIXTURE_SUBAGENT, NESTED_SUBAGENT],
};
const SESSION_ID = THREAD.session.id;
const WORK_KEY = resolveWorkKey(THREAD.session);
/** A sibling of the delegating thread: another thread of the same workspace. */
const SIBLING = THREAD_FIXTURES.waiting;
const INTERRUPT_PATH = `/api/v1/sessions/${SESSION_ID}/interrupt`;
const WIDTH_KEY = "hercule.side-pane.width";

/** The width of the split the two panes share, and so the right edge of the side pane. */
const SPLIT_WIDTH = 1400;

/** Reports a row inside or outside the visible part of its scroller; set in `beforeEach`. */
let reportOnScreen: (element: Element, onScreen: boolean) => void;

beforeEach(() => {
  stubElementSize(800, 800);
  reportOnScreen = stubIntersectionObserver();
  // jsdom lays nothing out, so the split and the pane measure what a
  // 1400px wide main area with the default 420px pane would.
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const width = this.classList.contains("side-pane") ? 420 : SPLIT_WIDTH;
    return {
      x: SPLIT_WIDTH - width,
      y: 0,
      width,
      height: 800,
      top: 0,
      left: SPLIT_WIDTH - width,
      right: SPLIT_WIDTH,
      bottom: 800,
      toJSON: () => ({}),
    };
  });
  // jsdom has no pointer capture.
  HTMLElement.prototype.setPointerCapture = () => {};
});

afterEach(() => {
  forgetSidePaneLayouts();
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setVisibility("visible");
});

/**
 * Starts the app signed in at `path`, with the reads of the delegating
 * thread, its sibling and the failed thread, and the delegating thread's
 * interrupt.
 */
const openApp = async (path: string) => {
  const calls = stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, accounts: [FIXTURE_ACCOUNT] }),
    ...buildThreadHandlers(THREAD),
    ...buildThreadHandlers(SIBLING),
    ...buildThreadHandlers(THREAD_FIXTURES.failed),
    [`POST ${INTERRUPT_PATH}`]: { body: THREAD.session },
  });
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  const app = await renderApp(fake, { path });
  return { ...app, calls, fake };
};

/**
 * Opens the side pane of the delegating thread's work on its Subagents tab,
 * as the tally pill does. It changes the layout directly rather than
 * clicking the pill, because this file tests the pane; `tally-pill.test.tsx`
 * tests the pill's click.
 */
const openPane = (): void => {
  const { result } = renderHook(() => useSidePaneLayout(WORK_KEY));
  act(() => {
    result.current.changeLayout((current) => toggleSidePaneTab(current, SUBAGENTS_TAB));
  });
};

/**
 * Fakes `setTimeout` as well as `Date`, so the age clock's timer fires only
 * when the test moves the clock, with no real wait. The app needs real timers
 * while it loads, so they are faked only once it has. The focus event makes
 * the clock clear the timer it set with the real `setTimeout` and set a faked
 * one instead.
 */
const fakeClockTimers = (): void => {
  vi.useFakeTimers({
    now: Date.now(),
    toFake: ["Date", "setTimeout", "clearTimeout"],
    shouldClearNativeTimers: true,
  });
  act(() => {
    window.dispatchEvent(new Event("focus"));
  });
};

/**
 * Returns the side pane, once its lazy chunk has loaded and it is drawn. The
 * first time takes seconds when every core is busy.
 */
const findPane = (): Promise<HTMLElement> =>
  screen.findByRole("complementary", { name: "Side pane" });

/** Returns the row of the subagent named `name`. */
const findRow = async (name: string): Promise<HTMLElement> =>
  (await screen.findByRole("link", { name })).closest<HTMLElement>(".subagent-row")!;

describe("the thread's side pane", () => {
  it("starts closed, and opens on the Subagents surface with the Thread Card's row per subagent", async () => {
    await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    expect(screen.queryByRole("complementary", { name: "Side pane" })).toBeNull();

    openPane();
    const pane = await findPane();
    expect(within(pane).getByRole("tab", { name: "Subagents" }).getAttribute("aria-selected")).toBe(
      "true",
    );
    const panel = within(pane).getByRole("tabpanel", { name: "Subagents" });
    const rows = within(panel).getAllByRole("link");
    expect(rows.map((row) => row.getAttribute("aria-label"))).toEqual([
      "List the webhook tests",
      "Find the flaky webhook test",
      "Read the retry helper",
    ]);
    // Each row reads as the Thread Card's agent row: its name, its type, and
    // under them what it found, told once to a screen reader.
    within(rows[0]!).getByText("Explore");
    within(rows[0]!).getByText("Twelve tests under test/webhooks.");
    expect(rows[0]!.getAttribute("aria-description")).toBe(
      "List the webhook tests (Explore) finished: Twelve tests under test/webhooks.",
    );
    // The subagent the fixture subagent started sits under it.
    expect(rows[2]!.closest("ul")?.classList.contains("subagents-tree--nested")).toBe(true);

    // The dock pill, which the split draws over the pane's tab bar, closes the pane.
    await userEvent.click(screen.getByRole("button", { name: "Side pane" }));
    expect(screen.queryByRole("complementary", { name: "Side pane" })).toBeNull();
  });

  it("opens a subagent's card from its row, as the Thread Card does, with what it used", async () => {
    await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    const row = await screen.findByRole("link", { name: "List the webhook tests" });
    // The card is hidden from assistive technology, so it is found by its text.
    const findCard = (): HTMLElement | null =>
      screen.queryByText("2 tools")?.closest<HTMLElement>("[popover]") ?? null;
    expect(findCard()).toBeNull();

    await userEvent.hover(row);
    await waitFor(() => {
      expect(findCard()).not.toBeNull();
    });
    expect(within(findCard()!).getByText("Finished")).toBeTruthy();
    expect(within(findCard()!).getByText("Twelve tests under test/webhooks.")).toBeTruthy();

    // A press closes it and opens the subagent's page as before.
    fireEvent.pointerDown(row);
    expect(findCard()).toBeNull();
  });

  it('shows "Open a surface" while it holds no tab, and opens Subagents from its row or its key', async () => {
    await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");

    await userEvent.click(screen.getByRole("button", { name: "Side pane" }));
    const pane = await findPane();
    const chooser = within(pane).getByRole("region", { name: "Open a surface" });
    expect(within(pane).queryAllByRole("tab")).toEqual([]);
    // The "+" would list what the chooser lists, so it is left out while the chooser shows.
    expect(within(pane).queryByRole("button", { name: "Open a surface" })).toBeNull();
    expect(within(chooser).getByRole("button", { name: "Changes C" })).toBeTruthy();
    const row = within(chooser).getByRole("button", { name: "Subagents S" });
    expect(row.getAttribute("aria-keyshortcuts")).toBe("S");

    // A key typed into the composer is the message's, not the chooser's.
    const field = screen.getByRole("textbox");
    // jsdom does not compute isContentEditable from the contenteditable attribute.
    Object.defineProperty(field, "isContentEditable", { value: true });
    await userEvent.type(field, "s");
    expect(within(pane).queryAllByRole("tab")).toEqual([]);

    // A key held with a modifier is the system's or the menu's, not the chooser's.
    (document.activeElement as HTMLElement).blur();
    await userEvent.keyboard("{Control>}s{/Control}{Meta>}s{/Meta}{Alt>}s{/Alt}");
    expect(within(pane).queryAllByRole("tab")).toEqual([]);

    await userEvent.keyboard("s");
    const tab = within(pane).getByRole("tab", { name: "Subagents" });
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(within(pane).queryByRole("region", { name: "Open a surface" })).toBeNull();
    // The chooser's row went with the chooser, so the focus moves to the tab it opened.
    expect(document.activeElement).toBe(tab);

    // Closing the last tab closes the pane, and the focus moves to the dock pill's toggle.
    await userEvent.click(within(pane).getByRole("button", { name: "Close Subagents" }));
    expect(screen.queryByRole("complementary", { name: "Side pane" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Side pane" }));
  });

  it("opens Changes from the + menu's key, but not with a modifier held", async () => {
    await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    const pane = await findPane();
    // The "+" menu is a closed popover, which the keys reach once the user opens it.
    const menu = pane.querySelector<HTMLElement>('[role="menu"][aria-label="Open a surface"]')!;
    // Changes is offered under its key; what else the menu offers is not this test's business.
    expect(
      [...menu.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent),
    ).toContain("ChangesC");

    fireEvent.keyDown(menu, { key: "c", ctrlKey: true });
    fireEvent.keyDown(menu, { key: "c", metaKey: true });
    fireEvent.keyDown(menu, { key: "c", altKey: true });
    expect(within(pane).getByRole("tab", { name: "Subagents" }).getAttribute("aria-selected")).toBe(
      "true",
    );

    fireEvent.keyDown(menu, { key: "c" });
    expect(within(pane).getByRole("tab", { name: "Changes" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("keeps the open tab, and a tab that takes the focus, whole in a tab list too narrow for them", async () => {
    // jsdom lays nothing out, and measures every element as an empty box at 0, 0. Here the tab
    // list is 68px wide from x 100, 60px inside its padding, as in a 1040px window. Its tabs sit
    // 2px apart from 4px in, where its scroll puts them: the open one is 51px wide, its icon and
    // its close button, and the others 32px, their icon. A close button is the last 24px of its
    // tab, 20px wide with 4px after it, and the tab's own button the rest.
    let openWidth = 51;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      const list = this.closest('[role="tablist"][aria-label="Surfaces"]');
      if (list === null) return new DOMRect();
      if (this === list) return new DOMRect(100, 0, 68, 28);
      const width = (tab: Element): number =>
        tab.querySelector('[aria-selected="true"]') === null ? 32 : openWidth;
      const tabs = [...list.children];
      const tab = tabs.find((child) => child.contains(this))!;
      const before = tabs.slice(0, tabs.indexOf(tab));
      const left = 104 + before.reduce((sum, other) => sum + width(other) + 2, 0) - list.scrollLeft;
      if (this === tab) return new DOMRect(left, 0, width(tab), 28);
      if (this.getAttribute("role") === "tab") return new DOMRect(left, 0, width(tab) - 24, 28);
      if (this.getAttribute("aria-label")?.startsWith("Close ") === true) {
        return new DOMRect(left + width(tab) - 24, 0, 20, 28);
      }
      return new DOMRect();
    });
    // jsdom tells the keyboard's focus from a pointer's only by guesswork; here every focus is
    // the keyboard's, and shows its ring. Any other selector matches as before: `closest` starts
    // at the element itself.
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (
      this: Element,
      selector: string,
    ) {
      return selector === ":focus-visible"
        ? this === document.activeElement
        : this.closest(selector) === this;
    });
    let resizeList: (() => void) | undefined;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        readonly callback: ResizeObserverCallback;
        constructor(callback: ResizeObserverCallback) {
          this.callback = callback;
        }
        observe(target: Element): void {
          if (target.getAttribute("aria-label") === "Surfaces") {
            resizeList = () => {
              this.callback([], this);
            };
          }
        }
        unobserve(): void {}
        disconnect(): void {}
      },
    );
    await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    const pane = await findPane();
    const list = within(pane).getByRole("tablist", { name: "Surfaces" });
    // A browser stops a scroll at its start; jsdom does not.
    let scrolled = 0;
    Object.defineProperty(list, "scrollLeft", {
      get: () => scrolled,
      set: (value: number) => {
        scrolled = Math.max(0, value);
      },
    });
    /** Whether the tab named `name`, with the 4px of its focus ring on each side, is in the list's view. */
    const isWhole = (name: string): boolean => {
      const listBox = list.getBoundingClientRect();
      const tabBox = within(list).getByRole("tab", { name }).parentElement!.getBoundingClientRect();
      return tabBox.left - 4 >= listBox.left && tabBox.right + 4 <= listBox.right;
    };
    /**
     * Presses Tab, or Shift+Tab, until `target` has the focus. jsdom applies no container
     * query, so the tab order here also has the close buttons a narrow bar hides.
     */
    const tabTo = async (target: HTMLElement, shift: boolean): Promise<void> => {
      for (let press = 0; press < 8 && document.activeElement !== target; press++) {
        await userEvent.tab({ shift });
      }
      expect(document.activeElement).toBe(target);
    };
    /** Whether the focus ring of the focused element, 4px all round it, is in the list's view. */
    const isRingWhole = (): boolean => {
      const listBox = list.getBoundingClientRect();
      const box = document.activeElement!.getBoundingClientRect();
      return box.left - 4 >= listBox.left && box.right + 4 <= listBox.right;
    };
    const menu = pane.querySelector<HTMLElement>('[role="menu"][aria-label="Open a surface"]')!;

    // Tabs opened from the "+" land past the list's end, so the list scrolls each into view.
    fireEvent.keyDown(menu, { key: "c" });
    expect(isWhole("Changes")).toBe(true);
    const { result } = renderHook(() => useSidePaneLayout(WORK_KEY));
    act(() => {
      result.current.changeLayout((current) => openSidePaneTab(current, ARTIFACTS_TAB));
    });
    expect(isWhole("Artifacts")).toBe(true);

    // The middle tab, opened, fits with its ring though the list has only 17px to spare.
    await userEvent.click(within(list).getByRole("tab", { name: "Changes" }));
    expect(isWhole("Changes")).toBe(true);

    // Revealing it again, on a resize or when its close button takes the focus, moves nothing.
    const revealed = list.scrollLeft;
    act(() => {
      resizeList!();
    });
    await tabTo(within(list).getByRole("button", { name: "Close Changes" }), false);
    expect(list.scrollLeft).toBe(revealed);
    expect(isWhole("Changes")).toBe(true);

    // A tab that takes the keyboard's focus is brought whole into view, and a resize brings the
    // open tab back.
    await tabTo(within(list).getByRole("tab", { name: "Subagents" }), true);
    expect(isWhole("Subagents")).toBe(true);
    act(() => {
      resizeList!();
    });
    expect(isWhole("Changes")).toBe(true);

    // An open tab too wide for the list with its ring, as one with a long count in the narrowest
    // bar, keeps the ring of whichever of its buttons has the keyboard's focus in view.
    openWidth = 70;
    act(() => {
      resizeList!();
    });
    await tabTo(within(list).getByRole("tab", { name: "Changes" }), false);
    expect(isRingWhole()).toBe(true);
    await tabTo(within(list).getByRole("button", { name: "Close Changes" }), false);
    expect(isRingWhole()).toBe(true);
  });
  it("stays mounted, as it was, when the user moves to a sibling thread of the same work", async () => {
    const { router } = await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    const pane = await findPane();
    await screen.findByRole("link", { name: "Find the flaky webhook test" });

    await act(() =>
      router.navigate({ to: "/threads/$sessionId", params: { sessionId: SIBLING.session.id } }),
    );
    await screen.findByText(
      "Write a runbook for retrying failed webhook deliveries, then push it.",
    );

    // The very element the first thread showed: the pane was not mounted again.
    expect(screen.getByRole("complementary", { name: "Side pane" })).toBe(pane);
    expect(within(pane).getByRole("tab", { name: "Subagents" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });

  it("maximizes from the menu and returns to the split on Esc", async () => {
    const { fake } = await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    const pane = await findPane();
    const main = document.querySelector(".thread-split-main")!;

    act(() => {
      fake.sendMenuCommand("toggleSidePaneMaximized");
    });
    expect(pane.closest(".thread-split")?.classList.contains("is-maximized")).toBe(true);
    expect(main.hasAttribute("inert")).toBe(true);
    // The resize edge goes while there is nothing beside the pane to resize against.
    expect(within(pane).queryByRole("separator")).toBeNull();

    await userEvent.keyboard("{Escape}");
    expect(pane.closest(".thread-split")?.classList.contains("is-maximized")).toBe(false);
    expect(main.hasAttribute("inert")).toBe(false);
    expect(within(pane).getByRole("separator", { name: "Resize the side pane" })).toBeTruthy();
  });

  it("maximizes from its button, pressed while maximized, and returns to the split from it", async () => {
    await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    const pane = await findPane();
    const maximize = within(pane).getByRole("button", { name: "Maximize the side pane" });
    expect(maximize.getAttribute("aria-pressed")).toBe("false");

    await userEvent.click(maximize);
    expect(pane.classList.contains("is-maximized")).toBe(true);
    expect(maximize.getAttribute("aria-pressed")).toBe("true");
    expect(maximize.title).toBe("Return to the split");

    await userEvent.click(maximize);
    expect(pane.classList.contains("is-maximized")).toBe(false);
  });

  it("keeps the layout per work across the thread's pages", async () => {
    const { router } = await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    await findPane();

    await act(() =>
      router.navigate({
        to: "/threads/$sessionId/subagents/$subagentId",
        params: { sessionId: SESSION_ID, subagentId: FIXTURE_SUBAGENT.id },
      }),
    );
    await screen.findByText("Find which webhook test fails, and why.");
    expect(await findPane()).toBeTruthy();

    const otherId = THREAD_FIXTURES.failed.session.id;
    await act(() => router.navigate({ to: "/threads/$sessionId", params: { sessionId: otherId } }));
    await screen.findByText("Sketch the pricing page: three tiers, monthly and yearly.");
    expect(screen.queryByRole("complementary", { name: "Side pane" })).toBeNull();

    await act(() =>
      router.navigate({ to: "/threads/$sessionId", params: { sessionId: SESSION_ID } }),
    );
    expect(await findPane()).toBeTruthy();
  });

  it("opens a subagent's page from its row, and marks that row current", async () => {
    const { router } = await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    await findPane();

    await userEvent.click(await screen.findByRole("link", { name: "Find the flaky webhook test" }));

    await waitFor(() => {
      expect(router.state.location.pathname).toBe(
        `/threads/${SESSION_ID}/subagents/${FIXTURE_SUBAGENT.id}`,
      );
    });
    const link = await screen.findByRole("link", { name: "Find the flaky webhook test" });
    await waitFor(() => {
      expect(link.getAttribute("aria-current")).toBe("page");
    });
    expect(link.closest(".subagent-row")?.classList.contains("is-on")).toBe(true);
  });

  it("stops one subagent from its row, and every agent from Stop all", async () => {
    const { calls } = await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    await findPane();
    const readInterrupts = () =>
      calls.filter((call) => call.method === "POST" && call.path === INTERRUPT_PATH);

    // A finished subagent has nothing to stop.
    expect(within(await findRow("List the webhook tests")).queryByRole("button")).toBeNull();
    const row = await findRow("Find the flaky webhook test");
    // The row's Stop takes clicks only while the pointer is over the row,
    // which jsdom cannot show, so the click is fired on it directly.
    fireEvent.click(within(row).getByRole("button", { name: /^Stop/ }));
    await waitFor(() => {
      expect(readInterrupts().map((call) => call.body)).toEqual([
        { subagentId: FIXTURE_SUBAGENT.id },
      ]);
    });

    await userEvent.click(screen.getByRole("button", { name: "Stop all" }));
    await waitFor(() => {
      expect(readInterrupts().map((call) => call.body)).toEqual([
        { subagentId: FIXTURE_SUBAGENT.id },
        {},
      ]);
    });
  });

  it("resizes by drag within the minimums, and stores the width only when the drag ends", async () => {
    await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    const pane = await findPane();
    const handle = within(pane).getByRole("separator", { name: "Resize the side pane" });
    const readWidthVariable = () => pane.style.getPropertyValue("--side-pane-width");

    fireEvent.pointerDown(handle, { pointerId: 1, clientX: SPLIT_WIDTH - 420 });
    // Dragged right past the side pane's minimum, it stops at 300px.
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: SPLIT_WIDTH - 100 });
    expect(readWidthVariable()).toBe("300px");
    // Dragged left past the main pane's minimum, it stops 520px short of the split's width.
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 0 });
    expect(readWidthVariable()).toBe(`${String(SPLIT_WIDTH - 520)}px`);
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: SPLIT_WIDTH - 500 });
    expect(readWidthVariable()).toBe("500px");
    expect(handle.getAttribute("aria-valuenow")).toBe("500");
    expect(localStorage.getItem(WIDTH_KEY)).toBeNull();

    fireEvent.pointerUp(handle, { pointerId: 1, clientX: SPLIT_WIDTH - 500 });
    expect(localStorage.getItem(WIDTH_KEY)).toBe("500");
    expect(readWidthVariable()).toBe("500px");

    // A click on the edge that never moves stores nothing.
    localStorage.removeItem(WIDTH_KEY);
    fireEvent.pointerDown(handle, { pointerId: 2, clientX: SPLIT_WIDTH - 500 });
    fireEvent.pointerUp(handle, { pointerId: 2, clientX: SPLIT_WIDTH - 500 });
    expect(localStorage.getItem(WIDTH_KEY)).toBeNull();
  });

  it("resizes from the keyboard once its edge has focus", async () => {
    await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    const pane = await findPane();
    const handle = within(pane).getByRole("separator", { name: "Resize the side pane" });

    // The measured pane is 420px wide; the left arrow widens it.
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(localStorage.getItem(WIDTH_KEY)).toBe("436");
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(localStorage.getItem(WIDTH_KEY)).toBe("404");
  });

  it("counts a running subagent's duration, and stops counting while the window is hidden", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-10T09:05:00.000Z"), toFake: ["Date"] });
    // Loading still uses real timers; keep the age clock from ticking before its timer is faked.
    setVisibility("hidden");
    await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    await findPane();
    // A synchronous read, because Testing Library's async queries wait on
    // `setTimeout`, which never fires on its own once it is faked.
    const readDuration = (name: string) =>
      screen.getByRole("link", { name }).querySelector("[data-subagent-duration]")?.textContent;

    fakeClockTimers();
    setVisibility("visible");
    expect(readDuration("Find the flaky webhook test")).toBe("1m 20s");
    // An ended row says how long ago it ended, as the Thread Card's does, and has no duration.
    expect(readDuration("List the webhook tests")).toBeUndefined();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(readDuration("Find the flaky webhook test")).toBe("1m 30s");

    setVisibility("hidden");
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(readDuration("Find the flaky webhook test")).toBe("1m 30s");

    // Shown again, the duration catches up at once.
    setVisibility("visible");
    expect(readDuration("Find the flaky webhook test")).toBe("2m 0s");
  });

  it("stops counting a running subagent's duration while its row is scrolled out of view", async () => {
    vi.useFakeTimers({ now: new Date("2026-09-10T09:05:00.000Z"), toFake: ["Date"] });
    // Loading still uses real timers; keep the age clock from ticking before its timer is faked.
    setVisibility("hidden");
    await openApp(`/threads/${SESSION_ID}`);
    await screen.findByRole("textbox");
    openPane();
    const pane = await findPane();
    const readDuration = (subagentId: string) =>
      pane.querySelector(`[data-subagent-duration="${subagentId}"]`)?.textContent;
    const row = await findRow("Find the flaky webhook test");
    fakeClockTimers();
    setVisibility("visible");
    expect(readDuration(FIXTURE_SUBAGENT.id)).toBe("1m 20s");
    expect(readDuration(NESTED_SUBAGENT.id)).toBe("1m 0s");

    reportOnScreen(row, false);
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    // The row still on screen shows the clock fired; the one off screen kept its text.
    expect(readDuration(NESTED_SUBAGENT.id)).toBe("1m 10s");
    expect(readDuration(FIXTURE_SUBAGENT.id)).toBe("1m 20s");

    // Back in view, it catches up at once.
    reportOnScreen(row, true);
    expect(readDuration(FIXTURE_SUBAGENT.id)).toBe("1m 30s");
  });
});

/**
 * Tests a side pane tab whose surface's code fails to load: the failure shows
 * in the pane, with the error's message, while the thread beside it stays on
 * screen; Close tab closes the tab; and Reload Hercule reloads on the thread.
 * It is its own file because the surface's code loads once per module
 * registry, and here that load always fails.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DEFAULT_APPEARANCE } from "../../../../../../ipc/appearance";
import {
  buildSidebarHandlers,
  buildThreadHandlers,
  CONTROLLER_URL,
  createFakeBridge,
  FIXTURE_ACCOUNT,
  renderApp,
  SIDEBAR_FIXTURE,
  stubApi,
  stubElementSize,
  stubIntersectionObserver,
  THREAD_FIXTURES,
} from "../../../../../app/testing";
import { forgetSidePaneLayouts } from "../../../../../screens/side-pane/use-side-pane";

/** What Chromium throws for a chunk it could not fetch. Hoisted, because `vi.mock` is. */
const CHUNK_ERROR = vi.hoisted(
  () => "Failed to fetch dynamically imported module: app://hercule/assets/diff-view-3f9a1c.js",
);

// The Changes surface loads with the diff's highlighter, whose own chunk fails here. A module
// mocked to throw would fail too, but Vitest replaces its error with one of its own.
vi.mock("../../../../../screens/changes/diff-view", () => ({
  DiffView: () => null,
  preloadDiffHighlighter: () => Promise.reject(new TypeError(CHUNK_ERROR)),
}));

const THREAD = THREAD_FIXTURES.delegating;
const THREAD_PATH = `/threads/${THREAD.session.id}`;

beforeEach(() => {
  stubElementSize(800, 800);
  stubIntersectionObserver();
});

afterEach(() => {
  forgetSidePaneLayouts();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Starts the app on the thread, with Open on set to the Office. */
const launchOnThread = (path?: string) => {
  stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, accounts: [FIXTURE_ACCOUNT] }),
    ...buildThreadHandlers(THREAD),
  });
  const fake = createFakeBridge({
    controllerUrl: CONTROLLER_URL,
    token: "bearer",
    appearance: { ...DEFAULT_APPEARANCE, openOn: "office" },
  });
  return renderApp(fake, path === undefined ? {} : { path });
};

it("shows a surface that failed to load in its tab, keeps the thread, and closes the tab", async () => {
  await launchOnThread(THREAD_PATH);
  await screen.findByRole("textbox");
  await userEvent.click(screen.getByRole("button", { name: "Side pane" }));
  const pane = await screen.findByRole("complementary", { name: "Side pane" });
  await userEvent.click(within(pane).getByRole("button", { name: /^Changes/ }));

  const alert = await within(pane).findByRole("alert");
  expect(within(alert).getByRole("heading", { name: "This tab did not load" })).toBeTruthy();
  // What a reload costs is said before the buttons offer it.
  expect(alert.textContent).toContain(
    "To try again, reload Hercule. This clears unsent messages in this window.",
  );
  // The error's own message is there to copy, after the actions.
  expect(within(pane).getByText(CHUNK_ERROR)).toBeTruthy();
  // The thread is still on screen: the route did not fail.
  expect(screen.queryByText("This screen did not load")).toBeNull();
  expect(screen.getByRole("textbox")).toBeTruthy();

  // It was the only tab, so closing it closes the pane.
  await userEvent.click(within(pane).getByRole("button", { name: "Close tab" }));
  expect(screen.queryByRole("complementary", { name: "Side pane" })).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole("button", { name: "Side pane" }));
});

it("reloads on the thread, whatever Open on says", async () => {
  // jsdom does not navigate; the launch below stands for the reloaded window.
  const reload = vi.fn();
  vi.stubGlobal("location", { ...location, reload });
  await launchOnThread(THREAD_PATH);
  await screen.findByRole("textbox");
  await userEvent.click(screen.getByRole("button", { name: "Side pane" }));
  const pane = await screen.findByRole("complementary", { name: "Side pane" });
  await userEvent.click(within(pane).getByRole("button", { name: /^Changes/ }));
  await userEvent.click(await within(pane).findByRole("button", { name: "Reload Hercule" }));
  expect(reload).toHaveBeenCalledOnce();
  cleanup();

  const { router } = await launchOnThread();
  expect(router.state.location.pathname).toBe(THREAD_PATH);
});

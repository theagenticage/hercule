/**
 * Tests a side pane whose own code fails to load: the split draws the failure
 * where the pane would be, while the thread beside it stays on screen, and
 * Close side pane closes it. It is its own file because the pane's code loads
 * once per module registry, and here that load always fails.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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

vi.mock("../../../../../screens/side-pane/side-pane", () => {
  throw new TypeError("Failed to fetch dynamically imported module");
});

const THREAD = THREAD_FIXTURES.delegating;

beforeEach(() => {
  stubElementSize(800, 800);
  stubIntersectionObserver();
});

afterEach(() => {
  forgetSidePaneLayouts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("draws a pane whose code failed to load beside the thread, and closes it", async () => {
  stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, accounts: [FIXTURE_ACCOUNT] }),
    ...buildThreadHandlers(THREAD),
  });
  await renderApp(createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" }), {
    path: `/threads/${THREAD.session.id}`,
  });
  await screen.findByRole("textbox");
  const toggle = screen.getByRole("button", { name: "Side pane" });
  await userEvent.click(toggle);

  const pane = await screen.findByRole("complementary", { name: "Side pane" });
  const alert = within(pane).getByRole("alert");
  expect(within(alert).getByRole("heading", { name: "The side pane did not load" })).toBeTruthy();
  // The thread is still on screen: the route did not fail.
  expect(screen.queryByText("This screen did not load")).toBeNull();
  expect(screen.getByRole("textbox")).toBeTruthy();

  await userEvent.click(within(pane).getByRole("button", { name: "Close side pane" }));
  expect(screen.queryByRole("complementary", { name: "Side pane" })).toBeNull();
  expect(document.activeElement).toBe(toggle);
});

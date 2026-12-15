/**
 * Tests that the first open of a Changes tab shows the surface as soon as its
 * code has loaded, and not after React's Suspense throttle (about 300 ms)
 * that a `React.lazy` surface waits through. It is its own file because the
 * surface's code loads once per module registry: any earlier open in the same
 * file would make this one warm.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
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
import type { ComponentProps } from "react";

vi.mock("../../../../../screens/changes/diff-view", () => ({
  DiffList: (props: ComponentProps<"div">) => <div {...props} />,
  revealNote: () => false,
  DiffView: () => null,
  preloadDiffHighlighter: () => Promise.resolve(),
}));

/**
 * How long React holds back the reveal of a Suspense boundary after it showed
 * its fallback. A surface that suspends can never appear sooner than this.
 */
const SUSPENSE_THROTTLE_MS = 300;

const THREAD = THREAD_FIXTURES.delegating;

beforeEach(() => {
  stubElementSize(800, 800);
  stubIntersectionObserver();
});

afterEach(() => {
  forgetSidePaneLayouts();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows the Changes surface on its first open without waiting for the Suspense throttle", async () => {
  stubApi({
    ...buildSidebarHandlers({ ...SIDEBAR_FIXTURE, accounts: [FIXTURE_ACCOUNT] }),
    ...buildThreadHandlers(THREAD),
  });
  // The first import transforms the surface's modules, which takes longer than
  // the throttle in jsdom; only the open itself is timed.
  await import("../../../../../screens/changes/changes-surface");
  const fake = createFakeBridge({ controllerUrl: CONTROLLER_URL, token: "bearer" });
  await renderApp(fake, { path: `/threads/${THREAD.session.id}` });
  await screen.findByRole("textbox");
  // The pane's own code loads lazily too, so open the pane first and time only the surface.
  await userEvent.click(screen.getByRole("button", { name: "Side pane" }));
  const chooser = await screen.findByRole("complementary", { name: "Side pane" });
  // The region's first appearance is stamped when React commits it, not when this test looks,
  // so a slow test machine delays the wait below but never the stamp.
  let shownAt: number | undefined;
  const watch = new MutationObserver(() => {
    if (shownAt === undefined && document.querySelector("section.changes") !== null) {
      shownAt = performance.now();
    }
  });
  watch.observe(document.body, { childList: true, subtree: true });
  const clickedAt = performance.now();
  await userEvent.click(within(chooser).getByRole("button", { name: /^Changes/ }));
  await waitFor(() => expect(shownAt).toBeDefined(), { timeout: 5 * SUSPENSE_THROTTLE_MS });
  watch.disconnect();
  // A `React.lazy` surface shows after the throttle at the earliest. This one shows in the
  // commit its code loads in, which takes a render, not 300 ms.
  expect(shownAt! - clickedAt).toBeLessThan(SUSPENSE_THROTTLE_MS);
});

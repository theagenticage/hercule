/**
 * The thread's side pane specimen: the app's real shell with the Fix thread
 * open in the thread's split, drawn from the records in thread-fixture.ts,
 * with the side pane open on the Subagents surface, as the tally pill opens
 * it. With `?state=chooser`, the pane is opened from the dock pill instead
 * and holds no tab, so it shows "Open a surface". With `?state=maximized`,
 * the pane on Subagents is maximized from its button. `capture:ui` captures
 * all three and `ui:metrics` measures them.
 *
 * The page takes its theme from `?theme=whitehaven` or `?theme=orient-express`.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as
// its module loads.
import "./fixed-clock";
import { mountThreadSpecimen } from "./shell-page";
import { markSheetReady } from "./sheet-page";
import { FIX_THREAD_WITH_SUBAGENTS, THREAD_PAGE_RECORDS } from "./thread-fixture";

/**
 * Waits until the page holds an element that matches `selector`, and returns
 * it. Fails after five seconds.
 */
async function waitForElement(selector: string): Promise<HTMLElement> {
  const deadline = performance.now() + 5000;
  for (;;) {
    const element = document.querySelector<HTMLElement>(selector);
    if (element !== null) return element;
    if (performance.now() > deadline) {
      throw new Error(`The side pane specimen never drew ${selector}. Check the page's console.`);
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

const state = new URLSearchParams(location.search).get("state");
await mountThreadSpecimen(THREAD_PAGE_RECORDS, FIX_THREAD_WITH_SUBAGENTS);
if (state === "chooser") {
  (await waitForElement('.header-end button[aria-label="Side pane"]')).click();
  await waitForElement(".side-pane-chooser");
} else {
  (await waitForElement(".tally-pill-button")).click();
  await waitForElement(".side-pane .subagent-row");
  if (state === "maximized") {
    (await waitForElement('.side-pane-head button[aria-label="Maximize the side pane"]')).click();
    await waitForElement(".side-pane.is-maximized");
  }
}
await markSheetReady();

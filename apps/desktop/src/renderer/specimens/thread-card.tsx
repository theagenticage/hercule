/**
 * The Thread Card specimen: the app's real shell with the Fix thread open in
 * the thread's split, on a Task, drawn from the records in
 * thread-card-fixture.ts. `capture:ui` captures each state and `ui:metrics`
 * measures them:
 *
 * - no state: the card inline beside the transcript, with Linked unfolded;
 * - `?state=floating`: the side pane is open, so the card floats over the
 *   chat from the dock pill's Thread Card toggle;
 * - `?state=no-entities`: the Task links nothing yet, as before a pull
 *   request is opened;
 * - `?state=agent-card`: the card inline with the keyboard on the review
 *   thread's row, so its hover card shows what it asks.
 *
 * The page takes its theme from `?theme=whitehaven` or `?theme=orient-express`.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as
// its module loads.
import "./fixed-clock";
import { mountThreadSpecimen } from "./shell-page";
import { markSheetReady } from "./sheet-page";
import { CARD_RECORDS, CARD_THREAD, CARD_THREAD_NO_ENTITIES } from "./thread-card-fixture";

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
      throw new Error(`The Thread Card specimen never drew ${selector}. Check the page's console.`);
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

const state = new URLSearchParams(location.search).get("state");
await mountThreadSpecimen(
  CARD_RECORDS,
  state === "no-entities" ? CARD_THREAD_NO_ENTITIES : CARD_THREAD,
);
if (state === "floating") {
  (await waitForElement('.header-end button[aria-label="Side pane"]')).click();
  await waitForElement(".side-pane-chooser");
  (await waitForElement('.header-end button[aria-label="Thread card"]')).click();
  await waitForElement(".thread-card--floating:popover-open .thread-card-row");
} else {
  await waitForElement(".thread-card .thread-card-row");
  if (state === null) {
    (await waitForElement('.thread-card button[aria-expanded="false"]')).click();
    await waitForElement('.thread-card button[aria-expanded="true"]');
  }
  if (state === "agent-card") {
    // Focus from a script, with no press before it, counts as the keyboard's, which opens the card at once.
    (await waitForElement('.thread-card a[href="/threads/s-review"]')).focus();
    await waitForElement(".agent-card:popover-open .agent-card-summary");
  }
}
await markSheetReady();

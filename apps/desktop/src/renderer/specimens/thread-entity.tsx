/**
 * The Entity surface specimen: the app's real shell with the Fix thread open
 * on its Task, as the Thread Card specimen draws it, and a linked thing
 * opened in the side pane from its row of the card, drawn from the records
 * in entity-fixture.ts. `capture:ui` captures each state and `ui:metrics`
 * measures them:
 *
 * - no state: pull request #1291 in Review mode: its head, the compact
 *   Checks, the Review Threads with "Add all to message", the folded
 *   description, and its files with its review threads in the margin. The
 *   composer's chip of the thread in the next message is pressed, so the
 *   list shows that thread's file, where its card says "In next message";
 * - `?state=reference`: the Sentry error in Reference mode, its source's
 *   blocks under its head;
 * - `?state=rate-limited`: the same error while Sentry asks Hercule to wait,
 *   which the surface says, with how long.
 *
 * The page takes its theme from `?theme=whitehaven` or `?theme=orient-express`.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as
// its module loads.
import "./fixed-clock";
import { ENTITY_THREAD, ENTITY_THREAD_RATE_LIMITED } from "./entity-fixture";
import { mountThreadSpecimen } from "./shell-page";
import { markSheetReady } from "./sheet-page";
import { CARD_RECORDS } from "./thread-card-fixture";

/**
 * Waits until `find` returns an element, and returns it. Fails after five
 * seconds with `what` in the message.
 */
async function waitFor<Found>(what: string, find: () => Found | null | undefined): Promise<Found> {
  const deadline = performance.now() + 5000;
  for (;;) {
    const found = find();
    if (found !== null && found !== undefined) return found;
    if (performance.now() > deadline) {
      throw new Error(`The Entity specimen never drew ${what}. Check the page's console.`);
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

const state = new URLSearchParams(location.search).get("state");
await mountThreadSpecimen(
  CARD_RECORDS,
  state === "rate-limited" ? ENTITY_THREAD_RATE_LIMITED : ENTITY_THREAD,
);
const identifier = state === null ? "#1291" : "WEBSHOP-9F2";
(
  await waitFor(`the card's row of ${identifier}`, () =>
    [...document.querySelectorAll<HTMLElement>(".thread-card .thread-card-press")].find(
      (press) => press.querySelector(".thread-card-dim")?.textContent === identifier,
    ),
  )
).click();
if (state === null) {
  // Every unfolded file's diff draws its lines into the diff library's shadow root.
  await waitFor("every unfolded file's lines", () => {
    const bodies = [...document.querySelectorAll(".entity .changes-file-body")];
    const drawn = bodies.every(
      (body) =>
        body.querySelector(".changes-file-note") !== null ||
        body.querySelector("diffs-container")?.shadowRoot?.querySelector("[data-line]") != null,
    );
    return bodies.length > 0 && drawn ? bodies : null;
  });
  await waitFor("the checks", () => document.querySelector(".entity .entity-check"));
  await waitFor("the Review Threads", () => document.querySelector(".entity [data-thread-row]"));
  // The chip of the thread in the next message shows its file in the tab.
  (
    await waitFor("the composer's chip", () =>
      document.querySelector<HTMLElement>(".review-chip-open"),
    )
  ).click();
  await waitFor("the thread in the next message, in its file's diff", () =>
    document.querySelector('.entity diffs-container .changes-thread[data-state="included"]'),
  );
} else if (state === "reference") {
  await waitFor("the source's blocks", () => document.querySelector(".entity .bks"));
} else {
  await waitFor("the notice", () => document.querySelector(".entity .changes-notice[role]"));
}
await markSheetReady();

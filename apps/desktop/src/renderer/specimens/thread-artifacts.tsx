/**
 * The artifacts specimen: the app's real shell with the Fix thread open,
 * whose replies show artifacts (artifacts-fixture.ts) in the real artifact
 * frame, which the specimen server serves: a chart that may send to the
 * thread, the user's message sent from it, a page that fails with its error,
 * and one still being read. With `?state=pane`, the chart is opened in the
 * side pane and its title opens the browser. `capture:ui` captures both and
 * `ui:metrics` measures them.
 *
 * The page takes its theme from `?theme=whitehaven` or `?theme=orient-express`.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as
// its module loads.
import "./fixed-clock";
import { FIX_THREAD_WITH_ARTIFACTS } from "./artifacts-fixture";
import { mountThreadSpecimen } from "./shell-page";
import { markSheetReady } from "./sheet-page";
import { THREAD_PAGE_RECORDS } from "./thread-fixture";

/** Waits until `find` returns an element, and returns it. Fails after ten seconds, naming `what`. */
async function waitFor<Found>(what: string, find: () => Found | null | undefined): Promise<Found> {
  const deadline = performance.now() + 10_000;
  for (;;) {
    const found = find();
    if (found !== null && found !== undefined && found !== false) return found;
    if (performance.now() > deadline) {
      throw new Error(`The artifacts specimen never drew ${what}. Check the page's console.`);
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

/** Waits until every frame on the page has the height its page reported, not the first guess. */
const waitForPages = (): Promise<true> =>
  waitFor("the pages' heights", () =>
    [...document.querySelectorAll<HTMLElement>(".artifact-frame")].every(
      (box) => box.querySelector("iframe") !== null && box.style.height !== "160px",
    ),
  ) as Promise<true>;

await mountThreadSpecimen(THREAD_PAGE_RECORDS, FIX_THREAD_WITH_ARTIFACTS);
await waitFor("the failed page's error", () => document.querySelector(".artifact-error"));
await waitForPages();
if (new URLSearchParams(location.search).get("state") === "pane") {
  (
    await waitFor("the chart's side pane button", () =>
      document.querySelector<HTMLElement>('.artifact button[aria-label="Open in the side pane"]'),
    )
  ).click();
  (
    await waitFor("the pane's title", () =>
      document.querySelector<HTMLElement>(".side-pane .artifact-browse"),
    )
  ).click();
  await waitFor("the browser", () => document.querySelector(".side-pane .artifacts-row"));
}
// The pages report their heights after the transcript opened at the bottom.
// When two replies change height in successive frames, the scroll event of
// the first change arrives after the second, and the list takes it for the
// reader leaving the bottom: the composer shrinks a frame later. So the
// specimen waits out those frames, then takes the reader back to the bottom,
// where the composer shows in full, so every capture draws the same page.
const transcript = await waitFor("the transcript", () => document.querySelector(".transcript"));
for (let frame = 0; frame < 2; frame++) {
  await new Promise((resolve) => requestAnimationFrame(resolve));
}
while (document.querySelector(".composer.is-scrolled") !== null) {
  transcript.scrollTop = transcript.scrollHeight;
  await new Promise((resolve) => requestAnimationFrame(resolve));
}
await markSheetReady();

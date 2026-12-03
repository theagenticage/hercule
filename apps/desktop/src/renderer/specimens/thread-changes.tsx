/**
 * The Changes surface specimen: the app's real shell with the Fix thread
 * open in the thread's split, and its side pane on the Changes tab of the
 * thread's workspace, opened from "Open a surface", drawn from the records
 * in changes-fixture.ts. `capture:ui` captures each state and `ui:metrics`
 * measures them:
 *
 * - no state: the branch's seven files, stacked, with the lockfile folded;
 * - `?state=split`: the same files side by side, as `ui.diff.layout` saves it;
 * - `?state=offline`: the workspace's runner is offline, so the surface says
 *   why it reads nothing;
 * - `?state=empty`: a branch with no change yet.
 *
 * The page takes its theme from `?theme=whitehaven` or `?theme=orient-express`.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as
// its module loads.
import "./fixed-clock";
import { FIX_CHANGES, FIX_CHANGES_EMPTY, FIX_CHANGES_SPLIT } from "./changes-fixture";
import { mountThreadSpecimen } from "./shell-page";
import { markSheetReady } from "./sheet-page";
import { STUDIO_MAC } from "./sidebar-fixture";
import { FIX_THREAD, THREAD_PAGE_RECORDS } from "./thread-fixture";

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
      throw new Error(`The Changes specimen never drew ${what}. Check the page's console.`);
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

const state = new URLSearchParams(location.search).get("state");
const changes =
  state === "split" ? FIX_CHANGES_SPLIT : state === "empty" ? FIX_CHANGES_EMPTY : FIX_CHANGES;
const records =
  state === "offline"
    ? {
        ...THREAD_PAGE_RECORDS,
        runners: THREAD_PAGE_RECORDS.runners.map((runner) =>
          runner.id === STUDIO_MAC.id ? { ...runner, connectivity: "offline" as const } : runner,
        ),
      }
    : THREAD_PAGE_RECORDS;
// Opened while its runner is offline, the tab has read nothing yet.
await mountThreadSpecimen(records, state === "offline" ? FIX_THREAD : { ...FIX_THREAD, changes });
(
  await waitFor("the dock pill's Side pane toggle", () =>
    document.querySelector<HTMLElement>('.header-end button[aria-label="Side pane"]'),
  )
).click();
(
  await waitFor("the Changes row of Open a surface", () =>
    [...document.querySelectorAll<HTMLElement>(".side-pane-chooser button")].find((button) =>
      button.textContent.startsWith("Changes"),
    ),
  )
).click();
if (state === "offline" || state === "empty") {
  await waitFor("its notice", () => document.querySelector(".changes-notice"));
} else {
  // Every unfolded file's diff draws its lines into the diff library's shadow root.
  await waitFor("every unfolded file's lines", () => {
    const bodies = [...document.querySelectorAll(".changes-file-body")];
    const drawn = bodies.every(
      (body) =>
        body.querySelector(".changes-file-note") !== null ||
        body.querySelector("diffs-container")?.shadowRoot?.querySelector("[data-line]") != null,
    );
    return bodies.length > 0 && drawn ? bodies : null;
  });
}
await markSheetReady();

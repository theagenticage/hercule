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
 * - `?state=empty`: a branch with no change yet;
 * - `?state=comments`: the thread's Review Comments (review-fixture.ts): a
 *   finding, a comment in the file's outdated strip, comments in the next
 *   message as the composer's chips, a queued message's comment, and the
 *   review the user sent, unfolded under its bubble; the pointer rests on a
 *   line, so the gutter shows its "+";
 * - `?state=draft`: the "+" pressed on a line, with a comment being written;
 * - `?state=pull-request`: the thread on its Task, whose pull request is on
 *   the branch (entity-fixture.ts), so its open review threads show in the
 *   margin, placed by their lines: one in the next message, one in its
 *   file's outdated strip, and a count on each file's header.
 *
 * The page takes its theme from `?theme=whitehaven` or `?theme=orient-express`.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as
// its module loads.
import "./fixed-clock";
import { FIX_CHANGES, FIX_CHANGES_EMPTY, FIX_CHANGES_SPLIT } from "./changes-fixture";
import { ENTITY_THREAD } from "./entity-fixture";
import { FIX_THREAD_WITH_COMMENTS } from "./review-fixture";
import { mountThreadSpecimen } from "./shell-page";
import { markSheetReady } from "./sheet-page";
import { STUDIO_MAC } from "./sidebar-fixture";
import { CARD_RECORDS } from "./thread-card-fixture";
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
const commented = state === "comments" || state === "draft";
const overlaid = state === "pull-request";
// Opened while its runner is offline, the tab has read nothing yet.
await mountThreadSpecimen(
  overlaid ? CARD_RECORDS : records,
  overlaid
    ? { ...ENTITY_THREAD, changes }
    : commented
      ? FIX_THREAD_WITH_COMMENTS
      : state === "offline"
        ? FIX_THREAD
        : { ...FIX_THREAD, changes },
);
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

/**
 * Moves the pointer onto the line of the diff of `path` whose new number is
 * `line`, so the gutter shows its "+", and returns the "+".
 */
async function hoverLine(path: string, line: number): Promise<HTMLElement> {
  const host = await waitFor(`the diff of ${path}`, () =>
    document.querySelector(`[data-file-path="${path}"] diffs-container`),
  );
  const row = await waitFor(`line ${String(line)} of ${path}`, () =>
    host.shadowRoot?.querySelector<HTMLElement>(
      `[data-line-type^="change-addition"][data-line="${String(line)}"], [data-line-type="context"][data-line="${String(line)}"]`,
    ),
  );
  const box = row.getBoundingClientRect();
  row.dispatchEvent(
    new PointerEvent("pointermove", {
      bubbles: true,
      composed: true,
      pointerType: "mouse",
      clientX: box.left + 40,
      clientY: box.top + box.height / 2,
    }),
  );
  return waitFor("the gutter's +", () => {
    const button = host.shadowRoot?.querySelector<HTMLElement>("[data-utility-button]");
    return button?.closest<HTMLElement>("[data-gutter-utility-slot]")?.style.visibility === "hidden"
      ? null
      : button;
  });
}

if (overlaid) {
  await waitFor("the pull request's review threads", () =>
    document.querySelector(".changes-file .changes-thread"),
  );
}
if (commented) {
  // The review the user sent with the steered message, unfolded under its bubble.
  (
    await waitFor("the sent review's fold", () =>
      document.querySelector<HTMLElement>(".review-fold"),
    )
  ).click();
  await waitFor("the sent review", () => document.querySelector(".review-sent-card"));
  // The fold held the reader's place; back at the bottom, the composer shows in full.
  const transcript = await waitFor("the transcript", () => document.querySelector(".transcript"));
  while (document.querySelector(".composer.is-scrolled") !== null) {
    transcript.scrollTop = transcript.scrollHeight;
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  await waitFor("the finding's card", () =>
    document.querySelector('.changes-comment[data-state="open"]'),
  );
  const plus = await hoverLine("src/checkout/card-errors.ts", 4);
  if (state === "draft") {
    // The library's "+" starts a press on the pointer's down and ends it on the pointer's up, on the document.
    const box = plus.getBoundingClientRect();
    const press = {
      bubbles: true,
      composed: true,
      pointerType: "mouse",
      pointerId: 1,
      button: 0,
      clientX: box.left + box.width / 2,
      clientY: box.top + box.height / 2,
    };
    plus.dispatchEvent(new PointerEvent("pointerdown", press));
    document.dispatchEvent(new PointerEvent("pointerup", press));
    const field = await waitFor("the comment's field", () =>
      document.querySelector<HTMLTextAreaElement>(".changes-form-field"),
    );
    // Through the element's own setter, as typing does, so React sees the new text.
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      field,
      "Say which card error this is, for support.",
    );
    field.dispatchEvent(new Event("input", { bubbles: true }));
  }
}
await markSheetReady();

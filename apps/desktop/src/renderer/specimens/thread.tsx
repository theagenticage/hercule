/**
 * The thread specimen: the app's real shell with the Fix thread open, drawn
 * from the records in thread-fixture.ts. `capture:ui` captures it and
 * `ui:metrics` measures it.
 *
 * The page takes its theme from `?theme=whitehaven` or `?theme=orient-express`.
 * With `?state=scrolled`, it scrolls the transcript 42% of the way down (see
 * `computeScrolledTop`), and the composer shrinks as it does when the user
 * scrolls there. With `?state=warning`, the thread shows two
 * runtime warnings and a runtime error among its work. With
 * `?state=runtime-notices`, it shows runtime notices, a step the runner could not map
 * and a finished compaction among its work, and `?state=compacting` shows a
 * compaction that is still running. With
 * `?state=steps`, the first stretch holds a web search, a page fetch, the
 * agent's todo list ("Tasks 2/5"), a wait, a generated image, a plan with
 * its text, a read that returned text and a command that failed, for what an
 * open stretch draws. With
 * `?state=senders`, other agents' messages are in its transcript and its
 * queue: a thread's, an assistant's and one from a session the user cannot
 * read, beside the user's own steered message. With
 * `?state=permission`, the thread waits on no agent Request and the dock
 * shows a Permission Request instead; `?state=permissions` opens two, so the
 * pager shows, `?state=permission-scrolled` shrinks the composer, as
 * `?state=scrolled` does, `?state=permission-unnamed` fails to read the
 * profiles, so "Add to profile" names none and cannot be given, and
 * `?state=permission-long-profile` names a profile of 128 characters with no
 * space, which the answer's line wraps. These states are for a check by eye. With
 * `?state=syncing`, the thread was opened from its
 * saved copy and the read that brings it up to date never answers, so the
 * header says "Syncing…" once 400 ms have passed. With `?state=long`, the thread has finished three turns of
 * long messages, with headings, lists, code and a link, enough to fill about
 * three windows of 900 px, and waits on nothing; the transcript opens at its
 * bottom. With `?state=question`, the thread waits on a Request of two
 * questions, so the composer answers instead of sending a message: the page
 * answers the first question and steps to the second, and types a short answer
 * in the composer's field, as a user would. With `?state=archived`, the thread
 * is archived: it has no row in the sidebar, and a line with a New thread
 * button takes the composer's place. This state is for a check by eye. With
 * `?state=thinking`, the thread's turn shows what the agent thought: the page
 * opens a stretch of reasoning alone, which reads "Thought for 3s", and a
 * mixed stretch with its "Thought" row open, then scrolls to the top. This
 * state is for a check by eye too. With `?state=images`, the thread checked
 * its fix by eye: the specimen opens its second stretch and every step there
 * that returned images, a stored one, two from one tool call, one whose read
 * fails and one that was too large to keep, for a check by eye.
 */
// The fixed clock comes first: the app's age clock reads the time as soon as
// its module loads.
import "./fixed-clock";
import {
  ARCHIVED_PAGE_RECORDS,
  buildFixThreadWithPermissionRequests,
  FIX_THREAD,
  FIX_THREAD_ARCHIVED,
  FIX_THREAD_ASKING_QUESTIONS,
  FIX_THREAD_COMPACTING,
  FIX_THREAD_WITH_RUNTIME_NOTICES,
  FIX_THREAD_WITH_RESULTS,
  FIX_THREAD_WITH_SCREENSHOTS,
  FIX_THREAD_WITH_SENDERS,
  FIX_THREAD_WITH_WARNINGS,
  FIX_THREAD_THINKING,
  SENDERS_PAGE_RECORDS,
  THREAD_PAGE_RECORDS,
} from "./thread-fixture";
import { FIX_THREAD_LONG } from "./thread-long-fixture";
import { mountThreadSpecimen, type ThreadScreenRecords } from "./shell-page";
import { computeScrolledTop, markSheetReady } from "./sheet-page";

/**
 * Scrolls the transcript away from its bottom, to the top `computeTop`
 * returns for it, and returns once the composer has shrunk. Fails when the
 * page has no transcript.
 */
async function scrollTranscriptAway(computeTop: (transcript: Element) => number): Promise<void> {
  const transcript = document.querySelector(".transcript");
  if (transcript === null) throw new Error("The thread specimen draws no transcript.");
  // A reader scrolls only once the page has been drawn. By then the
  // transcript has noted that it opened at the bottom, so the scroll below
  // counts as a scroll up, which is what shrinks the composer.
  for (let frame = 0; frame < 2; frame += 1) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  // The composer shrinks after the scroll event, which arrives with a later
  // frame. The scroll is made again on each frame until then, because a
  // late change in the page's height can make the transcript follow its
  // bottom again before that event arrives.
  while (document.querySelector(".composer.is-scrolled") === null) {
    transcript.scrollTop = computeTop(transcript);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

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
      throw new Error(`The thread specimen never drew ${selector}. Check the page's console.`);
    }
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

/**
 * Answers the first question of the open Request by picking its first
 * option, steps to the second question with the composer's Next button, and
 * types `ownAnswer` in the composer's field. Fails when the dock or the
 * composer lacks one of them.
 */
async function answerFirstQuestionAndTypeSecond(ownAnswer: string): Promise<void> {
  (await waitForElement(".dock-option input")).click();
  // The step button is off until the pick has been drawn.
  const next = await waitForElement(
    '.composer-step button.btn--accent:not([aria-disabled="true"])',
  );
  next.click();
  while (
    document.querySelector(".dock-question-place")?.textContent?.startsWith("Question 2") !== true
  ) {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
  const field = await waitForElement(".composer-field [contenteditable]");
  field.focus();
  // The field is a rich-text editor. Inserting text goes through the editing
  // command, so the editor sees the same input a typed word makes.
  if (!document.execCommand("insertText", false, ownAnswer)) {
    throw new Error("The composer's field took no text.");
  }
}

/**
 * Mounts the shell with `thread` open and its session in the sidebar, so the
 * sidebar draws the same Requests the thread does.
 */
async function mountWithSidebarSession(thread: ThreadScreenRecords): Promise<void> {
  await mountThreadSpecimen(
    {
      ...THREAD_PAGE_RECORDS,
      threads: THREAD_PAGE_RECORDS.threads.map((each) =>
        each.id === thread.session.id ? thread.session : each,
      ),
    },
    thread,
  );
}

/**
 * Opens the first two work stretches of the transcript, then the first
 * "Thought" row of the second, as a reader would click them. Fails when the
 * transcript draws fewer stretches or no such row.
 */
async function openThinking(): Promise<void> {
  const click = async (element: Element | undefined, what: string): Promise<void> => {
    if (!(element instanceof HTMLElement)) throw new Error(`The thread specimen draws no ${what}.`);
    element.click();
    await new Promise((resolve) => requestAnimationFrame(resolve));
  };
  const listDividers = () => [...document.querySelectorAll("button.worked")];
  await click(listDividers()[0], "stretch of reasoning alone");
  await click(listDividers()[1], "mixed stretch");
  const thought = [...document.querySelectorAll("button.work-row")].find((row) =>
    row.textContent?.startsWith("Thought"),
  );
  await click(thought, "Thought row");
}

/**
 * Opens the second work stretch of the transcript, then each row in it that
 * returned images, as a reader would click them: the first read, the
 * screenshot tool's call, and the "Read 2 files" group with both its reads.
 * Fails when the transcript draws no such stretch or row.
 */
async function openScreenshots(): Promise<void> {
  const clickRow = async (name: string): Promise<void> => {
    const row = [...document.querySelectorAll<HTMLElement>("button.work-row")].find(
      (each) => each.getAttribute("aria-label")?.startsWith(name) === true,
    );
    if (row === undefined) throw new Error(`The thread specimen draws no row ${name}.`);
    row.click();
    await new Promise((resolve) => requestAnimationFrame(resolve));
  };
  const stretch = document.querySelectorAll<HTMLElement>("button.worked")[1];
  if (stretch === undefined) throw new Error("The thread specimen draws no second stretch.");
  stretch.click();
  await new Promise((resolve) => requestAnimationFrame(resolve));
  await clickRow("Read, /tmp/checkout-shots/declined-before-fix.png");
  await clickRow("playwright/browser_take_screenshot");
  await clickRow("Read 2 files");
  await clickRow("Read, /tmp/checkout-shots/receipt.png");
  await clickRow("Read, /tmp/checkout-shots/checkout-full-page.png");
}

const state = new URLSearchParams(location.search).get("state");
if (state === "senders") {
  await mountThreadSpecimen(SENDERS_PAGE_RECORDS, FIX_THREAD_WITH_SENDERS);
} else if (state?.startsWith("permission") === true) {
  const withRequests = buildFixThreadWithPermissionRequests(state === "permissions");
  const thread =
    state === "permission-unnamed"
      ? { ...withRequests, profiles: null }
      : state === "permission-long-profile"
        ? {
            ...withRequests,
            profiles: (withRequests.profiles ?? []).map((profile) => ({
              ...profile,
              name: "staging_release_".repeat(8),
            })),
          }
        : withRequests;
  await mountWithSidebarSession(thread);
} else if (state === "long") {
  await mountWithSidebarSession(FIX_THREAD_LONG);
} else if (state === "question") {
  await mountWithSidebarSession(FIX_THREAD_ASKING_QUESTIONS);
  await answerFirstQuestionAndTypeSecond("Cards only, but open an issue for Apple Pay");
} else if (state === "archived") {
  await mountThreadSpecimen(ARCHIVED_PAGE_RECORDS, FIX_THREAD_ARCHIVED);
} else if (state === "thinking") {
  await mountThreadSpecimen(THREAD_PAGE_RECORDS, FIX_THREAD_THINKING);
  await openThinking();
} else if (state === "images") {
  await mountThreadSpecimen(THREAD_PAGE_RECORDS, FIX_THREAD_WITH_SCREENSHOTS);
  await openScreenshots();
} else if (state === "syncing") {
  await mountThreadSpecimen(THREAD_PAGE_RECORDS, { ...FIX_THREAD, syncing: true });
} else {
  await mountThreadSpecimen(
    THREAD_PAGE_RECORDS,
    state === "warning"
      ? FIX_THREAD_WITH_WARNINGS
      : state === "runtime-notices"
        ? FIX_THREAD_WITH_RUNTIME_NOTICES
        : state === "compacting"
          ? FIX_THREAD_COMPACTING
          : state === "steps"
            ? FIX_THREAD_WITH_RESULTS
            : FIX_THREAD,
  );
}
if (state === "scrolled") {
  // 42% of the way down, so every capture scrolls to the same place.
  await scrollTranscriptAway(computeScrolledTop);
} else if (state === "permission-scrolled" || state === "thinking") {
  // The Fix thread without its agent Request overflows the window by only a
  // few lines, so a scroll part of the way could land close enough to the
  // bottom to count as at the bottom. The top is always far enough away.
  await scrollTranscriptAway(() => 0);
}
await markSheetReady();

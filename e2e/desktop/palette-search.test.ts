/**
 * Tests the ⌘K palette's "In transcripts" section in the packaged app (spec
 * 17, §The command palette), signed in to a real controller whose thread runs
 * a scripted transcript:
 *
 * - a typed prefix of a word that only an early message of a long thread
 *   holds lists that thread under "In transcripts", with its title and an
 *   excerpt whose matched word is marked;
 * - the controller's answer does not take the selection from the pinned
 *   "New thread: …" row, so ↑ selects the passage, and ⏎ on it opens the
 *   thread there: the block of the message carries `data-landed` while it is
 *   inside the transcript's visible part, far above the bottom the thread
 *   opens at;
 * - the page removes the `position` param once it has landed. The desktop
 *   app's memory history keeps the URL out of a test's reach, so the test
 *   proves it by asking again: a param that stayed would make the second ⏎
 *   open the same URL, which jumps nowhere.
 *
 * `data-landed` shows for about 1.5 seconds and a loaded machine can poll
 * past it, so the test records it from a `MutationObserver` in the page, at
 * the moment it is set.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import {
  arrangeFleet,
  chooseMenuItem,
  focusWindow,
  keepWindowOnTop,
  openSignedIn,
  readOpenThreadTitle,
} from "./harness";
import { SHORT_REPLY, TRANSCRIPT_SELECTOR } from "./thread-helpers";

const TITLE = "Plan the harvest route for the orchard";
/** The word only the thread's third row holds, and the prefix the test types of it. */
const WORD = "marmalade";
const PREFIX = "marm";
const PASSAGE_MESSAGE =
  `Before the route, I counted the jars in the cellar. The ${WORD} labels are faded, ` +
  "so the shelf needs new ones before the crates go out.";
/** How many reply and command pairs follow the passage: enough to fill the window many times. */
const FILLER_TURNS = 30;

/** What the page records the first time a block carries `data-landed`. */
interface Landing {
  readonly mark: string | null;
  readonly text: string;
  /** The block's top and bottom, as pixels from the transcript's top edge. */
  readonly blockTop: number;
  readonly blockBottom: number;
  readonly viewportHeight: number;
}

/** Returns the palette's dialog, its field and the rows of its "In transcripts" group. */
function locatePalette(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Search", exact: true });
  return {
    dialog,
    field: dialog.getByRole("combobox", { name: "Search" }),
    passages: dialog.getByRole("group", { name: "In transcripts" }).getByRole("option"),
  };
}

/**
 * Makes the page record the first block that carries `data-landed` from now
 * on, in `globalThis.landing`, with where the block is at that moment.
 */
function recordLanding(selector: string): void {
  const target = globalThis as typeof globalThis & { landing?: Landing | null };
  target.landing = null;
  const observer = new MutationObserver(() => {
    const block = document.querySelector("[data-landed]");
    const scroller = document.querySelector(selector);
    if (block === null || scroller === null || target.landing !== null) return;
    const blockBox = block.getBoundingClientRect();
    const scrollerBox = scroller.getBoundingClientRect();
    target.landing = {
      mark: block.getAttribute("data-landed"),
      text: block.textContent ?? "",
      blockTop: blockBox.top - scrollerBox.top,
      blockBottom: blockBox.bottom - scrollerBox.top,
      viewportHeight: scroller.clientHeight,
    };
    observer.disconnect();
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-landed"],
  });
}

/** Reads what `recordLanding` recorded, or null while no block has landed. */
function readLanding(): Landing | null {
  return (globalThis as typeof globalThis & { landing?: Landing | null }).landing ?? null;
}

describe("the command palette, searching transcripts", () => {
  it("lists a thread by a word in its transcript, and ⏎ opens the thread at that passage, twice", async () => {
    const { url, fleet, client } = await arrangeFleet();
    const runner = await fleet.enlistRunner("studio");
    const { thread, played } = await fleet.spawnScriptedThread({ runner, prompt: TITLE }, [
      { kind: "message", text: PASSAGE_MESSAGE, deltaMs: 0 },
      ...Array.from({ length: FILLER_TURNS }, (_, turn) => [
        { kind: "command" as const, command: `pnpm test shard-${String(turn)}` },
        { kind: "message" as const, text: SHORT_REPLY, deltaMs: 0 },
      ]).flat(),
      { kind: "end", state: "completed" },
    ]);
    await played;
    // The script has many steps, and the controller can still be taking them
    // in when the last one is played, longer than `waitForStatus` waits.
    await expect
      .poll(async () => (await client.session.read({ params: { id: thread.id } })).status, {
        timeout: 30_000,
      })
      .toBe("idle");

    const { app, page } = await openSignedIn(url);
    await keepWindowOnTop(app);
    await focusWindow(app);
    const { dialog, field, passages } = locatePalette(page);
    const transcript = page.locator(TRANSCRIPT_SELECTOR);

    /** Opens the palette, types the prefix, and returns once the thread's passage row is selected. */
    const findPassage = async () => {
      await chooseMenuItem(app, "Go", "Search…");
      await dialog.waitFor();
      // The field has the focus before the text goes in, or the first letters are lost.
      await expect.poll(() => field.evaluate((node) => node === document.activeElement)).toBe(true);
      await field.fill(PREFIX);
      // The section shows after a typing pause and the controller's answer.
      await passages.first().waitFor();
      expect(await passages.count()).toBe(1);
      const row = passages.first();
      expect(await row.locator(".palette-title").textContent()).toBe(TITLE);
      expect(await row.locator(".palette-excerpt").textContent()).toContain(WORD);
      expect(await row.locator("mark").allTextContents()).toEqual([PREFIX]);
      // The selection is pinned to the row that was first when the key went
      // down, "New thread: …", and the controller's answer does not take it.
      // So ⏎ would start a thread: the test moves up to the passage first.
      const newThread = dialog.getByRole("option").last();
      await expect.poll(() => newThread.getAttribute("aria-selected")).toBe("true");
      await page.keyboard.press("ArrowUp");
      await expect.poll(() => row.getAttribute("aria-selected")).toBe("true");
    };

    await findPassage();
    await page.evaluate(recordLanding, TRANSCRIPT_SELECTOR);
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await transcript.waitFor();
    expect(await readOpenThreadTitle(page)).toBe(TITLE);

    /** Waits for the landing the page recorded, and checks the block is the passage, in view. */
    const expectLandedOnPassage = async () => {
      await expect.poll(() => page.evaluate(readLanding)).not.toBeNull();
      const landing = (await page.evaluate(readLanding))!;
      expect(landing.mark).toBe("shown");
      expect(landing.text).toContain(WORD);
      expect(landing.blockTop).toBeGreaterThanOrEqual(-1);
      expect(landing.blockBottom).toBeLessThanOrEqual(landing.viewportHeight + 1);
    };
    await expectLandedOnPassage();
    // The jump was real: the transcript is many windows tall and the thread
    // opened at its end, so the view is far from it now.
    const { gap, height, viewport } = await transcript.evaluate((area) => ({
      gap: area.scrollHeight - area.clientHeight - area.scrollTop,
      height: area.scrollHeight,
      viewport: area.clientHeight,
    }));
    expect(height).toBeGreaterThan(viewport * 4);
    expect(gap).toBeGreaterThan(viewport * 2);
    // The mark leaves by itself.
    await expect.poll(() => page.locator("[data-landed]").count()).toBe(0);

    // Back at the end, the same search jumps again. It does so only when the
    // page took `position` out of the URL the first time.
    await transcript.evaluate((area) => area.scrollTo(0, area.scrollHeight));
    await expect
      .poll(() =>
        transcript.evaluate((area) => area.scrollHeight - area.clientHeight - area.scrollTop),
      )
      .toBeLessThan(2);
    await findPassage();
    await page.evaluate(recordLanding, TRANSCRIPT_SELECTOR);
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await expectLandedOnPassage();
  });
});

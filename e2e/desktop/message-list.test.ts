/**
 * Tests the desktop app's message list (`useMessageList`) in a real browser,
 * on the bare list of the specimen page message-list.html: what jsdom cannot
 * show, because it has no layout, no clamping of the scroll position and no
 * scroll events of its own.
 *
 * - A block that gets shorter while the list follows the bottom makes the
 *   browser clamp the view. When a second block grows before that clamp's
 *   scroll event arrives, the event reads as a scroll up away from the
 *   bottom. The list must keep following.
 * - A reader who scrolls up, with the wheel or Page Up, while the content
 *   grows leaves the bottom and stays where they scrolled to.
 *
 * It sits beside the desktop tests because it needs what they have: Playwright
 * on Node and its headless Chromium (run `pnpm exec playwright install
 * chromium` once if it is missing). It needs no build: the specimen server
 * serves the page from source.
 */
import { chromium, type Browser, type Page } from "playwright";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { startSpecimenServer, type SpecimenServer } from "../../apps/desktop/scripts/sheet-server";

let server: SpecimenServer;
let browser: Browser;

beforeAll(async () => {
  server = await startSpecimenServer();
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

/** The list's scrolling element. */
const LIST = '[aria-label="Transcript"]';

/** Opens the specimen page in a page of its own, closed when the test finishes, once the list is open at the bottom. */
async function openList(): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  onTestFinished(() => context.close());
  const page = await context.newPage();
  await page.goto(`${server.specimensUrl}message-list.html`, { timeout: 180_000 });
  await page.waitForSelector("html[data-ready]");
  return page;
}

/** Waits until the page has drawn `count` frames. */
async function waitForFrames(page: Page, count: number): Promise<void> {
  await page.evaluate(async (frames) => {
    for (let frame = 0; frame < frames; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
  }, count);
}

/** Returns whether the list reported that it follows the bottom. */
const readFollowing = (page: Page): Promise<string | null> =>
  page.locator("html").getAttribute("data-following");

/** Returns how far above the bottom the view is, in pixels. */
const readGapAboveBottom = (page: Page): Promise<number> =>
  page.locator(LIST).evaluate((list) => list.scrollHeight - list.clientHeight - list.scrollTop);

/**
 * Makes the last block grow by 22px, a wrapped line, each time the list
 * scrolls, just before the list reads the scroll. That is when content that
 * arrives between two frames, as a streaming reply's text does, changes the
 * list's height: after the frame that drew the scroll, and before its scroll
 * event.
 */
async function growOnEveryScroll(page: Page): Promise<void> {
  await page.evaluate(() => {
    const block = document.querySelector<HTMLElement>('[data-block="39"]')!;
    document.addEventListener(
      "scroll",
      () => {
        block.style.height = `${parseFloat(block.style.height) + 22}px`;
      },
      { capture: true },
    );
  });
}

describe("the message list", () => {
  it("keeps following the bottom when a clamp's scroll event arrives after the next block grew", async () => {
    const page = await openList();
    expect(await readFollowing(page)).toBe("true");

    const firstEvent = await page.evaluate(async (selector) => {
      const list = document.querySelector<HTMLElement>(selector)!;
      // Read in the capture phase, before the list's own listener can move the view.
      const seen = new Promise<{ moved: number; gap: number }>((resolve) => {
        const top = list.scrollTop;
        document.addEventListener(
          "scroll",
          () => {
            resolve({
              moved: list.scrollTop - top,
              gap: list.scrollHeight - list.clientHeight - list.scrollTop,
            });
          },
          { capture: true, once: true },
        );
      });
      const shrinking = document.querySelector<HTMLElement>('[data-block="38"]')!;
      shrinking.style.height = `${parseFloat(shrinking.style.height) - 132}px`;
      // A read of the layout between the two changes, such as the artifact
      // frame's read of its width when a page reports its height: the
      // browser clamps the view to the shorter content here, outside any
      // resize observer.
      void list.scrollHeight;
      const growing = document.querySelector<HTMLElement>('[data-block="39"]')!;
      growing.style.height = `${parseFloat(growing.style.height) + 19}px`;
      return seen;
    }, LIST);
    // What makes the case: the event shows the view moved up, 19px above the bottom.
    expect(firstEvent.moved).toBeCloseTo(-132, 0);
    expect(firstEvent.gap).toBeCloseTo(19, 0);

    await waitForFrames(page, 3);
    expect(await readFollowing(page)).toBe("true");
    expect(await readGapAboveBottom(page)).toBeLessThan(1);
  });

  it("lets go of the bottom on a wheel turn up while the content grows", async () => {
    const page = await openList();
    const box = (await page.locator(LIST).boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await growOnEveryScroll(page);
    await page.mouse.wheel(0, -600);
    await expect.poll(() => readFollowing(page)).toBe("false");
    await waitForFrames(page, 3);
    expect(await readGapAboveBottom(page)).toBeGreaterThan(300);
  });

  it("lets go of the bottom on Page Up while the content grows", async () => {
    const page = await openList();
    // A click in the list makes it the one the keyboard scrolls, with nothing focused.
    await page.locator('[data-block="39"]').click();
    await growOnEveryScroll(page);
    await page.keyboard.press("PageUp");
    await expect.poll(() => readFollowing(page)).toBe("false");
    await waitForFrames(page, 3);
    expect(await readGapAboveBottom(page)).toBeGreaterThan(300);
  });
});

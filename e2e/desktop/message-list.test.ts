/**
 * Tests the desktop app's message list (`useMessageList`) in a real browser,
 * on the bare list of the specimen page message-list.html: what jsdom cannot
 * show, because it has no layout, no clamping of the scroll position and no
 * scroll events of its own.
 *
 * - A block that gets shorter while the list follows the bottom makes the
 *   browser clamp the view. When a second block grows before that clamp's
 *   scroll event arrives, the event reads as a scroll up away from the
 *   bottom. The list must keep following, also when the reader focused a
 *   control or turned the wheel a while before without that scrolling the
 *   list.
 * - A reader who scrolls up, with the wheel or Page Up, while the content
 *   grows leaves the bottom and stays where they scrolled to, also while a
 *   reply streams and the list puts the view back at the bottom on every
 *   frame. Page Up in the composer, in a field or in an output that scrolls
 *   inside a block, and Shift+Space on a button, which presses it, leave the
 *   list following. Sending a message follows the bottom again.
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

/**
 * Makes block 38 shorter by 132px and then block 39 taller by 19px in one
 * task, with a read of the layout between them, such as the artifact frame's
 * read of its width when a page reports its height: the browser clamps the
 * view to the shorter content at the read, outside any resize observer, and
 * the clamp's scroll event arrives after the growth. Returns what that event
 * shows, read in the capture phase before the list's own listener can move
 * the view: how far the view moved, and how far above the bottom it is.
 */
const clampThenGrow = (page: Page): Promise<{ moved: number; gap: number }> =>
  page.evaluate(async (selector) => {
    const list = document.querySelector<HTMLElement>(selector)!;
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
    void list.scrollHeight;
    const growing = document.querySelector<HTMLElement>('[data-block="39"]')!;
    growing.style.height = `${parseFloat(growing.style.height) + 19}px`;
    return seen;
  }, LIST);

/**
 * Makes the last block grow by 22px twenty times, a frame apart, and waits
 * until the list has followed each growth to the bottom: twenty scroll
 * events at the bottom, as a reply that streams for a while brings.
 */
async function followTwentyGrowths(page: Page): Promise<void> {
  for (let growth = 0; growth < 20; growth++) {
    await page.evaluate(() => {
      const block = document.querySelector<HTMLElement>('[data-block="39"]')!;
      block.style.height = `${parseFloat(block.style.height) + 22}px`;
    });
    await waitForFrames(page, 2);
    expect(await readGapAboveBottom(page)).toBeLessThan(1);
  }
}

/**
 * Makes the last block grow by 22px, a wrapped line, on every frame, as a
 * streaming reply does. The list, while it follows, puts the view back at the
 * bottom after each of those layouts.
 */
async function growOnEveryFrame(page: Page): Promise<void> {
  await page.evaluate(() => {
    const block = document.querySelector<HTMLElement>('[data-block="39"]')!;
    const grow = (): void => {
      block.style.height = `${parseFloat(block.style.height) + 22}px`;
      requestAnimationFrame(grow);
    };
    grow();
  });
}

/** Returns how far the view moves over the next three frames, in pixels. */
const readMoveOverThreeFrames = (page: Page): Promise<number> =>
  page.locator(LIST).evaluate(async (list) => {
    const top = list.scrollTop;
    for (let frame = 0; frame < 3; frame++) {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    return Math.abs(list.scrollTop - top);
  });

describe("the message list", () => {
  it("keeps following the bottom when a clamp's scroll event arrives after the next block grew", async () => {
    const page = await openList();
    expect(await readFollowing(page)).toBe("true");

    const firstEvent = await clampThenGrow(page);
    // What makes the case: the event shows the view moved up, 19px above the bottom.
    expect(firstEvent.moved).toBeCloseTo(-132, 0);
    expect(firstEvent.gap).toBeCloseTo(19, 0);

    await waitForFrames(page, 3);
    expect(await readFollowing(page)).toBe("true");
    expect(await readGapAboveBottom(page)).toBeLessThan(1);
  });

  it("keeps following through a later clamp after the focus moved to a control already in view", async () => {
    const page = await openList();
    await page.evaluate(() => {
      document.querySelector('[data-block="39"]')!.append(document.createElement("button"));
    });
    await page.locator('[data-block="39"] button').focus();
    await followTwentyGrowths(page);

    await clampThenGrow(page);
    await waitForFrames(page, 3);
    expect(await readFollowing(page)).toBe("true");
    expect(await readGapAboveBottom(page)).toBeLessThan(1);
  });

  it("keeps following through a later clamp after a wheel turn up scrolled only an output inside a block", async () => {
    const page = await openList();
    await page.evaluate(() => {
      const output = document.createElement("div");
      output.dataset.output = "";
      output.style.cssText = "height: 100px; overflow-y: auto";
      output.append(Object.assign(document.createElement("div"), { style: "height: 400px" }));
      document.querySelector('[data-block="39"]')!.append(output);
      output.scrollTop = output.scrollHeight;
    });
    const box = (await page.locator("[data-output]").boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -100);
    await expect
      .poll(() => page.locator("[data-output]").evaluate((output) => output.scrollTop))
      .toBeLessThan(300);
    expect(await readGapAboveBottom(page)).toBeLessThan(1);
    await followTwentyGrowths(page);

    await clampThenGrow(page);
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
    // Until the key's smooth scroll is over.
    await expect.poll(() => readMoveOverThreeFrames(page)).toBe(0);
    expect(await readFollowing(page)).toBe("false");
    expect(await readGapAboveBottom(page)).toBeGreaterThan(300);
  });

  it("lets go of a streaming reply on Page Up and keeps the reader where the key took them", async () => {
    const page = await openList();
    // A click in the list makes it the one the keyboard scrolls, with nothing focused.
    await page.locator('[data-block="39"]').click();
    await growOnEveryFrame(page);
    await waitForFrames(page, 3);
    expect(await readFollowing(page)).toBe("true");
    expect(await readGapAboveBottom(page)).toBeLessThan(1);

    await page.keyboard.press("PageUp");
    // Until the key's smooth scroll is over.
    await expect.poll(() => readMoveOverThreeFrames(page)).toBe(0);
    expect(await readFollowing(page)).toBe("false");
    expect(await readGapAboveBottom(page)).toBeGreaterThan(300);
    // The reply keeps growing below, and the view stays where the key took the reader.
    expect(await readMoveOverThreeFrames(page)).toBe(0);
  });

  it("keeps following a streaming reply when Page Up and Arrow Up are pressed in the composer", async () => {
    const page = await openList();
    await page.locator('[data-block="39"]').click();
    await page.getByLabel("Reply").click();
    await growOnEveryFrame(page);
    await page.keyboard.press("PageUp");
    await page.keyboard.press("ArrowUp");
    await waitForFrames(page, 5);
    expect(await readFollowing(page)).toBe("true");
    expect(await readGapAboveBottom(page)).toBeLessThan(1);
  });

  it("keeps following a streaming reply when Page Up goes to a field or an output inside a block", async () => {
    const page = await openList();
    // The field and the output sit at the foot of the block that grows, so they
    // stay in view however many frames the reply grows before the focus moves
    // to the field. A field above the view would make the focus scroll the list
    // up to reveal it, which lets go of the bottom on purpose.
    await page.evaluate(() => {
      const block = document.querySelector<HTMLElement>('[data-block="39"]')!;
      const foot = document.createElement("div");
      foot.style.cssText = "position: absolute; inset: auto 0 0 0";
      foot.append(Object.assign(document.createElement("input"), { ariaLabel: "Answer" }));
      const output = document.createElement("div");
      output.dataset.output = "";
      output.style.cssText = "height: 60px; overflow-y: auto";
      output.append(Object.assign(document.createElement("div"), { style: "height: 400px" }));
      foot.append(output);
      block.style.position = "relative";
      block.append(foot);
      output.scrollTop = output.scrollHeight;
    });
    // A click in the output makes it the box the keyboard scrolls, with nothing focused.
    await page.locator("[data-output]").click();
    await growOnEveryFrame(page);

    await page.keyboard.press("PageUp");
    await expect
      .poll(() => page.locator("[data-output]").evaluate((output) => output.scrollTop))
      .toBeLessThan(300);
    expect(await readFollowing(page)).toBe("true");
    expect(await readGapAboveBottom(page)).toBeLessThan(1);

    await page.getByLabel("Answer").focus();
    await page.keyboard.press("PageUp");
    await page.keyboard.press("ArrowUp");
    await waitForFrames(page, 5);
    expect(await readFollowing(page)).toBe("true");
    expect(await readGapAboveBottom(page)).toBeLessThan(1);
  });

  it("keeps following when Shift+Space presses a button in a block, and lets go on Page Up from it", async () => {
    const page = await openList();
    await page.evaluate(() => {
      const button = Object.assign(document.createElement("button"), { textContent: "Copy code" });
      button.addEventListener("click", () => {
        button.dataset.pressed = "";
      });
      document.querySelector('[data-block="39"]')!.append(button);
    });
    await growOnEveryFrame(page);

    // Chromium presses a focused button on Shift+Space and scrolls nothing.
    await page.getByRole("button", { name: "Copy code" }).focus();
    await page.keyboard.press("Shift+Space");
    await expect.poll(() => page.locator("[data-pressed]").count()).toBe(1);
    await waitForFrames(page, 5);
    expect(await readFollowing(page)).toBe("true");
    expect(await readGapAboveBottom(page)).toBeLessThan(1);

    // Page Up from the same button scrolls the list.
    await page.keyboard.press("PageUp");
    await expect.poll(() => readMoveOverThreeFrames(page)).toBe(0);
    expect(await readFollowing(page)).toBe("false");
    expect(await readGapAboveBottom(page)).toBeGreaterThan(300);
  });

  it("follows again on Send when the list let go of the bottom without the view moving", async () => {
    const page = await openList();
    await page.locator('[data-block="39"]').click();
    // A Page Up the browser does not act on, as a script's is: the list lets
    // go of the bottom at the key, and the view stays where it is.
    await page.evaluate(() => {
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "PageUp", bubbles: true }));
    });
    expect(await readFollowing(page)).toBe("false");

    await page.getByRole("button", { name: "Send" }).click();
    expect(await readFollowing(page)).toBe("true");
    await growOnEveryFrame(page);
    await waitForFrames(page, 3);
    expect(await readGapAboveBottom(page)).toBeLessThan(1);
  });
});

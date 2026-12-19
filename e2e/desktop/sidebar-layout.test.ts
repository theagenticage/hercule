/**
 * Tests the sidebar's layout in the packaged app, signed in to a real
 * controller: dragging its edge, a
 * double-click on the edge, hiding and showing it from the menu and its
 * buttons, and the layout kept across a relaunch.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { readSettings, RUNS_ON_MAC } from "../../apps/desktop/scripts/packaged-app";
import {
  arrangeFleet,
  chooseMenuItem,
  keepWindowOnTop,
  launchForTest,
  openSignedIn,
} from "./harness";

/** The shortcut the sidebar's Hide and Show buttons name, as this platform writes it. */
const TOGGLE_KEY = RUNS_ON_MAC ? "⌘B" : "Ctrl+B";

/**
 * Returns the sidebar's drawn width, its rail's 44px with it, and whether
 * the shell shows it, as the page lays them out: a list 272px wide is drawn
 * 316px wide.
 */
const readSidebar = (page: Page) =>
  page.evaluate(() => {
    const shell = document.querySelector<HTMLElement>(".app")!;
    return {
      state: shell.dataset["sidebar"],
      width: Math.round(document.querySelector(".side-slot")!.getBoundingClientRect().width),
    };
  });

/**
 * Drags the sidebar's edge from where it is by `dx` pixels, in steps, as a hand does.
 *
 * It waits until the page has taken hold of the edge before it moves, which a
 * hand does without thinking. The page handles a press some time after the
 * press is sent, and on a busy machine that is long enough for the whole drag
 * to be sent first. The page then asks for the pointer after the button is
 * up, is refused, and the drag changes nothing.
 */
const dragEdge = async (page: Page, dx: number): Promise<void> => {
  const box = (await page.getByRole("separator", { name: "Resize the sidebar" }).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.waitForFunction(
    () => document.querySelector<HTMLElement>(".app")!.dataset["resizing"] !== undefined,
  );
  await page.mouse.move(x + dx, y, { steps: 8 });
  await page.mouse.up();
  // The page ends the drag, and stores the new layout, some time after the
  // button is released. The next drag starts from the stored layout.
  await page.waitForFunction(
    () => document.querySelector<HTMLElement>(".app")!.dataset["resizing"] === undefined,
  );
};

describe("the sidebar's layout", () => {
  it("resizes by its edge, hides and shows, and keeps its layout across a relaunch", async () => {
    const { url } = await arrangeFleet();
    const first = await openSignedIn(url);
    const { app, page } = first;
    // Other apps of the suite share the screen. One that takes the focus in
    // the middle of a drag makes the window lose the pointer, and the drag
    // changes nothing.
    await keepWindowOnTop(app);
    await expect.poll(() => readSettings(first.userDataDir)["token"]).toBeTypeOf("string");
    expect(await readSidebar(page)).toEqual({ state: "open", width: 316 });

    // The edge runs through the 52px drag strip, so it must opt out of it:
    // macOS hands a press in a drag region to the window, to move it, before
    // the page sees it, which Playwright's events would not notice.
    const handle = page.getByRole("separator", { name: "Resize the sidebar" });
    expect((await handle.boundingBox())!.y).toBeLessThan(52);
    expect(
      await handle.evaluate((element) =>
        getComputedStyle(element).getPropertyValue("-webkit-app-region"),
      ),
    ).toBe("no-drag");

    // Each drag starts from where the edge is, so the next one waits until
    // the page has laid the sidebar out at its new width. A drag that starts
    // before then misses the edge.
    await dragEdge(page, 60);
    await expect.poll(() => readSidebar(page)).toEqual({ state: "open", width: 376 });
    // Past the widest width, the sidebar stops at it.
    await dragEdge(page, 400);
    await expect.poll(() => readSidebar(page)).toEqual({ state: "open", width: 464 });

    await handle.dblclick();
    await expect.poll(() => readSidebar(page)).toEqual({ state: "open", width: 316 });

    // Let go far enough left, the sidebar hides, and opens again at the
    // width it had before the drag.
    await dragEdge(page, 40);
    await expect.poll(() => readSidebar(page)).toEqual({ state: "open", width: 356 });
    await dragEdge(page, -200);
    await expect.poll(() => readSidebar(page)).toEqual({ state: "closed", width: 0 });
    const show = page.getByRole("button", { name: `Show the sidebar ${TOGGLE_KEY}` });
    expect(
      await show.evaluate((element) =>
        getComputedStyle(element).getPropertyValue("-webkit-app-region"),
      ),
    ).toBe("no-drag");
    await show.click();
    await expect.poll(() => readSidebar(page)).toEqual({ state: "open", width: 356 });

    await chooseMenuItem(app, "View", "Toggle Sidebar");
    await expect.poll(() => readSidebar(page)).toEqual({ state: "closed", width: 0 });
    await chooseMenuItem(app, "View", "Toggle Sidebar");
    await expect.poll(() => readSidebar(page)).toEqual({ state: "open", width: 356 });

    await page.getByRole("button", { name: `Hide the sidebar ${TOGGLE_KEY}` }).click();
    await expect.poll(() => readSidebar(page)).toEqual({ state: "closed", width: 0 });
    // Once it has slid shut, the hidden sidebar is out of the accessibility
    // tree, so no role query finds its list.
    await expect
      .poll(() => page.getByRole("navigation", { name: "Threads", exact: true }).count())
      .toBe(0);
    await first.close();

    const { page: relaunched } = await launchForTest(first.userDataDir);
    await relaunched.getByRole("button", { name: `Show the sidebar ${TOGGLE_KEY}` }).waitFor();
    expect(await readSidebar(relaunched)).toEqual({ state: "closed", width: 0 });
    await relaunched.getByRole("button", { name: `Show the sidebar ${TOGGLE_KEY}` }).click();
    await expect.poll(() => readSidebar(relaunched)).toEqual({ state: "open", width: 356 });
  });

  it("slides as it hides and shows, and never as the window is resized", async () => {
    const { url } = await arrangeFleet();
    const { app, page } = await openSignedIn(url);
    expect(await readSidebar(page)).toEqual({ state: "open", width: 316 });
    // Every transition of a width that starts in the page. The sidebar's box
    // is the one element allowed to transition its width (LAYOUT_TRANSITIONS
    // in apps/desktop/src/renderer/styles/motion-policy.ts).
    await page.evaluate(() => {
      const slides: string[] = [];
      Object.assign(window, { slides });
      document.addEventListener("transitionrun", (event) => {
        if (event.propertyName === "width") slides.push(event.propertyName);
      });
    });
    const readSlides = () =>
      page.evaluate(() => (window as unknown as { slides: string[] }).slides);
    const readSliding = () =>
      page.evaluate(() => document.querySelector<HTMLElement>(".app")!.dataset["sliding"]);
    const resizeWindow = (width: number, height: number) =>
      app.evaluate(
        ({ BrowserWindow }, size) => {
          BrowserWindow.getAllWindows()[0]!.setSize(size.width, size.height);
        },
        { width, height },
      );

    // At the window's minimum size, 800 by 500, the sidebar narrows to leave
    // the main pane its 520px. A box still sliding would read narrower until
    // the slide ended, so the width read here is the end of any slide.
    await resizeWindow(800, 500);
    await expect.poll(() => readSidebar(page)).toEqual({ state: "open", width: 280 });
    expect(await readSlides()).toEqual([]);

    await page.getByRole("button", { name: `Hide the sidebar ${TOGGLE_KEY}` }).click();
    await expect.poll(() => readSidebar(page)).toEqual({ state: "closed", width: 0 });
    await page.getByRole("button", { name: `Show the sidebar ${TOGGLE_KEY}` }).click();
    await expect.poll(() => readSidebar(page)).toEqual({ state: "open", width: 280 });
    await expect.poll(readSliding).toBeUndefined();
    expect(await readSlides()).toEqual(["width", "width"]);

    await resizeWindow(1000, 600);
    await expect.poll(() => readSidebar(page)).toEqual({ state: "open", width: 316 });
    expect(await readSlides()).toEqual(["width", "width"]);
  });
});

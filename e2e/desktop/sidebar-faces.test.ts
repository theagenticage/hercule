/**
 * Tests the sidebar's two faces in the packaged app, signed in to a real
 * controller whose threads a fleet of scripted runners puts in known states:
 *
 * - the rail's Work and Threads tiles opt out of the window's drag region
 *   and take a click; they, View › Work and View › Threads (⌥⌘1, ⌥⌘2), and
 *   ↑ and ↓ then Enter on the focused rail change the face without leaving
 *   the screen;
 * - the Office and Settings keep the Work face, and opening a thread shows
 *   the Threads face.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import {
  arrangeFleet,
  chooseMenuItem,
  findRail,
  openOfficeFromSidebar,
  openSignedIn,
  openThread,
  showWorkFace,
} from "./harness";

/**
 * Returns which face the sidebar shows, as the rail's pressed face tile and
 * the label of the list beside it, such as `{ tile: "Work", list: "Work" }`.
 * The list is the sidebar's `nav`, named "Threads" on the Threads face and
 * "Work" on the Work face.
 */
async function readSidebarFace(page: Page): Promise<{ tile: string | null; list: string | null }> {
  const tiles = findRail(page).getByRole("button", { name: /^(Work|Threads)/, pressed: true });
  const list = page.locator('nav[aria-label="Threads"], nav[aria-label="Work"]');
  const label = (await tiles.count()) === 1 ? await tiles.getAttribute("aria-label") : null;
  return { tile: label?.split(",")[0] ?? null, list: await list.getAttribute("aria-label") };
}

const THREADS_FACE = { tile: "Threads", list: "Threads" };
const ORCHESTRATION_FACE = { tile: "Work", list: "Work" };

/** Returns whether the element is the page's focused element. */
const isFocused = (page: Page, name: RegExp): Promise<boolean> =>
  findRail(page)
    .getByRole("button", { name })
    .evaluate((element) => element === document.activeElement);

describe("the sidebar's faces", () => {
  it("changes the face from the rail, from View's items and with the arrow keys, without leaving the thread", async () => {
    const { url, fleet, waitForStatus } = await arrangeFleet();
    const runner = await fleet.enlistRunner("studio");
    const [thread] = await fleet.spawnThreads(1, { runner });
    await waitForStatus(thread!.id, "busy");
    const { app, page } = await openSignedIn(url);
    await openThread(page, "Thread 1");
    const transcript = page.locator('section[aria-label="Transcript"]');
    const workTile = findRail(page).getByRole("button", { name: /^Work/ });
    expect(await readSidebarFace(page)).toEqual(THREADS_FACE);

    // macOS hands a mouse press in a drag region to the window, to move it,
    // before the page sees it; Playwright's click reaches the page directly
    // and would not notice. So the test reads that the tile opts out of the
    // drag region, as Chromium reports it to macOS, and then clicks it.
    expect(
      await workTile.evaluate((element) =>
        getComputedStyle(element).getPropertyValue("-webkit-app-region"),
      ),
    ).toBe("no-drag");
    await workTile.click();
    await expect.poll(() => readSidebarFace(page)).toEqual(ORCHESTRATION_FACE);
    await transcript.waitFor();

    // The arrow keys move the focus along the rail, and Enter presses the
    // focused tile.
    expect(await isFocused(page, /^Work/)).toBe(true);
    await page.keyboard.press("ArrowDown");
    expect(await isFocused(page, /^Threads/)).toBe(true);
    await page.keyboard.press("Enter");
    await expect.poll(() => readSidebarFace(page)).toEqual(THREADS_FACE);
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await expect.poll(() => readSidebarFace(page)).toEqual(ORCHESTRATION_FACE);

    await chooseMenuItem(app, "View", "Threads");
    await expect.poll(() => readSidebarFace(page)).toEqual(THREADS_FACE);
    await chooseMenuItem(app, "View", "Work");
    await expect.poll(() => readSidebarFace(page)).toEqual(ORCHESTRATION_FACE);
    await transcript.waitFor();
  });

  it("keeps the Work face in the Office and Settings, and shows the Threads face once a thread opens", async () => {
    const { url, fleet, waitForStatus } = await arrangeFleet();
    const runner = await fleet.enlistRunner("studio");
    const [thread] = await fleet.spawnThreads(1, { runner });
    await waitForStatus(thread!.id, "busy");
    const { app, page } = await openSignedIn(url);
    await showWorkFace(page);
    await expect.poll(() => readSidebarFace(page)).toEqual(ORCHESTRATION_FACE);

    await openOfficeFromSidebar(page);
    expect(await readSidebarFace(page)).toEqual(ORCHESTRATION_FACE);

    await page.locator(".side-foot").getByRole("link", { name: "Settings" }).click();
    await expect.poll(() => page.locator(".bar .title").textContent()).toBe("Appearance");
    expect(await readSidebarFace(page)).toEqual(ORCHESTRATION_FACE);

    // The Work face lists no threads that do not wait, so the thread opens
    // from Go, which lists the threads whichever face shows.
    await chooseMenuItem(app, "Go", "Thread 1");
    await page.locator('section[aria-label="Transcript"]').waitFor();
    await expect.poll(() => readSidebarFace(page)).toEqual(THREADS_FACE);
  });
});

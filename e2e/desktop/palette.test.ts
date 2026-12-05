/**
 * Tests the ⌘K command palette in the packaged app (spec 17, §The command
 * palette), signed in to a real controller whose threads run on a scripted
 * runner:
 *
 * - Go › Search… (the item ⌘K is the accelerator of) and the sidebar's
 *   Search button open it with the focus in its field, and Esc closes it and
 *   gives the focus back;
 * - typing part of a thread's title selects that thread first, and ⏎ opens
 *   it;
 * - reopened with no query, Recent lists the thread opened before on top.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import type { Locator, Page } from "playwright";
import { describe, expect, it } from "vitest";
import {
  arrangeFleet,
  chooseMenuItem,
  focusWindow,
  keepWindowOnTop,
  openSignedIn,
  readOpenThreadTitle,
} from "./harness";

const FIRST_TITLE = "Why does the checkout test fail?";
const SECOND_TITLE = "Draft the release notes for 2.4";

/** Opens a signed-in app with two idle threads, and returns the app and its page. */
async function openAppWithTwoThreads() {
  const { url, fleet, waitForStatus } = await arrangeFleet();
  const runner = await fleet.enlistRunner("studio");
  for (const prompt of [FIRST_TITLE, SECOND_TITLE]) {
    const { thread, played } = await fleet.spawnScriptedThread({ runner, prompt }, [
      { kind: "end", state: "completed" },
    ]);
    await played;
    await waitForStatus(thread.id, "idle");
  }
  const { app, page } = await openSignedIn(url);
  await keepWindowOnTop(app);
  await focusWindow(app);
  return { app, page };
}

/** Returns whether `element` has the keyboard focus. */
function isFocused(element: Locator): Promise<boolean> {
  return element.evaluate((node) => node === document.activeElement);
}

/** Returns the palette's dialog, the field in it and its rows. */
function locatePalette(page: Page) {
  const dialog = page.getByRole("dialog", { name: "Search", exact: true });
  return {
    dialog,
    field: dialog.getByRole("combobox", { name: "Search" }),
    rows: dialog.getByRole("option"),
  };
}

describe("the command palette", () => {
  it("opens from Go and from the Search button with the focus in its field, and Esc closes it", async () => {
    const { app, page } = await openAppWithTwoThreads();
    const { dialog, field } = locatePalette(page);
    const searchButton = page.getByRole("button", { name: /^Search/ });

    await chooseMenuItem(app, "Go", "Search…");
    await dialog.waitFor();
    await expect.poll(() => isFocused(field)).toBe(true);
    expect(await field.inputValue()).toBe("");

    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });

    await searchButton.click();
    await dialog.waitFor();
    await expect.poll(() => isFocused(field)).toBe(true);
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await expect.poll(() => isFocused(searchButton)).toBe(true);
  });

  it("selects the thread a typed part of its title finds first, and ⏎ opens it", async () => {
    const { app, page } = await openAppWithTwoThreads();
    const { dialog, field, rows } = locatePalette(page);

    await chooseMenuItem(app, "Go", "Search…");
    await field.fill("release notes");
    await expect.poll(() => rows.first().getAttribute("aria-selected")).toBe("true");
    await expect.poll(() => rows.first().textContent()).toContain(SECOND_TITLE);

    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await page.locator('section[aria-label="Transcript"]').waitFor();
    expect(await readOpenThreadTitle(page)).toBe(SECOND_TITLE);
  });

  it("lists the thread opened before first under Recent when reopened", async () => {
    const { app, page } = await openAppWithTwoThreads();
    const { dialog, field, rows } = locatePalette(page);

    await chooseMenuItem(app, "Go", "Search…");
    await field.fill("checkout");
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await expect.poll(() => readOpenThreadTitle(page)).toBe(FIRST_TITLE);

    await chooseMenuItem(app, "Go", "Search…");
    await dialog.waitFor();
    await dialog.getByRole("group", { name: "Recent" }).waitFor();
    await expect.poll(() => rows.first().textContent()).toContain(SECOND_TITLE);
  });
});

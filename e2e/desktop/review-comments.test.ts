/**
 * Tests Review Comments in the packaged app, signed in to a real controller
 * whose thread works in a worktree of a repository on a scripted runner
 * (spec 17, §Change views, Review Comments). The runner answers the changes
 * reads with `SCRIPTED_CHANGED_FILES`, whose `src/greeting.ts` adds a
 * comment on its line 2.
 *
 * - The gutter's "+" on a hovered line opens the form under the line, and
 *   ⌘↵ (⌃↵ off a Mac) saves the comment, which is kept: the margin's card
 *   offers "Add to message" and the composer has no chip.
 * - A kept comment survives a quit and a relaunch, still kept.
 * - "Add to message" puts the comment in the next message, as a chip in the
 *   composer.
 * - Pressing the "+" and dragging down to another line picks that range,
 *   drawn while dragging; the form names it, and Esc cancels the pick.
 * - Esc cancels a form first, before it leaves the maximized side pane.
 * - Send with an empty field sends the chip's comment alone; the message's
 *   review folds under its bubble, and the margin's card says it was sent.
 * - All of it draws with no Content-Security-Policy violation.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import { expect, it } from "vitest";
import type { Locator, Page } from "playwright";
import { readSettings } from "../../apps/desktop/scripts/packaged-app";
import { locateComposer } from "./composer-helpers";
import {
  arrangeFleet,
  chooseMenuItem,
  chooseMenuItemWithPageFocused,
  keepWindowOnTop,
  launchForTest,
  openSignedIn,
  openThread,
} from "./harness";

/** The thread's prompt, which also titles it. */
const PROMPT = "Say hello to the world.";

/** The key that saves a comment's form: ⌘↵ on a Mac, ⌃↵ elsewhere. */
const SAVE_KEY = process.platform === "darwin" ? "Meta+Enter" : "Control+Enter";

/** Rests the pointer on line `line` of `diff`'s new side, and returns the gutter's "+" it shows. */
async function hoverLine(diff: Locator, line: number): Promise<Locator> {
  await diff.locator(`[data-line="${String(line)}"][data-line-type^="change-addition"]`).hover();
  const plus = diff.locator("[data-utility-button]");
  await plus.waitFor();
  return plus;
}

/** Starts logging the Content-Security-Policy violations the page reports. */
async function logViolations(page: Page): Promise<void> {
  await page.evaluate(() => {
    const violations: string[] = [];
    Object.assign(globalThis, { violations });
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(event.effectiveDirective);
    });
  });
}

/**
 * Returns the violations `logViolations` logged. It adds an inline script,
 * which the policy refuses, as a control: Chromium reports violations in the
 * order they happen, so once the control's arrives, any violation from
 * drawing the comments has arrived before it.
 */
function readViolations(page: Page): Promise<string[]> {
  return page.evaluate(async () => {
    const control = document.createElement("script");
    const refused = new Promise<void>((resolve) => {
      document.addEventListener("securitypolicyviolation", () => resolve(), { once: true });
    });
    control.textContent = "void 0;";
    document.body.append(control);
    await refused;
    control.remove();
    return (globalThis as unknown as { violations: string[] }).violations;
  });
}

it("writes a comment from the gutter, keeps it over a relaunch, picks a dragged range, cancels a form before maximize on Esc, and sends the comment alone", async () => {
  const { url, fleet, waitForStatus } = await arrangeFleet();
  const project = await fleet.createProject("Greeter");
  const repository = await fleet.createRepository("https://github.com/example/greeter", [
    project.id,
  ]);
  const runner = await fleet.enlistRunner("studio");
  const { thread, played } = await fleet.spawnScriptedThread(
    {
      runner,
      prompt: PROMPT,
      projectId: project.id,
      workspace: { kind: "ephemeral", checkouts: [{ resourceId: repository.id }] },
    },
    [{ kind: "end", state: "completed" }],
  );
  await played;
  await waitForStatus(thread.id, "idle");
  const first = await openSignedIn(url);
  await keepWindowOnTop(first.app);
  await openThread(first.page, PROMPT);
  await logViolations(first.page);

  await chooseMenuItemWithPageFocused(first.app, "View", "Toggle Changes");
  const diffOf = (page: Page) =>
    page
      .getByRole("complementary", { name: "Side pane" })
      .locator('.changes-file[data-file-path="src/greeting.ts"] diffs-container');
  await diffOf(first.page).locator("[data-line]").first().waitFor();

  // The "+" on line 2 opens the form under it, with the focus in its field.
  const firstPane = first.page.getByRole("complementary", { name: "Side pane" });
  await (await hoverLine(diffOf(first.page), 2)).click();
  const firstField = firstPane.getByRole("textbox", { name: "Comment" });
  await firstField.waitFor();
  expect(await firstField.evaluate((element) => element === document.activeElement)).toBe(true);
  expect(await firstPane.getByRole("group", { name: "line 2" }).count()).toBe(1);
  await firstField.fill("Say why it says hello once.");
  await firstField.press(SAVE_KEY);

  // The comment is kept: the margin's card offers "Add to message", and the composer has no chip.
  const keptCard = firstPane.locator(".changes-comment", {
    hasText: "Say why it says hello once.",
  });
  await keptCard.getByRole("button", { name: "Add to message" }).waitFor();
  await firstField.waitFor({ state: "detached" });
  expect(await readViolations(first.page)).toEqual(["script-src-elem"]);
  const chipsOf = (page: Page) =>
    page.getByRole("group", { name: "Review comments in the next message" });
  expect(await chipsOf(first.page).count()).toBe(0);

  // A quit and a relaunch on the same data: the comment is still kept.
  // The page saves the token without waiting for main, so the test waits
  // for the file: without a token the relaunch would not be signed in.
  await expect.poll(() => readSettings(first.userDataDir)["token"]).toBeTypeOf("string");
  await first.close();
  const { app, page } = await launchForTest(first.userDataDir);
  await keepWindowOnTop(app);
  await openThread(page, PROMPT);
  await logViolations(page);
  const pane = page.getByRole("complementary", { name: "Side pane" });
  const diff = diffOf(page);
  // The side pane may reopen with the thread; the menu item toggles it.
  if ((await pane.count()) === 0) {
    await chooseMenuItemWithPageFocused(app, "View", "Toggle Changes");
  }
  await diff.locator("[data-line]").first().waitFor();
  const card = pane.locator(".changes-comment", { hasText: "Say why it says hello once." });
  await card.getByRole("button", { name: "Add to message" }).waitFor();
  const chips = chipsOf(page);
  expect(await chips.count()).toBe(0);

  // "Add to message" puts it in the next message, as a chip in the composer.
  await card.getByRole("button", { name: "Add to message" }).click();
  await card.getByRole("button", { name: "In next message" }).waitFor();
  await chips.getByText("greeting.ts:2").waitFor();

  // Pressing the "+" on line 1 and dragging to the last added line picks the
  // range, drawn while dragging; the form names it, and Esc cancels the pick.
  const field = pane.getByRole("textbox", { name: "Comment" });
  const picked = diff.locator("[data-selected-line]");
  expect(await picked.count()).toBe(0);
  await diff.locator('[data-line="1"]').first().hover();
  const plus = diff.locator("[data-utility-button]");
  await plus.waitFor();
  const start = (await plus.boundingBox())!;
  const end = (await diff.locator('[data-line="3"]').first().boundingBox())!;
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(start.x + start.width / 2, end.y + end.height / 2, { steps: 10 });
  await page.mouse.up();
  await field.waitFor();
  await pane.getByRole("group", { name: "lines 1 to 3" }).waitFor();
  expect(await picked.count()).toBeGreaterThan(0);
  await field.press("Escape");
  await field.waitFor({ state: "detached" });
  expect(await picked.count()).toBe(0);

  // Maximized, a form's Esc cancels the form; the next Esc leaves maximize.
  await chooseMenuItem(app, "View", "Maximize Side Pane");
  await page.locator(".side-pane.is-maximized").waitFor();
  await (await hoverLine(diff, 3)).click();
  await field.waitFor();
  await field.fill("Not this one.");
  await field.press("Escape");
  await field.waitFor({ state: "detached" });
  expect(await page.locator(".side-pane.is-maximized").count()).toBe(1);
  await page.keyboard.press("Escape");
  await page.locator(".side-pane.is-maximized").waitFor({ state: "detached" });

  // Send with nothing typed sends the comment alone.
  const composer = locateComposer(page);
  await composer.send.click();
  const transcript = page.locator('section[aria-label="Transcript"]');
  const fold = transcript.getByRole("button", { name: "Review · 1 comment" });
  await fold.waitFor();
  await chips.waitFor({ state: "detached" });
  await fold.click();
  const sent = transcript.locator(".review-sent-card");
  await sent.getByText("src/greeting.ts:2").waitFor();
  expect(await sent.locator(".review-body").textContent()).toBe("Say why it says hello once.");
  // The margin's card says it went, and offers nothing more.
  await card.getByText("Sent").waitFor();
  expect(await card.getByRole("button").count()).toBe(0);

  expect(await readViolations(page)).toEqual(["script-src-elem"]);
});

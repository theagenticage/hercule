/**
 * Tests Review Comments in the packaged app, signed in to a real controller
 * whose thread works in a worktree of a repository on a scripted runner
 * (spec 17, §Change views, Review Comments). The runner answers the changes
 * reads with `SCRIPTED_CHANGED_FILES`, whose `src/greeting.ts` adds a
 * comment on its line 2.
 *
 * - The gutter's "+" on a hovered line opens the form under the line, and
 *   ⌘↵ (⌃↵ off a Mac) saves the comment, which shows in the margin and as
 *   a chip in the composer.
 * - Esc cancels a form first, before it leaves the maximized side pane.
 * - Send with an empty field sends the chip's comment alone; the message's
 *   review folds under its bubble, and the margin's card says it was sent.
 * - All of it draws with no Content-Security-Policy violation.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import { expect, it } from "vitest";
import type { Locator } from "playwright";
import { locateComposer } from "./composer-helpers";
import {
  arrangeFleet,
  chooseMenuItem,
  chooseMenuItemWithPageFocused,
  keepWindowOnTop,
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

it("writes a comment from the gutter, cancels a form before maximize on Esc, and sends the comment alone", async () => {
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
  const { app, page } = await openSignedIn(url);
  await keepWindowOnTop(app);
  await openThread(page, PROMPT);
  await page.evaluate(() => {
    const violations: string[] = [];
    Object.assign(globalThis, { violations });
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(event.effectiveDirective);
    });
  });

  await chooseMenuItemWithPageFocused(app, "View", "Toggle Changes");
  const pane = page.getByRole("complementary", { name: "Side pane" });
  const diff = pane.locator('.changes-file[data-file-path="src/greeting.ts"] diffs-container');
  await diff.locator("[data-line]").first().waitFor();

  // The "+" on line 2 opens the form under it, with the focus in its field.
  await (await hoverLine(diff, 2)).click();
  const field = pane.getByRole("textbox", { name: "Comment" });
  await field.waitFor();
  expect(await field.evaluate((element) => element === document.activeElement)).toBe(true);
  expect(await pane.getByRole("group", { name: "greeting.ts:2" }).count()).toBe(1);
  await field.fill("Say why it says hello once.");
  await field.press(SAVE_KEY);

  // The comment is in the margin, in the next message, and a chip in the composer.
  const card = pane.locator(".changes-comment", { hasText: "Say why it says hello once." });
  await card.getByRole("button", { name: "In next message" }).waitFor();
  await field.waitFor({ state: "detached" });
  const chips = page.getByRole("group", { name: "Review comments in the next message" });
  await chips.getByText("greeting.ts:2").waitFor();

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

  // An inline script, which the policy refuses, as a control: Chromium reports
  // violations in the order they happen, so once the control's arrives, any
  // violation from drawing the comments has arrived before it.
  const violations = await page.evaluate(async () => {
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
  expect(violations).toEqual(["script-src-elem"]);
});

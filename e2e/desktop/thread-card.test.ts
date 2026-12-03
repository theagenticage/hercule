/**
 * Tests the Thread Card in the packaged app, signed in to a real controller
 * whose two sibling threads work in one worktree of a repository on a
 * scripted runner (spec 17, §Change views):
 *
 * - in a 1440px window the card sits inline beside the transcript, with the
 *   runner, the checkout's branch, its Changes and the sibling thread, and
 *   the transcript keeps clear of it;
 * - its Changes row opens the Changes tab, and with the side pane open the
 *   inline card is gone;
 * - the dock pill's Thread Card toggle then floats it over the chat, as the
 *   browser's popover, and Esc closes it before Esc leaves the maximized
 *   pane.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import { expect, it } from "vitest";
import { arrangeFleet, chooseMenuItem, keepWindowOnTop, openSignedIn, openThread } from "./harness";

/** The first thread's prompt, which also titles it. */
const FIRST = "Get the release ready.";

/** The sibling thread's prompt, which also titles it. */
const SIBLING = "Write the release notes.";

it("sits inline, opens Changes from its row, and floats over the chat while the pane is open", async () => {
  const { url, fleet, waitForStatus } = await arrangeFleet();
  const project = await fleet.createProject("Release");
  const repository = await fleet.createRepository("https://github.com/example/release", [
    project.id,
  ]);
  const runner = await fleet.enlistRunner("studio");
  const script = [{ kind: "end", state: "completed" }] as const;
  const first = await fleet.spawnScriptedThread(
    {
      runner,
      prompt: FIRST,
      projectId: project.id,
      workspace: { kind: "ephemeral", checkouts: [{ resourceId: repository.id }] },
    },
    script,
  );
  await first.played;
  const workspaceId = first.thread.workspaceId;
  if (workspaceId === null) throw new Error("The first thread opened in no workspace.");
  const sibling = await fleet.spawnScriptedThread(
    {
      runner,
      prompt: SIBLING,
      projectId: project.id,
      workspace: { kind: "existing", workspaceId },
    },
    script,
  );
  await sibling.played;
  await waitForStatus(first.thread.id, "idle");
  await waitForStatus(sibling.thread.id, "idle");
  const { app, page } = await openSignedIn(url);
  await keepWindowOnTop(app);
  // The card sits inline from a main pane of 1102px, which a 1440px window leaves.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.setSize(1440, 900);
  });
  await openThread(page, FIRST);

  const card = page.getByRole("complementary", { name: "Thread card" });
  await card.waitFor();
  await card.getByRole("button", { name: "studio, workspace details" }).waitFor();
  expect(await card.locator(".thread-card-mono").count()).toBe(1);
  const changes = card.getByRole("button", { name: /^Changes/ });
  await changes.waitFor();
  await card.getByRole("link", { name: /Write the release notes/ }).waitFor();
  expect(await page.locator(".thread-split.has-inline-card").count()).toBe(1);
  // The transcript's column keeps 32px clear of the card.
  const cardBox = (await card.boundingBox())!;
  const columnBox = (await page.locator(".transcript .column").first().boundingBox())!;
  expect(cardBox.x - (columnBox.x + columnBox.width)).toBeGreaterThanOrEqual(32);

  await changes.click();
  const pane = page.getByRole("complementary", { name: "Side pane" });
  await pane.getByRole("tab", { name: "Changes" }).waitFor();
  await card.waitFor({ state: "detached" });

  // With the pane open, the toggle floats the card over the chat.
  const toggle = page.getByRole("button", { name: "Thread card", exact: true });
  expect(await toggle.getAttribute("aria-pressed")).toBe("false");
  await toggle.click();
  const floating = page.locator(".thread-card--floating:popover-open");
  await floating.getByRole("button", { name: /^Changes/ }).waitFor();
  expect(await toggle.getAttribute("aria-pressed")).toBe("true");
  const floatingBox = (await floating.boundingBox())!;
  const mainBox = (await page.locator(".thread-split-main").boundingBox())!;
  expect(floatingBox.x + floatingBox.width).toBeLessThanOrEqual(mainBox.x + mainBox.width);
  expect(floatingBox.y).toBeGreaterThan(mainBox.y);
  // A press on the toggle closes it, rather than counting as a press outside it that the toggle reopens.
  await toggle.click();
  await floating.waitFor({ state: "detached" });
  // The browser fires the popover's toggle event in a task after it closes, and the
  // toggle's pressed state follows that event.
  await expect.poll(() => toggle.getAttribute("aria-pressed")).toBe("false");

  // Esc closes the floating card first, and only then leaves the maximized pane.
  await chooseMenuItem(app, "View", "Maximize Side Pane");
  await page.locator(".side-pane.is-maximized").waitFor();
  await toggle.click();
  await floating.waitFor();
  await page.keyboard.press("Escape");
  await floating.waitFor({ state: "detached" });
  expect(await page.locator(".side-pane.is-maximized").count()).toBe(1);
  await page.keyboard.press("Escape");
  await page.locator(".side-pane.is-maximized").waitFor({ state: "detached" });
});

/**
 * Tests the thread's side pane in the packaged app, signed in to a real
 * controller whose two sibling threads, one workspace's, run on a scripted
 * runner (spec 17, §Change views):
 *
 * - the dock pill opens the pane on "Open a surface", and its Subagents row
 *   opens the Subagents tab;
 * - the pane belongs to the work, so it stays open, and is not mounted
 *   again, when the user moves to the sibling thread;
 * - View > Maximize Side Pane and the pane's own button maximize it over the
 *   main pane, and Esc returns it to the split.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import type { Page } from "playwright";
import { describe, expect, it } from "vitest";
import { arrangeFleet, chooseMenuItem, keepWindowOnTop, openSignedIn, openThread } from "./harness";

/** The first thread's prompt, which also titles it. */
const FIRST = "Get the release ready.";

/** The sibling thread's prompt, which also titles it. */
const SIBLING = "Write the release notes.";

/**
 * Starts a controller with two idle threads in one workspace, and the app
 * signed in to it with the first thread open.
 */
async function arrangeSiblings() {
  const { url, fleet, waitForStatus } = await arrangeFleet();
  const runner = await fleet.enlistRunner("studio");
  const script = [{ kind: "end", state: "completed" }] as const;
  const first = await fleet.spawnScriptedThread(
    { runner, prompt: FIRST, workspace: { kind: "ephemeral", checkouts: [] } },
    script,
  );
  await first.played;
  const workspaceId = first.thread.workspaceId;
  if (workspaceId === null) throw new Error("The first thread opened in no workspace.");
  const sibling = await fleet.spawnScriptedThread(
    { runner, prompt: SIBLING, workspace: { kind: "existing", workspaceId } },
    script,
  );
  await sibling.played;
  await waitForStatus(first.thread.id, "idle");
  await waitForStatus(sibling.thread.id, "idle");
  const { app, page } = await openSignedIn(url);
  await keepWindowOnTop(app);
  await openThread(page, FIRST);
  return { app, page };
}

/**
 * Opens the sibling thread from its tab in the header, or from the `+n`
 * menu when the open side pane leaves the header no room for the tab.
 */
async function openSiblingTab(page: Page): Promise<void> {
  const name = /^Write the release notes\./;
  const tab = page
    .getByRole("navigation", { name: "Sessions in this workspace" })
    .getByRole("link", { name });
  if (await tab.isVisible()) {
    await tab.click();
    return;
  }
  await page.locator("[data-tab-overflow]").click();
  await page.getByRole("menuitem", { name }).click();
}

describe("the thread's side pane", () => {
  it("opens on Open a surface, stays mounted across a sibling thread, and maximizes", async () => {
    const { app, page } = await arrangeSiblings();
    const pane = page.getByRole("complementary", { name: "Side pane" });
    const dock = page.getByRole("button", { name: "Side pane", exact: true });

    await dock.click();
    const chooser = pane.getByRole("region", { name: "Open a surface" });
    await chooser.getByRole("button", { name: "Subagents S" }).click();
    await pane.getByRole("tab", { name: "Subagents" }).waitFor();
    expect(await chooser.count()).toBe(0);
    // Marks the pane's element, which a pane mounted again would not carry.
    await pane.evaluate((element) => {
      element.dataset["kept"] = "yes";
    });

    await openSiblingTab(page);
    await page.locator(".msg--me .bubble", { hasText: SIBLING }).waitFor();
    expect(await pane.getAttribute("data-kept")).toBe("yes");
    expect(await dock.getAttribute("aria-pressed")).toBe("true");

    await chooseMenuItem(app, "View", "Maximize Side Pane");
    await page.locator(".side-pane.is-maximized").waitFor();
    expect(await page.locator(".thread-split-main").getAttribute("inert")).toBe("");
    await page.keyboard.press("Escape");
    await page.locator(".side-pane.is-maximized").waitFor({ state: "detached" });

    const maximize = pane.getByRole("button", { name: "Maximize the side pane" });
    await maximize.click();
    expect(await maximize.getAttribute("aria-pressed")).toBe("true");
    await maximize.click();
    expect(await maximize.getAttribute("aria-pressed")).toBe("false");
    expect(await pane.getAttribute("data-kept")).toBe("yes");
  });
});

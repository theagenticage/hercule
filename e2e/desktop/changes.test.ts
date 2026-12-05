/**
 * Tests the Changes surface in the packaged app, signed in to a real
 * controller whose thread works in a worktree of a repository on a scripted
 * runner (spec 17, §Change views). The runner answers the changes reads with
 * a TypeScript file and a stylesheet (`SCRIPTED_CHANGED_FILES`).
 *
 * View › Toggle Changes, chosen while the composer has the focus, opens the
 * thread's Changes tab, which draws the TypeScript diff in syntax colours
 * under the release Content-Security-Policy: the diff library styles its
 * shadow root with inline styles and tokenizes with WebAssembly, which the
 * policy allows through `style-src 'unsafe-inline'` and
 * `'wasm-unsafe-eval'` alone. So this is the test that proves the policy
 * and the diff fit. Toggle Changes again closes the pane.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import { expect, it } from "vitest";
import { arrangeFleet, chooseMenuItemWithPageFocused, openSignedIn, openThread } from "./harness";

/** The thread's prompt, which also titles it. */
const PROMPT = "Say hello to the world.";

it("opens Changes from the menu with the composer focused, and draws a coloured diff with no policy violation", async () => {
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
  await openThread(page, PROMPT);
  await page.evaluate(() => {
    const violations: string[] = [];
    Object.assign(globalThis, { violations });
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(event.effectiveDirective);
    });
  });

  // A menu item acts wherever the focus is, the composer's message field included.
  await page.getByRole("textbox").first().click();
  await chooseMenuItemWithPageFocused(app, "View", "Toggle Changes");
  const pane = page.getByRole("complementary", { name: "Side pane" });
  const tab = pane.getByRole("tab", { name: "Changes" });
  await tab.waitFor();
  expect(await tab.getAttribute("aria-selected")).toBe("true");
  await expect.poll(() => pane.locator(".changes-file").count()).toBe(2);

  // The TypeScript file's `const` is drawn in the keyword colour, not in the line's ink.
  const typescript = pane.locator(
    '.changes-file[data-file-path="src/greeting.ts"] diffs-container',
  );
  await expect
    .poll(() =>
      typescript.evaluate((host) => {
        const root = host.shadowRoot;
        const keyword = [...(root?.querySelectorAll("[data-line] span") ?? [])].find(
          (span) => span.textContent?.trim() === "const",
        );
        if (keyword === undefined) return null;
        return (
          getComputedStyle(keyword).color !==
          getComputedStyle(keyword.closest("[data-line]")!).color
        );
      }),
    )
    .toBe(true);

  // An inline script, which the policy refuses, as a control: Chromium reports
  // violations in the order they happen, so once the control's arrives, any
  // violation from drawing the diff has arrived before it.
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

  await chooseMenuItemWithPageFocused(app, "View", "Toggle Changes");
  await pane.waitFor({ state: "detached" });
});

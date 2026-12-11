/**
 * Tests the web app's artifacts in a browser, against a real controller
 * (spec 14, "Artifacts"): what only a real browser can show, because jsdom
 * has no sandboxed frame and no user activation.
 *
 * - A page put with input sends to its thread on a click, and the message
 *   shows "From" and the artifact's title. A send its script posts as it
 *   loads is dropped, although opening the thread counts as activation.
 * - A page that loads another page in its frame is replaced by an error.
 *
 * An artifact belongs to the session that put it, so the test puts it with
 * the token the controller minted for the scripted thread, as an agent does.
 *
 * It sits beside `web-composer.test.ts` for the same reasons: Playwright's
 * headless Chromium (`pnpm exec playwright install chromium` once) and the
 * scripted runner. Run `pnpm build:binary` first.
 */
import { chromium, type Page } from "playwright";
import { describe, expect, it, onTestFinished } from "vitest";
import { createClient } from "../../packages/client-core/src/index";
import { PASSWORD, USERNAME } from "../../scripts/controller-process";
import { arrangeFleet } from "./harness";

/** The thread's prompt, which also titles it. */
const PROMPT = "Draw the options.";

/** A page put with input: a button that sends, and a script that posts a send as it loads. */
const CHOOSER = `<button onclick="hercule.send('Go with B')">Choose B</button><script>parent.postMessage({ type: "send", text: "Forged" }, "*")</script>`;

/** A page that loads another page into its own frame as it is drawn. */
const WANDERER = `<p>Leaving</p><script>location.href = "/artifact-frame/?away"</script>`;

/**
 * Starts a controller with one idle scripted thread whose agent put both
 * pages and showed them in a message, and a signed-in browser page on it.
 */
async function arrangeArtifacts(): Promise<Page> {
  const arranged = await arrangeFleet();
  await arranged.client.settings.update({
    payload: { user: { "onboarding.completedSteps": ["timezone", "assistant"] } },
  });
  const runner = await arranged.fleet.enlistRunner("studio");
  const { thread, played } = await arranged.fleet.spawnScriptedThread(
    { runner, prompt: PROMPT, workspace: { kind: "ephemeral", checkouts: [] } },
    [{ kind: "message", text: "Drawing them." }],
  );
  await played;
  const agent = createClient({
    baseUrl: arranged.url,
    token: runner.readSessionToken(thread.id),
  });
  const chooser = await agent.artifact.put({
    payload: { title: "Options", html: CHOOSER, input: true },
  });
  const wanderer = await agent.artifact.put({ payload: { title: "Wanderer", html: WANDERER } });
  await runner.playScript(thread.id, [
    {
      kind: "message",
      text: `![Options](artifact:${chooser.id}@1)\n\n![Wanderer](artifact:${wanderer.id}@1)`,
    },
    { kind: "end", state: "completed" },
  ]);
  await arranged.waitForStatus(thread.id, "idle");

  const browser = await chromium.launch();
  onTestFinished(async () => {
    await browser.close();
  });
  const page = await browser.newPage();
  await page.goto(`${arranged.url}/login`);
  await page.getByLabel("Username").fill(USERNAME);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL((address) => !address.pathname.startsWith("/login"));
  await page.goto(`${arranged.url}/threads/${thread.id}`);
  return page;
}

describe("the web app's artifacts", () => {
  it("sends only after a click in the frame, and replaces a page that loads another", async () => {
    const page = await arrangeArtifacts();
    const options = page.getByRole("figure").filter({ hasText: "Options" });
    await options.getByText("can send to this thread").waitFor();

    const wanderer = page.getByRole("figure").filter({ hasText: "Wanderer" });
    await wanderer.getByText("This artifact tried to open another page").waitFor();
    expect(await wanderer.locator("iframe").count()).toBe(0);

    await options.frameLocator("iframe").getByRole("button", { name: "Choose B" }).click();
    await page.getByText("From Options").waitFor();
    await page.getByText("Go with B", { exact: true }).waitFor();
    // The script's send came while the sign-in click and the navigation still
    // counted as activation, but before any click in the frame.
    expect(await page.getByText("Forged").count()).toBe(0);
  });
});

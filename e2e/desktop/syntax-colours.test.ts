/**
 * Tests that a code block in a message is drawn in syntax colours in the
 * packaged app, under the release Content-Security-Policy (spec 17, **Syntax
 * colours** and §Content-Security-Policy). The highlighter compiles its
 * WebAssembly from bytes, which the policy allows through `'wasm-unsafe-eval'`
 * alone, so this is the test that proves the policy and the highlighter fit:
 * no other suite runs the release policy over a coloured block.
 *
 * Run `pnpm build:desktop` and `pnpm build:binary` first.
 */
import { expect, it } from "vitest";
import { arrangeFleet, buildLiveCheck, openSignedIn, openThread, recordFrames } from "./harness";
import { TRANSCRIPT_SELECTOR } from "./thread-helpers";

/** The code the agent's message holds, in a fence that names TypeScript. */
const CODE = 'const greeting: string = "hi";\n// Says hello.\nconsole.log(greeting);';

it("colours a fenced block of a message, with the same text and size as plain, and no policy violation", async () => {
  const { url, fleet, client } = await arrangeFleet();
  const runner = await fleet.enlistRunner("studio");
  // The script waits on a Request until the page listens for violations, so
  // the message, and the highlighter it loads, arrive after the listener.
  const { thread, played } = await fleet.spawnScriptedThread(
    { runner, prompt: "Show me the greeting." },
    [
      { kind: "command", command: "cat greeting.ts", ask: true },
      { kind: "message", text: `Here it is:\n\n\`\`\`ts\n${CODE}\n\`\`\`` },
      { kind: "end", state: "completed" },
    ],
  );
  await fleet.waitForTurn(thread.id, 1, "waiting");
  const { page } = await openSignedIn(url);
  // Records the frames the page sends, which the live check reads.
  await page.evaluate(recordFrames);
  await openThread(page, "Show me the greeting.");
  await expect.poll(() => page.evaluate(buildLiveCheck(thread.id))).toBe(true);
  await page.evaluate(() => {
    const violations: string[] = [];
    Object.assign(globalThis, { violations });
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(event.effectiveDirective);
    });
  });

  const [openRequest] = (await client.session.read({ params: { id: thread.id } })).openRequests;
  await client.session.respondToApprovalRequest({
    params: { id: thread.id },
    payload: { requestId: openRequest!.requestId, decision: "allow" },
  });
  await played;
  await fleet.waitForTurn(thread.id, 1, "completed");
  const code = page.locator(`${TRANSCRIPT_SELECTOR} .code-block code`);
  await expect.poll(() => code.locator("span").count()).toBeGreaterThan(0);

  const drawn = await code.evaluate((element) => {
    const keyword = [...element.querySelectorAll("span")].find(
      (span) => span.textContent === "const ",
    )!;
    // The same text as one plain text node, in a copy of the block's `pre`
    // beside it, so both are laid out at the same width.
    const pre = element.parentElement!;
    const plain = pre.cloneNode(true) as HTMLElement;
    plain.querySelector("code")!.textContent = element.textContent;
    pre.after(plain);
    const size = (box: DOMRect) => [box.width, box.height];
    const sizes = {
      coloured: size(pre.getBoundingClientRect()),
      plain: size(plain.getBoundingClientRect()),
    };
    plain.remove();
    return {
      text: element.textContent,
      keywordColor: getComputedStyle(keyword).color,
      inkColor: getComputedStyle(element).color,
      ...sizes,
    };
  });
  expect(drawn.text).toBe(CODE);
  expect(drawn.keywordColor).not.toBe(drawn.inkColor);
  expect(drawn.coloured).toEqual(drawn.plain);

  // An inline script, which the policy refuses, as a control: Chromium reports
  // violations in the order they happen, so once the control's arrives, any
  // violation from drawing the block has arrived before it.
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

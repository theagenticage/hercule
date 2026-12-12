/**
 * Starts a scratch controller from source and fills one thread with a long
 * transcript, for `thread-open-bench.ts`. Prints the state the bench needs
 * as JSON on its last line and keeps the controller running until killed.
 *
 *     node apps/desktop/scripts/thread-open-seed.ts <home> <turns>
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { completeSetup, startController } from "../../../scripts/controller-process.ts";
import { connectFleet } from "./fleet.ts";
import type { ScriptStep } from "./scripted-runner.ts";

const [home, turnsArgument] = process.argv.slice(2);
if (home === undefined) throw new Error("usage: thread-open-seed.ts <home> <turns>");
const turns = Number(turnsArgument ?? "200");

const ANSWER = [
  "The checkout test fails because `fetchOrders` resolves after the test's timeout. " +
    "The mock server answers in **120 ms**, and the test waits 100 ms.",
  "",
  "- The timeout comes from `vitest.config.ts`.",
  "- The mock's delay comes from `mocks/orders.ts`.",
  "- Nothing else in the suite waits on the mock server.",
  "",
  "```ts",
  "const orders = await fetchOrders({ retry: 2 });",
  "expect(orders).toHaveLength(3);",
  "```",
  "",
  "I added a retry, and the test passes now.",
].join("\n");

/** One turn: a short message, eight tool calls and a Markdown answer. */
const turn = (index: number): ReadonlyArray<ScriptStep> => [
  { kind: "message", text: `Turn ${index}: let me look at the failing test first.`, deltaMs: 0 },
  { kind: "command", command: `rg -n "fetchOrders" src/checkout --turn ${index}` },
  { kind: "command", command: "pnpm test checkout" },
  { kind: "file_change", path: `src/checkout/orders-${index % 7}.test.ts` },
  { kind: "command", command: "pnpm test checkout" },
  { kind: "command", command: "git diff --stat" },
  { kind: "file_change", path: "src/checkout/mocks/orders.ts" },
  { kind: "command", command: "pnpm typecheck" },
  { kind: "command", command: "pnpm test checkout" },
  { kind: "message", text: ANSWER, deltaMs: 0 },
  { kind: "end", state: "completed" },
];

const controller = await startController({ home });
const setup = await completeSetup({ home, url: controller.url });
if (setup.code !== 0) throw new Error(`setup failed: ${setup.stderr}`);
const fleet = await connectFleet(controller.url);
const runner = await fleet.enlistRunner("bench-runner");
const project = await fleet.createProject("Checkout");
const placement = { runner, projectId: project.id };
// A few short threads, so the sidebar is not a single row.
for (let index = 0; index < 6; index += 1) {
  const { played } = await fleet.spawnScriptedThread(
    { ...placement, prompt: `Short thread ${index}` },
    turn(index),
  );
  await played;
}
const { thread, played } = await fleet.spawnScriptedThread(
  { ...placement, prompt: "The checkout test fails again. Can you find out why?" },
  turn(0),
);
await played;
const waitIdle = async (): Promise<void> => {
  for (;;) {
    const session = await fleet.call<{ status: string }>("GET", `/sessions/${thread.id}`);
    if (session.status === "idle") return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
await waitIdle();
for (let index = 1; index < turns; index += 1) {
  await fleet.call("POST", `/sessions/${thread.id}/input`, {
    text: `Turn ${index}: the checkout test fails again. Can you find out why?`,
  });
  await runner.playScript(thread.id, turn(index));
  await waitIdle();
  if (index % 50 === 0) console.error(`played ${index} turns`);
}
const rows = await fleet.readTranscript(thread.id);
const state = {
  url: controller.url,
  pid: controller.pid,
  token: fleet.token,
  sessionId: thread.id,
  title: thread.title,
  rowCount: rows.length,
  bytes: JSON.stringify(rows).length,
};
writeFileSync(join(home, "bench-state.json"), JSON.stringify(state));
console.log(JSON.stringify(state));
// Keep the controller and the runner alive for the bench.
await new Promise(() => {});

/**
 * The agents-list evidence page (#1418): the real desktop shell with the Fix
 * thread open, on a work with sibling threads and its own subagents, drawn
 * from fake records. Generated from this template by render.mjs, which fills
 * in __REPO__. Query string:
 *   ?theme=whitehaven|orient-express
 *   ?siblings=5|8       how many other threads the work has (8 folds three)
 *   ?pane=subagents     open the side pane on the Subagents tab (tally pill)
 *   ?motion=1           keep the app's animations (the recording uses it)
 */
import "/specimens/fixed-clock";
import { mountThreadSpecimen } from "/specimens/shell-page";
import { markSheetReady } from "/specimens/sheet-page";
import {
  buildSpecimenSession,
  CLAUDE_SONNET,
  SPECIMEN_NOW,
} from "/specimens/sidebar-fixture";
import { buildTranscript, FIX_STEPS, runItem, runTool } from "/specimens/thread-fixture";
import {
  CARD_RECORDS,
  CARD_THREAD,
} from "/specimens/thread-card-fixture";

const params = new URLSearchParams(location.search);
const siblingCount = Number(params.get("siblings") ?? "4");

const taskId = CARD_THREAD.task!.id;
const FIX_ID = CARD_THREAD.session.id;
// The siblings that have subagents get UUIDv7 ids, which the response decode requires.
const TESTS_ID = "01a0ec64-7e00-7000-8000-000000000002";
const DOCS_ID = "01a0ec64-7e00-7000-8000-000000000003";
const minutesAfterStart = (minutes: number): string =>
  new Date(SPECIMEN_NOW - 40 * 60_000 + minutes * 60_000).toISOString();

const subagent = (over: Record<string, unknown> & { id: string; sessionId: string }) => ({
  toolCalls: 3,
  startedAt: minutesAfterStart(2),
  ...over,
});

// The thread's own four subagents: two running with activity, one done, one failed (a child of a running one).
const OWN = [
  subagent({
    id: "own-1",
    sessionId: FIX_ID,
    description: "Read the 3-D Secure guide",
    agentType: "Explore",
    status: "completed",
    toolCalls: 6,
    result: "Stripe asks for SCA on every EU card over 30 EUR.",
    endedAt: minutesAfterStart(5),
  }),
  subagent({
    id: "own-2",
    sessionId: FIX_ID,
    description: "Find where checkout confirms the payment",
    agentType: "Explore",
    status: "running",
    toolCalls: 4,
    activity: "Reading src/checkout/confirm.ts",
    startedAt: minutesAfterStart(6),
  }),
  subagent({
    id: "own-3",
    sessionId: FIX_ID,
    parentSubagentId: "own-2",
    description: "Update the retry helper",
    agentType: "general-purpose",
    status: "failed",
    toolCalls: 7,
    result: "Tests still fail: the helper retries a declined card.",
    startedAt: minutesAfterStart(8),
    endedAt: minutesAfterStart(12),
  }),
  subagent({
    id: "own-4",
    sessionId: FIX_ID,
    description: "Write the EU card tests",
    agentType: "general-purpose",
    status: "running",
    toolCalls: 9,
    activity: "Editing test/checkout/sca.test.ts",
    startedAt: minutesAfterStart(7),
  }),
];

const sibling = (
  id: string,
  title: string,
  role: string,
  minutesAgo: number,
  over: Record<string, unknown>,
) =>
  buildSpecimenSession({
    id,
    title,
    role,
    projectId: "p-webshop",
    taskId,
    minutesAgo,
    model: CLAUDE_SONNET,
    ...over,
  });

// The siblings' subagents, read from the fake controller when a sibling row unfolds.
const SIBLING_SUBAGENTS: Record<string, ReturnType<typeof subagent>[]> = {
  [TESTS_ID]: [
    subagent({
      id: "t-1",
      sessionId: TESTS_ID,
      description: "Run the checkout suite",
      agentType: "general-purpose",
      status: "running",
      activity: "Running pnpm test checkout",
    }),
    subagent({
      id: "t-2",
      sessionId: TESTS_ID,
      description: "Write the declined-card cases",
      agentType: "general-purpose",
      status: "running",
      activity: "Editing test/checkout/declined.test.ts",
    }),
    subagent({
      id: "t-3",
      sessionId: TESTS_ID,
      description: "Read the Stripe test cards",
      agentType: "Explore",
      status: "completed",
      result: "Card 4000 0027 6000 3184 forces the challenge.",
      endedAt: minutesAfterStart(9),
    }),
  ],
  [DOCS_ID]: [
    subagent({
      id: "d-1",
      sessionId: DOCS_ID,
      description: "Collect the changed endpoints",
      agentType: "Explore",
      status: "completed",
      result: "Two endpoints changed: confirm and refund.",
      endedAt: minutesAfterStart(10),
    }),
    subagent({
      id: "d-2",
      sessionId: DOCS_ID,
      description: "Draft the release notes",
      agentType: "general-purpose",
      status: "completed",
      result: "Notes drafted in docs/releases/next.md.",
      endedAt: minutesAfterStart(14),
    }),
  ],
};

const SIBLINGS = [
  sibling("s-review", "Review the 3-D Secure fix", "review", 6, {
    openRequests: [
      {
        requestId: "rq-review",
        itemId: "it-review",
        kind: "question",
        detail: {
          questions: [
            {
              question: "Check the UK cards too?",
              header: "Question",
              options: [{ label: "Yes" }, { label: "No" }],
              multiSelect: false,
            },
          ],
        },
      },
    ],
  }),
  sibling(TESTS_ID, "Cover declined cards with tests", "tests", 3, {
    status: "busy",
    subagentCounts: { total: 3, running: 2 },
  }),
  sibling("s-config", "Move the Stripe keys to the new config", "config", 9, { status: "busy" }),
  sibling(DOCS_ID, "Write the 3-D Secure notes", "docs", 30, {
    subagentCounts: { total: 2, running: 0 },
  }),
  sibling("s-audit", "Audit the retry helper", "audit", 55, {}),
  sibling("s-logs", "Trace the declined-card logs", "logs", 70, {}),
  sibling("s-copy", "Reword the checkout error messages", "copy", 95, {}),
  sibling("s-a11y", "Check the checkout form with a screen reader", "a11y", 120, {}),
].slice(0, siblingCount);

const siblingIds = new Set(SIBLINGS.map((each) => each.id));
const records = {
  ...CARD_RECORDS,
  threads: [
    ...CARD_RECORDS.threads
      .filter((thread) => !siblingIds.has(thread.id) && thread.id !== "s-review" && thread.id !== "s-docs")
      .map((thread) =>
        thread.id === FIX_ID ? { ...thread, subagentCounts: { total: 4, running: 2 } } : thread,
      ),
    ...SIBLINGS,
  ],
};
// A long history: `rows` file reads and a message after every eighth, between the Fix thread's own steps and its Request.
const longCount = Number(params.get("rows") ?? "0");
const longSteps = Array.from({ length: longCount }, (_, i) => {
  const at = 440 + (i * 1250) / Math.max(longCount, 1);
  return i % 8 === 7
    ? runItem([at, at + 1], `long-m-${String(i)}`, "assistant_message", undefined, `Checked file ${String(i)}: it needs the same guard.`)
    : runTool([at, at + 1], `long-r-${String(i)}`, "file_read", "Read", { file_path: `src/checkout/file-${String(i)}.ts` });
}).flat();
const steps = [...FIX_STEPS.slice(0, -1), ...longSteps, FIX_STEPS[FIX_STEPS.length - 1]!];
const transcript = buildTranscript(steps);
(globalThis as { __transcriptRows?: number }).__transcriptRows = transcript.length;
const thread = {
  ...CARD_THREAD,
  transcript,
  session: { ...CARD_THREAD.session, subagentCounts: { total: 4, running: 2 } },
  subagents: OWN,
};

(globalThis as { __specimenFetch?: unknown }).__specimenFetch = (url: string) => {
  const match = /\/api\/v1\/sessions\/([^/]+)\/subagents(\?|$)/.exec(url);
  const items = match === null ? undefined : SIBLING_SUBAGENTS[match[1]!];
  return items === undefined
    ? undefined
    : Promise.resolve(
        new Response(JSON.stringify({ items }), {
          headers: { "content-type": "application/json" },
        }),
      );
};

await mountThreadSpecimen(records, thread);

async function waitFor(selector: string): Promise<HTMLElement> {
  const deadline = performance.now() + 5000;
  for (;;) {
    const found = document.querySelector<HTMLElement>(selector);
    if (found !== null) return found;
    if (performance.now() > deadline) throw new Error(`Never drew ${selector}.`);
    await new Promise((resolve) => requestAnimationFrame(resolve));
  }
}

if (params.get("pane") === "subagents") {
  (await waitFor(".tally-pill-button")).click();
  await waitFor(".side-pane .subagent-row");
} else if (params.get("float") === "1") {
  await waitFor('button[aria-label="Thread card"]');
} else {
  await waitFor(".thread-card .thread-card-row");
}
if (params.get("motion") !== "1") {
  const style = document.createElement("style");
  style.textContent = "* { animation: none !important; }";
  document.head.append(style);
}
await markSheetReady();

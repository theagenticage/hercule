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
  buildSpecimenProviderAccount,
  buildSpecimenSession,
  CLAUDE_OPUS,
  CLAUDE_SONNET,
  GPT,
  SPECIMEN_ACCOUNTS,
  SPECIMEN_NOW,
  type SpecimenModel,
} from "/specimens/sidebar-fixture";
import { PROVIDER_PLUGINS } from "/specimens/settings-providers-fixture";
import { buildPlugin } from "/specimens/plugins-fixture";
import { PROVIDERS } from "/@fs/__REPO__/packages/client-core/src/testing.ts";
import {
  CARD_RECORDS,
  CARD_THREAD,
} from "/specimens/thread-card-fixture";

// Google: the plugin's own mark (plugins/google/src/index.ts) and its provider.
const GOOGLE_MARK_PATH =
  "M8.32 7.28v2.186667h5.226667c-0.16 1.226667 -0.568667 2.124667 -1.191333 2.755333 -0.764667 0.764667 -1.955333 1.6 -4.035333 1.6 -3.218 0 -5.733333 -2.595333 -5.733333 -5.813333s2.515333 -5.813333 5.733333 -5.813333c1.733333 0 3.004667 0.684667 3.938 1.564667l1.538 -1.538C12.498 0.96 10.755333 0 8.32 0 3.911333 0 0.204667 3.591333 0.204667 8s3.706667 8 8.115333 8c2.382 0 4.178 -0.782 5.582 -2.24 1.44 -1.44 1.893333 -3.475333 1.893333 -5.111333 0 -0.506667 -0.035333 -0.978 -0.115333 -1.368667H8.32z";
(PROVIDERS as unknown as unknown[]).push({
  id: "google/google",
  pluginId: "google",
  displayName: "Google",
  defaultHarnessId: "antigravity/antigravity",
  kinds: [
    {
      id: "subscription-per-machine",
      title: "Google subscription",
      description: "Sign in with a Google subscription on each machine.",
      setup: [{ kind: "harness-login", method: "sign-in" }],
      harnesses: ["antigravity/antigravity"],
    },
  ],
});
const GEMINI: SpecimenModel = {
  providerAccountId: "a-gemini",
  harnessId: "antigravity/antigravity",
  slug: "gemini-3-pro",
  name: "Gemini 3 Pro",
  imageInput: { maxBytes: null },
  options: [],
};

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
    model: CLAUDE_OPUS,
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
    model: GPT,
    status: "busy",
    subagentCounts: { total: 3, running: 2 },
  }),
  sibling("s-config", "Move the Stripe keys to the new config", "config", 9, { model: GEMINI, status: "busy" }),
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
  accounts: [
    ...SPECIMEN_ACCOUNTS,
    buildSpecimenProviderAccount("a-gemini", "google/google", GEMINI.harnessId, [GEMINI]),
  ],
  plugins: [
    ...PROVIDER_PLUGINS.filter((plugin) => plugin.id === "anthropic" || plugin.id === "openai"),
    buildPlugin("google", "Google", { paths: [GOOGLE_MARK_PATH] }),
  ],
  threads: [
    ...CARD_RECORDS.threads
      .filter((thread) => !siblingIds.has(thread.id) && thread.id !== "s-review" && thread.id !== "s-docs")
      .map((thread) =>
        thread.id === FIX_ID ? { ...thread, subagentCounts: { total: 4, running: 2 } } : thread,
      ),
    ...SIBLINGS,
  ],
};
const thread = {
  ...CARD_THREAD,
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
} else {
  await waitFor(".thread-card .thread-card-row");
}
if (params.get("motion") !== "1") {
  const style = document.createElement("style");
  style.textContent = "* { animation: none !important; }";
  document.head.append(style);
}
await markSheetReady();

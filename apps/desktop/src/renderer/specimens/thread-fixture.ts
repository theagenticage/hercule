/**
 * The records the thread specimen seeds its query cache with, as the
 * controller would return them: the Fix thread of the Bureau book's
 * session-active.html, open, with its transcript, its queued input and the
 * workspace it shares with the Read thread.
 *
 * The Fix thread asked to run `git push` ten minutes ago and has waited on
 * the user since. Its turn ran two work stretches, each ended by a message
 * of the agent's, at the book's times: the user wrote at 09:02, the agent
 * answered at 09:04 and 09:09, and the Request opened at 09:31. Every time is
 * in UTC, which the capture sets as the system time zone.
 *
 * Everything else is the sidebar specimen's (sidebar-fixture.ts), with three
 * changes the header needs:
 *
 * - Fix and Read share an own-branch workspace, so the header draws both
 *   tabs;
 * - Fix started at 09:02, before Read, so it is the lead and names the work
 *   in the header's crumb, and the tabs show the roles "fix" and "research"
 *   where the book shows the titles;
 * - Fix runs Opus 5.5 at high effort with edits accepted, as the book's
 *   composer shows it.
 *
 * The sidebar keeps its own Fix thread, because the book's sidebar draws no
 * workspace labels, and it shortens the Request to "Run git push?".
 */
import type {
  Input,
  OpenRequest,
  PermissionRequest,
  Profile,
  Session,
  Subagent,
  TranscriptRow,
  Workspace,
} from "@hercule/contract";
import { buildCheckout, buildWorkspace } from "@hercule/client-core/threads/testing";
import type { EventBody } from "../app/testing";
import { ADA, buildAssistantSession } from "./assistant-states-fixture";
import type { SidebarRecords, ThreadScreenRecords } from "./shell-page";
import { PROVIDER_PLUGINS } from "./settings-providers-fixture";
import CHECKOUT_3DS_MODAL from "./tool-images/checkout-3ds-modal.webp";
import CHECKOUT_DECLINED from "./tool-images/checkout-declined.webp";
import CHECKOUT_MOBILE from "./tool-images/checkout-mobile.webp";
import {
  buildSpecimenSession,
  CLAUDE_OPUS,
  CLAUDE_SONNET,
  FIX_THREAD_ID,
  SPECIMEN_NOW,
  SPECIMEN_RECORDS,
  STUDIO_MAC,
} from "./sidebar-fixture";

/** The thread that shares the Fix thread's workspace, drawn as the header's second tab. */
const READ_THREAD_ID = "s-read";

/** The Request the Fix thread waits on: may the agent push its branch. */
const PUSH_REQUEST: OpenRequest = {
  requestId: "rq-fix-push",
  itemId: "it-push",
  kind: "command_approval",
  decisions: ["allow", "allow_always", "deny"],
  detail: { command: "git push -u origin fix/3ds-eu-cards" },
};

/**
 * The workspace Fix and Read work in: its own branch of webshop, on
 * studio-mac. Its ids are UUIDs, as the client sends them: its Changes tab
 * reads the workspace's changes through the fake controller.
 */
export const FIX_WORKSPACE: Workspace = buildWorkspace({
  id: "01a0ec64-7a00-7000-8000-000000000001",
  runnerId: STUDIO_MAC.id,
  kind: "ephemeral",
  checkouts: [
    {
      ...buildCheckout("r-webshop", "fix/3ds-eu-cards"),
      checkoutId: "01a0ec64-7a00-7000-8000-000000000002",
      form: "worktree",
      startingRevision: { kind: "remote", branch: "main" },
    },
  ],
  sessionIds: [FIX_THREAD_ID, READ_THREAD_ID],
});

/** The Fix thread, working and waiting on `PUSH_REQUEST`, which opened ten minutes ago. */
export const FIX_SESSION = buildSpecimenSession({
  id: FIX_THREAD_ID,
  title: "Fix 3-D Secure checkout for EU cards",
  role: "fix",
  projectId: "p-webshop",
  status: "busy",
  minutesAgo: 10,
  // Started when the user wrote at 09:02, before Read, so Fix is the lead of the pair and the
  // header names the work after it.
  createdAt: new Date(SPECIMEN_NOW - 39 * 60_000).toISOString(),
  model: CLAUDE_OPUS,
  modelSelection: { model: CLAUDE_OPUS.slug, options: { effort: "high" } },
  requestedAccessMode: "auto-accept-edits",
  accessMode: "auto-accept-edits",
  workspaceId: FIX_WORKSPACE.id,
  openRequests: [PUSH_REQUEST],
});

/** The moment the Fix thread's turn started: 2026-09-29 09:02 UTC. */
export const TURN_START = Date.UTC(2026, 8, 29, 9, 2, 0);

/** The one turn of the Fix thread. */
const TURN_ID = "turn-1";

/** The row that starts an item, without the fields every event has. */
type ItemStartedBody = Extract<EventBody, { _tag: "item.started" }>;

/** The kind of item a transcript row starts. */
type ItemKind = ItemStartedBody["kind"];

/** What the harness reports about an item as it starts and completes. */
type ItemDetail = NonNullable<ItemStartedBody["detail"]>;

/** One event of the transcript, and how many seconds after `TURN_START` it happened. */
export type TranscriptStep = readonly [seconds: number, event: EventBody];

/**
 * Returns the steps of one item that runs from `from` to `to` seconds: its
 * start, the text it wrote when `text` is given, and its completion.
 */
export const runItem = (
  [from, to]: readonly [number, number],
  itemId: string,
  kind: ItemKind,
  detail: ItemDetail | undefined,
  text?: string,
): TranscriptStep[] => {
  const item = { turnId: TURN_ID, itemId, kind, ...(detail === undefined ? {} : { detail }) };
  return [
    [from, { _tag: "item.started", ...item }],
    ...(text === undefined
      ? []
      : [
          [
            to,
            {
              _tag: "content.delta",
              turnId: TURN_ID,
              itemId,
              streamKind: "assistant_text",
              delta: text,
            },
          ] as const,
        ]),
    [to, { _tag: "item.completed", ...item, status: "completed" }],
  ];
};

/**
 * Returns the steps of a tool call Claude Code reports: its name and its
 * input, as the adapter passes them on. A file read also carries its fixed
 * field `path`, as the adapter sets it from the input's `file_path`.
 */
export const runTool = (
  seconds: readonly [number, number],
  itemId: string,
  kind: ItemKind,
  name: string,
  input: Record<string, string>,
): TranscriptStep[] =>
  runItem(seconds, itemId, kind, {
    ...(kind === "file_read" ? { path: input.file_path } : {}),
    name,
    input,
    ...(kind === "tool_call" ? { kind: "native" } : {}),
  });

/** The agent's first message: the cause, the fix, and how it was made. */
const CAUSE_MESSAGE = [
  "Found it. Since Stripe SDK v14, `confirmPayment` returns `status: 'requires_action'` for cards " +
    "that need 3\u2011D Secure. `handlePaymentResult` in `src/checkout/payment.ts` only handles " +
    '`succeeded` and treats everything else as a failure, so we show "Card declined" instead of ' +
    "opening the 3\u2011D Secure modal.",
  "",
  "```ts",
  'if (result.status === "requires_action") {',
  "  return openThreeDSModal(result.clientSecret);",
  "}",
  "```",
  "",
  "I wrote a failing test first, then the fix.",
].join("\n");

/**
 * The Fix thread's turn, in seconds after 09:02:
 *
 * - 0: the user's message;
 * - 5 to 74: six file reads and one command, the first work stretch;
 * - 134: the agent's first message, 2m 14s after the user's;
 * - 145 to 300: three edits and the test run, the second work stretch;
 * - 431: the agent's second message, 4m 51s after the first one ended;
 * - 1740: the Request to push, at 09:31.
 *
 * The push's own item has not started: the book draws no work stretch after
 * the second message, and a started item would draw one.
 */
export const FIX_STEPS: ReadonlyArray<TranscriptStep> = [
  [0, { _tag: "turn.started", turnId: TURN_ID, model: CLAUDE_OPUS.slug }],
  ...runItem([0, 0], "it-ask", "user_message", {
    text:
      "Checkout fails for EU cards that need 3\u2011D Secure since deploy #1289. Find the cause " +
      "and fix it. Add a test that reproduces it first.",
  }),
  ...runTool([5, 6], "it-read-1", "file_read", "Read", { file_path: "src/checkout/payment.ts" }),
  ...runTool([12, 13], "it-read-2", "file_read", "Read", { file_path: "src/checkout/stripe.ts" }),
  ...runTool([20, 21], "it-read-3", "file_read", "Read", {
    file_path: "src/checkout/3ds-modal.tsx",
  }),
  ...runTool([31, 32], "it-read-4", "file_read", "Read", {
    file_path: "src/checkout/checkout.tsx",
  }),
  ...runTool([45, 46], "it-read-5", "file_read", "Read", { file_path: "package.json" }),
  ...runTool([58, 59], "it-read-6", "file_read", "Read", { file_path: "CHANGELOG.md" }),
  ...runTool([70, 74], "it-log", "command_execution", "Bash", {
    command: "git log --oneline -5 -- src/checkout",
  }),
  ...runItem([134, 140], "it-cause", "assistant_message", undefined, CAUSE_MESSAGE),
  ...runTool([145, 150], "it-test", "file_change", "Write", {
    file_path: "src/checkout/payment.test.ts",
  }),
  ...runTool([170, 176], "it-fix", "file_change", "Edit", { file_path: "src/checkout/payment.ts" }),
  ...runTool([190, 195], "it-modal", "file_change", "Edit", {
    file_path: "src/checkout/3ds-modal.tsx",
  }),
  ...runTool([210, 300], "it-run-tests", "command_execution", "Bash", {
    command: "pnpm test checkout",
  }),
  ...runItem(
    [431, 434],
    "it-ready",
    "assistant_message",
    undefined,
    "Tests pass. Ready to push the branch and open a pull request.",
  ),
  [1740, { _tag: "request.opened", request: PUSH_REQUEST }],
];

/** Returns the transcript rows of `steps` for the Fix thread, with positions from 1. */
export const buildTranscript = (steps: ReadonlyArray<TranscriptStep>): TranscriptRow[] =>
  steps.map(([seconds, body], index) => {
    const at = new Date(TURN_START + seconds * 1000).toISOString();
    return {
      position: index + 1,
      at,
      event: { ...body, eventId: `event-${String(index + 1)}`, sessionId: FIX_THREAD_ID, at },
    };
  });

/**
 * The Fix thread with two runtime warnings and a runtime error among its
 * work, which the book never draws: a short warning and the error under it,
 * between two reads, so the two notes can be compared side by side, and a
 * long warning, as the runner writes it when it shrinks an oversized event,
 * between the last edit and the test run.
 */
const FIX_STEPS_WITH_WARNINGS: ReadonlyArray<TranscriptStep> = FIX_STEPS.flatMap((step) => {
  const [seconds] = step;
  if (seconds === 31) {
    return [
      [
        24,
        {
          _tag: "runtime.warning",
          turnId: TURN_ID,
          message: "Overloaded (529). Retrying in 4s, attempt 1 of 10.",
        },
      ],
      [
        28,
        {
          _tag: "runtime.error",
          turnId: TURN_ID,
          class: "unknown",
          message: "API Error: Connection error.",
        },
      ],
      step,
    ] as const;
  }
  if (seconds === 210) {
    return [
      [
        196,
        {
          _tag: "runtime.warning",
          turnId: TURN_ID,
          message:
            "A tool call result was 6.43 MiB, too large to send (the limit is 2 MiB), so its output " +
            "and raw data were left out. Item toolu_01HZK7Q4X9V3RTD8NB2WMJ5FEA.",
        },
      ],
      step,
    ] as const;
  }
  return [step];
});

/**
 * What Claude Code keeps of a conversation when it compacts it: the preface
 * it adds, then the start of its summary. Cut short, as the runner cuts a
 * summary to the length of a message.
 */
const COMPACTION_SUMMARY = [
  "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier part of the conversation.",
  "",
  "Summary:",
  "1. Primary request: checkout fails for EU cards that need 3\u2011D Secure since deploy #1289. Find the cause, add a test that reproduces it, then fix it.",
  "2. Key files: src/checkout/payment.ts (handlePaymentResult), src/checkout/stripe.ts, src/checkout/3ds-modal.tsx.",
  "3. Findings so far: Stripe SDK v14 returns `requires_action`, which handlePaymentResult treats as a failure.",
].join("\n");

/**
 * The Fix thread with the runtime notices, the labelled unknown step and the
 * finished compaction the harness reports, which the book never draws:
 *
 * - "Conversation was cleared", before the turn starts, in no turn;
 * - "Recalled 3 memories", between two reads of the first stretch;
 * - a step the runner could not map, labelled `claude: system/foo_bar`;
 * - a long runtime notice that wraps, in the second stretch;
 * - a compaction that finished, with its token counts and its summary.
 */
const FIX_STEPS_WITH_RUNTIME_NOTICES: ReadonlyArray<TranscriptStep> = [
  [-90, { _tag: "runtime.notice", message: "Conversation was cleared" }],
  ...FIX_STEPS.flatMap((step): TranscriptStep[] => {
    const [seconds] = step;
    if (seconds === 20) {
      return [
        [16, { _tag: "runtime.notice", turnId: TURN_ID, message: "Recalled 3 memories" }],
        ...runItem([18, 19], "it-unknown", "unknown", { label: "claude: system/foo_bar" }),
        step,
      ];
    }
    if (seconds === 170) {
      return [
        [
          152,
          {
            _tag: "runtime.notice",
            turnId: TURN_ID,
            message:
              "Context is 91% full. Claude Code will compact the conversation on its own " +
              "when it runs out, or you can run /compact now to choose what it keeps.",
          },
        ],
        [
          155,
          {
            _tag: "item.started",
            turnId: TURN_ID,
            itemId: "it-compact",
            kind: "context_compaction",
          },
        ],
        [
          160,
          {
            _tag: "item.completed",
            turnId: TURN_ID,
            itemId: "it-compact",
            kind: "context_compaction",
            status: "completed",
            detail: {
              trigger: "auto",
              tokensBefore: 182000,
              tokensAfter: 31000,
              summary: COMPACTION_SUMMARY,
            },
          },
        ],
        step,
      ];
    }
    return [step];
  }),
];

/**
 * The Fix thread while Claude Code compacts the conversation, which the book
 * never draws: the transcript up to the agent's first message, then a
 * compaction that has started and not finished, and nothing waited on.
 */
const FIX_STEPS_COMPACTING: ReadonlyArray<TranscriptStep> = [
  ...FIX_STEPS.filter(([seconds]) => seconds <= 140),
  [
    150,
    { _tag: "item.started", turnId: TURN_ID, itemId: "it-compact", kind: "context_compaction" },
  ],
];

/** What the first read returned: the start of src/checkout/payment.ts, with one line wider than the box. */
const PAYMENT_SOURCE = [
  'import type { PaymentIntentResult, Stripe, StripeElements } from "@stripe/stripe-js";',
  'import { reportCheckoutError } from "./errors";',
  "",
  "/** Handles the result of `confirmPayment`, and shows the card error when the payment did not succeed. */",
  "export async function handlePaymentResult(result: PaymentIntentResult): Promise<CheckoutOutcome> {",
  "  if (result.error) {",
  "    reportCheckoutError(result.error);",
  '    return { kind: "declined", message: result.error.message ?? "Card declined" };',
  "  }",
  '  if (result.paymentIntent.status === "succeeded") {',
  '    return { kind: "paid", paymentIntentId: result.paymentIntent.id };',
  "  }",
  '  return { kind: "declined", message: "Card declined" };',
  "}",
].join("\n");

/**
 * Returns `step` with its completion's detail set to `detail`, and its status
 * to `status`, when it completes the item `itemId`; any other step as it is.
 */
const setCompletion = (
  step: TranscriptStep,
  itemId: string,
  status: "completed" | "failed",
  detail: ItemDetail,
): TranscriptStep => {
  const [seconds, event] = step;
  return event._tag === "item.completed" && event.itemId === itemId
    ? [seconds, { ...event, status, detail }]
    : step;
};

/** One step of the Fix thread's todo list. */
type TodoStepBody = {
  readonly text: string;
  readonly status: "pending" | "in_progress" | "completed";
};

/**
 * Returns the todo list of the Fix thread with its first `completedCount`
 * steps completed, the next one in progress and the rest pending. The agent
 * sends its whole list again each time, as Claude Code's TodoWrite does.
 */
const buildTodoSteps = (completedCount: number): TodoStepBody[] =>
  [
    "Find where Stripe's result is handled",
    "Write a test that reproduces the failure",
    "Handle requires_action in handlePaymentResult",
    "Open the 3\u2011D Secure modal for it",
    "Run the checkout tests",
  ].map((text, index) => ({
    text,
    status:
      index < completedCount ? "completed" : index === completedCount ? "in_progress" : "pending",
  }));

/** Returns an `item.updated` step of the Fix thread's todo list, `completedCount` steps in. */
const buildTodoListUpdate = (seconds: number, completedCount: number): TranscriptStep => [
  seconds,
  {
    _tag: "item.updated",
    turnId: TURN_ID,
    itemId: "it-todo",
    kind: "todo_list",
    detail: { steps: buildTodoSteps(completedCount) },
  },
];

/** The text of the plan the agent proposes in the Fix thread's first stretch. */
const PLAN_TEXT = [
  "1. Write a test that reproduces the failure with a `requires_action` result.",
  "2. Handle `requires_action` in handlePaymentResult by opening the 3\u2011D Secure modal.",
  "3. Run the checkout tests.",
].join("\n");

/**
 * The Fix thread whose first stretch shows what an open stretch draws, which
 * the book never draws: a web search and a page fetch before the reads, what
 * the first read returned, a command that failed with its error, a wait, a
 * generated image, a plan with its text, and the agent's todo list. The list
 * is one item, started with no step done and updated in place twice, so it
 * ends at "Tasks 2/5" with the third step in progress.
 */
const FIX_STEPS_WITH_RESULTS: ReadonlyArray<TranscriptStep> = [
  ...FIX_STEPS.slice(0, 3),
  ...runItem([2, 4], "it-search", "web_search", {
    name: "WebSearch",
    input: { query: "Stripe confirmPayment requires_action 3-D Secure SDK v14" },
  }),
  ...runItem([4, 5], "it-fetch", "web_search", {
    name: "WebFetch",
    url: "https://docs.stripe.com/payments/3d-secure/authentication-flow",
  }),
  [
    7,
    {
      _tag: "item.started",
      turnId: TURN_ID,
      itemId: "it-todo",
      kind: "todo_list",
      detail: { steps: buildTodoSteps(0) },
    },
  ],
  ...FIX_STEPS.slice(3).flatMap((step): TranscriptStep[] => {
    const [seconds] = step;
    const completed = setCompletion(
      setCompletion(step, "it-read-1", "completed", {
        content: [{ type: "text", text: PAYMENT_SOURCE }],
      }),
      "it-log",
      "failed",
      {
        content:
          "fatal: bad revision 'src/checkout'\nhint: use '--' to separate paths from revisions",
      },
    );
    if (seconds === 45) {
      return [...runItem([33, 43], "it-wait", "wait", { durationMs: 10_000 }), completed];
    }
    if (seconds === 58) {
      return [
        ...runItem([47, 56], "it-image", "image_generation", {
          path: "/tmp/checkout-3ds-mock.png",
        }),
        completed,
      ];
    }
    if (seconds === 70) {
      return [
        ...runItem([61, 62], "it-plan", "plan", undefined).map((planStep) =>
          setCompletion(planStep, "it-plan", "completed", { content: PLAN_TEXT }),
        ),
        buildTodoListUpdate(66, 1),
        completed,
      ];
    }
    if (seconds === 145) return [buildTodoListUpdate(143, 2), completed];
    return [completed];
  }),
];

/**
 * Returns the steps of a reasoning item that runs from `from` to `to`
 * seconds, with `text` as what it thought: its start, its text, and its
 * completion.
 */
const runReasoning = (
  [from, to]: readonly [number, number],
  itemId: string,
  text: string,
): TranscriptStep[] => [
  [from, { _tag: "item.started", turnId: TURN_ID, itemId, kind: "reasoning" }],
  [
    to,
    { _tag: "content.delta", turnId: TURN_ID, itemId, streamKind: "reasoning_text", delta: text },
  ],
  [to, { _tag: "item.completed", turnId: TURN_ID, itemId, kind: "reasoning", status: "completed" }],
];

/**
 * The Fix thread's first turn with what the agent thought: a stretch of
 * reasoning alone, a short message, then a stretch that starts with
 * reasoning in Markdown (a heading, bold, a link, inline code, a list, a
 * fence and paragraphs, more than ten lines in all) before the reads.
 * It ends with the cause, and the turn completes.
 */
const FIX_STEPS_THINKING: ReadonlyArray<TranscriptStep> = [
  ...FIX_STEPS.slice(0, 3),
  ...runReasoning(
    [1, 3],
    "it-think-1",
    "The failures started with deploy #1289, which bumped the Stripe SDK to v14. " +
      "The cause is most likely in how the checkout reads the result of a payment.",
  ),
  ...runItem(
    [3, 4],
    "it-plan-note",
    "assistant_message",
    undefined,
    "I'll read the checkout code first.",
  ),
  ...runReasoning(
    [4, 5],
    "it-think-2",
    [
      "### Where to look",
      "",
      "**The SDK changed.** Its [changelog](https://docs.stripe.com/changelog) says `confirmPayment` now returns early for cards that need 3\u2011D Secure. Three places read its result:",
      "",
      "- `handlePaymentResult` in `payment.ts`",
      "- the modal in `3ds-modal.tsx`",
      "- the retry in `checkout.tsx`",
      "",
      "If `handlePaymentResult` only knows `succeeded`, every card that needs the extra step reads as declined. The branch it needs:",
      "",
      "```ts",
      'if (result.status === "requires_action") {',
      "  return openThreeDSModal(result.clientSecret);",
      "}",
      "```",
      "",
      "The retry in `checkout.tsx` may hide the same mistake: it calls `confirmPayment` again after a decline, so a card that needs the extra step would be charged twice once the modal works. I'll read it after the payment code, and check whether the tests cover a card that needs 3\u2011D Secure at all.",
    ].join("\n"),
  ),
  ...FIX_STEPS.slice(3).filter(([seconds]) => seconds <= 140),
  [141, { _tag: "turn.completed", turnId: TURN_ID, state: "completed" }],
];

/** The message the user queued behind the turn, four minutes ago. */
export const QUEUED_INPUT: Input = {
  id: "in-apple-pay",
  sessionId: FIX_THREAD_ID,
  source: "user",
  actor: "user",
  text: "Also check the Apple Pay path",
  attachments: [],
  status: "queued",
  delivery: null,
  createdAt: new Date(SPECIMEN_NOW - 4 * 60_000).toISOString(),
  deliveredAt: null,
  sentAt: null,
  reason: null,
  paused: false,
};

/** The Fix thread as the thread screen reads it. */
export const FIX_THREAD: ThreadScreenRecords = {
  session: FIX_SESSION,
  transcript: buildTranscript(FIX_STEPS),
  queuedInputs: [QUEUED_INPUT],
};

/** The Fix thread with runtime warnings and an error among its work, for the thread specimen's `?state=warning`. */
export const FIX_THREAD_WITH_WARNINGS: ThreadScreenRecords = {
  ...FIX_THREAD,
  transcript: buildTranscript(FIX_STEPS_WITH_WARNINGS),
};

/** The Fix thread with runtime notices, a labelled unknown step and a finished compaction, for the thread specimen's `?state=runtime-notices`. */
export const FIX_THREAD_WITH_RUNTIME_NOTICES: ThreadScreenRecords = {
  ...FIX_THREAD,
  transcript: buildTranscript(FIX_STEPS_WITH_RUNTIME_NOTICES),
};

/** The Fix thread while a compaction runs, for the thread specimen's `?state=compacting`. */
export const FIX_THREAD_COMPACTING: ThreadScreenRecords = {
  ...FIX_THREAD,
  session: { ...FIX_SESSION, openRequests: [] },
  transcript: buildTranscript(FIX_STEPS_COMPACTING),
};

/** The Fix thread with what its agent thought, for the thread specimen's `?state=thinking`. */
export const FIX_THREAD_THINKING: ThreadScreenRecords = {
  ...FIX_THREAD,
  session: { ...FIX_SESSION, status: "idle", openRequests: [] },
  transcript: buildTranscript(FIX_STEPS_THINKING),
  queuedInputs: [],
};

/** The Fix thread with results in its first stretch, for the thread specimen's `?state=steps`. */
export const FIX_THREAD_WITH_RESULTS: ThreadScreenRecords = {
  ...FIX_THREAD,
  transcript: buildTranscript(FIX_STEPS_WITH_RESULTS),
};

/** The ids of the images the Fix thread's screenshot steps returned, which the controller stored. */
const SHOT_IDS = {
  declined: "01a0ec64-a100-7000-8000-000000000001",
  modal: "01a0ec64-a100-7000-8000-000000000002",
  mobile: "01a0ec64-a100-7000-8000-000000000003",
  receipt: "01a0ec64-a100-7000-8000-000000000004",
} as const;

/** Returns a stored image's reference in a step's result, as the runner writes it. */
const storedShot = (id: string, sizeBytes: number) =>
  ({ type: "image", attachment: { id, mimeType: "image/png", sizeBytes } }) as const;

/**
 * The Fix thread after its tests passed, checking the checkout by eye before
 * it asks to push: it reads the screenshot it took of the bug, takes two of
 * the fixed checkout with the Playwright MCP server, desktop and phone, then
 * reads two more shots. The receipt's file is stored but its read fails, and
 * the full-page shot was too large to keep. The last two reads fold into one
 * row, "Read 2 files".
 */
const FIX_STEPS_WITH_SCREENSHOTS: ReadonlyArray<TranscriptStep> = FIX_STEPS.flatMap(
  (step): TranscriptStep[] => {
    const [seconds, event] = step;
    if (seconds !== 431 || event._tag !== "item.started") return [step];
    const read = (
      from: number,
      itemId: string,
      path: string,
      content: ReadonlyArray<
        ReturnType<typeof storedShot> | { readonly type: "image"; readonly unavailable: string }
      >,
    ) =>
      runTool([from, from + 1], itemId, "file_read", "Read", { file_path: path }).map((readStep) =>
        setCompletion(readStep, itemId, "completed", { content }),
      );
    return [
      ...read(305, "it-shot-before", "/tmp/checkout-shots/declined-before-fix.png", [
        storedShot(SHOT_IDS.declined, 52_584),
      ]),
      ...runItem([312, 318], "it-shot-after", "tool_call", {
        name: "browser_take_screenshot",
        server: "playwright",
        input: { url: "http://localhost:5173/checkout", sizes: "1280x800, 390x844" },
      }).map((shotStep) =>
        setCompletion(shotStep, "it-shot-after", "completed", {
          content: [
            {
              type: "text",
              text: "Took 2 screenshots of http://localhost:5173/checkout: 1280\u00d7800 and 390\u00d7844.",
            },
            storedShot(SHOT_IDS.modal, 68_274),
            storedShot(SHOT_IDS.mobile, 35_029),
          ],
        }),
      ),
      ...read(322, "it-shot-receipt", "/tmp/checkout-shots/receipt.png", [
        storedShot(SHOT_IDS.receipt, 41_200),
      ]),
      ...read(324, "it-shot-full", "/tmp/checkout-shots/checkout-full-page.png", [
        { type: "image", unavailable: "The image is larger than 10 MB, so it was not kept." },
      ]),
      step,
    ];
  },
);

/**
 * The Fix thread with screenshots among its work, for the thread specimen's
 * `?state=images`, and the image files the fake controller answers with.
 */
export const FIX_THREAD_WITH_SCREENSHOTS: ThreadScreenRecords = {
  ...FIX_THREAD,
  session: { ...FIX_SESSION, status: "idle", openRequests: [] },
  transcript: buildTranscript(FIX_STEPS_WITH_SCREENSHOTS),
  queuedInputs: [],
  toolImages: new Map([
    [SHOT_IDS.declined, CHECKOUT_DECLINED],
    [SHOT_IDS.modal, CHECKOUT_3DS_MODAL],
    [SHOT_IDS.mobile, CHECKOUT_MOBILE],
    [SHOT_IDS.receipt, null],
  ]),
};

/** The Fix thread's agent asks to start the release workflow, which its profile does not allow. */
const RELEASE_REQUEST: PermissionRequest = {
  id: "01a0ec64-9e00-7000-8000-000000000001",
  grant: "run.start",
  reason: "The fix is ready. I want to start the Release workflow to ship it to staging.",
  operation: { op: "run.start", input: { workflowId: "release" } },
  createdAt: new Date(SPECIMEN_NOW - 2 * 60_000).toISOString(),
};

/** A second request of the Fix thread, which names no operation. */
const SECRET_REQUEST: PermissionRequest = {
  id: "01a0ec64-9e00-7000-8000-000000000002",
  grant: "secret.read",
  reason: "The staging smoke test needs the 3-D Secure sandbox key.",
  createdAt: new Date(SPECIMEN_NOW - 60_000).toISOString(),
};

/** The profile the Fix thread runs on. */
const WORKER_PROFILE: Profile = {
  id: FIX_SESSION.permissionProfileId,
  name: "worker",
  grants: [],
  shipped: true,
  createdAt: new Date(SPECIMEN_NOW - 30 * 24 * 60 * 60_000).toISOString(),
  updatedAt: new Date(SPECIMEN_NOW - 30 * 24 * 60 * 60_000).toISOString(),
};

/**
 * The Fix thread working with no agent Request open and `openPermissionRequests`
 * open, for the thread specimen's `?state=permission` pages and their variants.
 */
export const buildFixThreadWithPermissionRequests = (several: boolean): ThreadScreenRecords => ({
  ...FIX_THREAD,
  session: {
    ...FIX_SESSION,
    openRequests: [],
    openPermissionRequests: several ? [RELEASE_REQUEST, SECRET_REQUEST] : [RELEASE_REQUEST],
  },
  profiles: [WORKER_PROFILE],
});

/**
 * The Request the Fix thread waits on in the thread specimen's `?state=question`:
 * two questions about the pull request, as the agent's AskUserQuestion tool
 * asks them. The first has two options with descriptions, the second has two
 * and takes the user's own answer.
 */
const PULL_REQUEST_QUESTIONS: OpenRequest = {
  requestId: "rq-fix-pull-request",
  itemId: "it-pull-request",
  kind: "question",
  detail: {
    questions: [
      {
        question: "Which branch should the pull request target?",
        header: "Base branch",
        options: [
          { label: "main", description: "Where deploy #1289 shipped from." },
          {
            label: "release/eu-hotfix",
            description: "Reaches EU shoppers without the rest of main.",
          },
        ],
        multiSelect: false,
      },
      {
        question: "Should the fix also cover Apple Pay, which returns the same status?",
        header: "Scope",
        options: [
          {
            label: "Cards only",
            description: "Keeps this pull request small. Apple Pay gets its own.",
          },
          {
            label: "Cards and Apple Pay",
            description: "One change for every payment that needs more action.",
          },
        ],
        multiSelect: false,
      },
    ],
  },
};

/**
 * The Fix thread working and waiting on `PULL_REQUEST_QUESTIONS`, which it
 * asks after its tests pass, for the thread specimen's `?state=question`. The
 * Request is the last step in place of the push, so the transcript ends as the
 * Fix thread's does.
 */
export const FIX_THREAD_ASKING_QUESTIONS: ThreadScreenRecords = {
  ...FIX_THREAD,
  session: { ...FIX_SESSION, openRequests: [PULL_REQUEST_QUESTIONS] },
  transcript: buildTranscript([
    ...FIX_STEPS.slice(0, -1),
    [1740, { _tag: "request.opened", request: PULL_REQUEST_QUESTIONS }],
  ]),
  queuedInputs: [],
};

/**
 * Every list the shell reads: the sidebar specimen's, with Fix and Read in
 * `FIX_WORKSPACE`, and the provider plugins, so the Thread Card's agent rows
 * draw each provider's own mark as the app does.
 */
export const THREAD_PAGE_RECORDS: SidebarRecords = {
  ...SPECIMEN_RECORDS,
  plugins: PROVIDER_PLUGINS,
  threads: SPECIMEN_RECORDS.threads.map((thread) =>
    thread.id === FIX_THREAD_ID
      ? FIX_SESSION
      : thread.id === READ_THREAD_ID
        ? { ...thread, role: "research", workspaceId: FIX_WORKSPACE.id }
        : thread,
  ),
  workspaces: [FIX_WORKSPACE],
};

/** The Fix thread after the user archived it: finished, marked Done, and put away for good. */
const ARCHIVED_FIX_SESSION: Session = {
  ...FIX_SESSION,
  status: "exited",
  resumable: false,
  openRequests: [],
  exitedAt: new Date(SPECIMEN_NOW - 5 * 60_000).toISOString(),
  done: { at: new Date(SPECIMEN_NOW - 4 * 60_000).toISOString(), by: "user" },
  archived: { at: new Date(SPECIMEN_NOW - 60_000).toISOString(), by: "user" },
};

/** The archived Fix thread, for the thread specimen's `?state=archived`. */
export const FIX_THREAD_ARCHIVED: ThreadScreenRecords = {
  ...FIX_THREAD,
  session: ARCHIVED_FIX_SESSION,
  queuedInputs: [],
};

/**
 * The shell's lists for `FIX_THREAD_ARCHIVED`: the thread page's, without the
 * archived row, because the sidebar's read leaves archived threads out.
 */
export const ARCHIVED_PAGE_RECORDS: SidebarRecords = {
  ...THREAD_PAGE_RECORDS,
  threads: THREAD_PAGE_RECORDS.threads.filter((thread) => thread.workspaceId !== FIX_WORKSPACE.id),
};

/** The thread whose agent sends the Fix thread a message: its face is lime, a loud hue. */
const STRIPE_THREAD = buildSpecimenSession({
  id: "01a0ec64-6e80-7000-8000-000000000103",
  title: "Upgrade Stripe SDK to v15",
  projectId: "p-webshop",
  status: "busy",
  minutesAgo: 30,
  model: CLAUDE_SONNET,
});

/**
 * The thread whose agent answers the Fix thread with a short "OK": its title
 * is longer than a sender chip, which ends it in an ellipsis without
 * stretching the short bubble under it.
 */
const IDEMPOTENCY_THREAD = buildSpecimenSession({
  id: "01a0ec64-6e80-7000-8000-000000000104",
  title: "Move every checkout webhook handler onto the new idempotency keys",
  projectId: "p-webshop",
  status: "busy",
  minutesAgo: 12,
  model: CLAUDE_SONNET,
});

/** A session that sent the Fix thread a message and can no longer be read: its face is teal. */
const GONE_SESSION_ID = "01a0ec64-6e80-7000-8000-000000000100";

/** The session of Ada's main conversation, whose agent sends the Fix thread a message as Ada. */
const ADA_SESSION = buildAssistantSession(ADA, { minutesAgo: 5, status: "busy" });

/** Returns the steps of a message sent into the Fix thread's running turn at `seconds`. */
const steerMessage = (
  seconds: number,
  itemId: string,
  text: string,
  senderSessionId?: string,
): TranscriptStep[] =>
  runItem([seconds, seconds], itemId, "user_message", {
    text,
    steered: true,
    ...(senderSessionId === undefined ? {} : { senderSessionId }),
  });

/**
 * The Fix thread with messages other agents sent into its turn, which the
 * book never draws:
 *
 * - at 09:05, the Stripe thread's agent steers a message in, between two edits;
 * - at 09:09, after the agent's second message, the user steers one in;
 * - then Ada sends one, a session that can no longer be read sends one, and
 *   the thread with the long title answers "OK".
 */
const FIX_STEPS_WITH_SENDERS: ReadonlyArray<TranscriptStep> = FIX_STEPS.flatMap((step) => {
  const [seconds] = step;
  if (seconds === 190) {
    return [
      ...steerMessage(
        180,
        "it-from-stripe",
        "Heads up: I'm bumping `stripe` to v15 in `package.json` on `chore/stripe-15`. v15 " +
          "renames `requires_action` to `requires_customer_action`. Please match on both so " +
          "your fix survives my merge.",
        STRIPE_THREAD.id,
      ),
      step,
    ];
  }
  if (seconds === 1740) {
    return [
      ...steerMessage(440, "it-from-user", "Also keep the old error copy for real declines."),
      ...steerMessage(
        460,
        "it-from-ada",
        "Rogier asked me to check: does the fix cover saved cards too?",
        ADA_SESSION.id,
      ),
      ...steerMessage(
        470,
        "it-from-gone",
        "Done with the shared fixture, it's yours.",
        GONE_SESSION_ID,
      ),
      ...steerMessage(475, "it-from-idempotency", "OK", IDEMPOTENCY_THREAD.id),
      step,
    ];
  }
  return [step];
});

/** Returns an input another session's agent queued for the Fix thread `minutesAgo` minutes ago. */
const buildAgentInput = (
  id: string,
  senderSessionId: string,
  text: string,
  minutesAgo: number,
): Input => ({
  ...QUEUED_INPUT,
  id,
  actor: `session:${senderSessionId}`,
  text,
  createdAt: new Date(SPECIMEN_NOW - minutesAgo * 60_000).toISOString(),
});

/**
 * The Fix thread with messages from other agents in its transcript and its
 * queue, for the thread specimen's `?state=senders`: the user's queued input,
 * then one the Stripe thread's agent queued, one from the session that can
 * no longer be read, and the long-titled thread's "OK".
 */
export const FIX_THREAD_WITH_SENDERS: ThreadScreenRecords = {
  session: FIX_SESSION,
  transcript: buildTranscript(FIX_STEPS_WITH_SENDERS),
  queuedInputs: [
    QUEUED_INPUT,
    buildAgentInput(
      "in-from-stripe",
      STRIPE_THREAD.id,
      "When you're done, rebase on chore/stripe-15 and run the checkout suite against v15",
      3,
    ),
    buildAgentInput("in-from-gone", GONE_SESSION_ID, "Shared fixture is free again.", 2),
    buildAgentInput("in-from-idempotency", IDEMPOTENCY_THREAD.id, "OK", 1),
  ],
  senders: [
    { id: STRIPE_THREAD.id, session: STRIPE_THREAD },
    { id: ADA_SESSION.id, session: ADA_SESSION },
    { id: GONE_SESSION_ID, session: null },
    { id: IDEMPOTENCY_THREAD.id, session: IDEMPOTENCY_THREAD },
  ],
};

/** The shell's lists for `FIX_THREAD_WITH_SENDERS`: the thread page's, with Ada among the assistants. */
export const SENDERS_PAGE_RECORDS: SidebarRecords = {
  ...THREAD_PAGE_RECORDS,
  assistants: [{ assistant: ADA, currentSession: ADA_SESSION }],
};

/** Returns the moment `minutes` after the Fix thread's turn started, as the contract writes it. */
const afterTurnStart = (minutes: number): string =>
  new Date(TURN_START + minutes * 60_000).toISOString();

/**
 * The Fix thread's subagents, for the side pane specimen: one that finished,
 * two that still run, and one the second started, so the Subagents surface
 * draws an ended row, running rows and a nested row. The finished one ran on
 * Haiku, a model the thread's catalog does not list, so its row draws its own
 * mark and names the model.
 */
const FIX_SUBAGENTS: readonly Subagent[] = [
  {
    id: "fix-agent-1",
    sessionId: FIX_THREAD_ID,
    description: "Read the 3-D Secure guide",
    agentType: "Explore",
    model: "claude-haiku-4-5-20251001",
    status: "completed",
    toolCalls: 6,
    result: "Stripe asks for SCA on every EU card over 30 EUR.",
    startedAt: afterTurnStart(1),
    endedAt: afterTurnStart(3),
  },
  {
    id: "fix-agent-2",
    sessionId: FIX_THREAD_ID,
    description: "Find where checkout confirms the payment",
    agentType: "Explore",
    status: "running",
    toolCalls: 4,
    activity: "Reading src/checkout/confirm.ts",
    startedAt: afterTurnStart(4),
  },
  {
    id: "fix-agent-3",
    sessionId: FIX_THREAD_ID,
    parentSubagentId: "fix-agent-2",
    description: "Read the retry helper",
    agentType: "Explore",
    status: "running",
    toolCalls: 1,
    activity: "Reading src/lib/retry.ts",
    startedAt: afterTurnStart(6),
  },
  {
    id: "fix-agent-4",
    sessionId: FIX_THREAD_ID,
    description: "Write the EU card tests",
    agentType: "general-purpose",
    status: "running",
    toolCalls: 9,
    activity: "Editing test/checkout/sca.test.ts",
    startedAt: afterTurnStart(5),
  },
];

/** The Fix thread with its subagents, for the side pane specimen (thread-pane.tsx). */
export const FIX_THREAD_WITH_SUBAGENTS: ThreadScreenRecords = {
  ...FIX_THREAD,
  subagents: FIX_SUBAGENTS,
};

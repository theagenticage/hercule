import { assert, describe, it } from "vitest";
import type {
  Agent,
  OpenRequest,
  Run,
  Session,
  StepRecord,
  Trigger,
  WorkflowDefinition,
} from "@hercule/contract";
import { buildGraphDrawing, buildRunOverlay } from "./graph-model";
import {
  buildNodeCard,
  buildRunNodeCard,
  describeNodeRunStatus,
  type NodeCard,
  type NodeCardReads,
  type RunNodeCardReads,
} from "./node-details";
import { ANTHROPIC_IDENTITY, buildProviderAccount, buildSnapshot } from "./providers.testing";
import { buildSession } from "./threads/workspaces.testing";

const CREATED = "2026-09-01T09:00:00.000Z";

const REVIEW: WorkflowDefinition = {
  name: "Review",
  triggers: [
    {
      id: "labeled",
      kind: "start",
      on: { kind: "github.issue.labeled", filter: 'event.payload.label == "ship"' },
    },
    { id: "nightly", kind: "start", on: { schedule: "0 2 * * *" } },
    {
      id: "merged",
      kind: "signal",
      on: { kind: "github.pr.merged" },
      correlation: { event: "event.payload.number", run: "steps.open_pr.output.number" },
    },
  ],
  steps: [
    {
      id: "review",
      kind: "agent",
      agent: "a-reviewer",
      prompt: "Review the change.",
      outputSchema: { type: "object", properties: { verdict: {}, notes: {} } },
    },
    {
      id: "fix",
      kind: "agent",
      agent: "a-coder",
      prompt: "Fix what the review found.",
      model: "claude-opus-5-5",
      accessMode: "auto",
      freshSession: true,
    },
    {
      id: "open_pr",
      kind: "action",
      action: "github/pr.create",
      params: { title: "Ship {{ inputs.version }}", draft: false },
      condition: "inputs.open",
      join: "all",
      terminal: true,
    },
  ],
  edges: [
    { from: "review", to: "fix", condition: 'steps.review.output.verdict == "changes"' },
    { from: "fix", to: "review", maxTraversals: 3 },
    { from: "review", to: "open_pr", condition: 'steps.review.output.verdict == "approved"' },
    { from: "merged", to: "review" },
  ],
};

const SCREEN: WorkflowDefinition = {
  name: "Screen mail",
  steps: [
    {
      id: "screen",
      kind: "text-generation",
      instructions: "Decide whether the mail needs the user.",
      input: "{{ inputs.mail }}",
      outputSchema: {
        type: "object",
        required: ["decision", "reason"],
        properties: { decision: { enum: ["yes", "no"] }, reason: { type: "string" } },
      },
    },
  ],
};

const buildTrigger = (triggerId: string, fields: Partial<Trigger>): Trigger => ({
  workflowId: "w-1",
  workflowName: "Review",
  triggerId,
  kind: "start",
  on: { schedule: "0 2 * * *" },
  status: "active",
  health: { state: "ok" },
  createdAt: CREATED,
  updatedAt: CREATED,
  ...fields,
});

const NIGHTLY = buildTrigger("nightly", {
  nextFireAt: "2026-09-30T02:00:00.000Z",
  lastFiredAt: "2026-09-29T02:00:00.000Z",
});

const REVIEWER: Pick<
  Agent,
  "id" | "name" | "providerAccountId" | "harnessId" | "accessMode" | "model"
> = {
  id: "a-reviewer",
  name: "Reviewer",
  providerAccountId: ANTHROPIC_IDENTITY.id,
  harnessId: null,
  accessMode: "approval-required",
  model: { model: "claude-opus-5", options: {} },
};

const READS: NodeCardReads = {
  triggers: [NIGHTLY],
  agents: [REVIEWER],
  actions: [],
  accounts: [
    buildProviderAccount(ANTHROPIC_IDENTITY, [
      buildSnapshot({
        models: [{ slug: "claude-opus-5", name: "Claude Opus 5", imageInput: null, options: [] }],
      }),
    ]),
  ],
  workflow: { enabled: true },
};

const buildCard = (nodeId: string, reads: NodeCardReads = READS): NodeCard => {
  const card = buildNodeCard(REVIEW, nodeId, reads);
  assert.isDefined(card, `no card for ${nodeId}`);
  return card;
};

const listFacts = (card: NodeCard): Record<string, string> =>
  Object.fromEntries(
    card.facts.map((fact) => [
      fact.label,
      fact.kind === "text" ? fact.value : fact.kind === "elapsed" ? fact.startedAt : fact.at,
    ]),
  );

describe("buildNodeCard", () => {
  it("builds cards for agent, action, text-generation, start trigger, and signal trigger nodes", () => {
    const review = buildCard("review");
    assert.strictEqual(review.kindText, "Agent step");
    assert.isNull(review.firesOn);
    assert.isNull(review.run);
    assert.deepStrictEqual(review.texts, [
      { label: "Prompt", text: "Review the change.", isCode: false },
    ]);
    assert.deepStrictEqual(listFacts(review), {
      Agent: "Reviewer",
      Model: "Claude Opus 5, from the Agent",
      Access: "Approval required, from the Agent",
      Returns: "verdict, notes",
    });

    assert.deepStrictEqual(listFacts(buildCard("fix")), {
      Agent: "a-coder",
      Model: "claude-opus-5-5",
      Access: "Auto",
      Session: "A new one each time it runs",
    });

    const openPr = buildCard("open_pr");
    assert.strictEqual(openPr.kindText, "Action step");
    assert.deepStrictEqual(openPr.texts, []);
    assert.deepStrictEqual(openPr.facts, [
      { kind: "text", label: "Action", value: "github/pr.create", isCode: false, isError: false },
      {
        kind: "text",
        label: "title",
        value: "Ship {{ inputs.version }}",
        isCode: true,
        isError: false,
      },
      { kind: "text", label: "draft", value: "false", isCode: true, isError: false },
      { kind: "text", label: "Runs if", value: "inputs.open", isCode: true, isError: false },
      {
        kind: "text",
        label: "Waits for",
        value: "Every step before it",
        isCode: false,
        isError: false,
      },
      {
        kind: "text",
        label: "Ends the run",
        value: "When it completes",
        isCode: false,
        isError: false,
      },
    ]);

    const screen = buildNodeCard(SCREEN, "screen", READS);
    assert.isDefined(screen);
    assert.strictEqual(screen.kind, "text-generation");
    assert.strictEqual(screen.kindText, "Text generation step");
    assert.isNull(screen.firesOn);
    assert.deepStrictEqual(screen.texts, [
      { label: "Instructions", text: "Decide whether the mail needs the user.", isCode: false },
      { label: "Input", text: "{{ inputs.mail }}", isCode: true },
    ]);
    assert.deepStrictEqual(listFacts(screen), { Returns: "decision, reason" });

    const nightly = buildCard("nightly");
    assert.strictEqual(nightly.kindText, "Start trigger");
    assert.strictEqual(nightly.firesOn, "schedule");
    assert.isNull(nightly.run);
    assert.deepStrictEqual(nightly.facts, [
      { kind: "text", label: "Fires on", value: "0 2 * * *", isCode: true, isError: false },
      { kind: "time", label: "Next", at: "2026-09-30T02:00:00.000Z", direction: "future" },
      { kind: "time", label: "Last fired", at: "2026-09-29T02:00:00.000Z", direction: "past" },
    ]);

    const paused = buildCard("nightly", { ...READS, triggers: [{ ...NIGHTLY, status: "paused" }] });
    assert.deepStrictEqual(Object.keys(listFacts(paused)), ["Fires on", "Status", "Last fired"]);
    assert.strictEqual(listFacts(paused).Status, "Paused");
    for (const reads of [
      { ...READS, workflow: { enabled: false } },
      { ...READS, workflow: { enabled: true, invalidSince: CREATED } },
      { ...READS, workflow: undefined },
    ]) {
      assert.deepStrictEqual(Object.keys(listFacts(buildCard("nightly", reads))), [
        "Fires on",
        "Last fired",
      ]);
    }

    assert.strictEqual(buildCard("labeled").firesOn, "event");
    assert.deepStrictEqual(buildCard("labeled").facts, [
      {
        kind: "text",
        label: "Fires on",
        value: "github.issue.labeled",
        isCode: false,
        isError: false,
      },
      {
        kind: "text",
        label: "Filter",
        value: 'event.payload.label == "ship"',
        isCode: true,
        isError: false,
      },
    ]);

    const merged = buildCard("merged");
    assert.strictEqual(merged.kindText, "Signal trigger");
    assert.deepStrictEqual(listFacts(merged), {
      "Listens for": "github.pr.merged",
      Matches: "event.payload.number == steps.open_pr.output.number",
    });

    assert.isUndefined(buildNodeCard(REVIEW, "start bus", READS));
  });
});

describe("buildRunNodeCard and describeNodeRunStatus", () => {
  const START = "2026-09-24T12:00:00.000Z";
  const at = (ms: number): string => new Date(Date.parse(START) + ms).toISOString();
  const RUN_ID = "01a06d02-c111-7a0e-8b3d-9c1f1f3a9c2e";
  const REVIEW_SESSION_ID = "01a06d02-c111-7a0e-8b3d-9c1f00005e55";
  const FIX_SESSION_ID = "01a06d02-c111-7a0e-8b3d-9c1f00005e56";
  const SECOND_FIX_SESSION_ID = "01a06d02-c111-7a0e-8b3d-9c1f00005e57";

  const complete = (stepId: string, iteration: number, from: number, to: number): StepRecord => ({
    stepId,
    iteration,
    status: "completed",
    startedAt: at(from * 1000),
    finishedAt: at(to * 1000),
    output: { verdict: "changes" },
  });

  const RUN_FIELDS = {
    id: RUN_ID,
    workflowId: null,
    plan: REVIEW,
    inputs: {},
    origin: { kind: "trigger", triggerId: "labeled", eventId: 1 },
    subscriptions: [],
    createdAt: START,
  } as const;

  const REVIEWING: Run = {
    ...RUN_FIELDS,
    status: "running",
    startedAt: START,
    steps: [
      { ...complete("review", 1, 0, 60), sessionId: REVIEW_SESSION_ID },
      {
        stepId: "fix",
        iteration: 1,
        status: "completed",
        startedAt: at(65_000),
        finishedAt: at(125_000),
        input: "Fix the failing\n  tests.",
        output: { files: 2 },
        sessionId: FIX_SESSION_ID,
      },
      {
        stepId: "review",
        iteration: 2,
        status: "running",
        startedAt: at(130_000),
        sessionId: REVIEW_SESSION_ID,
      },
    ],
    edgeTraversals: [1, 1, 0, 0],
  };

  const COMMAND_REQUEST: OpenRequest = {
    requestId: "r-1",
    itemId: "tool-1",
    decisions: ["allow", "deny"],
    kind: "command_approval",
    detail: { command: "npm audit fix --force" },
  };

  const REVIEW_SESSION: Session = buildSession({
    id: REVIEW_SESSION_ID,
    runId: RUN_ID,
    stepId: "review",
    providerAccountId: ANTHROPIC_IDENTITY.id,
    modelSelection: { model: "claude-opus-5", options: {} },
    toolCalls: 7,
    usage: { inputTokens: 30_000, outputTokens: 11_000, cacheReadTokens: 700, costUsd: 0.42 },
    openRequests: [COMMAND_REQUEST],
  });

  const FIX_SESSION: Session = buildSession({
    id: FIX_SESSION_ID,
    runId: RUN_ID,
    stepId: "fix",
    modelSelection: { model: "claude-opus-5-5", options: {} },
    toolCalls: 3,
    usageReport: { status: "incomplete", counts: { inputTokens: 1_000, outputTokens: 500 } },
  });

  const buildReads = (run: Run, sessions: ReadonlyArray<Session>): RunNodeCardReads => ({
    ...READS,
    run,
    sessions,
    overlay: buildRunOverlay(buildGraphDrawing(run.plan, [], []), run, sessions),
  });

  const buildRunCard = (
    nodeId: string,
    run: Run = REVIEWING,
    sessions: ReadonlyArray<Session> = [REVIEW_SESSION, FIX_SESSION],
  ): NodeCard => {
    const card = buildRunNodeCard(nodeId, buildReads(run, sessions));
    assert.isDefined(card, `no card for ${nodeId}`);
    return card;
  };

  it("shows waiting, working, done, multi-session, and pending visit cards with usage and costs", () => {
    const review = buildRunCard("review");
    assert.strictEqual(review.kindText, "Agent step");
    assert.deepStrictEqual(review.texts, [
      { label: "Prompt", text: "Review the change.", isCode: false },
    ]);
    assert.deepStrictEqual(review.facts, [
      { kind: "startTime", label: "Started", at: at(130_000) },
      { kind: "elapsed", label: "Running for", startedAt: at(130_000), finishedAt: undefined },
      { kind: "text", label: "Model", value: "Claude Opus 5", isCode: false, isError: false },
      { kind: "text", label: "Tokens", value: "41.7k", isCode: false, isError: false },
      { kind: "text", label: "Tool calls", value: "7", isCode: false, isError: false },
      { kind: "text", label: "Cost", value: "$0.42", isCode: false, isError: false },
    ]);
    assert.deepStrictEqual(review.run, {
      state: "waiting",
      statusText: "Waiting on you",
      question: "Run npm audit fix --force?",
      visits: [
        {
          number: 1,
          state: "done",
          text: "Done",
          startedAt: START,
          finishedAt: at(60_000),
          sessionId: REVIEW_SESSION_ID,
        },
        {
          number: 2,
          state: "waiting",
          text: "Waiting on you",
          startedAt: at(130_000),
          finishedAt: undefined,
          sessionId: REVIEW_SESSION_ID,
        },
      ],
      sessionId: REVIEW_SESSION_ID,
    });

    const quiet = buildRunCard("review", REVIEWING, [{ ...REVIEW_SESSION, openRequests: [] }]);
    assert.strictEqual(quiet.run?.statusText, "Working");
    assert.isUndefined(quiet.run?.question);

    const fix = buildRunCard("fix");
    assert.deepStrictEqual(fix.facts, [
      { kind: "startTime", label: "Started", at: at(65_000) },
      { kind: "elapsed", label: "Took", startedAt: at(65_000), finishedAt: at(125_000) },
      {
        kind: "text",
        label: "Input",
        value: "Fix the failing tests.",
        isCode: false,
        isError: false,
      },
      { kind: "text", label: "Output", value: '{"files":2}', isCode: true, isError: false },
      { kind: "text", label: "Model", value: "claude-opus-5-5", isCode: false, isError: false },
      { kind: "text", label: "Tokens", value: "1.5k (incomplete)", isCode: false, isError: false },
      { kind: "text", label: "Tool calls", value: "3", isCode: false, isError: false },
    ]);
    assert.deepStrictEqual(fix.run, {
      state: "done",
      statusText: "Done",
      question: undefined,
      visits: [],
      sessionId: FIX_SESSION_ID,
    });

    const silent = buildSession({ id: FIX_SESSION_ID, runId: RUN_ID, stepId: "fix", toolCalls: 3 });
    const fixSilent = buildRunCard("fix", REVIEWING, [REVIEW_SESSION, silent]);
    assert.deepInclude(fixSilent.facts, {
      kind: "text",
      label: "Tokens",
      value: "Not reported",
      isCode: false,
      isError: false,
    });
    assert.notInclude(
      fixSilent.facts.map((fact) => fact.label),
      "Cost",
    );

    const second: Session = {
      ...FIX_SESSION,
      id: SECOND_FIX_SESSION_ID,
      toolCalls: 4,
      usageReport: { status: "complete", counts: { inputTokens: 2_000, outputTokens: 0 } },
      usage: { inputTokens: 2_000, outputTokens: 0 },
    };
    const twice: Run = {
      ...REVIEWING,
      steps: [
        ...REVIEWING.steps.slice(0, 2),
        { ...complete("review", 2, 130, 150), sessionId: REVIEW_SESSION_ID },
        { ...complete("fix", 2, 155, 200), sessionId: SECOND_FIX_SESSION_ID },
      ],
    };
    const fixTwice = buildRunCard("fix", twice, [REVIEW_SESSION, FIX_SESSION, second]);
    assert.deepInclude(fixTwice.facts, {
      kind: "text",
      label: "Tool calls",
      value: "7",
      isCode: false,
      isError: false,
    });
    assert.deepInclude(fixTwice.facts, {
      kind: "text",
      label: "Tokens",
      value: "3.5k (incomplete)",
      isCode: false,
      isError: false,
    });
    assert.deepStrictEqual(
      fixTwice.run?.visits.map((visit) => [visit.number, visit.text, visit.sessionId]),
      [
        [1, "Done", FIX_SESSION_ID],
        [2, "Done", SECOND_FIX_SESSION_ID],
      ],
    );
    assert.strictEqual(fixTwice.run?.sessionId, SECOND_FIX_SESSION_ID);

    const third: Run = {
      ...twice,
      steps: [...twice.steps, { stepId: "fix", iteration: 3, status: "pending" }],
    };
    assert.deepStrictEqual(
      buildRunCard("fix", third, [REVIEW_SESSION, FIX_SESSION]).run?.visits.map((visit) => [
        visit.number,
        visit.text,
        visit.sessionId,
      ]),
      [
        [1, "Done", FIX_SESSION_ID],
        [2, "Done", SECOND_FIX_SESSION_ID],
        [3, "Waiting to start", undefined],
      ],
    );
  });

  it("shows failed, text-generation, unreached, trigger, and signal cards and describes node run statuses", () => {
    const failed: Run = {
      ...RUN_FIELDS,
      status: "failed",
      failureReason: "step-failed",
      failedStepId: "open_pr",
      startedAt: START,
      finishedAt: at(300_000),
      steps: [
        { ...complete("review", 1, 0, 60), sessionId: REVIEW_SESSION_ID },
        {
          stepId: "open_pr",
          iteration: 1,
          status: "failed",
          startedAt: at(70_000),
          finishedAt: at(80_000),
          error: { code: "github_error", message: "The branch is protected." },
        },
      ],
      edgeTraversals: [0, 0, 1, 0],
    };
    const failedCard = buildRunCard("open_pr", failed, []);
    assert.strictEqual(failedCard.run?.statusText, "Failed");
    assert.deepStrictEqual(failedCard.facts.at(-1), {
      kind: "text",
      label: "Error",
      value: "The branch is protected.",
      isCode: false,
      isError: true,
    });

    const screenRun: Run = {
      ...RUN_FIELDS,
      plan: SCREEN,
      status: "completed",
      startedAt: START,
      finishedAt: at(2_000),
      steps: [
        {
          stepId: "screen",
          iteration: 1,
          status: "completed",
          startedAt: at(0),
          finishedAt: at(1_500),
          output: { decision: "no", reason: "A newsletter." },
        },
      ],
      edgeTraversals: [],
    };
    const screenCard = buildRunCard("screen", screenRun, []);
    assert.strictEqual(screenCard.kindText, "Text generation step");
    assert.strictEqual(screenCard.run?.statusText, "Done");
    assert.isUndefined(screenCard.run?.sessionId);
    assert.deepStrictEqual(
      screenCard.texts.map((text) => text.label),
      ["Instructions", "Input"],
    );
    assert.deepStrictEqual(screenCard.facts.at(-1), {
      kind: "text",
      label: "Output",
      value: '{"decision":"no","reason":"A newsletter."}',
      isCode: true,
      isError: false,
    });

    const unreached = buildRunCard("open_pr");
    assert.deepStrictEqual(unreached.facts, []);
    assert.deepStrictEqual(unreached.run, {
      state: "unreached",
      statusText: "Not reached in this run",
      question: undefined,
      visits: [],
      sessionId: undefined,
    });

    const labeled = buildRunCard("labeled");
    assert.strictEqual(labeled.run?.statusText, "Started this run");
    assert.deepStrictEqual(labeled.facts, [
      {
        kind: "text",
        label: "Fires on",
        value: "github.issue.labeled",
        isCode: false,
        isError: false,
      },
      {
        kind: "text",
        label: "Filter",
        value: 'event.payload.label == "ship"',
        isCode: true,
        isError: false,
      },
    ]);

    const nightly = buildRunCard("nightly");
    assert.strictEqual(nightly.run?.statusText, "Did not start this run");
    assert.deepStrictEqual(nightly.facts, [
      { kind: "text", label: "Fires on", value: "0 2 * * *", isCode: true, isError: false },
      { kind: "time", label: "Next", at: "2026-09-30T02:00:00.000Z", direction: "future" },
    ]);

    const invalidNightly = buildRunNodeCard("nightly", {
      ...buildReads(REVIEWING, [REVIEW_SESSION, FIX_SESSION]),
      workflow: { enabled: true, invalidSince: CREATED },
    });
    assert.deepStrictEqual(invalidNightly?.facts, [
      { kind: "text", label: "Fires on", value: "0 2 * * *", isCode: true, isError: false },
    ]);

    assert.strictEqual(buildRunCard("merged").run?.statusText, "Has not fired");
    const opened: Run = {
      ...REVIEWING,
      steps: [
        { ...complete("review", 1, 0, 60), sessionId: REVIEW_SESSION_ID },
        complete("open_pr", 1, 70, 80),
      ],
      edgeTraversals: [0, 0, 1, 0],
    };
    const merged = buildRunCard("merged", opened, []);
    assert.strictEqual(merged.run?.statusText, "Listening for its event");
    assert.deepStrictEqual(Object.keys(listFacts(merged)), ["Listens for", "Matches"]);

    assert.isUndefined(buildRunNodeCard("start bus", buildReads(REVIEWING, [])));

    assert.strictEqual(
      describeNodeRunStatus("skipped", "agent"),
      "Skipped: its condition was false",
    );
    assert.strictEqual(describeNodeRunStatus("waiting", "agent"), "Waiting on you");
    assert.strictEqual(describeNodeRunStatus("pending", "action"), "Waiting to start");
    assert.strictEqual(describeNodeRunStatus("fired", "signal"), "Fired");
    assert.strictEqual(describeNodeRunStatus("listening", "signal"), "Listening for its event");
    assert.strictEqual(describeNodeRunStatus("quiet", "signal"), "Has not fired");
    assert.strictEqual(describeNodeRunStatus("fired", "start"), "Started this run");
    assert.strictEqual(describeNodeRunStatus("quiet", "start"), "Did not start this run");
  });
});

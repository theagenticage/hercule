import { assert, describe, it } from "vitest";
import type { OpenRequest, Run, Session, StepRecord } from "@hercule/contract";
import {
  buildRunLead,
  buildStepTimeline,
  computeStepTimelineEnd,
  countStepTimelineRows,
  decideRunMark,
  describeRunState,
  describeRunWorkflow,
  ranOnEarlierVersion,
  type StepTimeline,
} from "./run-page-rows";
import { buildSession } from "./threads/workspaces.testing";

const START = "2026-09-24T12:00:00.000Z";
const at = (ms: number): string => new Date(Date.parse(START) + ms).toISOString();

const RUN_ID = "01a06d02-c111-7a0e-8b3d-9c1f1f3a9c2e";
const REVIEW_SESSION_ID = "01a06d02-c111-7a0e-8b3d-9c1f00005e55";

const PLAN: Run["plan"] = {
  name: "Release",
  inputs: [
    { name: "version", schema: { type: "string" }, required: true },
    { name: "dryRun", schema: { type: "boolean" }, required: false },
  ],
  triggers: [
    { id: "labeled", kind: "start", on: { kind: "github.issue.labeled" } },
    { id: "friday", kind: "start", on: { schedule: "0 14 * * 5" } },
  ],
  steps: [
    { id: "build", kind: "action", action: "task.create" },
    { id: "review", kind: "agent", agent: "a-reviewer", prompt: "Review the release." },
    { id: "ship", kind: "action", action: "task.update", terminal: true },
  ],
  edges: [
    { from: "build", to: "review" },
    { from: "review", to: "ship" },
  ],
};

const RUN_FIELDS = {
  id: RUN_ID,
  workflowId: null,
  plan: PLAN,
  inputs: { extra: { channel: "beta" }, dryRun: false, version: "2.14.0" },
  origin: { kind: "trigger", triggerId: "labeled", eventId: 1 },
  subscriptions: [],
  createdAt: START,
  edgeTraversals: [1, 0],
} as const;

const complete = (stepId: string, from: number, to: number): StepRecord => ({
  stepId,
  iteration: 1,
  status: "completed",
  startedAt: at(from),
  finishedAt: at(to),
  output: { ok: true },
});

const RUNNING: Run = {
  ...RUN_FIELDS,
  status: "running",
  startedAt: START,
  steps: [
    complete("build", 0, 20_000),
    {
      stepId: "review",
      iteration: 1,
      status: "running",
      startedAt: at(25_000),
      sessionId: REVIEW_SESSION_ID,
    },
  ],
};

const COMPLETED: Run = {
  ...RUN_FIELDS,
  status: "completed",
  startedAt: START,
  finishedAt: at(60_000),
  output: "2.14.0 shipped",
  steps: [
    complete("build", 0, 20_000),
    { ...complete("review", 25_000, 50_000), sessionId: REVIEW_SESSION_ID },
    complete("ship", 52_000, 60_000),
  ],
  edgeTraversals: [1, 1],
};

const COMMAND_REQUEST: OpenRequest = {
  requestId: "r-1",
  itemId: "tool-1",
  decisions: ["allow", "deny"],
  kind: "command_approval",
  detail: { command: "npm audit fix --force" },
};

const ASKING: Session = buildSession({
  id: REVIEW_SESSION_ID,
  agentId: "a-review",
  runId: RUN_ID,
  stepId: "review",
  openRequests: [COMMAND_REQUEST],
});

const QUIET: Session = { ...ASKING, openRequests: [] };

describe("buildRunLead and run status helpers", () => {
  it("builds lead state, asks, outputs, origins, and marks for live, completed, and cancelled runs", () => {
    assert.deepStrictEqual(buildRunLead(RUNNING, [QUIET]), {
      mark: "working",
      stateText: "Running",
      ask: undefined,
      failure: undefined,
      startedBy: { text: "labeled", firesOn: "event" },
      inputs: [
        { name: "version", value: "2.14.0" },
        { name: "dryRun", value: "false" },
        { name: "extra", value: '{"channel":"beta"}' },
      ],
      output: undefined,
    });

    const waitingLead = buildRunLead(RUNNING, [ASKING]);
    assert.strictEqual(waitingLead.mark, "waiting");
    assert.strictEqual(waitingLead.stateText, "Waiting on you");
    assert.deepStrictEqual(waitingLead.ask, {
      question: "review asks: Run npm audit fix --force?",
      sessionId: REVIEW_SESSION_ID,
    });

    assert.strictEqual(
      buildRunLead(RUNNING, [{ ...ASKING, runId: "01a06d02-c111-7a0e-8b3d-9c1f1f3a0000" }]).mark,
      "working",
    );

    const cancelledLead = buildRunLead(
      {
        ...RUN_FIELDS,
        status: "cancelled",
        startedAt: START,
        finishedAt: at(30_000),
        steps: RUNNING.steps,
      },
      [ASKING],
    );
    assert.strictEqual(cancelledLead.mark, "cancelled");
    assert.strictEqual(cancelledLead.stateText, "Cancelled");
    assert.isUndefined(cancelledLead.ask);
    assert.isUndefined(cancelledLead.failure);

    const pendingLead = buildRunLead({ ...RUN_FIELDS, status: "pending", steps: [] }, []);
    assert.strictEqual(pendingLead.mark, "starting");
    assert.strictEqual(pendingLead.stateText, "Starting");
    assert.strictEqual(
      buildRunLead({ ...RUN_FIELDS, status: "running", startedAt: START, steps: [] }, []).mark,
      "starting",
    );

    const listening: Run = {
      ...RUNNING,
      plan: {
        ...PLAN,
        triggers: [
          ...(PLAN.triggers ?? []),
          {
            id: "merged",
            kind: "signal",
            on: { kind: "github.pr.merged" },
            correlation: { event: "event.payload.number", run: "steps.ship.output.number" },
          },
        ],
      },
      steps: [complete("build", 0, 20_000)],
    };
    assert.strictEqual(buildRunLead(listening, []).mark, "working");

    const completedLead = buildRunLead(COMPLETED, []);
    assert.strictEqual(completedLead.mark, "done");
    assert.strictEqual(completedLead.stateText, "Completed");
    assert.deepStrictEqual(completedLead.output, { name: "Output", value: "2.14.0 shipped" });
    assert.deepStrictEqual(buildRunLead({ ...COMPLETED, output: { pr: 12 } }, []).output, {
      name: "Output",
      value: '{"pr":12}',
    });

    // Origins
    assert.deepStrictEqual(
      buildRunLead({ ...RUNNING, origin: { kind: "trigger", triggerId: "friday", eventId: 2 } }, [])
        .startedBy,
      { text: "friday", firesOn: "schedule" },
    );
    assert.deepStrictEqual(
      buildRunLead({ ...RUNNING, origin: { kind: "manual", actor: "user" } }, []).startedBy,
      { text: "you", firesOn: null },
    );
    assert.deepStrictEqual(
      buildRunLead({ ...RUNNING, origin: { kind: "trigger", triggerId: "gone", eventId: 3 } }, [])
        .startedBy,
      { text: "gone", firesOn: null },
    );
    assert.deepStrictEqual(
      buildRunLead(
        {
          ...RUNNING,
          triggerEvent: {
            id: 1,
            source: "github",
            connectionId: null,
            system: "github",
            kind: "github.issue.labeled",
            occurredAt: START,
            receivedAt: START,
            dedupKey: "delivery-1",
            refs: [],
            url: null,
            payload: {},
            title: "Ship 2.14",
            author: null,
            actor: null,
          },
        },
        [],
      ).startedBy,
      { text: "labeled", firesOn: "event" },
    );
    assert.deepStrictEqual(
      buildRunLead({ ...RUNNING, origin: { kind: "api", actor: "user" } }, []).startedBy,
      { text: "you through the API", firesOn: null },
    );
  });

  it("formats failure messages and describes workflow linkage, marks, states, and version drift", () => {
    const noRunnerMsg = "No runner can run git.commit; update a runner to this version.";
    assert.strictEqual(
      buildRunLead(
        {
          ...RUN_FIELDS,
          status: "failed",
          failureReason: "no-runner",
          failedStepId: "build",
          startedAt: START,
          finishedAt: START,
          steps: [
            {
              stepId: "build",
              iteration: 1,
              status: "failed",
              startedAt: START,
              finishedAt: START,
              error: { code: "no_runner", message: noRunnerMsg },
            },
          ],
        },
        [],
      ).failure,
      noRunnerMsg,
    );

    const stepFailed = buildRunLead(
      {
        ...RUN_FIELDS,
        status: "failed",
        failureReason: "step-failed",
        failedStepId: "ship",
        startedAt: START,
        finishedAt: at(60_000),
        steps: [
          ...COMPLETED.steps.slice(0, 2),
          {
            stepId: "ship",
            iteration: 1,
            status: "failed",
            startedAt: at(52_000),
            finishedAt: at(60_000),
            error: { code: "push_rejected", message: "The remote rejected the push." },
          },
        ],
      },
      [],
    );
    assert.strictEqual(stepFailed.mark, "failed");
    assert.strictEqual(stepFailed.stateText, "Failed");
    assert.strictEqual(stepFailed.failure, "Step failed at ship. The remote rejected the push.");
    assert.isUndefined(stepFailed.output);

    assert.strictEqual(
      buildRunLead(
        {
          ...RUN_FIELDS,
          status: "failed",
          failureReason: "iteration-limit",
          failedStepId: "review",
          failedEdge: { index: 1, message: "The run would follow review → ship a fourth time." },
          startedAt: START,
          finishedAt: at(60_000),
          steps: COMPLETED.steps.slice(0, 2),
        },
        [],
      ).failure,
      "Iteration limit at review. The run would follow review → ship a fourth time.",
    );

    assert.strictEqual(
      buildRunLead(
        {
          ...RUN_FIELDS,
          status: "failed",
          failureReason: "validation-error",
          failureMessage: "The input version is required.",
          finishedAt: START,
          steps: [],
        },
        [],
      ).failure,
      "Validation error. The input version is required.",
    );
    assert.strictEqual(
      buildRunLead(
        {
          ...RUN_FIELDS,
          status: "failed",
          failureReason: "controller-error",
          finishedAt: START,
          steps: [],
        },
        [],
      ).failure,
      "Controller error",
    );

    assert.deepStrictEqual(describeRunWorkflow({ ...RUNNING, workflowId: "w-1" }, false), {
      kind: "saved",
      workflowId: "w-1",
      name: "Release",
    });
    assert.deepStrictEqual(describeRunWorkflow({ ...RUNNING, workflowId: "w-1" }, true), {
      kind: "gone",
      name: "Release",
      reason: "deleted",
    });
    assert.deepStrictEqual(describeRunWorkflow({ ...RUNNING, workflowId: null }, false), {
      kind: "gone",
      name: "Release",
      reason: "not saved",
    });

    assert.strictEqual(decideRunMark(RUNNING, [ASKING]), "waiting");
    assert.strictEqual(decideRunMark(RUNNING, [QUIET]), "working");
    assert.strictEqual(decideRunMark(COMPLETED, [ASKING]), "done");
    assert.strictEqual(decideRunMark(RUNNING, [{ ...ASKING, runId: "other-run" }]), "working");

    assert.strictEqual(describeRunState("waiting"), "Waiting on you");
    assert.strictEqual(describeRunState("working"), "Running");
    assert.strictEqual(describeRunState("done"), "Completed");
    assert.strictEqual(describeRunState("cancelled"), "Cancelled");

    const run = { createdAt: START };
    assert.isTrue(ranOnEarlierVersion(run, { updatedAt: at(1) }));
    assert.isFalse(ranOnEarlierVersion(run, { updatedAt: START }));
    assert.isFalse(ranOnEarlierVersion(run, { updatedAt: at(-1) }));
  });
});

describe("buildStepTimeline", () => {
  const WIDE = 100;
  const nowAt = (ms: number): number => Date.parse(START) + ms;
  const listLabels = (timeline: StepTimeline): ReadonlyArray<string> =>
    timeline.ticks.map((tick) => tick.label);

  it("builds live timelines with stable tick boundaries, narrow-axis spacing, and waiting state", () => {
    const timeline = buildStepTimeline(RUNNING, [QUIET], nowAt(43_000), WIDE);
    assert.strictEqual(timeline.originAt, START);
    assert.strictEqual(timeline.spanMs, 50_000);
    assert.deepStrictEqual(listLabels(timeline), ["0", "10s", "20s", "30s", "40s", "50s"]);
    assert.deepStrictEqual(timeline.rows, [
      {
        key: timeline.rows[0]!.key,
        stepId: "build",
        kind: "action",
        iterationLabel: undefined,
        state: "done",
        bar: { start: 0, end: 0.4 },
        note: undefined,
        startedAt: START,
        finishedAt: at(20_000),
        sessionId: undefined,
        errorText: undefined,
      },
      {
        key: timeline.rows[1]!.key,
        stepId: "review",
        kind: "agent",
        iterationLabel: undefined,
        state: "working",
        bar: { start: 0.5, end: undefined },
        note: undefined,
        startedAt: at(25_000),
        finishedAt: undefined,
        sessionId: REVIEW_SESSION_ID,
        errorText: undefined,
      },
      {
        key: timeline.rows[2]!.key,
        stepId: "ship",
        kind: "action",
        iterationLabel: undefined,
        state: "unreached",
        bar: undefined,
        note: undefined,
        startedAt: undefined,
        finishedAt: undefined,
        sessionId: undefined,
        errorText: undefined,
      },
    ]);
    assert.strictEqual(new Set(timeline.rows.map((row) => row.key)).size, 3);
    assert.strictEqual(countStepTimelineRows(RUNNING), timeline.rows.length);
    assert.strictEqual(countStepTimelineRows(RUNNING), 3);

    const early = buildStepTimeline(RUNNING, [QUIET], nowAt(41_000), WIDE);
    const late = buildStepTimeline(RUNNING, [QUIET], nowAt(49_999), WIDE);
    assert.deepStrictEqual(late, early);
    const later = buildStepTimeline(RUNNING, [QUIET], nowAt(50_001), WIDE);
    assert.strictEqual(later.spanMs, 60_000);
    assert.deepStrictEqual(listLabels(later), ["0", "10s", "20s", "30s", "40s", "50s", "1m"]);
    assert.deepStrictEqual(later.rows[0]?.bar, { start: 0, end: 20 / 60 });

    for (const width of [WIDE, 16, 1]) {
      const end = computeStepTimelineEnd(RUNNING, nowAt(43_000), width);
      const atNow = buildStepTimeline(RUNNING, [QUIET], nowAt(43_000), width);
      assert.strictEqual(end, nowAt(atNow.spanMs));
      assert.deepStrictEqual(buildStepTimeline(RUNNING, [QUIET], end, width), atNow);
    }
    assert.strictEqual(computeStepTimelineEnd(RUNNING, nowAt(49_999), WIDE), nowAt(50_000));

    const narrow = buildStepTimeline(RUNNING, [QUIET], nowAt(43_000), 16);
    assert.strictEqual(narrow.spanMs, 45_000);
    assert.deepStrictEqual(listLabels(narrow), ["0", "15s", "30s", "45s"]);

    assert.strictEqual(
      buildStepTimeline(RUNNING, [ASKING], nowAt(43_000), WIDE).rows[1]?.state,
      "waiting",
    );
  });

  it("builds ended, failed, queued, skipped, and pending timelines", () => {
    assert.strictEqual(
      computeStepTimelineEnd(COMPLETED, nowAt(3_600_000), WIDE),
      Date.parse(COMPLETED.finishedAt),
    );
    const ended = buildStepTimeline(COMPLETED, [], nowAt(3_600_000), WIDE);
    assert.strictEqual(ended.spanMs, 60_000);
    assert.deepStrictEqual(listLabels(ended), ["0", "10s", "20s", "30s", "40s", "50s", "1m"]);
    assert.deepStrictEqual(
      ended.rows.map((row) => [row.stepId, row.state, row.bar?.start, row.bar?.end]),
      [
        ["build", "done", 0, 20 / 60],
        ["review", "done", 25 / 60, 50 / 60],
        ["ship", "done", 52 / 60, 1],
      ],
    );

    const failed: Run = {
      ...RUN_FIELDS,
      status: "failed",
      failureReason: "step-failed",
      failedStepId: "review",
      startedAt: START,
      finishedAt: at(40_000),
      steps: [
        complete("build", 0, 20_000),
        {
          stepId: "review",
          iteration: 1,
          status: "failed",
          startedAt: at(25_000),
          finishedAt: at(40_000),
          error: { code: "session_failed", message: "The session exited." },
          sessionId: REVIEW_SESSION_ID,
        },
      ],
    };
    assert.deepStrictEqual(
      buildStepTimeline(failed, [], nowAt(90_000), WIDE).rows.map((row) => [
        row.stepId,
        row.state,
        row.errorText,
        row.note,
      ]),
      [
        ["build", "done", undefined, undefined],
        ["review", "failed", "The session exited.", undefined],
        ["ship", "unreached", undefined, undefined],
      ],
    );

    const queued: Run = {
      ...RUNNING,
      steps: [
        complete("build", 0, 20_000),
        { stepId: "review", iteration: 1, status: "pending" },
        { stepId: "ship", iteration: 1, status: "skipped", finishedAt: at(30_000) },
      ],
    };
    assert.deepStrictEqual(
      buildStepTimeline(queued, [], nowAt(43_000), WIDE).rows.map((row) => [
        row.stepId,
        row.bar === undefined,
        row.note,
      ]),
      [
        ["build", false, undefined],
        ["review", true, "Waiting to start"],
        ["ship", true, "skipped"],
      ],
    );

    const pending: Run = { ...RUN_FIELDS, status: "pending", steps: [] };
    const pendingTimeline = buildStepTimeline(pending, [], nowAt(3_000), WIDE);
    assert.strictEqual(pendingTimeline.originAt, START);
    assert.strictEqual(pendingTimeline.spanMs, 3_000);
  });
});

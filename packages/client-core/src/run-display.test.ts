import { assert, describe, it } from "vitest";
import type { Run, Runner, StepRecord } from "@hercule/contract";
import {
  describeFailureReason,
  describeReruns,
  describeRunnerWait,
  describeRunOrigin,
  describeRunStatus,
  describeStepDuration,
  describeStepSession,
  describeStepState,
  describeTextGenerationWait,
  describeUnstartedStep,
  findFailedEdge,
  findStepLineKind,
  formatElapsed,
  listAwaitedSignals,
  listRerunChoices,
  measureElapsed,
  readTimestamps,
  shouldRunRecede,
} from "./run-display";
import { buildRunner, buildSession } from "./threads/workspaces.testing";

const PARENT = "01a06d02-c111-7a0e-8b3d-9c1f1f3a9c2e";
const START = "2026-09-24T12:00:00.000Z";
const at = (ms: number): string => new Date(Date.parse(START) + ms).toISOString();
const NOW = Date.parse(START) + 4_300;

describe("run origin, reruns, and status formatting", () => {
  it("describes run origins, rerun choices, rerun lists, and recede flags", () => {
    assert.deepStrictEqual(describeRunOrigin({ origin: { kind: "manual", actor: "user" } }), {
      kind: "actor",
      label: "you",
      link: { kind: "none" },
      howStarted: undefined,
    });

    const api = describeRunOrigin({ origin: { kind: "api", actor: `session:${PARENT}` } });
    assert.strictEqual(api.label, "session 1f3a9c2e");
    assert.strictEqual(api.howStarted, "through the API");

    assert.deepStrictEqual(
      describeRunOrigin({
        origin: { kind: "action", parentRunId: PARENT, stepId: "spawn" },
      }),
      {
        kind: "actor",
        label: "run 1f3a9c2e",
        link: { kind: "run", runId: PARENT },
        howStarted: "at step spawn",
      },
    );

    const triggerOrigin = { kind: "trigger", triggerId: "on_issue", eventId: 42 } as const;
    assert.deepStrictEqual(
      describeRunOrigin({ origin: triggerOrigin, triggerEvent: { kind: "github.issue.opened" } }),
      {
        kind: "trigger",
        label: "trigger on_issue",
        triggerId: "on_issue",
        howStarted: "on github.issue.opened",
      },
    );
    const triggerSummary = describeRunOrigin({ origin: triggerOrigin });
    assert.strictEqual(triggerSummary.label, "trigger on_issue");
    assert.strictEqual(triggerSummary.howStarted, undefined);

    assert.deepStrictEqual(
      listRerunChoices({ workflowId: PARENT }, false).map((choice) => [choice.mode, choice.label]),
      [
        ["re-stamp", "From the current workflow"],
        ["replay", "As it ran"],
      ],
    );
    const unsaved = listRerunChoices({ workflowId: null }, false);
    assert.deepStrictEqual(
      unsaved.map((choice) => choice.mode),
      ["replay"],
    );
    assert.match(unsaved[0]?.explanation ?? "", /never saved/);

    const deleted = listRerunChoices({ workflowId: PARENT }, true);
    assert.deepStrictEqual(
      deleted.map((choice) => [choice.mode, choice.label]),
      [["replay", "As it ran"]],
    );
    assert.match(deleted[0]?.explanation ?? "", /workflow was deleted/);

    const listIds = (count: number): ReadonlyArray<{ readonly id: string }> =>
      Array.from({ length: count }, (_, index) => ({ id: `run-${String(index + 1)}` }));
    assert.deepStrictEqual(describeReruns({ items: [] }), {
      runIds: [],
      unlinkedCountText: undefined,
    });
    assert.deepStrictEqual(describeReruns({ items: listIds(3) }), {
      runIds: ["run-1", "run-2", "run-3"],
      unlinkedCountText: undefined,
    });
    assert.deepStrictEqual(describeReruns({ items: listIds(5) }), {
      runIds: ["run-1", "run-2", "run-3"],
      unlinkedCountText: "2 more",
    });
    assert.strictEqual(
      describeReruns({ items: listIds(50), nextCursor: "next" }).unlinkedCountText,
      "47+ more",
    );
    for (const count of [2, 3]) {
      assert.strictEqual(
        describeReruns({ items: listIds(count), nextCursor: "next" }).unlinkedCountText,
        "more",
      );
    }

    assert.deepStrictEqual(
      (["pending", "running", "completed", "failed", "cancelled"] as const).map(shouldRunRecede),
      [false, false, true, false, true],
    );
  });

  it("reads timestamps, formats elapsed durations, and describes run and step states", () => {
    const base = { stepId: "a", iteration: 1 };
    assert.deepStrictEqual(readTimestamps({ ...base, status: "pending" }), {});
    assert.deepStrictEqual(readTimestamps({ ...base, status: "running", startedAt: START }), {
      startedAt: START,
    });
    const completed: StepRecord = {
      ...base,
      status: "completed",
      startedAt: START,
      finishedAt: at(40),
      output: null,
    };
    assert.deepStrictEqual(readTimestamps(completed), { startedAt: START, finishedAt: at(40) });
    assert.deepStrictEqual(readTimestamps({ ...base, status: "cancelled", finishedAt: at(5) }), {
      finishedAt: at(5),
    });

    assert.strictEqual(measureElapsed(START, at(12), NOW), 12);
    assert.strictEqual(measureElapsed(START, undefined, NOW), 4_300);
    assert.strictEqual(measureElapsed(undefined, undefined, NOW), undefined);

    assert.strictEqual(formatElapsed(0), "0ms");
    assert.strictEqual(formatElapsed(12.9), "12ms");
    assert.strictEqual(formatElapsed(1_000), "1.0s");
    // Rounded down, so a ticking duration never shows a tenth that has not passed.
    assert.strictEqual(formatElapsed(4_390), "4.3s");
    assert.strictEqual(formatElapsed(64_000), "1m 4s");
    assert.strictEqual(formatElapsed(64_900), "1m 4s");

    assert.strictEqual(
      describeStepDuration({ startedAt: START, finishedAt: at(40) }, "action", NOW),
      "40ms",
    );
    assert.strictEqual(
      describeStepDuration({ startedAt: START, finishedAt: at(75_000) }, "action", NOW),
      "1m 15s",
    );
    assert.strictEqual(describeStepDuration({ startedAt: START }, "agent", NOW), "4.3s");
    assert.strictEqual(describeStepDuration({}, "action", NOW), "");
    assert.strictEqual(
      describeStepDuration({ startedAt: START, finishedAt: at(3) }, "signal", NOW),
      "",
    );
    assert.strictEqual(
      describeStepDuration({ startedAt: START, finishedAt: at(3) }, "agent", NOW),
      "3ms",
    );

    const plan: Pick<Run["plan"], "steps"> = {
      steps: [
        { id: "fetch", kind: "action", action: "http.request" },
        { id: "implement", kind: "agent", agent: "ada", prompt: "Fix it" },
      ],
    };
    assert.strictEqual(findStepLineKind(plan, "fetch"), "action");
    assert.strictEqual(findStepLineKind(plan, "implement"), "agent");
    assert.strictEqual(findStepLineKind(plan, "pr_merged"), "signal");

    assert.strictEqual(describeRunStatus({ status: "pending" }, NOW), "pending");
    assert.strictEqual(
      describeRunStatus({ status: "running", startedAt: START }, NOW),
      "running 4.3s",
    );
    assert.strictEqual(
      describeRunStatus({ status: "completed", startedAt: START, finishedAt: at(23) }, NOW),
      "completed in 23ms",
    );
    assert.strictEqual(
      describeRunStatus({ status: "failed", startedAt: START, finishedAt: at(1_200) }, NOW),
      "failed after 1.2s",
    );
    assert.strictEqual(
      describeRunStatus({ status: "cancelled", finishedAt: at(5) }, NOW),
      "cancelled",
    );

    assert.strictEqual(describeUnstartedStep("pending", "running"), "pending");
    assert.strictEqual(
      describeUnstartedStep("cancelled", "cancelled"),
      "cancelled before it started",
    );
    assert.strictEqual(describeUnstartedStep("skipped", "completed"), "skipped");
    assert.strictEqual(describeUnstartedStep("unreached", "completed"), "not reached");
    assert.strictEqual(describeUnstartedStep("completed", "completed"), undefined);
    assert.strictEqual(describeUnstartedStep("unreached", "running"), undefined);

    assert.strictEqual(describeStepState("pending", "running"), "pending");
    assert.strictEqual(describeStepState("completed", "completed"), "completed");
    assert.strictEqual(describeStepState("unreached", "running"), "not started");
    assert.strictEqual(describeStepState("unreached", "failed"), "not reached");
  });

  it("describes failure reasons and resolves failed edges from the plan", () => {
    assert.strictEqual(describeFailureReason("step-failed"), "step failed");
    assert.strictEqual(describeFailureReason("validation-error"), "validation error");
    assert.strictEqual(describeFailureReason("expression-error"), "expression error");
    assert.notMatch(describeFailureReason("expression-error"), /template/);
    assert.strictEqual(describeFailureReason("controller-error"), "controller error");
    assert.strictEqual(describeFailureReason("iteration-limit"), "iteration limit");
    assert.strictEqual(describeFailureReason("workspace-failed"), "workspace failed");
    assert.strictEqual(describeFailureReason("schema-failure"), "schema failure");
    assert.strictEqual(describeFailureReason("session-failed"), "session failed");

    const base = {
      id: PARENT,
      workflowId: null,
      plan: {
        name: "File a batch",
        steps: [
          { id: "file", kind: "action", action: "task.create" },
          { id: "count", kind: "action", action: "task.query" },
          { id: "escalate", kind: "action", action: "task.update" },
        ],
        edges: [
          { from: "file", to: "count" },
          { from: "count", to: "file", condition: "steps.count.output.more", maxTraversals: 3 },
          { from: "count", to: "escalate", condition: "!steps.count.output.more" },
        ],
      },
      inputs: {},
      origin: { kind: "manual", actor: "user" },
      subscriptions: [],
      steps: [],
      edgeTraversals: [4, 3, 0],
      createdAt: START,
      startedAt: START,
      finishedAt: at(100),
    } as const;

    const limit = findFailedEdge({
      ...base,
      status: "failed",
      failureReason: "iteration-limit",
      failedStepId: "count",
      failedEdge: { index: 1, message: "The edge ran out." },
    });
    assert.deepStrictEqual([limit?.from, limit?.to], ["count", "file"]);

    const condition = findFailedEdge({
      ...base,
      status: "failed",
      failureReason: "expression-error",
      failedStepId: "count",
      failedEdge: { index: 2, message: "The condition could not be evaluated." },
    });
    assert.deepStrictEqual([condition?.from, condition?.to], ["count", "escalate"]);

    assert.strictEqual(
      findFailedEdge({
        ...base,
        status: "failed",
        failureReason: "step-failed",
        failedStepId: "file",
      }),
      undefined,
    );
    assert.strictEqual(findFailedEdge({ ...base, status: "completed" }), undefined);
  });
});

describe("run wait states, awaited signals, and step sessions", () => {
  it("describes runner waits for offline pinned runners and unpinned workspace actions", () => {
    const runnerId = "01a06d02-c111-7a0e-8b3d-9c1f00000001";
    const offline: Runner = {
      ...buildRunner(runnerId, "mac-mini"),
      connectivity: "offline",
      lastSeenAt: "2026-09-24T12:02:00.000Z",
    };
    const actions = [
      { id: "git.commit", runsIn: "workspace" },
      { id: "task.query", runsIn: "controller" },
    ] as const;
    const unpinned: Run = {
      id: PARENT,
      workflowId: null,
      plan: {
        name: "Commit the fix",
        steps: [
          { id: "commit", kind: "action", action: "git.commit" },
          { id: "note", kind: "action", action: "task.query" },
        ],
      },
      inputs: {},
      origin: { kind: "manual", actor: "user" },
      subscriptions: [],
      steps: [
        { stepId: "commit", iteration: 1, status: "running", startedAt: START },
        { stepId: "note", iteration: 1, status: "running", startedAt: START },
      ],
      edgeTraversals: [],
      createdAt: START,
      status: "running",
      startedAt: START,
    };
    const pinned: Run = { ...unpinned, runnerId };

    assert.deepStrictEqual(describeRunnerWait(pinned, offline, actions, "Europe/Amsterdam"), {
      stepIds: new Set(["commit"]),
      text: "Waiting for runner mac-mini to reconnect (offline since 24 Sep 14:02)",
    });
    assert.strictEqual(
      describeRunnerWait(pinned, { ...offline, connectivity: "unreachable" }, actions, "UTC")?.text,
      "Waiting for runner mac-mini to reconnect (offline since 24 Sep 12:02)",
    );
    assert.strictEqual(
      describeRunnerWait(pinned, { ...offline, lastSeenAt: null }, actions, "UTC")?.text,
      "Waiting for runner mac-mini to reconnect",
    );

    const agentStep: Run = {
      ...pinned,
      plan: {
        ...pinned.plan,
        steps: [{ id: "implement", kind: "agent", agent: "ada", prompt: "Fix it" }],
      },
      steps: [{ stepId: "implement", iteration: 1, status: "running", startedAt: START }],
    };
    assert.deepStrictEqual(describeRunnerWait(agentStep, offline, [], "UTC"), {
      stepIds: new Set(["implement"]),
      text: "Waiting for runner mac-mini to reconnect (offline since 24 Sep 12:02)",
    });

    const waiting: Run = {
      ...unpinned,
      plan: {
        ...unpinned.plan,
        steps: [...unpinned.plan.steps, { id: "push", kind: "action", action: "git.push" }],
      },
      steps: [
        { stepId: "commit", iteration: 1, status: "pending" },
        { stepId: "note", iteration: 1, status: "pending" },
      ],
    };
    const moreActions = [...actions, { id: "git.push", runsIn: "workspace" }] as const;
    assert.deepStrictEqual(describeRunnerWait(waiting, undefined, moreActions, "UTC"), {
      stepIds: new Set(["commit"]),
      text: "Waiting for a runner that can run git.commit and git.push",
    });
    assert.strictEqual(
      describeRunnerWait({ ...waiting, runnerId }, offline, moreActions, "UTC"),
      undefined,
    );

    const noteOnly: Run = {
      ...pinned,
      steps: [{ stepId: "note", iteration: 1, status: "running", startedAt: START }],
    };
    for (const [run, runner] of [
      [pinned, { ...offline, connectivity: "online" }],
      [pinned, undefined],
      [unpinned, offline],
      [pinned, { ...offline, id: PARENT }],
      [noteOnly, offline],
      [{ ...pinned, status: "cancelled", finishedAt: at(10) }, offline],
    ] as ReadonlyArray<readonly [Run, Runner | undefined]>) {
      assert.strictEqual(describeRunnerWait(run, runner, actions, "UTC"), undefined);
    }
    assert.strictEqual(describeRunnerWait(pinned, offline, [], "UTC"), undefined);
  });

  it("describes text-generation waits and lists awaited signals", () => {
    const reason = "No provider can generate text";
    const screening: Run = {
      id: PARENT,
      workflowId: null,
      plan: {
        name: "Screen mail",
        steps: [
          {
            id: "screen",
            kind: "text-generation",
            instructions: "Decide whether the mail needs the user.",
            input: "{{ inputs.mail }}",
            outputSchema: { type: "object" },
          },
          { id: "note", kind: "action", action: "task.query" },
        ],
      },
      inputs: {},
      origin: { kind: "manual", actor: "user" },
      subscriptions: [],
      steps: [
        { stepId: "screen", iteration: 1, status: "pending" },
        { stepId: "note", iteration: 1, status: "running", startedAt: START },
      ],
      edgeTraversals: [],
      createdAt: START,
      status: "running",
      startedAt: START,
    };
    const unavailable = { unavailableReason: reason };

    assert.deepStrictEqual(describeTextGenerationWait(screening, unavailable), {
      stepIds: new Set(["screen"]),
      reason,
    });
    assert.deepStrictEqual(
      describeTextGenerationWait(
        {
          ...screening,
          steps: [{ stepId: "screen", iteration: 1, status: "running", startedAt: START }],
        },
        unavailable,
      )?.stepIds,
      new Set(["screen"]),
    );
    assert.strictEqual(
      describeTextGenerationWait(
        {
          ...screening,
          steps: [
            {
              stepId: "screen",
              iteration: 1,
              status: "completed",
              startedAt: START,
              finishedAt: at(1_000),
              output: {},
            },
          ],
        },
        unavailable,
      ),
      undefined,
    );
    assert.strictEqual(
      describeTextGenerationWait(screening, { unavailableReason: null }),
      undefined,
    );
    assert.strictEqual(
      describeTextGenerationWait({ ...screening, status: "cancelled" }, unavailable),
      undefined,
    );

    const buildSignalTrigger = (id: string) =>
      ({
        id,
        kind: "signal",
        on: { kind: "github.pr.merged", connectionId: "any" },
        correlation: { event: "event.payload.prNumber", run: "steps.open_pr.output.prNumber" },
      }) as const;
    const opened: StepRecord = {
      stepId: "open_pr",
      iteration: 1,
      status: "completed",
      startedAt: START,
      finishedAt: at(1_000),
      output: { prNumber: 42 },
    };
    const waitingSignals: Run = {
      id: PARENT,
      workflowId: null,
      plan: {
        name: "Open a pull request",
        triggers: [
          { id: "weekdays", kind: "start", on: { schedule: "0 9 * * 1-5" } },
          buildSignalTrigger("pr_merged"),
          buildSignalTrigger("checks_failed"),
        ],
        steps: [{ id: "open_pr", kind: "action", action: "github.pr.open" }],
      },
      inputs: {},
      origin: { kind: "manual", actor: "user" },
      subscriptions: [],
      steps: [opened],
      edgeTraversals: [],
      status: "running",
      createdAt: START,
      startedAt: START,
    };

    assert.deepStrictEqual(listAwaitedSignals(waitingSignals), ["pr_merged", "checks_failed"]);
    for (const record of [
      { stepId: "open_pr", iteration: 2, status: "running", startedAt: at(2_000) },
      { stepId: "pr_merged", iteration: 1, status: "pending" },
    ] as const) {
      assert.deepStrictEqual(
        listAwaitedSignals({ ...waitingSignals, steps: [opened, record] }),
        [],
      );
    }
    assert.deepStrictEqual(
      listAwaitedSignals({ ...waitingSignals, status: "pending", steps: [] }),
      [],
    );
    assert.deepStrictEqual(listAwaitedSignals({ ...waitingSignals, status: "cancelled" }), []);
    assert.deepStrictEqual(
      listAwaitedSignals({ ...waitingSignals, plan: { ...waitingSignals.plan, triggers: [] } }),
      [],
    );
  });

  it("describes step session status and queued runner slot wait", () => {
    const sessionId = "01a06d02-c111-7a0e-8b3d-9c1f00005e55";
    const atlas = buildRunner("runner-atlas", "atlas");
    const newest = { id: sessionId, isNewestRecord: true };
    const earlier = { id: sessionId, isNewestRecord: false };

    const busy = buildSession({
      id: sessionId,
      title: "Fix and ship a pull request · implement",
      status: "busy",
    });
    assert.deepStrictEqual(describeStepSession(newest, [busy], undefined), {
      sessionId,
      status: "busy",
      wait: undefined,
    });
    assert.deepStrictEqual(describeStepSession(earlier, [busy], undefined), {
      sessionId,
      status: undefined,
      wait: undefined,
    });

    const queued = buildSession({ id: sessionId, status: "queued", runnerId: atlas.id });
    assert.strictEqual(describeStepSession(earlier, [queued], atlas).wait, undefined);
    assert.deepStrictEqual(describeStepSession(newest, [], undefined), {
      sessionId,
      status: undefined,
      wait: undefined,
    });
    assert.strictEqual(
      describeStepSession(newest, [queued], atlas).wait,
      "Waiting for runner atlas to free a session slot",
    );

    const offline: Runner = { ...atlas, connectivity: "offline" };
    assert.strictEqual(describeStepSession(newest, [queued], offline).wait, undefined);
    assert.strictEqual(describeStepSession(newest, [queued], undefined).wait, undefined);
    assert.strictEqual(
      describeStepSession(newest, [{ ...queued, status: "busy" }], atlas).wait,
      undefined,
    );
  });
});

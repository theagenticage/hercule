/**
 * Tests the platform event a run emits when it ends: the payload
 * `buildRunEndedEvent` builds for each way a run ends, stamped with the actor
 * it is given. Which actor the run engine passes is tested over HTTP, in
 * `engine.events.integration.test.ts`. Also tests the text of the
 * `core.run-failed` notification `buildRunFailedNotification` builds, and
 * when `decideRunFailedUnlessRaised` holds that notification back.
 */
import { describe, expect, it } from "vitest";
import type { Run } from "@hercule/contract";
import { TRIGGER_NOTIFICATION_QUIET_PERIOD } from "../workflows";
import {
  buildRunEndedEvent,
  buildRunFailedNotification,
  decideRunFailedUnlessRaised,
} from "./run-events";

const RUN_ID = "0199f0b7-0000-7000-8000-00000000e001";
const WORKFLOW_ID = "0199f0b7-0000-7000-8000-00000000e002";
const SESSION_ID = "0199f0b7-0000-7000-8000-00000000e003";

const CREATED_AT = "2026-09-27T10:00:00.000Z";
const STARTED_AT = "2026-09-27T10:00:01.000Z";
const FINISHED_AT = "2026-09-27T10:05:00.000Z";

const PLAN = { name: "File a task", steps: [] };
const INPUTS = { title: "Fix login", priority: "high" };
const ORIGIN = { kind: "manual", actor: "user" } as const;

/** A run that has started and not ended yet. */
const RUNNING_RUN: Run = {
  id: RUN_ID,
  workflowId: WORKFLOW_ID,
  plan: PLAN,
  inputs: INPUTS,
  origin: ORIGIN,
  steps: [],
  edgeTraversals: [],
  subscriptions: [],
  createdAt: CREATED_AT,
  status: "running",
  startedAt: STARTED_AT,
};

/** A run of a workflow sent with `run.start`, which the engine has not picked up yet. */
const PENDING_RUN: Run = {
  id: RUN_ID,
  workflowId: null,
  plan: PLAN,
  inputs: {},
  origin: ORIGIN,
  steps: [],
  edgeTraversals: [],
  subscriptions: [],
  createdAt: CREATED_AT,
  status: "pending",
};

/** The fields every payload built from `RUNNING_RUN` starts with. */
const RUNNING_FIELDS = {
  runId: RUN_ID,
  workflowId: WORKFLOW_ID,
  origin: ORIGIN,
  inputs: INPUTS,
  startedAt: STARTED_AT,
  finishedAt: FINISHED_AT,
};

describe("buildRunEndedEvent", () => {
  it("builds run.completed, run.failed, and run.cancelled payloads across optional fields and pending runs", () => {
    const output = { id: "task-1", title: "Fix login" };
    expect(
      buildRunEndedEvent(RUNNING_RUN, { status: "completed", output }, FINISHED_AT, "user"),
      "completed with output",
    ).toStrictEqual({
      kind: "run.completed",
      actor: "user",
      at: FINISHED_AT,
      payload: { ...RUNNING_FIELDS, output },
    });

    expect(
      buildRunEndedEvent(RUNNING_RUN, { status: "completed" }, FINISHED_AT, "system").payload,
      "completed without output",
    ).toStrictEqual(RUNNING_FIELDS);

    expect(
      buildRunEndedEvent(RUNNING_RUN, { status: "completed", output: null }, FINISHED_AT, "system")
        .payload,
      "completed with null output",
    ).toStrictEqual({ ...RUNNING_FIELDS, output: null });

    const failedEdge = { index: 1, message: "No such key: no_such_field" };
    expect(
      buildRunEndedEvent(
        RUNNING_RUN,
        {
          status: "failed",
          failureReason: "expression-error",
          failedStepId: "start",
          failedEdge,
        },
        FINISHED_AT,
        "system",
      ),
      "failed at edge",
    ).toStrictEqual({
      kind: "run.failed",
      actor: "system",
      at: FINISHED_AT,
      payload: {
        ...RUNNING_FIELDS,
        failureReason: "expression-error",
        failedStepId: "start",
        failedEdge,
      },
    });

    expect(
      buildRunEndedEvent(
        RUNNING_RUN,
        { status: "failed", failureReason: "step-failed", failedStepId: "create" },
        FINISHED_AT,
        "system",
      ).payload,
      "failed at step",
    ).toStrictEqual({
      ...RUNNING_FIELDS,
      failureReason: "step-failed",
      failedStepId: "create",
    });

    expect(
      buildRunEndedEvent(
        RUNNING_RUN,
        { status: "failed", failureReason: "controller-error" },
        FINISHED_AT,
        "system",
      ).payload,
      "failed outside step",
    ).toStrictEqual({ ...RUNNING_FIELDS, failureReason: "controller-error" });

    for (const keepWorkspace of [false, true]) {
      expect(
        buildRunEndedEvent(
          RUNNING_RUN,
          { status: "cancelled", keepWorkspace },
          FINISHED_AT,
          `session:${SESSION_ID}`,
        ),
        `cancelled keepWorkspace=${String(keepWorkspace)}`,
      ).toStrictEqual({
        kind: "run.cancelled",
        actor: `session:${SESSION_ID}`,
        at: FINISHED_AT,
        payload: RUNNING_FIELDS,
      });
    }

    expect(
      buildRunEndedEvent(
        PENDING_RUN,
        { status: "cancelled", keepWorkspace: false },
        FINISHED_AT,
        "user",
      ).payload,
      "pending run cancelled",
    ).toStrictEqual({
      runId: RUN_ID,
      workflowId: null,
      origin: ORIGIN,
      inputs: {},
      finishedAt: FINISHED_AT,
    });
  });
});

describe("buildRunFailedNotification", () => {
  const EVENT_ID = 42;

  it("formats edge, step, no-runner, and fallback failure notifications with appropriate subjects", () => {
    expect(
      buildRunFailedNotification(
        RUNNING_RUN,
        {
          status: "failed",
          failureReason: "expression-error",
          failedStepId: "start",
          failedEdge: { index: 1, message: "No such key: no_such_field" },
        },
        EVENT_ID,
      ),
      "failed at edge",
    ).toStrictEqual({
      kind: "core.run-failed",
      title: "Run of File a task failed",
      body: "The run stopped after step `start`: No such key: no_such_field",
      subject: [
        { kind: "run", id: RUN_ID },
        { kind: "workflow", id: WORKFLOW_ID },
      ],
      eventId: EVENT_ID,
    });

    const stepFailedRun: Run = {
      ...RUNNING_RUN,
      steps: [
        {
          stepId: "create",
          iteration: 1,
          status: "failed",
          startedAt: STARTED_AT,
          finishedAt: FINISHED_AT,
          error: { code: "first", message: "The first try timed out." },
        },
        {
          stepId: "create",
          iteration: 2,
          status: "failed",
          startedAt: STARTED_AT,
          finishedAt: FINISHED_AT,
          error: { code: "second", message: "The tracker refused the title." },
        },
      ],
    };
    expect(
      buildRunFailedNotification(
        stepFailedRun,
        { status: "failed", failureReason: "step-failed", failedStepId: "create" },
        EVENT_ID,
      ).body,
      "latest step error",
    ).toBe("Step `create` failed: The tracker refused the title.");

    const noRunnerMessage =
      "No machine that can take this run can run pr-reviewer-codex. Codex is not installed on beelink. Fix that, then start the run again.";
    const noRunnerRun: Run = {
      ...RUNNING_RUN,
      steps: [
        {
          stepId: "create",
          iteration: 1,
          status: "failed",
          startedAt: STARTED_AT,
          finishedAt: STARTED_AT,
          error: { code: "no_runner", message: noRunnerMessage },
        },
      ],
    };
    expect(
      buildRunFailedNotification(
        noRunnerRun,
        { status: "failed", failureReason: "no-runner", failedStepId: "create" },
        EVENT_ID,
      ).body,
      "no-runner",
    ).toBe(noRunnerMessage);

    const fallback = buildRunFailedNotification(
      { ...PENDING_RUN, workflowId: null },
      { status: "failed", failureReason: "controller-error" },
      EVENT_ID,
    );
    expect(fallback.body, "controller-error fallback").toBe(
      "The controller could not carry out the run. Its log has the details.",
    );
    expect(fallback.subject, "sent run omits workflow").toStrictEqual([
      { kind: "run", id: RUN_ID },
    ]);
  });
});

describe("the core.run-failed notification of a run a start trigger started", () => {
  const TRIGGERED_RUN: Run = {
    ...RUNNING_RUN,
    origin: { kind: "trigger", triggerId: "labeled", eventId: 7 },
  };
  const TRIGGER_SUBJECT = { kind: "trigger", workflowId: WORKFLOW_ID, triggerId: "labeled" };
  const VALIDATION_ERROR = {
    status: "failed",
    failureReason: "validation-error",
    failureMessage: "The inputs the trigger mapped from the event are not valid.",
  } as const;

  it("includes trigger subject and applies quiet-period deduplication only for trigger validation errors", () => {
    expect(buildRunFailedNotification(TRIGGERED_RUN, VALIDATION_ERROR, 42).subject).toStrictEqual([
      { kind: "run", id: RUN_ID },
      { kind: "workflow", id: WORKFLOW_ID },
      TRIGGER_SUBJECT,
    ]);
    expect(decideRunFailedUnlessRaised(TRIGGERED_RUN, VALIDATION_ERROR)).toStrictEqual({
      within: TRIGGER_NOTIFICATION_QUIET_PERIOD,
      about: [TRIGGER_SUBJECT],
    });
    expect(
      decideRunFailedUnlessRaised(TRIGGERED_RUN, {
        status: "failed",
        failureReason: "step-failed",
        failedStepId: "create",
      }),
    ).toBeUndefined();
    expect(decideRunFailedUnlessRaised(RUNNING_RUN, VALIDATION_ERROR)).toBeUndefined();
  });
});

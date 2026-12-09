/**
 * Tests the run repository against a migrated test database:
 *
 * - the guard on ending a step record: a record that has already ended
 *   cannot be ended again. The run engine ends a record in the same
 *   transaction as its action's effect, so the failure is what rolls that
 *   effect back when something else, such as a cancellation, ended the record
 *   first;
 * - the run a re-run names in `originalRunId`, as it is written, read back
 *   and filtered on;
 * - the Task a handed-off run works on in `taskId`, as it is written, read
 *   back and listed on a run summary;
 * - where a running run's summary says the run is: its active steps and the
 *   signals it waits on;
 * - the `activeSince` filter, which keeps the runs that had not ended before
 *   an instant;
 * - the `newestPerWorkflow` filter, which keeps each workflow's newest runs;
 * - the query plans of the run list's own SQL: a day's read, the list of
 *   running runs and each workflow's newest runs each search an index, never
 *   walk every run.
 */
import { describe, expect, it } from "vitest";
import { Effect, Exit, Option } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { inTransaction, TestDatabase } from "../db/testing";
import type { RunFilter, RunSummary, WorkflowDefinition } from "@hercule/contract";
import { mintUuid, uuidFromString, uuidToString } from "../db";
import { runRepository, StepRecordEnded, type NewRun } from "./repository";

const AT = "2026-09-24T10:00:00.000Z";
const TIMES = { startedAt: AT, finishedAt: AT };

/** A run with one entry step, and no run it re-runs. */
const NEW_RUN: NewRun = {
  workflowId: null,
  plan: { name: "File a task", steps: [] },
  inputs: {},
  origin: { kind: "manual", actor: "user" },
  entryStepIds: ["create"],
};

describe("finishStep", () => {
  it("fails with StepRecordEnded when the record has already ended, and keeps the first ending", async () => {
    const [second, record] = await Effect.runPromise(
      Effect.gen(function* () {
        const runs = yield* runRepository;
        const runId = yield* runs.insert(NEW_RUN, AT);
        const step = { stepId: "create", iteration: 1 };
        yield* runs.cancelUnfinishedSteps(runId, AT);
        const second = yield* Effect.exit(
          runs.finishStep(runId, step, { status: "completed", output: {} }, TIMES),
        );
        const run = Option.getOrThrow(yield* runs.read(runId));
        return [second, run.steps[0]] as const;
      }).pipe(inTransaction, Effect.provide(TestDatabase)),
    );

    const error = Exit.isFailure(second)
      ? Option.getOrUndefined(Exit.findErrorOption(second))
      : undefined;
    expect(error).toBeInstanceOf(StepRecordEnded);
    expect(record?.status).toBe("cancelled");
    expect(record).not.toHaveProperty("output");
  });
});

describe("originalRunId", () => {
  it("reads back originalRunId, omits it when absent, and filters direct re-runs newest first", async () => {
    const [original, rerun, rerunIds, listed] = await Effect.runPromise(
      Effect.gen(function* () {
        const runs = yield* runRepository;
        const originalId = yield* runs.insert(NEW_RUN, AT);
        const otherId = yield* runs.insert(NEW_RUN, AT);
        const first = yield* runs.insert(
          { ...NEW_RUN, originalRunId: originalId },
          "2026-09-24T10:01:00.000Z",
        );
        const second = yield* runs.insert(
          { ...NEW_RUN, originalRunId: originalId },
          "2026-09-24T10:02:00.000Z",
        );
        // A re-run of another run, and a re-run of a re-run, are not re-runs
        // of the original.
        yield* runs.insert({ ...NEW_RUN, originalRunId: otherId }, AT);
        yield* runs.insert({ ...NEW_RUN, originalRunId: first }, AT);
        const page = yield* runs.list({
          originalRunId: originalId,
          limit: 10,
          cursor: undefined,
          direction: "desc",
        });
        return [
          Option.getOrThrow(yield* runs.read(originalId)),
          Option.getOrThrow(yield* runs.read(first)),
          [second, first],
          page,
        ] as const;
      }).pipe(inTransaction, Effect.provide(TestDatabase)),
    );

    expect(original).not.toHaveProperty("originalRunId");
    expect(rerun.originalRunId).toBe(original.id);
    expect(listed.items.map((summary) => summary.id)).toEqual(rerunIds);
    expect(listed.nextCursor).toBeUndefined();
  });
});

describe("taskId", () => {
  const TASK = "0190c000-0000-7000-8000-0000000000a1";

  it("reads back the Task a run works on, on the run and on its summary, and leaves the field out for a run with none", async () => {
    const [onTask, withoutTask, summaries] = await Effect.runPromise(
      Effect.gen(function* () {
        const runs = yield* runRepository;
        const onTaskId = yield* runs.insert({ ...NEW_RUN, taskId: TASK }, AT);
        const withoutTaskId = yield* runs.insert(NEW_RUN, AT);
        return [
          Option.getOrThrow(yield* runs.read(onTaskId)),
          Option.getOrThrow(yield* runs.read(withoutTaskId)),
          yield* listRuns({}),
        ] as const;
      }).pipe(inTransaction, Effect.provide(TestDatabase)),
    );

    expect(onTask.taskId).toBe(TASK);
    expect(withoutTask).not.toHaveProperty("taskId");
    expect(summaries.map((summary) => summary.taskId).sort()).toEqual([TASK, undefined]);
  });
});

/** A workflow at its `review` step, which then waits on two signals. */
const SIGNALLED_PLAN = {
  name: "Ship release",
  steps: [],
  triggers: [
    {
      id: "approved",
      kind: "signal",
      on: { kind: "github.pr.review_approved" },
      correlation: { event: "event.payload.pr", run: "inputs.pr" },
    },
    {
      id: "merged",
      kind: "signal",
      on: { kind: "github.pr.merged" },
      correlation: { event: "event.payload.pr", run: "inputs.pr" },
    },
  ],
} as unknown as WorkflowDefinition;

/** Returns every run the filter keeps, newest first, as one page. */
const listRuns = (filter: RunFilter) =>
  Effect.gen(function* () {
    const runs = yield* runRepository;
    const page = yield* runs.list({ ...filter, limit: 100, cursor: undefined, direction: "desc" });
    return page.items;
  });

/** Returns where the one listed run is: its status and the two fields of a running summary. */
const locate = (summary: RunSummary | undefined) => ({
  status: summary?.status,
  activeStepIds:
    summary !== undefined && "activeStepIds" in summary ? summary.activeStepIds : undefined,
  awaitedSignalIds:
    summary !== undefined && "awaitedSignalIds" in summary ? summary.awaitedSignalIds : undefined,
});

describe("where a running run's summary says the run is", () => {
  it("reports running steps, deduplicated pending steps, awaited signals, fired pending signals, and omits both once ended", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runs = yield* runRepository;

        // 1. Running step takes precedence over pending steps.
        const runningStepId = yield* runs.insert({ ...NEW_RUN, entryStepIds: ["review"] }, AT);
        yield* runs.start(runningStepId, AT);
        yield* runs.startStep(
          runningStepId,
          { stepId: "review", iteration: 1 },
          { input: {}, checkoutBranch: undefined },
          AT,
        );
        yield* runs.insertSteps(runningStepId, ["notify"], AT);

        // 2. Deduplicated pending steps in creation order when none runs.
        const pendingStepsId = yield* runs.insert(
          { ...NEW_RUN, entryStepIds: ["build", "lint"] },
          AT,
        );
        yield* runs.start(pendingStepsId, AT);
        yield* runs.insertSteps(pendingStepsId, ["build"], AT);

        // 3. Awaited signals in plan order once nothing runs or is pending.
        const awaitingSignalsId = yield* runs.insert(
          { ...NEW_RUN, plan: SIGNALLED_PLAN, entryStepIds: ["review"] },
          AT,
        );
        yield* runs.start(awaitingSignalsId, AT);
        yield* runs.finishStep(
          awaitingSignalsId,
          { stepId: "review", iteration: 1 },
          { status: "completed", output: {} },
          TIMES,
        );

        // 4. No awaited signals while a fired signal is pending.
        const firedSignalId = yield* runs.insert(
          { ...NEW_RUN, plan: SIGNALLED_PLAN, entryStepIds: ["review"] },
          AT,
        );
        yield* runs.start(firedSignalId, AT);
        yield* runs.finishStep(
          firedSignalId,
          { stepId: "review", iteration: 1 },
          { status: "completed", output: {} },
          TIMES,
        );
        yield* runs.insertSignalStep(
          firedSignalId,
          { triggerId: "approved", eventId: 7, output: {} },
          AT,
        );

        // 5. Neither field once ended.
        const endedId = yield* runs.insert({ ...NEW_RUN, plan: SIGNALLED_PLAN }, AT);
        yield* runs.start(endedId, AT);
        yield* runs.finish(endedId, { status: "completed" }, AT);

        const byId = new Map((yield* listRuns({})).map((s) => [s.id, s]));
        return {
          runningStep: byId.get(runningStepId),
          pendingSteps: byId.get(pendingStepsId),
          awaitingSignals: byId.get(awaitingSignalsId),
          firedSignal: byId.get(firedSignalId),
          ended: byId.get(endedId),
        };
      }).pipe(inTransaction, Effect.provide(TestDatabase)),
    );

    expect(locate(result.runningStep)).toEqual({
      status: "running",
      activeStepIds: ["review"],
      awaitedSignalIds: [],
    });
    expect(locate(result.pendingSteps)).toEqual({
      status: "running",
      activeStepIds: ["build", "lint"],
      awaitedSignalIds: [],
    });
    expect(locate(result.awaitingSignals)).toEqual({
      status: "running",
      activeStepIds: [],
      awaitedSignalIds: ["approved", "merged"],
    });
    expect(locate(result.firedSignal)).toEqual({
      status: "running",
      activeStepIds: ["approved"],
      awaitedSignalIds: [],
    });
    expect(result.ended?.status).toBe("completed");
    expect(result.ended).not.toHaveProperty("activeStepIds");
    expect(result.ended).not.toHaveProperty("awaitedSignalIds");
  });
});

describe("activeSince", () => {
  it("keeps runs live during a day including boundary finish, and pages in both directions", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runs = yield* runRepository;
        const insertRun = (createdAt: string, finishedAt: string | undefined) =>
          Effect.gen(function* () {
            const runId = yield* runs.insert(NEW_RUN, createdAt);
            yield* runs.start(runId, createdAt);
            if (finishedAt !== undefined)
              yield* runs.finish(runId, { status: "completed" }, finishedAt);
            return runId;
          });
        const endedAtBoundary = yield* insertRun(
          "2026-10-08T09:00:00.000Z",
          "2026-10-09T00:00:00.000Z",
        );
        const endedInTheDay = yield* insertRun(
          "2026-10-06T09:00:00.000Z",
          "2026-10-09T10:00:00.000Z",
        );
        const stillLive = yield* insertRun("2026-10-06T09:30:00.000Z", undefined);
        const createdInTheDay = yield* insertRun(
          "2026-10-09T12:00:00.000Z",
          "2026-10-09T12:05:00.000Z",
        );
        // Ended the day before, so not live on the day.
        yield* insertRun("2026-10-06T10:00:00.000Z", "2026-10-08T23:59:59.999Z");
        // Live now, but created after the day.
        const createdAfter = yield* insertRun("2026-10-10T08:00:00.000Z", undefined);

        const dayListed = yield* listRuns({
          activeSince: "2026-10-09T00:00:00.000Z",
          until: "2026-10-09T23:59:59.999Z",
        });

        const listAllPages = (direction: "asc" | "desc") =>
          Effect.gen(function* () {
            const ids: Array<string> = [];
            let cursor: string | undefined;
            do {
              const page = yield* runs.list({
                activeSince: "2026-10-09T00:00:00.000Z",
                limit: 2,
                cursor,
                direction,
              });
              ids.push(...page.items.map((summary) => summary.id));
              cursor = page.nextCursor;
            } while (cursor !== undefined);
            return ids;
          });

        const expectedActive = [
          endedInTheDay,
          stillLive,
          endedAtBoundary,
          createdInTheDay,
          createdAfter,
        ];
        return {
          dayExpected: [createdInTheDay, endedAtBoundary, stillLive, endedInTheDay],
          dayListed,
          expectedActive,
          newestFirst: yield* listAllPages("desc"),
          oldestFirst: yield* listAllPages("asc"),
        };
      }).pipe(inTransaction, Effect.provide(TestDatabase)),
    );

    expect(result.dayListed.map((summary) => summary.id)).toEqual(result.dayExpected);
    expect(result.newestFirst).toEqual([...result.expectedActive].reverse());
    expect(result.oldestFirst).toEqual(result.expectedActive);
  });
});

/**
 * Inserts a stored workflow with its id and nothing else of use, and returns
 * the id. The run list reads only a workflow's id, so the definition stays
 * empty.
 */
const insertWorkflow = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const id = uuidToString(mintUuid());
  yield* sql`
    INSERT INTO workflows (id, source, definition, enabled, created_at, updated_at)
    VALUES (${uuidFromString(id)}, '', '{}', 1, ${AT}, ${AT})
  `;
  return id;
});

/** Inserts a run of the workflow, created at the minute after 10:00, and returns its id. */
const insertRunAt = (workflowId: string | null, minute: number) =>
  Effect.flatMap(runRepository, (runs) =>
    runs.insert(
      { ...NEW_RUN, workflowId },
      `2026-10-09T10:${String(minute).padStart(2, "0")}:00.000Z`,
    ),
  );

describe("newestPerWorkflow", () => {
  it("caps per workflow, omits sent and deleted workflows, breaks ties by greater id, and combines with status/workflowId/activeSince filters", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const runs = yield* runRepository;
        const busy = yield* insertWorkflow;
        const quiet = yield* insertWorkflow;
        const deleted = yield* insertWorkflow;

        const busy0 = yield* insertRunAt(busy, 0);
        const busy1 = yield* insertRunAt(busy, 1);
        const busy2 = yield* insertRunAt(busy, 2);
        const busy3 = yield* insertRunAt(busy, 3);
        for (const id of [busy2, busy3]) {
          yield* runs.start(id, AT);
          yield* runs.finish(id, { status: "completed" }, "2026-10-09T10:30:00.000Z");
        }
        // Tie on creation time for quiet workflow.
        const quietTieA = yield* insertRunAt(quiet, 1);
        const quietTieB = yield* insertRunAt(quiet, 1);
        const quietWinner = quietTieA > quietTieB ? quietTieA : quietTieB;
        const quietLoser = quietTieA > quietTieB ? quietTieB : quietTieA;

        // Deleted workflow's run and sent workflow's run must be omitted.
        yield* insertRunAt(deleted, 5);
        yield* sql`DELETE FROM workflows WHERE id = ${uuidFromString(deleted)}`;
        yield* insertRunAt(null, 9);

        const cap2 = yield* listRuns({ newestPerWorkflow: 2 });
        const cap1 = yield* listRuns({ newestPerWorkflow: 1 });
        const pendingBusy = yield* listRuns({
          newestPerWorkflow: 2,
          status: "pending",
          workflowId: busy,
        });
        const liveSince = yield* listRuns({
          newestPerWorkflow: 1,
          activeSince: "2026-10-09T11:00:00.000Z",
        });

        return {
          cap2: cap2.map((s) => s.id),
          cap2Expected: [busy3, busy2, quietWinner, quietLoser],
          cap1: cap1.map((s) => s.id),
          cap1Expected: [busy3, quietWinner],
          pendingBusy: pendingBusy.map((s) => s.id),
          pendingBusyExpected: [busy1, busy0],
          liveSince: liveSince.map((s) => s.id),
          liveSinceExpected: [busy1, quietWinner].toSorted().toReversed(),
        };
      }).pipe(inTransaction, Effect.provide(TestDatabase)),
    );

    expect(result.cap2).toEqual(result.cap2Expected);
    expect(result.cap1).toEqual(result.cap1Expected);
    expect(result.pendingBusy).toEqual(result.pendingBusyExpected);
    expect(new Set(result.liveSince)).toEqual(new Set(result.liveSinceExpected));
  });

  it("finds a running run behind a long history of ended runs and pages in both directions", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runs = yield* runRepository;
        const busy = yield* insertWorkflow;
        const running = yield* insertRunAt(busy, 0);
        yield* runs.start(running, AT);
        for (let minute = 1; minute < 60; minute++) {
          const ended = yield* insertRunAt(busy, minute);
          yield* runs.start(ended, AT);
          yield* runs.finish(ended, { status: "completed" }, "2026-10-09T11:00:00.000Z");
        }
        const runningOnly = yield* listRuns({ newestPerWorkflow: 2, status: "running" });

        for (let workflow = 0; workflow < 2; workflow++) {
          const workflowId = yield* insertWorkflow;
          for (let minute = 0; minute < 3; minute++) {
            yield* insertRunAt(workflowId, workflow * 10 + minute);
          }
        }
        const listAllPages = (direction: "asc" | "desc") =>
          Effect.gen(function* () {
            const ids: Array<string> = [];
            let cursor: string | undefined;
            do {
              const page = yield* runs.list({ newestPerWorkflow: 2, limit: 4, cursor, direction });
              ids.push(...page.items.map((summary) => summary.id));
              cursor = page.nextCursor;
            } while (cursor !== undefined);
            return ids;
          });
        const unpaged = (yield* listRuns({ newestPerWorkflow: 2 })).map((summary) => summary.id);
        return {
          running,
          runningOnly: runningOnly.map((s) => s.id),
          unpaged,
          newestFirst: yield* listAllPages("desc"),
          oldestFirst: yield* listAllPages("asc"),
        };
      }).pipe(inTransaction, Effect.provide(TestDatabase)),
    );

    expect(result.runningOnly).toEqual([result.running]);
    expect(result.unpaged).toHaveLength(6);
    expect(result.newestFirst).toEqual(result.unpaged);
    expect(result.oldestFirst).toEqual([...result.unpaged].reverse());
  });
});

/**
 * Returns the query plan SQLite chooses for the first statement the run list
 * sends for `filter`: the read of the page's runs. The statement is captured
 * as the repository builds it, so the plan is the plan of the real query.
 * An empty database is enough: with no statistics gathered by `ANALYZE`,
 * SQLite chooses a plan without regard to how many rows a table holds.
 */
const explainListQuery = (filter: RunFilter) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const runs = yield* runRepository;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* runs.list({ ...filter, limit: 50, cursor: undefined, direction: "desc" }).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.sync(() => {
            statements.push(statement.compile());
            return statement;
          }),
        ),
      );
      const [text, params] = statements.find(([text]) => text.includes("FROM")) ?? ["", []];
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${text}`,
        params,
      );
      return plan.map((row) => row.detail).join(" / ");
    }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
  );

describe("the run list's query plans", () => {
  const DAY = { activeSince: "2026-10-09T00:00:00.000Z", until: "2026-10-09T23:59:59.999Z" };

  it("uses dedicated indexes for day reads, newestPerWorkflow, date ranges, and running runs", async () => {
    const workflowDay = await explainListQuery({
      ...DAY,
      workflowId: "0190c000-0000-7000-8000-000000000001",
    });
    expect(workflowDay).toContain("runs_workflow_finished (workflow_id=? AND finished_at=?)");
    expect(workflowDay).toContain("runs_workflow_finished (workflow_id=? AND finished_at>?)");
    expect(workflowDay).not.toMatch(/runs_workflow\b(?!_finished)/);

    const allDay = await explainListQuery(DAY);
    expect(allDay).toContain("runs_finished (finished_at=?)");
    expect(allDay).toContain("runs_finished (finished_at>?)");
    expect(allDay).not.toContain("SCAN runs");

    const newest = await explainListQuery({ newestPerWorkflow: 20 });
    expect(newest).toContain("SCAN workflows");
    expect(newest).toContain("runs_workflow (workflow_id=?)");
    expect(newest).not.toContain("SCAN runs");
    // One sort, of the page's runs. A second would mean each workflow's runs
    // are sorted before the lookup stops, which reads all of them.
    expect(newest.match(/TEMP B-TREE/g)).toHaveLength(1);

    const ranged = await explainListQuery({
      newestPerWorkflow: 20,
      since: "2026-10-09T00:00:00.000Z",
      until: "2026-10-09T23:59:59.999Z",
    });
    expect(ranged).toContain("runs_workflow (workflow_id=? AND created_at>? AND created_at<?)");
    expect(ranged).not.toContain("SCAN runs");

    const running = await explainListQuery({ status: "running" });
    expect(running).toContain("runs_unfinished (status=?)");
    expect(running).not.toContain("SCAN runs");
  });

  // Each of these filters has an index of its own. A lookup per workflow on
  // runs_workflow would instead read every run of a workflow with a long
  // history of runs the filter refuses.
  it("uses each filter's own index instead of runs_workflow for newestPerWorkflow (all and single workflow)", async () => {
    const allWorkflowCases: ReadonlyArray<readonly [string, RunFilter, string]> = [
      ["running runs", { status: "running" }, "runs_unfinished (status=?)"],
      [
        "runs live since an instant",
        { activeSince: "2026-10-09T00:00:00.000Z" },
        "runs_finished (finished_at>?)",
      ],
      [
        "re-runs",
        { originalRunId: "0190c000-0000-7000-8000-000000000001" },
        "runs_original_run_id (original_run_id=?)",
      ],
    ];
    for (const [label, filter, index] of allWorkflowCases) {
      const plan = await explainListQuery({ ...filter, newestPerWorkflow: 20 });
      expect(plan, `all workflows: ${label}`).toContain(index);
      expect(plan, `all workflows: ${label}`).not.toContain("runs_workflow");
      expect(plan, `all workflows: ${label}`).not.toContain("SCAN runs");
    }

    const oneWorkflowCases: ReadonlyArray<readonly [string, RunFilter, string]> = [
      ["running runs", { status: "running" }, "runs_unfinished (status=?)"],
      [
        "running runs a user started",
        { status: "running", actor: "user" },
        "runs_unfinished (status=?)",
      ],
      [
        "re-runs",
        { originalRunId: "0190c000-0000-7000-8000-000000000001" },
        "runs_original_run_id (original_run_id=?)",
      ],
    ];
    for (const [label, filter, index] of oneWorkflowCases) {
      const plan = await explainListQuery({
        ...filter,
        newestPerWorkflow: 20,
        workflowId: "0190c000-0000-7000-8000-000000000002",
      });
      expect(plan, `one workflow: ${label}`).toContain(index);
      expect(plan, `one workflow: ${label}`).not.toContain("runs_workflow");
      expect(plan, `one workflow: ${label}`).not.toContain("SCAN runs");
    }
  });
});

describe("the failure messages of runs", () => {
  const TASK = "0190c000-0000-7000-8000-0000000000b1";
  const minute = (n: number) => `2026-09-24T10:${String(n).padStart(2, "0")}:00.000Z`;

  it("finds what went wrong in a failed run: its message, else its failed step's error", async () => {
    const messages = await Effect.runPromise(
      Effect.gen(function* () {
        const runs = yield* runRepository;
        const validation = yield* runs.insert({ ...NEW_RUN, taskId: TASK }, minute(1));
        yield* runs.finish(
          validation,
          {
            status: "failed",
            failureReason: "validation-error",
            failureMessage: "the inputs do not fit",
          },
          minute(1),
        );
        const stepFailure = yield* runs.insert({ ...NEW_RUN, taskId: TASK }, minute(2));
        const step = { stepId: "create", iteration: 1 };
        yield* runs.startStep(stepFailure, step, undefined, minute(2));
        yield* runs.finishStep(
          stepFailure,
          step,
          { status: "failed", error: { code: "denied", message: "permission denied on ops-db" } },
          { startedAt: minute(2), finishedAt: minute(2) },
        );
        yield* runs.finish(
          stepFailure,
          { status: "failed", failureReason: "step-failed", failedStepId: "create" },
          minute(2),
        );
        const workspace = yield* runs.insert({ ...NEW_RUN, taskId: TASK }, minute(3));
        yield* runs.finish(
          workspace,
          { status: "failed", failureReason: "workspace-failed" },
          minute(3),
        );
        const completed = yield* runs.insert({ ...NEW_RUN, taskId: TASK }, minute(4));
        yield* runs.finish(completed, { status: "completed" }, minute(4));
        const found = yield* runs.listFailureMessages([
          validation,
          stepFailure,
          workspace,
          completed,
        ]);
        return { found, validation, stepFailure };
      }).pipe(inTransaction, Effect.provide(TestDatabase)),
    );

    // The workspace failure records no message, and the completed run failed at nothing.
    expect([...messages.found.entries()].toSorted()).toEqual(
      [
        [messages.validation, "the inputs do not fit"],
        [messages.stepFailure, "permission denied on ops-db"],
      ].toSorted(),
    );
  });
});

/**
 * Runs `read` against an empty database and returns the plan of the statement
 * it runs whose text includes `fragment`, as one line per step. An empty
 * database is enough, as for the run list's plans: without `ANALYZE`, SQLite
 * chooses the plan without regard to how many rows a table holds.
 */
const explainStatement = (
  fragment: string,
  read: (runs: Effect.Success<typeof runRepository>) => Effect.Effect<unknown, unknown>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const runs = yield* runRepository;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* read(runs).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.sync(() => {
            statements.push(statement.compile());
            return statement;
          }),
        ),
      );
      const [text, params] = statements.find(([text]) => text.includes(fragment)) ?? ["", []];
      const plan = yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${text}`,
        params,
      );
      return plan.map((row) => row.detail);
    }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
  );

describe("the runs a Task's details read", () => {
  const TASK = "0190c000-0000-7000-8000-0000000000b1";
  const OTHER_TASK = "0190c000-0000-7000-8000-0000000000b2";
  const SESSION = "0190c000-0000-7000-8000-0000000000d1";
  const LATER_SESSION = "0190c000-0000-7000-8000-0000000000d2";
  const minute = (n: number) => `2026-09-24T10:${String(n).padStart(2, "0")}:00.000Z`;
  const PLAN = {
    name: "Implement",
    steps: [
      { id: "work", kind: "agent" },
      { id: "review", kind: "agent" },
    ],
  } as unknown as WorkflowDefinition;

  /** Starts a step of the run and completes it with `output` at `at`. */
  const completeStep = (
    runId: string,
    stepId: string,
    started: { readonly sessionId: string } | undefined,
    output: unknown,
    at: string,
  ) =>
    Effect.gen(function* () {
      const runs = yield* runRepository;
      const step = { stepId, iteration: 1 };
      yield* runs.insertSteps(runId, [stepId], at);
      yield* runs.startStep(runId, step, started, at);
      yield* runs.finishStep(
        runId,
        step,
        { status: "completed", output },
        { startedAt: at, finishedAt: at },
      );
    });

  it("lists the newest runs of one Task and resolves each run's newest step session", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const runs = yield* runRepository;
        const ids: Array<string> = [];
        for (let n = 1; n <= 5; n++) {
          ids.push(yield* runs.insert({ ...NEW_RUN, taskId: TASK }, minute(n)));
        }
        yield* runs.insert({ ...NEW_RUN, taskId: OTHER_TASK }, minute(9));
        const newestOfTask = (yield* runs.listNewestOfTask(TASK, 3)).map((run) => run.id);

        const withSessions = yield* runs.insert(
          { ...NEW_RUN, plan: PLAN, taskId: TASK },
          minute(10),
        );
        yield* runs.start(withSessions, minute(10));
        yield* completeStep(withSessions, "work", { sessionId: SESSION }, {}, minute(11));
        yield* completeStep(withSessions, "review", { sessionId: LATER_SESSION }, {}, minute(12));
        const without = yield* runs.insert({ ...NEW_RUN, taskId: TASK }, minute(13));
        const map = yield* runs.listLastSessions([withSessions, without]);
        return {
          newestOfTask,
          expectedNewest: ids.toReversed().slice(0, 3),
          sessions: { withSessions: map.get(withSessions), without: map.get(without) },
        };
      }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
    );

    expect(result.newestOfTask).toEqual(result.expectedNewest);
    expect(result.sessions).toEqual({ withSessions: LATER_SESSION, without: undefined });
  });
});

describe("the query plans of Task run reads", () => {
  const TASK = "0190c000-0000-7000-8000-0000000000b1";
  const TASKS = [TASK, "0190c000-0000-7000-8000-0000000000b2"];
  const RUN = "0190c000-0000-7000-8000-0000000000c1";

  it("uses covering and targeted indexes without table scans or sorts across live workflows, failures, endings, newest runs, and last sessions", async () => {
    const livePlan = await explainStatement("ROW_NUMBER", (runs) =>
      runs.listLiveWorkflowsOfTasks(TASKS, 8),
    );
    expect(livePlan).toContain("SEARCH runs USING INDEX runs_unfinished (status=?)");
    expect(livePlan.some((step) => step.startsWith("SCAN runs"))).toBe(false);

    const failurePlan = await explainStatement("run_steps", (runs) =>
      runs.listFailureMessages([RUN]),
    );
    expect(failurePlan).toContain("SEARCH runs USING INDEX sqlite_autoindex_runs_1 (id=?)");
    expect(failurePlan).toContain(
      "SEARCH s USING INDEX sqlite_autoindex_run_steps_1 (run_id=? AND step_id=?)",
    );
    expect(failurePlan.some((step) => step.startsWith("SCAN"))).toBe(false);
    expect(failurePlan.some((step) => step.includes("TEMP B-TREE"))).toBe(false);

    const endingsPlan = await explainStatement("MAX(finished_at)", (runs) =>
      runs.listLastEndings([TASK]),
    );
    expect(endingsPlan.some((step) => step.includes("COVERING INDEX runs_task_finished"))).toBe(
      true,
    );
    expect(endingsPlan.some((step) => step.includes("runs_task_id"))).toBe(false);
    expect(endingsPlan.some((step) => step.startsWith("SCAN runs"))).toBe(false);

    const newestPlan = await explainStatement("ORDER BY created_at DESC", (runs) =>
      runs.listNewestOfTask(TASK, 20),
    );
    expect(newestPlan).toEqual(["SEARCH runs USING INDEX runs_task_id (task_id=?)"]);

    const sessionsPlan = await explainStatement("s.session_id", (runs) =>
      runs.listLastSessions([RUN]),
    );
    expect(sessionsPlan).toContain(
      "SEARCH runs USING COVERING INDEX sqlite_autoindex_runs_1 (id=?)",
    );
    // Covering: the index holds `session_id`, so the table is never read, and with it no output.
    expect(sessionsPlan).toContain("SEARCH s USING COVERING INDEX run_steps_session (run_id=?)");
    expect(sessionsPlan.some((step) => step.startsWith("SCAN"))).toBe(false);
    expect(sessionsPlan.some((step) => step.includes("TEMP B-TREE"))).toBe(false);
  });
});

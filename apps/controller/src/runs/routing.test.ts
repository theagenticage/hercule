/**
 * Unit tests for routing: which edges a finished step follows, when a
 * `join: all` step is ready, when a step can never run, when an edge has been
 * followed as often as it may, and how a signal trigger keeps a run waiting. Each test builds a run as it would be
 * read inside the transaction that finished a step, and checks the decision.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { StepRecord, WorkflowDefinition } from "@hercule/contract";
import { decideRouting, type RoutedRun } from "./routing";

const RUN_ID = "0199f0b7-0000-7000-8000-00000000b001";
const at = "2026-09-25T00:00:00.000Z";

/** A completed record of `stepId` at `iteration`, with `output`. */
const buildCompleted = (stepId: string, iteration = 1, output: unknown = {}): StepRecord => ({
  stepId,
  iteration,
  status: "completed",
  startedAt: at,
  finishedAt: at,
  output: output as never,
});

/** A pending record of `stepId` at `iteration`. */
const buildPending = (stepId: string, iteration = 1): StepRecord => ({
  stepId,
  iteration,
  status: "pending",
});

/** A plan of action steps, with `join: all` on the steps named in `joins`. */
const buildPlan = (
  stepIds: ReadonlyArray<string>,
  edges: NonNullable<WorkflowDefinition["edges"]>,
  joins: ReadonlyArray<string> = [],
): WorkflowDefinition => ({
  name: "Routing",
  steps: stepIds.map((id) => ({
    id,
    kind: "action",
    action: "task.create",
    ...(joins.includes(id) ? { join: "all" as const } : {}),
  })),
  edges,
});

/** Returns the decision after `finishedStepId` finished, for a run with these records and counts. */
const routeAfter = (
  plan: WorkflowDefinition,
  steps: ReadonlyArray<StepRecord>,
  edgeTraversals: ReadonlyArray<number>,
  finishedStepId: string,
) => {
  const run: RoutedRun = { id: RUN_ID, plan, inputs: {}, steps, edgeTraversals };
  return Effect.runSync(decideRouting(run, finishedStepId));
};

describe("join: all and the settled rule", () => {
  const DIAMOND = buildPlan(
    ["root", "left", "right", "merge"],
    [
      { from: "root", to: "left" },
      { from: "root", to: "right" },
      { from: "left", to: "merge" },
      { from: "right", to: "merge" },
    ],
    ["merge"],
  );

  it("waits on active sources, upstream loops, and upstream ready joins; fires once settled; and completes when all incoming edges settle without firing", () => {
    expect(
      routeAfter(
        DIAMOND,
        [buildCompleted("root"), buildCompleted("left"), buildPending("right")],
        [1, 1, 0, 0],
        "left",
      ),
      "waits while sibling is pending",
    ).toEqual({
      traversedEdgeIndexes: [2],
      readyStepIds: [],
      ending: { _tag: "continues" },
    });

    expect(
      routeAfter(
        DIAMOND,
        [buildCompleted("root"), buildCompleted("left"), buildCompleted("right")],
        [1, 1, 1, 0],
        "right",
      ),
      "ready once both settled",
    ).toEqual({
      traversedEdgeIndexes: [3],
      readyStepIds: ["merge"],
      ending: { _tag: "continues" },
    });

    const loopPlan = buildPlan(
      ["file", "count", "side", "merge"],
      [
        { from: "file", to: "count" },
        { from: "count", to: "file", maxTraversals: 5 },
        { from: "count", to: "merge" },
        { from: "side", to: "merge" },
      ],
      ["merge"],
    );
    const loopDecision = routeAfter(
      loopPlan,
      [buildCompleted("file"), buildCompleted("side"), buildPending("count")],
      [1, 0, 0, 0],
      "side",
    );
    expect(loopDecision.readyStepIds, "waits on upstream loop").toEqual([]);
    expect(loopDecision.ending).toEqual({ _tag: "continues" });

    const chainedJoinPlan = buildPlan(
      ["root", "x", "z", "second", "first"],
      [
        { from: "root", to: "x" },
        { from: "root", to: "z" },
        { from: "x", to: "first" },
        { from: "first", to: "second" },
        { from: "z", to: "second" },
      ],
      ["first", "second"],
    );
    expect(
      routeAfter(
        chainedJoinPlan,
        [buildCompleted("root"), buildCompleted("z"), buildCompleted("x")],
        [1, 1, 0, 0, 1],
        "x",
      ).readyStepIds,
      "second join waits for first join",
    ).toEqual(["first"]);

    const deadPlan = buildPlan(
      ["root", "left", "right", "merge", "after"],
      [
        { from: "root", to: "left" },
        { from: "root", to: "right" },
        { from: "left", to: "merge", condition: "false" },
        { from: "right", to: "merge", condition: "false" },
        { from: "merge", to: "after" },
      ],
      ["merge"],
    );
    expect(
      routeAfter(
        deadPlan,
        [buildCompleted("root"), buildCompleted("left"), buildCompleted("right")],
        [1, 1, 0, 0, 0],
        "right",
      ),
      "dead join completes run",
    ).toEqual({
      traversedEdgeIndexes: [],
      readyStepIds: [],
      ending: { _tag: "completed" },
    });
  });
});

describe("maxTraversals", () => {
  const LOOP = buildPlan(
    ["file", "count", "log"],
    [
      { from: "file", to: "count" },
      { from: "count", to: "log" },
      { from: "count", to: "file", condition: "inputs.more", maxTraversals: 2 },
    ],
  );
  const RECORDS = [buildCompleted("file", 3), buildCompleted("count", 3)];

  const decideWithMore = (more: boolean, traversals: ReadonlyArray<number>) =>
    Effect.runSync(
      decideRouting(
        { id: RUN_ID, plan: LOOP, inputs: { more }, steps: RECORDS, edgeTraversals: traversals },
        "count",
      ),
    );

  it("follows while firings remain, continues if false after limit, and fails with iteration-limit and singular/plural message when exceeded", () => {
    expect(decideWithMore(true, [2, 1, 1]), "within limit").toEqual({
      traversedEdgeIndexes: [1, 2],
      readyStepIds: ["log", "file"],
      ending: { _tag: "continues" },
    });

    const exceeded = decideWithMore(true, [3, 2, 2]);
    expect(exceeded.traversedEdgeIndexes).toEqual([1]);
    expect(exceeded.readyStepIds).toEqual(["log"]);
    expect(exceeded.ending).toMatchObject({
      _tag: "failed",
      failureReason: "iteration-limit",
      failedEdge: {
        index: 2,
        message:
          "The run was to follow the edge from count to file again, but it has already followed it 2 times, the most this edge allows.",
      },
    });

    expect(decideWithMore(false, [3, 2, 2]).ending, "false after limit").toEqual({
      _tag: "continues",
    });

    const once = buildPlan(
      ["file", "count"],
      [
        { from: "file", to: "count" },
        { from: "count", to: "file", maxTraversals: 1 },
      ],
    );
    const onceDecision = Effect.runSync(
      decideRouting(
        { id: RUN_ID, plan: once, inputs: {}, steps: RECORDS, edgeTraversals: [2, 1] },
        "count",
      ),
    );
    expect(onceDecision.ending).toMatchObject({
      failedEdge: {
        message:
          "The run was to follow the edge from count to file again, but it has already followed it 1 time, the most this edge allows.",
      },
    });
  });
});

describe("an edge condition that cannot be decided", () => {
  it("fails with expression-error at the edge, keeping what earlier edges did", () => {
    const plan = buildPlan(
      ["start", "first", "second"],
      [
        { from: "start", to: "first" },
        { from: "start", to: "second", condition: "steps.never.output.id == 1" },
      ],
    );
    const decision = routeAfter(plan, [buildCompleted("start")], [0, 0], "start");
    expect(decision.traversedEdgeIndexes).toEqual([0]);
    expect(decision.readyStepIds).toEqual(["first"]);
    expect(decision.ending).toMatchObject({
      _tag: "failed",
      failureReason: "expression-error",
      failedEdge: { index: 1 },
    });
  });
});

describe("a terminal step", () => {
  /** `root` leads to `finish`, a terminal step, which leads to `after`; `side` runs beside it. */
  const PLAN = buildPlan(
    ["root", "finish", "after", "side"],
    [
      { from: "root", to: "finish" },
      { from: "finish", to: "after" },
    ],
  );
  const TERMINAL: WorkflowDefinition = {
    ...PLAN,
    steps: PLAN.steps.map((step) => (step.id === "finish" ? { ...step, terminal: true } : step)),
  };

  it("completes with its output ignoring edges and active records when completed, and routes normally when skipped", () => {
    expect(
      routeAfter(
        TERMINAL,
        [buildCompleted("root"), buildPending("side"), buildCompleted("finish", 1, { id: "t_1" })],
        [1, 0],
        "finish",
      ),
      "completed terminal step",
    ).toEqual({
      traversedEdgeIndexes: [],
      readyStepIds: [],
      ending: { _tag: "completed", output: { id: "t_1" } },
    });

    expect(
      routeAfter(
        TERMINAL,
        [
          buildCompleted("root"),
          { stepId: "finish", iteration: 1, status: "skipped", finishedAt: at },
        ],
        [1, 0],
        "finish",
      ),
      "skipped terminal step",
    ).toEqual({
      traversedEdgeIndexes: [1],
      readyStepIds: ["after"],
      ending: { _tag: "continues" },
    });
  });
});

describe("a run with a signal trigger", () => {
  const PLAN: WorkflowDefinition = {
    ...buildPlan(
      ["open", "check", "merge"],
      [
        { from: "open", to: "check" },
        { from: "check", to: "merge", condition: "steps.check.output.ok" },
        { from: "labeled", to: "merge" },
      ],
      ["merge"],
    ),
    triggers: [
      {
        id: "labeled",
        kind: "signal",
        on: { kind: "github.pr.labeled", connectionId: "any" },
        correlation: { event: "event.payload.added[0]", run: "inputs.label" },
      },
    ],
  };

  it("keeps the run alive for signals, gates join: all on both signal and upstream steps, and runs the join only once", () => {
    expect(
      routeAfter(
        { ...PLAN, steps: PLAN.steps.slice(0, 1), edges: [] },
        [buildCompleted("open")],
        [],
        "open",
      ),
      "run stays alive when no step is live",
    ).toEqual({
      traversedEdgeIndexes: [],
      readyStepIds: [],
      ending: { _tag: "continues" },
    });

    expect(
      routeAfter(
        PLAN,
        [buildCompleted("open"), buildCompleted("check", 1, { ok: true })],
        [1, 0, 0],
        "check",
      ),
      "join waits for signal",
    ).toEqual({
      traversedEdgeIndexes: [1],
      readyStepIds: [],
      ending: { _tag: "continues" },
    });

    expect(
      routeAfter(
        PLAN,
        [
          buildCompleted("open"),
          buildCompleted("check", 1, { ok: true }),
          buildCompleted("labeled", 1, { id: 7 }),
        ],
        [1, 1, 0],
        "labeled",
      ),
      "join runs when signal and other edge fired",
    ).toEqual({
      traversedEdgeIndexes: [2],
      readyStepIds: ["merge"],
      ending: { _tag: "continues" },
    });

    expect(
      routeAfter(
        PLAN,
        [
          buildCompleted("open"),
          buildCompleted("check", 1, { ok: false }),
          buildCompleted("labeled", 1, { id: 7 }),
        ],
        [1, 0, 0],
        "labeled",
      ),
      "join runs when signal fired and other edge settled false",
    ).toEqual({
      traversedEdgeIndexes: [2],
      readyStepIds: ["merge"],
      ending: { _tag: "continues" },
    });

    expect(
      routeAfter(
        PLAN,
        [buildCompleted("open"), buildPending("check"), buildCompleted("labeled", 1, { id: 7 })],
        [1, 0, 0],
        "labeled",
      ),
      "join waits while upstream step is pending",
    ).toEqual({
      traversedEdgeIndexes: [2],
      readyStepIds: [],
      ending: { _tag: "continues" },
    });

    expect(
      routeAfter(
        PLAN,
        [
          buildCompleted("open"),
          buildCompleted("check", 1, { ok: true }),
          buildCompleted("labeled", 1, { id: 7 }),
          buildCompleted("merge"),
          buildCompleted("labeled", 2, { id: 8 }),
        ],
        [1, 1, 1],
        "labeled",
      ),
      "join does not fire a second time on repeat signal",
    ).toEqual({
      traversedEdgeIndexes: [2],
      readyStepIds: [],
      ending: { _tag: "continues" },
    });
  });
});

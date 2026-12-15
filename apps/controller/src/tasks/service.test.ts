import { describe, expect, it } from "vitest";
import { Clock, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import {
  MAX_TASK_LABELS,
  MAX_TASK_TITLE_LENGTH,
  type Task,
  type TaskCreateInput,
  type TaskStage,
  type TaskStatus,
} from "@hercule/contract";
import { CurrentActor, type Actor } from "../actor";
import { mintUuid, uuidToString, withTransaction, type Change } from "../db";
import { buildAnnouncementRecorder, TestDatabase } from "../db/testing";
import { AuditLogLayer, PlatformEventsLayer } from "../events";
import { NotifierLayer } from "../notifications";
import { insertOpenDecision, readStoredNotification } from "../notifications/testing";
import { readEventsOfKind } from "../events/testing";
import { TaskService, TaskServiceLayer, type QueryInput, type TaskPage } from "./index";
import { TaskServicePortsLayer } from "../daemon/tasks";

type Deps = TaskService | SqlClient.SqlClient;

const layer = TaskServiceLayer.pipe(
  Layer.provideMerge(NotifierLayer),
  Layer.provideMerge(TaskServicePortsLayer),
  Layer.provideMerge(Layer.mergeAll(AuditLogLayer, PlatformEventsLayer)),
  Layer.provideMerge(TestDatabase),
);

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

/**
 * Runs an effect as the user, on a `TestClock`. A test that needs a later
 * `updatedAt` moves the clock forward, rather than hoping the next write lands
 * in a later millisecond.
 */
const run = <A, E>(effect: Effect.Effect<A, E, Deps>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(CurrentActor, USER),
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
    ),
  );

/** Returns the issues of a `Validation` error. Fails the test when the error is not one. */
const readValidationIssues = (
  error: unknown,
): ReadonlyArray<{ readonly path: ReadonlyArray<string>; readonly message: string }> => {
  expect(error).toMatchObject({ error: { code: "validation" } });
  return (
    error as {
      error: {
        details: {
          issues: ReadonlyArray<{ path: ReadonlyArray<string>; message: string }>;
        };
      };
    }
  ).error.details.issues;
};

/**
 * Casts input that a caller can send over the wire but the types here rule
 * out. Rejecting such input is the service's job, so the test must be able to
 * pass it in.
 */
const castMalformedInput = <T>(input: unknown): T => input as T;

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const ISSUE_REF = "github:issue:owner/repo#42";
const THREAD_REF = "gmail:thread:19b2c";

const UNKNOWN_ID = "0199e0e7-9999-7000-8000-000000000000";

const SIGNAL_ID = "0199e0e7-0005-7000-8000-000000000000";
const HANDOFF_RUN_ID = "0199e0e7-0006-7000-8000-000000000000";
const HANDOFF_TASK_ID = "0199e0e7-0007-7000-8000-000000000000";

/** A minute, so two writes never land on the same instant by accident. */
const A_MINUTE = 60_000;

const sortTitles = (tasks: ReadonlyArray<Task>) => tasks.map((task) => task.title).sort();

describe("task.create", () => {
  it("fills defaults, aligns timestamps, validates title, and caps total labels across writes", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const task = yield* tasks.create({
          title: "Fix the flaky migration test",
          description: "",
        });
        const titleErrors = [
          yield* Effect.flip(tasks.create({ title: "", description: "d" })),
          yield* Effect.flip(
            tasks.create({ title: "x".repeat(MAX_TASK_TITLE_LENGTH + 1), description: "d" }),
          ),
          yield* Effect.flip(tasks.create(castMalformedInput({ description: "d" }))),
        ];
        const buildLabel = (index: number) => `label-${String(index)}`;
        const labelled = yield* tasks.create({
          title: "Labelled",
          description: "",
          labels: Array.from({ length: MAX_TASK_LABELS }, (_, index) => buildLabel(index)),
        });
        const overflow = yield* Effect.flip(
          tasks.update({ taskId: labelled.id, addLabels: [buildLabel(MAX_TASK_LABELS)] }),
        );
        return { task, titleErrors, filled: labelled.labels.length, overflow };
      }),
    );
    expect(result.task).toMatchObject({
      title: "Fix the flaky migration test",
      description: "",
      status: "open",
      stage: "planned",
      priority: "normal",
      labels: [],
      provenance: [],
    });
    expect(result.task.id).toMatch(UUID_V7);
    expect(result.task.createdAt).toBe(result.task.updatedAt);
    expect(result.task.statusChangedAt).toBe(result.task.createdAt);
    expect(result.task.stageChangedAt).toBe(result.task.createdAt);
    expect(result.task.deletedAt).toBeUndefined();
    for (const error of result.titleErrors) {
      expect(error).toMatchObject({ error: { code: "validation" } });
    }
    expect(result.filled).toBe(MAX_TASK_LABELS);
    expect(result.overflow).toMatchObject({ error: { code: "validation" } });
  });
});

describe("task.update", () => {
  it("updates timestamps, labels, and provenance, and rejects unknown id or empty patch", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const created = yield* tasks.create({
          title: "Ship the drawer",
          description: "old",
          priority: "high",
          provenance: [{ ref: ISSUE_REF }],
        });
        yield* TestClock.adjust(A_MINUTE);
        const descUpdated = yield* tasks.update({ taskId: created.id, description: "new" });
        yield* TestClock.adjust(A_MINUTE);
        const statusUpdated = yield* tasks.update({ taskId: created.id, status: "in-progress" });
        const added = yield* tasks.update({ taskId: created.id, addLabels: ["proposed", "code"] });
        const twice = yield* tasks.update({ taskId: created.id, addLabels: ["code"] });
        const removed = yield* tasks.update({ taskId: created.id, removeLabels: ["proposed"] });
        const withProv = yield* tasks.update({ taskId: created.id, provenance: [{ eventId: 7 }] });
        const notFound = yield* Effect.flip(tasks.update({ taskId: UNKNOWN_ID, title: "x" }));
        const emptyPatch = yield* Effect.flip(tasks.update({ taskId: created.id }));
        return {
          created,
          descUpdated,
          statusUpdated,
          added,
          twice,
          removed,
          withProv,
          notFound,
          emptyPatch,
        };
      }),
    );
    expect(result.descUpdated.description).toBe("new");
    expect(result.descUpdated.statusChangedAt).toBe(result.created.statusChangedAt);
    expect(result.descUpdated.updatedAt > result.created.updatedAt).toBe(true);
    expect(result.descUpdated.status).toBe("open");
    expect(result.statusUpdated.status).toBe("in-progress");
    expect(result.statusUpdated.updatedAt > result.descUpdated.updatedAt).toBe(true);
    expect(result.statusUpdated.statusChangedAt > result.descUpdated.statusChangedAt).toBe(true);
    expect([...result.added.labels].sort()).toEqual(["code", "proposed"]);
    expect([...result.twice.labels].sort()).toEqual(["code", "proposed"]);
    expect(result.removed.labels).toEqual(["code"]);
    expect(result.removed).toMatchObject({
      title: "Ship the drawer",
      description: "new",
      priority: "high",
    });
    expect(result.withProv.provenance).toHaveLength(2);
    expect(result.withProv.provenance[0]).toMatchObject({ ref: ISSUE_REF, actor: "user" });
    expect(result.withProv.provenance[1]).toMatchObject({ eventId: 7, actor: "user" });
    expect(result.notFound).toMatchObject({ error: { code: "not_found" } });
    expect(result.emptyPatch).toMatchObject({
      error: {
        code: "validation",
        details: {
          issues: [
            {
              path: [],
              message: expect.stringContaining("at least one field to change") as unknown,
            },
          ],
        },
      },
    });
  });
});

/** The coarse status each stage reads, written out here rather than derived. */
const STATUS_OF_STAGE: ReadonlyArray<readonly [TaskStage, TaskStatus]> = [
  ["exploring", "open"],
  ["planned", "open"],
  ["building", "in-progress"],
  ["in-review", "in-progress"],
  ["landed", "in-progress"],
  ["done", "done"],
  ["dropped", "cancelled"],
];

/**
 * Every way to move a Task: a Task at `from` gets `patch`, and ends at `stage`.
 * `changes` lists the keys of the `task.updated` event, or is empty when the
 * write must leave the Task alone and record nothing.
 */
const MOVES: ReadonlyArray<{
  readonly from: TaskStage;
  readonly patch: { readonly stage: TaskStage } | { readonly status: TaskStatus };
  readonly stage: TaskStage;
  readonly changes: ReadonlyArray<string>;
}> = [
  { from: "planned", patch: { stage: "exploring" }, stage: "exploring", changes: ["stage"] },
  { from: "building", patch: { stage: "in-review" }, stage: "in-review", changes: ["stage"] },
  { from: "landed", patch: { stage: "done" }, stage: "done", changes: ["stage", "status"] },
  {
    from: "planned",
    patch: { status: "in-progress" },
    stage: "building",
    changes: ["stage", "status"],
  },
  { from: "in-review", patch: { status: "in-progress" }, stage: "in-review", changes: [] },
  { from: "exploring", patch: { status: "open" }, stage: "exploring", changes: [] },
  { from: "landed", patch: { status: "open" }, stage: "planned", changes: ["stage", "status"] },
  { from: "building", patch: { status: "done" }, stage: "done", changes: ["stage", "status"] },
  {
    from: "in-review",
    patch: { status: "cancelled" },
    stage: "dropped",
    changes: ["stage", "status"],
  },
];

describe("the stage of a task", () => {
  it("maps every stage to its coarse status and applies every stage/status transition", async () => {
    for (const [stage, status] of STATUS_OF_STAGE) {
      const task = await run(
        Effect.flatMap(TaskService, (tasks) =>
          tasks.create({ title: "Staged", description: "", stage }),
        ),
      );
      expect(task, stage).toMatchObject({ stage, status });
    }

    for (const { from, patch, stage, changes } of MOVES) {
      const label = `${from} + ${JSON.stringify(patch)} -> ${stage}`;
      const { before, after, events } = await run(
        Effect.gen(function* () {
          const tasks = yield* TaskService;
          const created = yield* tasks.create({ title: "Moving", description: "", stage: from });
          yield* TestClock.adjust(A_MINUTE);
          const after = yield* tasks.update({ taskId: created.id, ...patch });
          return { before: created, after, events: yield* readEventsOfKind("task.updated") };
        }),
      );
      const reported = events.flatMap((event) =>
        Object.keys((event.payload as { changes: object }).changes),
      );
      expect(reported.sort(), label).toEqual(changes);
      expect(after.stage, label).toBe(stage);
      expect(after.status, label).toBe(STATUS_OF_STAGE.find(([name]) => name === stage)?.[1]);
      if (changes.length === 0) expect(after, label).toEqual(before);
    }
  });

  it("updates stage/status timestamps independently, refuses stage+status together, and filters by stage", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const created = yield* tasks.create({ title: "Timed", description: "", stage: "building" });
        yield* TestClock.adjust(A_MINUTE);
        const withinStatus = yield* tasks.update({ taskId: created.id, stage: "in-review" });
        yield* TestClock.adjust(A_MINUTE);
        const acrossStatus = yield* tasks.update({ taskId: created.id, stage: "done" });

        const both = yield* tasks.create({ title: "Both", description: "" });
        const eventsBefore = (yield* readEventsOfKind("task.updated")).length;
        const bothErr = yield* Effect.flip(
          tasks.update({ taskId: both.id, stage: "in-review", status: "done" }),
        );
        const bothAfter = yield* tasks.read(both.id);
        const bothEvents = (yield* readEventsOfKind("task.updated")).slice(eventsBefore);

        yield* Effect.forEach(["exploring", "planned", "building", "dropped"] as const, (stage) =>
          tasks.create({ title: stage, description: "", stage }),
        );
        const filtered = sortTitles(
          (yield* tasks.query({ stage: ["exploring", "building"] })).items,
        );
        return {
          created,
          withinStatus,
          acrossStatus,
          bothErr,
          bothAfter,
          bothEvents,
          filtered,
        };
      }),
    );
    expect(result.withinStatus.stageChangedAt > result.created.stageChangedAt).toBe(true);
    expect(result.withinStatus.statusChangedAt).toBe(result.created.statusChangedAt);
    expect(result.acrossStatus.stageChangedAt > result.withinStatus.stageChangedAt).toBe(true);
    expect(result.acrossStatus.statusChangedAt > result.withinStatus.statusChangedAt).toBe(true);
    expect(readValidationIssues(result.bothErr)).toEqual([
      { path: ["status"], message: expect.stringContaining("Send stage alone") as unknown },
    ]);
    expect(result.bothAfter).toMatchObject({ stage: "planned", status: "open" });
    expect(result.bothEvents).toEqual([]);
    expect(result.filtered).toEqual(["building", "exploring"]);
  });
});

describe("task.delete", () => {
  it("hides the task, sets deletedAt on event, withdraws its open decisions, and returns not_found on repeat", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const created = yield* tasks.create({
          title: "Retire the placeholder screen",
          description: "d",
        });
        const kept = yield* tasks.create({ title: "Keep me", description: "d" });
        const about = yield* insertOpenDecision({ kind: "task", id: created.id });
        const other = yield* insertOpenDecision({ kind: "task", id: kept.id });
        const deleted = yield* tasks.delete(created.id);
        return {
          deleted,
          readError: yield* Effect.flip(tasks.read(created.id)),
          secondDelete: yield* Effect.flip(tasks.delete(created.id)),
          listed: (yield* tasks.query({})).items,
          found: (yield* tasks.query({ text: "placeholder" })).items,
          entries: yield* readEventsOfKind("task.deleted"),
          about: yield* readStoredNotification(about),
          other: yield* readStoredNotification(other),
        };
      }),
    );
    expect(result.deleted).toEqual({});
    expect(result.readError).toMatchObject({ error: { code: "not_found" } });
    expect(result.secondDelete).toMatchObject({ error: { code: "not_found" } });
    expect(result.listed.map((t) => t.title)).toEqual(["Keep me"]);
    expect(result.found).toEqual([]);
    expect(result.entries).toHaveLength(1);
    const snapshot = (result.entries[0]?.payload as { snapshot: Task }).snapshot;
    expect(snapshot.deletedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(result.about.status).toBe("resolved");
    expect(result.about.resolution).toMatchObject({
      kind: "withdrawn",
      actor: "system",
      origin: "core",
      reason: "task deleted",
    });
    expect(result.other.status).toBe("open");
  });
});

/**
 * The three tasks every filter test filters. Each differs from the others in
 * one field, so a filter that matched on the wrong field would return the
 * wrong titles.
 */
const withThreeTasks = Effect.gen(function* () {
  const tasks = yield* TaskService;
  yield* tasks.create({
    title: "open and labelled",
    description: "d",
    labels: ["code"],
    provenance: [{ ref: ISSUE_REF }],
  });
  const running = yield* tasks.create({
    title: "in progress and labelled",
    description: "d",
    labels: ["code", "ops"],
  });
  yield* tasks.update({ taskId: running.id, status: "in-progress" });
  const done = yield* tasks.create({
    title: "done and unlabelled",
    description: "d",
    provenance: [{ ref: THREAD_REF }],
  });
  yield* tasks.update({ taskId: done.id, status: "done" });
  return tasks;
});

describe("task.query", () => {
  it("filters by refs, labels, status, combined fields, projectId, and handedOff", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* withThreeTasks;
        const running = (yield* tasks.query({ status: ["in-progress"] })).items[0]!;
        yield* tasks.recordHandoff({
          taskId: running.id,
          entry: { signalId: SIGNAL_ID, runId: HANDOFF_RUN_ID },
        });
        return {
          all: (yield* tasks.query({})).items,
          byRef: (yield* tasks.query({ refs: [ISSUE_REF] })).items,
          byRefs: (yield* tasks.query({ refs: [ISSUE_REF, THREAD_REF] })).items,
          byLabel: (yield* tasks.query({ labels: ["ops"] })).items,
          byStatus: (yield* tasks.query({ status: ["open", "done"] })).items,
          both: (yield* tasks.query({ status: ["open"], labels: ["code"] })).items,
          neither: (yield* tasks.query({ status: ["done"], labels: ["code"] })).items,
          handedOff: (yield* tasks.query({ handedOff: true })).items,
          notHandedOff: (yield* tasks.query({ handedOff: false })).items,
          emptyProject: (yield* tasks.query({ projectId: UNKNOWN_ID })).items,
        };
      }),
    );
    expect(sortTitles(result.all)).toEqual([
      "done and unlabelled",
      "in progress and labelled",
      "open and labelled",
    ]);
    expect(sortTitles(result.byRef)).toEqual(["open and labelled"]);
    expect(sortTitles(result.byRefs)).toEqual(["done and unlabelled", "open and labelled"]);
    expect(sortTitles(result.byLabel)).toEqual(["in progress and labelled"]);
    expect(sortTitles(result.byStatus)).toEqual(["done and unlabelled", "open and labelled"]);
    expect(sortTitles(result.both)).toEqual(["open and labelled"]);
    expect(result.neither).toEqual([]);
    expect(sortTitles(result.handedOff)).toEqual(["in progress and labelled"]);
    expect(sortTitles(result.notHandedOff)).toEqual(["done and unlabelled", "open and labelled"]);
    expect(result.emptyProject).toEqual([]);
  });
});

/** Text in the two indexed fields, and the same words in fields that search must ignore. */
const withProse = Effect.gen(function* () {
  const tasks = yield* TaskService;
  yield* tasks.create({ title: "Café Naïve espresso machine", description: "grind size" });
  yield* tasks.create({ title: "espresso grinder", description: "The NAIVE cafe parser loops" });
  yield* tasks.create({
    title: "unrelated ticket",
    description: "no prose words here",
    labels: ["cafe"],
    provenance: [{ ref: "github:issue:cafe/naive#1" }],
  });
  return tasks;
});

describe("full-text search", () => {
  it("matches title/description with case/diacritic folding and prefixes, ignores labels/refs, handles FTS5 operators, and updates on rename", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* withProse;
        const diacritics = (yield* tasks.query({ text: "café naive" })).items;
        const prefix = (yield* tasks.query({ text: "nai pars" })).items;
        const ignoresMeta = (yield* tasks.query({ text: "naive" })).items;
        const operators = yield* tasks.query({ text: 'AND OR "(' });
        const renamed = yield* tasks.create({ title: "hydrology survey", description: "" });
        yield* tasks.update({ taskId: renamed.id, title: "limnology survey" });
        const oldTerm = (yield* tasks.query({ text: "hydrology" })).items;
        const newTerm = (yield* tasks.query({ text: "limnology" })).items;
        return { diacritics, prefix, ignoresMeta, operators, oldTerm, newTerm };
      }),
    );
    expect(sortTitles(result.diacritics)).toEqual([
      "Café Naïve espresso machine",
      "espresso grinder",
    ]);
    expect(sortTitles(result.prefix)).toEqual(["espresso grinder"]);
    expect(sortTitles(result.ignoresMeta)).toEqual([
      "Café Naïve espresso machine",
      "espresso grinder",
    ]);
    expect(Array.isArray(result.operators.items)).toBe(true);
    expect(sortTitles(result.oldTerm)).toEqual([]);
    expect(sortTitles(result.newTerm)).toEqual(["limnology survey"]);
  });
});

describe("provenance", () => {
  it("rejects an entry with none of ref, eventId and runId, on create and on update", async () => {
    const { onCreate, onUpdate } = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const created = yield* tasks.create({ title: "Provenance", description: "d" });
        return {
          onCreate: yield* Effect.flip(
            tasks.create(castMalformedInput({ title: "t", description: "d", provenance: [{}] })),
          ),
          onUpdate: yield* Effect.flip(
            tasks.update(castMalformedInput({ taskId: created.id, provenance: [{}] })),
          ),
        };
      }),
    );
    expect(onCreate).toMatchObject({ error: { code: "validation" } });
    expect(onUpdate).toMatchObject({
      error: {
        code: "validation",
        details: { issues: [{ path: ["provenance", "0"] }] },
      },
    });
  });

  it("records a handoff on a task that exists in one task.updated, and returns the entry on read", async () => {
    const { read, updated } = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const created = yield* tasks.create({ title: "t", description: "d" });
        yield* tasks.recordHandoff({
          taskId: created.id,
          entry: { signalId: SIGNAL_ID, runId: HANDOFF_RUN_ID, ref: ISSUE_REF },
        });
        return {
          read: yield* tasks.read(created.id),
          updated: yield* readEventsOfKind("task.updated"),
        };
      }),
    );
    const entry = { signalId: SIGNAL_ID, runId: HANDOFF_RUN_ID, ref: ISSUE_REF, actor: "user" };
    expect(read.status).toBe("in-progress");
    expect(read.provenance).toEqual([expect.objectContaining(entry)]);
    expect(updated.map((event) => event.payload)).toMatchObject([
      {
        changes: {
          status: { old: "open", new: "in-progress" },
          provenance: { added: [expect.objectContaining(entry)] },
        },
      },
    ]);
  });

  it("creates a task at building with its handoff entry in one write, and emits one task.created with the entry", async () => {
    const { task, read, created, updated } = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const task = yield* tasks.recordHandoff({
          taskId: HANDOFF_TASK_ID,
          newTask: { title: "t", priority: "high" },
          entry: { signalId: SIGNAL_ID, runId: HANDOFF_RUN_ID, ref: ISSUE_REF },
        });
        return {
          task,
          read: yield* tasks.read(HANDOFF_TASK_ID),
          created: yield* readEventsOfKind("task.created"),
          updated: yield* readEventsOfKind("task.updated"),
        };
      }),
    );
    const entry = { signalId: SIGNAL_ID, runId: HANDOFF_RUN_ID, ref: ISSUE_REF, actor: "user" };
    expect(task).toMatchObject({
      id: HANDOFF_TASK_ID,
      stage: "building",
      status: "in-progress",
      priority: "high",
    });
    expect(read.provenance).toEqual([expect.objectContaining(entry)]);
    expect(created.map((event) => event.payload)).toMatchObject([
      { task: { id: HANDOFF_TASK_ID, status: "in-progress", provenance: [entry] } },
    ]);
    expect(updated).toEqual([]);
  });

  it("refuses to record a handoff for any caller but the user, whatever grants it holds", async () => {
    const SESSION: Actor = {
      _tag: "session",
      sessionId: "0199e0e7-0002-7000-8000-000000000000",
      profileId: "0199e0e7-0003-7000-8000-000000000000",
      grants: ["task.create", "task.update", "task.read"],
      profileGrants: ["task.create", "task.update", "task.read"],
      assistantId: null,
      agentId: null,
    };
    const entry = { signalId: SIGNAL_ID, runId: HANDOFF_RUN_ID };
    const { newTask, existing, handedOff } = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const created = yield* tasks.create({ title: "t", description: "d" });
        const asSession = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.provideService(effect, CurrentActor, SESSION);
        return {
          newTask: yield* Effect.flip(
            asSession(
              tasks.recordHandoff({
                taskId: HANDOFF_TASK_ID,
                newTask: { title: "forged", priority: "normal" },
                entry,
              }),
            ),
          ),
          existing: yield* Effect.flip(
            asSession(tasks.recordHandoff({ taskId: created.id, entry })),
          ),
          handedOff: (yield* tasks.query({ handedOff: true })).items,
        };
      }),
    );
    expect(newTask).toMatchObject({ error: { code: "forbidden" } });
    expect(existing).toMatchObject({ error: { code: "forbidden" } });
    expect(handedOff).toEqual([]);
  });

  it("keeps the ordinary create and update to the ordinary contract: no chosen id or status, no signal in an entry", async () => {
    const { created, createError, updateError } = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const created = yield* tasks.create(
          castMalformedInput({
            id: HANDOFF_TASK_ID,
            title: "t",
            description: "d",
            status: "in-progress",
          }),
        );
        const createError = yield* Effect.flip(
          tasks.create(
            castMalformedInput({
              title: "t",
              description: "d",
              provenance: [{ ref: ISSUE_REF, signalId: SIGNAL_ID }],
            }),
          ),
        );
        const updateError = yield* Effect.flip(
          tasks.update(
            castMalformedInput({
              taskId: created.id,
              provenance: [{ ref: ISSUE_REF, signalId: SIGNAL_ID }],
            }),
          ),
        );
        return { created, createError, updateError };
      }),
    );
    expect(created.id).not.toBe(HANDOFF_TASK_ID);
    expect(created.status).toBe("open");
    expect(createError).toMatchObject({ error: { code: "validation" } });
    expect(updateError).toMatchObject({
      error: {
        code: "validation",
        details: { issues: [{ path: ["provenance", "0", "signalId"] }] },
      },
    });
  });

  it("sets at and actor itself", async () => {
    const task = await run(
      Effect.flatMap(TaskService, (tasks) =>
        tasks.create({ title: "t", description: "d", provenance: [{ ref: ISSUE_REF }] }),
      ),
    );
    expect(task.provenance[0]?.actor).toBe("user");
    expect(task.provenance[0]?.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  describe("of a task a run's step creates", () => {
    const RUN_ID = "0199e0e7-0002-7000-8000-000000000000";
    const OTHER_RUN_ID = "0199e0e7-0003-7000-8000-000000000000";
    const RUN: Actor = { _tag: "run", runId: RUN_ID, stepId: "file", workflowId: null };

    /** Creates a task as the run, with `provenance` as the step's params give it, and returns the task's provenance as refs and run ids. */
    const createAsRun = async (provenance: TaskCreateInput["provenance"]) => {
      const task = await run(
        Effect.provideService(
          Effect.flatMap(TaskService, (tasks) =>
            tasks.create({ title: "t", description: "d", ...(provenance && { provenance }) }),
          ),
          CurrentActor,
          RUN,
        ),
      );
      return task.provenance.map((entry) => [entry.ref, entry.runId, entry.actor]);
    };

    it("appends the run entry on create unless already named, and adds nothing on update", async () => {
      expect(await createAsRun([{ ref: ISSUE_REF }, { runId: OTHER_RUN_ID }])).toEqual([
        [ISSUE_REF, undefined, `run:${RUN_ID}`],
        [undefined, OTHER_RUN_ID, `run:${RUN_ID}`],
        [undefined, RUN_ID, `run:${RUN_ID}`],
      ]);
      expect(await createAsRun(undefined)).toEqual([[undefined, RUN_ID, `run:${RUN_ID}`]]);
      expect(await createAsRun([{ ref: ISSUE_REF, runId: RUN_ID }])).toEqual([
        [ISSUE_REF, RUN_ID, `run:${RUN_ID}`],
      ]);

      const provenance = await run(
        Effect.gen(function* () {
          const tasks = yield* TaskService;
          const created = yield* tasks.create({ title: "t", description: "d" });
          const updated = yield* Effect.provideService(
            tasks.update({ taskId: created.id, status: "done" }),
            CurrentActor,
            RUN,
          );
          return updated.provenance;
        }),
      );
      expect(provenance).toEqual([]);
    });
  });
});

describe("external refs", () => {
  it("accepts canonical refs, rejects malformed variants, and allows duplicate refs across tasks", async () => {
    const { accepted, errors, items } = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const accepted = yield* tasks.create({
          title: "first",
          description: "d",
          provenance: [{ ref: ISSUE_REF }],
        });
        yield* tasks.create({
          title: "second",
          description: "d",
          provenance: [{ ref: ISSUE_REF }],
        });
        const errors = [];
        for (const ref of ["GitHub:issue:x", "github:issue", "github:issue:a b"]) {
          errors.push(
            yield* Effect.flip(
              tasks.create(
                castMalformedInput({ title: "t", description: "d", provenance: [{ ref }] }),
              ),
            ),
          );
        }
        return { accepted, errors, items: (yield* tasks.query({ refs: [ISSUE_REF] })).items };
      }),
    );
    expect(accepted.provenance[0]?.ref).toBe(ISSUE_REF);
    for (const error of errors) expect(error).toMatchObject({ error: { code: "validation" } });
    expect(sortTitles(items)).toEqual(["first", "second"]);
  });
});

/**
 * Creates a clock that moves forward one second every time it is read. This
 * is what a wait for a transaction looks like from inside one operation, and
 * it makes two clock reads in one operation easy to tell apart from one.
 */
const createTickingClock = (): Clock.Clock => {
  let millis = Date.parse("2026-09-04T10:00:00.000Z");
  const advanceClock = () => (millis += 1000);
  const readNanos = () => BigInt(millis) * 1_000_000n;
  return {
    currentTimeMillisUnsafe: advanceClock,
    currentTimeMillis: Effect.sync(advanceClock),
    currentTimeNanosUnsafe: readNanos,
    currentTimeNanos: Effect.sync(readNanos),
    monotonicTimeNanosUnsafe: readNanos,
    monotonicTimeNanos: Effect.sync(readNanos),
    sleep: () => Effect.void,
  };
};

const runTicking = <A, E>(effect: Effect.Effect<A, E, Deps>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(CurrentActor, USER),
      Effect.provide(layer),
      Effect.provideService(Clock.Clock, createTickingClock()),
    ),
  );

describe("the event log", () => {
  it("dates an entry with the same clock read as the row it records", async () => {
    const { created, updated, createdEvents, updatedEvents } = await runTicking(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const created = yield* tasks.create({ title: "Before", description: "d" });
        const updated = yield* tasks.update({ taskId: created.id, title: "After" });
        return {
          created,
          updated,
          createdEvents: yield* readEventsOfKind("task.created"),
          updatedEvents: yield* readEventsOfKind("task.updated"),
        };
      }),
    );
    // The event that records a change is never dated before the change, so a
    // caller reading the log up to a task's `createdAt` sees the entry.
    expect(createdEvents[0]?.receivedAt).toBe(created.createdAt);
    expect(updatedEvents[0]?.receivedAt).toBe(updated.updatedAt);
  });

  it("writes created, updated (changed fields only), and deleted snapshots, and nothing on failed mutations", async () => {
    const failed = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        yield* Effect.ignore(tasks.create({ title: "", description: "d" }));
        yield* Effect.ignore(tasks.update({ taskId: UNKNOWN_ID, title: "x" }));
        yield* Effect.ignore(tasks.delete(UNKNOWN_ID));
        return {
          created: yield* readEventsOfKind("task.created"),
          updated: yield* readEventsOfKind("task.updated"),
          deleted: yield* readEventsOfKind("task.deleted"),
        };
      }),
    );
    expect(failed).toEqual({ created: [], updated: [], deleted: [] });

    const { created, createdEvents, updatedEvents, deletedEvents } = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const created = yield* tasks.create({ title: "Before", description: "d" });
        yield* TestClock.adjust(A_MINUTE);
        yield* tasks.update({
          taskId: created.id,
          title: "After",
          addLabels: ["code"],
          provenance: [{ ref: ISSUE_REF }],
        });
        yield* tasks.delete(created.id);
        return {
          created,
          createdEvents: yield* readEventsOfKind("task.created"),
          updatedEvents: yield* readEventsOfKind("task.updated"),
          deletedEvents: yield* readEventsOfKind("task.deleted"),
        };
      }),
    );
    expect(createdEvents).toHaveLength(1);
    expect(createdEvents[0]?.actor).toBe("user");
    expect(createdEvents[0]?.payload).toEqual({ task: created });
    expect(Object.keys(createdEvents[0]?.payload ?? {})).toEqual(["task"]);

    expect(updatedEvents).toHaveLength(1);
    expect(updatedEvents[0]?.actor).toBe("user");
    const updatePayload = updatedEvents[0]?.payload as {
      taskId: string;
      changes: Record<string, unknown>;
    };
    expect(Object.keys(updatePayload)).toEqual(["taskId", "changes"]);
    expect(updatePayload.taskId).toBe(created.id);
    expect(Object.keys(updatePayload.changes).sort()).toEqual(["labels", "provenance", "title"]);
    expect(updatePayload.changes["title"]).toEqual({ old: "Before", new: "After" });
    expect(updatePayload.changes["labels"]).toEqual({ added: ["code"], removed: [] });
    expect(updatePayload.changes["provenance"]).toMatchObject({ removed: [] });
    expect(
      (updatePayload.changes["provenance"] as { added: ReadonlyArray<unknown> }).added,
    ).toHaveLength(1);

    expect(deletedEvents).toHaveLength(1);
    expect(deletedEvents[0]?.actor).toBe("user");
    expect(Object.keys(deletedEvents[0]?.payload ?? {})).toEqual(["taskId", "snapshot"]);
    const deletePayload = deletedEvents[0]?.payload as { taskId: string; snapshot: Task };
    expect(deletePayload.taskId).toBe(created.id);
    expect(deletePayload.snapshot).toMatchObject({
      id: created.id,
      title: "After",
      status: "open",
    });
  });
});

/**
 * Runs `effect` as `run` does, and returns its value with every change
 * announced after a commit, in order.
 */
const runRecordingAnnouncements = async <A, E>(
  effect: Effect.Effect<A, E, Deps>,
): Promise<{ readonly value: A; readonly announced: ReadonlyArray<Change> }> => {
  const { listener, announced } = buildAnnouncementRecorder();
  const value = await run(effect.pipe(Effect.provide(listener)));
  return { value, announced };
};

describe("the changes a task write announces", () => {
  it("announces create and update, and nothing when a write fails", async () => {
    const { value: task, announced } = await runRecordingAnnouncements(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        yield* Effect.ignore(tasks.update({ taskId: UNKNOWN_ID, title: "x" }));
        const created = yield* tasks.create({ title: "Announce me", description: "" });
        return yield* tasks.update({ taskId: created.id, status: "done" });
      }),
    );
    expect(announced).toEqual([
      { _tag: "event" },
      { _tag: "record", topic: "task", id: task.id, kind: "created", linksNothing: true },
      { _tag: "event" },
      { _tag: "record", topic: "task", id: task.id, kind: "updated", linksNothing: true },
    ]);
  });
});

/** Creates seven tasks. Paged two at a time, they fill three pages and a short one. */
const withSeven = Effect.gen(function* () {
  const tasks = yield* TaskService;
  for (let index = 0; index < 7; index += 1) {
    yield* tasks.create({ title: `report ${index}`, description: "prose to search" });
    yield* TestClock.adjust(A_MINUTE);
  }
  return tasks;
});

/** Returns every title from every page, following cursors until there is no next page. */
const walkPages = (tasks: TaskService["Service"], input: QueryInput) =>
  Effect.gen(function* () {
    const seen: Array<string> = [];
    let cursor: string | undefined = undefined;
    do {
      const page: TaskPage = yield* tasks.query({
        ...input,
        ...(cursor === undefined ? {} : { cursor }),
      });
      seen.push(...page.items.map((task) => task.title));
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return seen;
  });

describe("paging", () => {
  it("returns every task exactly once, when paging by keyset and by relevance", async () => {
    const { keyset, relevance } = await run(
      Effect.gen(function* () {
        const tasks = yield* withSeven;
        return {
          keyset: yield* walkPages(tasks, { limit: 2 }),
          relevance: yield* walkPages(tasks, { limit: 2, text: "prose" }),
        };
      }),
    );
    expect(keyset).toHaveLength(7);
    expect(new Set(keyset).size).toBe(7);
    expect(relevance.sort()).toEqual(keyset.sort());
  });

  it("rejects mismatched search cursors and sort+text, while accepting empty sort with text", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        for (let index = 0; index < 4; index += 1) {
          yield* tasks.create({
            title: `report ${index}`,
            description: "prose",
            labels: [index < 2 ? "a" : "b"],
            stage: index < 2 ? "planned" : "building",
          });
        }
        const { nextCursor: proseCursor } = yield* tasks.query({ limit: 2, text: "prose" });
        const diffWords = yield* Effect.flip(
          tasks.query({ limit: 2, text: "report", cursor: proseCursor! }),
        );
        const { nextCursor: labelCursor } = yield* tasks.query({
          limit: 1,
          text: "prose",
          labels: ["a"],
        });
        const diffLabels = yield* Effect.flip(
          tasks.query({ limit: 1, text: "prose", labels: ["b"], cursor: labelCursor! }),
        );
        const { nextCursor: stageCursor } = yield* tasks.query({
          limit: 1,
          text: "prose",
          stage: ["planned"],
        });
        const diffStage = yield* Effect.flip(
          tasks.query({ limit: 1, text: "prose", stage: ["building"], cursor: stageCursor! }),
        );
        const sortWithText = yield* Effect.flip(
          tasks.query({ text: "prose", sort: [{ field: "updatedAt" }] }),
        );
        const emptySort = yield* tasks.query({ text: "prose", sort: [] });
        return { diffWords, diffLabels, diffStage, sortWithText, emptySort };
      }),
    );
    for (const err of [result.diffWords, result.diffLabels, result.diffStage]) {
      expect(err).toMatchObject({ error: { code: "validation" } });
    }
    expect(
      readValidationIssues(result.sortWithText)
        .flatMap((i) => i.path)
        .sort(),
    ).toEqual(["sort", "text"]);
    expect(result.emptySort.items).toHaveLength(4);
  });
});

describe("an update that changes nothing", () => {
  it("writes no row and no event for identical values or cancelling label add/remove", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const before = yield* tasks.create({
          title: "Steady",
          description: "d",
          labels: ["code"],
        });
        yield* TestClock.adjust(A_MINUTE);
        const sameValues = yield* tasks.update({
          taskId: before.id,
          title: "Steady",
          status: "open",
          projectId: null,
          addLabels: [],
        });
        const cancelledLabels = yield* tasks.update({
          taskId: before.id,
          addLabels: ["code"],
          removeLabels: ["code"],
        });
        return {
          before,
          sameValues,
          cancelledLabels,
          events: yield* readEventsOfKind("task.updated"),
        };
      }),
    );
    expect(result.sameValues).toEqual(result.before);
    expect(result.cancelledLabels.labels).toEqual(["code"]);
    expect(result.events).toEqual([]);
  });
});

describe("the project a task belongs to", () => {
  it("accepts a live project, filters by it, and rejects missing or deleted projects", async () => {
    const { task, unknown, deleted, items } = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tasks = yield* TaskService;
        const live = mintUuid();
        const gone = mintUuid();
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* sql`INSERT INTO projects (id, name, created_at, updated_at)
                       VALUES (${live}, 'hercule', '2026-09-04T10:00:00.000Z', '2026-09-04T10:00:00.000Z')`;
            yield* sql`INSERT INTO projects (id, name, created_at, updated_at, deleted_at)
                       VALUES (${gone}, 'retired', '2026-09-04T10:00:00.000Z',
                               '2026-09-04T10:00:00.000Z', '2026-09-04T11:00:00.000Z')`;
          }),
        );
        const projectId = uuidToString(live);
        const task = yield* tasks.create({ title: "inside", description: "d", projectId });
        yield* tasks.create({ title: "outside", description: "d" });
        return {
          task,
          unknown: yield* Effect.flip(
            tasks.create({ title: "t", description: "d", projectId: UNKNOWN_ID }),
          ),
          deleted: yield* Effect.flip(
            tasks.create({ title: "t", description: "d", projectId: uuidToString(gone) }),
          ),
          items: (yield* tasks.query({ projectId })).items,
        };
      }),
    );
    expect(task.projectId).toMatch(UUID_V7);
    expect(unknown).toMatchObject({ error: { code: "not_found" } });
    expect(deleted).toMatchObject({ error: { code: "not_found" } });
    expect(sortTitles(items)).toEqual(["inside"]);
  });
});

describe("the order of the sort keys", () => {
  it("sorts by the first key, breaks its ties with the second, and breaks the rest by id", async () => {
    const { walked, created } = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const create = (title: string, priority: "urgent" | "normal" | "low") =>
          tasks.create({ title, description: "d", priority });
        // The tasks created before one `TestClock.adjust` share `createdAt`,
        // so some rows are equal on both keys and only the id orders them.
        const created = [
          yield* create("normal 1", "normal"),
          yield* create("urgent 1", "urgent"),
          yield* create("urgent 2", "urgent"),
        ];
        yield* TestClock.adjust(A_MINUTE);
        created.push(
          yield* create("low", "low"),
          yield* create("normal 2", "normal"),
          yield* create("urgent 3", "urgent"),
          yield* create("normal 3", "normal"),
        );
        const walked = yield* walkPages(tasks, {
          limit: 1,
          sort: [
            { field: "priority", direction: "desc" },
            { field: "createdAt", direction: "asc" },
          ],
        });
        return { walked, created };
      }),
    );
    // The id breaks the ties left by both keys, in the direction of the last
    // key. Ids are random within one millisecond, so the order of each tie
    // is read from the ids rather than written down.
    const findIdByTitle = (title: string) => created.find((task) => task.title === title)?.id ?? "";
    const sortTitlesById = (...titles: ReadonlyArray<string>) =>
      // A lowercase hex id sorts as a string the way its bytes sort in SQLite.
      [...titles].sort((a, b) => (findIdByTitle(a) < findIdByTitle(b) ? -1 : 1));
    expect(walked).toEqual([
      ...sortTitlesById("urgent 1", "urgent 2"),
      "urgent 3",
      "normal 1",
      ...sortTitlesById("normal 2", "normal 3"),
      "low",
    ]);
  });

  it("defaults sort direction to asc, orders priority and status semantically, and rejects duplicate keys or mismatched cursors", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* withSeven;
        const bare = yield* walkPages(tasks, { limit: 2, sort: [{ field: "createdAt" }] });
        const ascending = yield* walkPages(tasks, {
          limit: 2,
          sort: [{ field: "createdAt", direction: "asc" }],
        });
        const dupKey = yield* Effect.flip(
          tasks.query({ sort: [{ field: "priority" }, { field: "priority", direction: "desc" }] }),
        );
        const { nextCursor } = yield* tasks.query({
          limit: 1,
          sort: [
            { field: "priority", direction: "desc" },
            { field: "createdAt", direction: "desc" },
          ],
        });
        const diffKeys = yield* Effect.flip(
          tasks.query({
            limit: 1,
            sort: [{ field: "priority", direction: "desc" }],
            cursor: nextCursor!,
          }),
        );
        return { bare, ascending, dupKey, diffKeys };
      }),
    );
    expect(result.bare).toEqual(result.ascending);
    expect(result.bare).toEqual([0, 1, 2, 3, 4, 5, 6].map((index) => `report ${index}`));
    expect(readValidationIssues(result.dupKey).map((issue) => issue.message)).toContainEqual(
      expect.stringContaining("priority appears more than once"),
    );
    expect(readValidationIssues(result.diffKeys).map((issue) => issue.path)).toEqual([["cursor"]]);

    const semantic = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        for (const [priority, status] of [
          ["normal", "done"],
          ["urgent", "cancelled"],
          ["low", "open"],
          ["high", "in-progress"],
        ] as const) {
          const task = yield* tasks.create({
            title: `${priority}:${status}`,
            description: "d",
            priority,
          });
          if (status !== "open") yield* tasks.update({ taskId: task.id, status });
        }
        return {
          priorityAsc: (yield* walkPages(tasks, {
            limit: 1,
            sort: [{ field: "priority", direction: "asc" }],
          })).map((t) => t.split(":")[0]),
          priorityDesc: (yield* walkPages(tasks, {
            limit: 1,
            sort: [{ field: "priority", direction: "desc" }],
          })).map((t) => t.split(":")[0]),
          statusAsc: (yield* walkPages(tasks, {
            limit: 1,
            sort: [{ field: "status", direction: "asc" }],
          })).map((t) => t.split(":")[1]),
        };
      }),
    );
    expect(semantic.priorityAsc).toEqual(["low", "normal", "high", "urgent"]);
    expect(semantic.priorityDesc).toEqual(["urgent", "high", "normal", "low"]);
    expect(semantic.statusAsc).toEqual(["open", "in-progress", "done", "cancelled"]);
  });
});

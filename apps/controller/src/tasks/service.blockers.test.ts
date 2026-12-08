/**
 * Tests blockers on real rows: adding and removing one through the Task
 * service (`addBlocker`, `removeBlocker`), the loops it refuses and the words
 * of the refusal, what deleting and merging a Task do to its edges, the
 * pre-check of a merge (`checkMerge`), and what the board and the details
 * pane read of the edges.
 */
import { describe, expect, it } from "vitest";
import { Effect, Exit, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { MAX_CARD_BLOCKERS, type Grant, type Task, type TaskStage } from "@hercule/contract";
import { CurrentActor, type Actor } from "../actor";
import { TaskBoardFactsLayer, TaskDetailFactsLayer, TaskServicePortsLayer } from "../daemon/tasks";
import { TaskRunsLayer } from "../daemon/runs";
import { mintUuid, uuidFromString, uuidToString, withTransaction, type Change } from "../db";
import { buildAnnouncementRecorder } from "../db/testing";
import { PlatformEventsLayer } from "../events";
import { readEventsOfKind } from "../events/testing";
import { NotifierLayer } from "../notifications";
import { buildPluginStack } from "../plugins/testing";
import { TaskBoard, TaskBoardLayer } from "./board";
import { TaskDetails, TaskDetailsLayer } from "./detail";
import { TaskService, TaskServiceLayer } from "./index";
import { A_MINUTE, USER } from "./testing";

const reads = Layer.mergeAll(TaskBoardLayer, TaskDetailsLayer).pipe(
  Layer.provide(Layer.mergeAll(TaskBoardFactsLayer, TaskRunsLayer, TaskDetailFactsLayer)),
  Layer.provideMerge(buildPluginStack()),
);

const layer = TaskServiceLayer.pipe(
  Layer.provideMerge(NotifierLayer),
  Layer.provideMerge(TaskServicePortsLayer),
  Layer.provideMerge(PlatformEventsLayer),
  Layer.provideMerge(reads),
);

type Deps = TaskService | TaskBoard | TaskDetails | SqlClient.SqlClient;

const buildSessionActor = (grants: ReadonlyArray<Grant>): Actor =>
  ({
    _tag: "session",
    sessionId: "0199e0e7-0002-7000-8000-000000000000",
    profileId: "0199e0e7-0003-7000-8000-000000000000",
    grants,
    profileGrants: grants,
    assistantId: null,
    agentId: null,
  }) as unknown as Actor;

const run = <A, E>(effect: Effect.Effect<A, E, Deps>, actor: Actor = USER) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
    ),
  );

/** Runs `effect` as the user and returns its value with every change announced after a commit. */
const runRecording = async <A, E>(effect: Effect.Effect<A, E, Deps>) => {
  const { listener, announced } = buildAnnouncementRecorder();
  const value = await run(effect.pipe(Effect.provide(listener)));
  return { value, announced };
};

const createTask = (
  title: string,
  fields: { readonly stage?: TaskStage; readonly projectId?: string } = {},
) =>
  Effect.gen(function* () {
    const tasks = yield* TaskService;
    const task = yield* tasks.create({ title, description: "", ...fields });
    yield* TestClock.adjust(A_MINUTE);
    return task;
  });

/** Creates one Task for each title, each at `building`, so none is finished, and returns them in order. */
const createTasks = <const Titles extends ReadonlyArray<string>>(...titles: Titles) =>
  Effect.map(
    Effect.forEach(titles, (title) => createTask(title, { stage: "building" })),
    (created) => created as unknown as { [Index in keyof Titles]: Task },
  );

/** Makes the first Task wait on the second, a minute after the last write. */
const block = (task: { readonly id: string }, blocker: { readonly id: string }) =>
  Effect.gen(function* () {
    const tasks = yield* TaskService;
    const result = yield* tasks.addBlocker(task.id, blocker.id);
    yield* TestClock.adjust(A_MINUTE);
    return result;
  });

/** Reads the stored edges as `[waiting, blocker]` pairs of titles, sorted. */
const readEdges = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly waiting: string; readonly blocker: string }>`
    SELECT w.title AS waiting, b.title AS blocker
    FROM task_blockers e JOIN tasks w ON w.id = e.task_id JOIN tasks b ON b.id = e.blocked_by_task_id
    ORDER BY w.title, b.title`;
  return rows.map((row) => [row.waiting, row.blocker]);
});

/** Returns the `changes.blockedBy` of every `task.updated` event of the Task, oldest first. */
const readBlockedByChanges = (taskId: string) =>
  Effect.map(readEventsOfKind("task.updated"), (events) =>
    events.flatMap((event) => {
      const payload = event.payload as {
        taskId: string;
        changes: { blockedBy?: { added: string[]; removed: string[] } };
      };
      return payload.taskId === taskId && payload.changes.blockedBy !== undefined
        ? [payload.changes.blockedBy]
        : [];
    }),
  );

/** Returns the Tasks of the derived `task` announcements, sorted. */
const derivedIds = (announced: ReadonlyArray<Change>) =>
  announced
    .flatMap((change) =>
      change._tag === "record" &&
      change.topic === "task" &&
      change.kind === "updated" &&
      change.derived === true
        ? [change.id]
        : [],
    )
    .toSorted();

describe("adding and removing a blocker", () => {
  it("adds, announces both ends, is idempotent, removes, and stamps session callers", async () => {
    const { listener, announced } = buildAnnouncementRecorder();
    const value = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tasks = yield* TaskService;
        const waiting = yield* createTask("Ship refund emails");
        const blocker = yield* createTask("Add a refund button");
        const added = yield* block(waiting, blocker);
        const stamps = yield* sql<{ readonly created_by: string }>`
          SELECT created_by FROM task_blockers`;
        const eventsBefore = (yield* readEventsOfKind("task.updated")).length;
        const again = yield* tasks.addBlocker(waiting.id, blocker.id);
        const dupEvents = (yield* readEventsOfKind("task.updated")).length - eventsBefore;
        const derivedAfterDup = derivedIds(announced);

        const removed = yield* tasks.removeBlocker(waiting.id, blocker.id);
        const removedAgain = yield* tasks.removeBlocker(waiting.id, blocker.id);

        const a = yield* createTask("A");
        const b = yield* createTask("B");
        const bySession = yield* tasks
          .addBlocker(a.id, b.id)
          .pipe(Effect.provideService(CurrentActor, buildSessionActor(["task.update"])));
        const sessionStamps = yield* sql<{ readonly created_by: string }>`
          SELECT created_by FROM task_blockers`;

        return {
          waiting,
          blocker,
          added,
          stamps,
          again,
          dupEvents,
          derivedAfterDup,
          removed,
          removedAgain,
          waitingChanges: yield* readBlockedByChanges(waiting.id),
          blockerChanges: yield* readBlockedByChanges(blocker.id),
          bySession,
          sessionStamps,
        };
      }).pipe(Effect.provide(listener)),
    );
    expect(value.added.changed).toBe(true);
    expect(value.added.task.id).toBe(value.waiting.id);
    expect(value.stamps).toEqual([{ created_by: "user" }]);
    expect(value.again.changed).toBe(false);
    expect(value.dupEvents).toBe(0);
    expect(value.derivedAfterDup).toEqual([value.waiting.id, value.blocker.id].toSorted());
    expect(value.removed.changed).toBe(true);
    expect(value.removedAgain.changed).toBe(false);
    expect(value.waitingChanges).toEqual([
      { added: [value.blocker.id], removed: [] },
      { added: [], removed: [value.blocker.id] },
    ]);
    expect(value.blockerChanges).toEqual([]);
    expect(value.bySession.changed).toBe(true);
    expect(value.sessionStamps).toEqual([
      { created_by: "session:0199e0e7-0002-7000-8000-000000000000" },
    ]);
  });

  it("refuses self-blocking, merged-id self-blocking, and unknown or deleted Tasks", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const survivor = yield* createTask("Survivor");
        const merged = yield* createTask("Merged away");
        yield* tasks.merge(merged.id, { intoTaskId: survivor.id });
        const gone = yield* createTask("Gone");
        yield* tasks.delete(gone.id);
        const unknown = uuidToString(mintUuid());
        return {
          same: yield* Effect.flip(tasks.addBlocker(survivor.id, survivor.id)),
          viaRedirect: yield* Effect.flip(tasks.addBlocker(survivor.id, merged.id)),
          waitingUnknown: yield* Effect.flip(tasks.addBlocker(unknown, survivor.id)),
          blockerUnknown: yield* Effect.flip(tasks.addBlocker(survivor.id, unknown)),
          blockerDeleted: yield* Effect.flip(tasks.addBlocker(survivor.id, gone.id)),
          removeDeleted: yield* Effect.flip(tasks.removeBlocker(survivor.id, gone.id)),
          edges: yield* readEdges,
        };
      }),
    );
    expect(result.same).toMatchObject({ error: { code: "validation" } });
    expect(result.viaRedirect).toMatchObject({ error: { code: "validation" } });
    for (const error of [
      result.waitingUnknown,
      result.blockerUnknown,
      result.blockerDeleted,
      result.removeDeleted,
    ]) {
      expect(error).toMatchObject({ error: { code: "not_found" } });
    }
    expect(result.edges).toEqual([]);
  });
});

describe("loops of blockers", () => {
  it("refuses direct, transitive, hub, and finished-blocker loops, while allowing diamonds", async () => {
    const directAndFinished = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const first = yield* createTask("Add a refund button");
        const second = yield* createTask("Ship refund emails");
        yield* block(second, first);
        const direct = yield* Effect.flip(tasks.addBlocker(first.id, second.id));
        yield* tasks.update({ taskId: first.id, stage: "done" });
        const finished = yield* Effect.flip(tasks.addBlocker(first.id, second.id));
        return { direct, finished, edges: yield* readEdges };
      }),
    );
    expect(directAndFinished.direct).toMatchObject({
      error: {
        code: "invalid_state",
        message: "Ship refund emails already waits on this Task.",
        details: { reason: "blocker-cycle" },
      },
    });
    expect(directAndFinished.finished).toMatchObject({
      error: { details: { reason: "blocker-cycle" } },
    });
    expect(directAndFinished.edges).toEqual([["Ship refund emails", "Add a refund button"]]);

    const longLoop = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const a = yield* createTask("Plan the rollout");
        const b = yield* createTask("Write the migration");
        const c = yield* createTask("Add a refund button");
        const d = yield* createTask("Ship refund emails");
        yield* block(d, c);
        yield* block(c, b);
        yield* block(b, a);
        return yield* Effect.flip(tasks.addBlocker(a.id, d.id));
      }),
    );
    expect(longLoop).toMatchObject({
      error: {
        message:
          "Ship refund emails already waits on this Task, through Add a refund button, Write the migration.",
        details: { reason: "blocker-cycle" },
      },
    });

    const hubAndDiamond = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const start = yield* createTask("Start", { stage: "building" });
        const hub = yield* createTask("Hub", { stage: "building" });
        const end = yield* createTask("End", { stage: "building" });
        for (const index of [1, 2, 3, 4, 5, 6]) {
          const before = yield* createTask(`Before ${index}`, { stage: "building" });
          const after = yield* createTask(`After ${index}`, { stage: "building" });
          yield* block(start, before);
          yield* block(before, hub);
          yield* block(hub, after);
          yield* block(after, end);
        }
        const hubErr = yield* Effect.flip(tasks.addBlocker(end.id, start.id));

        const [top, left, right, bottom] = yield* createTasks("Top", "Left", "Right", "Bottom");
        yield* block(top, left);
        yield* block(top, right);
        yield* block(left, bottom);
        yield* block(right, bottom);
        const diamondEdges = (yield* readEdges).filter(
          ([w]) => w !== undefined && ["Top", "Left", "Right"].includes(w),
        );
        return { hubErr, diamondEdges };
      }),
    );
    expect((hubAndDiamond.hubErr as { error: { message: string } }).error.message).toMatch(
      /^Start already waits on this Task, through Before \d, Hub, After \d\.$/,
    );
    expect(hubAndDiamond.diamondEdges).toHaveLength(4);
  });

  it("looks up the edges of the loop check by the primary key of task_blockers, not by a scan", async () => {
    const plan = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tasks = yield* TaskService;
        const [first, second, third] = yield* createTasks("First", "Second", "Third");
        yield* block(second, third);
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* tasks.addBlocker(first.id, second.id).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile());
              return statement;
            }),
          ),
        );
        const [text, params] = statements.find(([text]) => text.includes("WITH RECURSIVE"))!;
        const rows = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${text}`,
          params,
        );
        return rows.map((row) => row.detail);
      }),
    );
    // The statement aliases the table as `e`.
    expect(plan.filter((step) => step === "SEARCH e USING PRIMARY KEY (task_id=?)")).toHaveLength(
      3,
    );
    expect(plan.some((step) => step.startsWith("SCAN e"))).toBe(false);
  });

  it("lets exactly one of two reciprocal writes win when they run together", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const a = yield* createTask("A");
        const b = yield* createTask("B");
        const exits = yield* Effect.all(
          [Effect.exit(tasks.addBlocker(a.id, b.id)), Effect.exit(tasks.addBlocker(b.id, a.id))],
          { concurrency: "unbounded" },
        );
        return { exits, edges: yield* readEdges };
      }),
    );
    expect(result.exits.filter(Exit.isSuccess)).toHaveLength(1);
    expect(result.exits.filter(Exit.isFailure)).toHaveLength(1);
    expect(result.edges).toHaveLength(1);
  });
});

describe("deleting a Task that waits or is waited on", () => {
  it("removes edges in both directions, reports each, announces other ends, and frees held cards", async () => {
    const { value, announced } = await runRecording(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const middle = yield* createTask("Middle", { stage: "building" });
        const upstream = yield* createTask("Upstream", { stage: "building" });
        const downstream = yield* createTask("Downstream", { stage: "building" });
        yield* block(middle, upstream);
        yield* block(downstream, middle);
        yield* tasks.delete(middle.id);
        const board = yield* Effect.flatMap(TaskBoard, (reader) => reader.query());
        return {
          middle,
          upstream,
          downstream,
          edges: yield* readEdges,
          middleChanges: yield* readBlockedByChanges(middle.id),
          downstreamChanges: yield* readBlockedByChanges(downstream.id),
          upstreamChanges: yield* readBlockedByChanges(upstream.id),
          downstreamCard: board.cards.find((candidate) => candidate.id === downstream.id)!,
        };
      }),
    );
    expect(value.edges).toEqual([]);
    expect(value.middleChanges.at(-1)).toEqual({ added: [], removed: [value.upstream.id] });
    expect(value.downstreamChanges.at(-1)).toEqual({ added: [], removed: [value.middle.id] });
    expect(value.upstreamChanges).toEqual([]);
    expect(new Set(derivedIds(announced))).toEqual(
      new Set([value.middle.id, value.upstream.id, value.downstream.id]),
    );
    expect(value.downstreamCard.blockedBy).toEqual([]);
    expect(value.downstreamCard.blockedByCount).toBe(0);
  });
});

describe("merging Tasks that have blockers", () => {
  it("refuses merges that close a loop in either direction with nothing written or announced, and drops a direct edge between the pair", async () => {
    const forward = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const sql = yield* SqlClient.SqlClient;
        const [source, middle, survivor] = yield* createTasks("Source", "Middle", "Survivor");
        yield* block(source, middle);
        yield* block(middle, survivor);
        const countEvents = Effect.map(
          sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM events`,
          (rows) => rows[0]!.n,
        );
        const eventsBefore = yield* countEvents;
        const error = yield* Effect.flip(tasks.merge(source.id, { intoTaskId: survivor.id }));
        return {
          error,
          source,
          newEvents: (yield* countEvents) - eventsBefore,
          edges: yield* readEdges,
          resolved: yield* tasks.resolveTaskId(source.id),
        };
      }),
    );
    expect(forward.error).toMatchObject({
      error: {
        code: "invalid_state",
        message: "Merging these Tasks would make Survivor wait on itself, through Middle.",
        details: { reason: "blocker-cycle" },
      },
    });
    expect(forward.newEvents).toBe(0);
    expect(forward.edges).toEqual([
      ["Middle", "Survivor"],
      ["Source", "Middle"],
    ]);
    expect(forward.resolved).toBe(forward.source.id);

    const { listener, announced } = buildAnnouncementRecorder();
    const reverse = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const [source, middle, survivor] = yield* createTasks("Source", "Middle", "Survivor");
        yield* block(survivor, middle);
        yield* block(middle, source);
        const announcedBefore = announced.length;
        const error = yield* Effect.flip(tasks.merge(source.id, { intoTaskId: survivor.id }));
        return { error, newAnnouncements: announced.length - announcedBefore };
      }).pipe(Effect.provide(listener)),
    );
    expect(reverse.error).toMatchObject({
      error: {
        message: "Merging these Tasks would make Survivor wait on itself, through Middle.",
        details: { reason: "blocker-cycle" },
      },
    });
    expect(reverse.newAnnouncements).toBe(0);

    const directEdge = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const [source, survivor] = yield* createTasks("Source", "Survivor");
        yield* block(source, survivor);
        const merged = yield* tasks.merge(source.id, { intoTaskId: survivor.id });
        return { merged, survivor, edges: yield* readEdges };
      }),
    );
    expect(directEdge.merged.id).toBe(directEdge.survivor.id);
    expect(directEdge.edges).toEqual([]);
  });

  it("moves edges onto survivor, deduplicates, preserves stamps, reports changes, and follows merged ids", async () => {
    const { value, announced } = await runRecording(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const sql = yield* SqlClient.SqlClient;
        const [source, survivor, shared, onlySource, dependant, dependsOnBoth, other, third] =
          yield* createTasks(
            "Source",
            "Survivor",
            "Shared blocker",
            "Source blocker",
            "Dependant",
            "Depends on both",
            "Other",
            "Third",
          );
        yield* block(source, shared);
        yield* block(survivor, shared);
        yield* tasks
          .addBlocker(source.id, onlySource.id)
          .pipe(Effect.provideService(CurrentActor, buildSessionActor(["task.update"])));
        yield* block(dependant, source);
        yield* block(dependsOnBoth, source);
        yield* block(dependsOnBoth, survivor);
        yield* tasks.merge(source.id, { intoTaskId: survivor.id });
        const movedStamp = yield* sql<{ readonly created_by: string }>`
          SELECT created_by FROM task_blockers
          WHERE task_id = ${uuidFromString(survivor.id)}
            AND blocked_by_task_id = ${uuidFromString(onlySource.id)}`;
        const edgesAfterMerge = yield* readEdges;
        const waits = yield* tasks.addBlocker(source.id, other.id);
        const isWaitedOn = yield* tasks.addBlocker(third.id, source.id);
        return {
          source,
          survivor,
          shared,
          onlySource,
          dependant,
          dependsOnBoth,
          edgesAfterMerge,
          movedStamp,
          waits,
          isWaitedOn,
          finalEdges: yield* readEdges,
          survivorChanges: yield* readBlockedByChanges(survivor.id),
          sourceChanges: yield* readBlockedByChanges(source.id),
          dependantChanges: yield* readBlockedByChanges(dependant.id),
          bothChanges: yield* readBlockedByChanges(dependsOnBoth.id),
        };
      }),
    );
    expect(value.edgesAfterMerge).toEqual([
      ["Dependant", "Survivor"],
      ["Depends on both", "Survivor"],
      ["Survivor", "Shared blocker"],
      ["Survivor", "Source blocker"],
    ]);
    expect(value.movedStamp).toEqual([
      { created_by: "session:0199e0e7-0002-7000-8000-000000000000" },
    ]);
    expect(value.survivorChanges).toEqual([
      { added: [value.shared.id], removed: [] },
      { added: [value.onlySource.id], removed: [] },
      { added: [expect.any(String)], removed: [] },
    ]);
    expect(value.sourceChanges.at(-1)?.added).toEqual([]);
    expect(value.sourceChanges.at(-1)?.removed.toSorted()).toEqual(
      [value.shared.id, value.onlySource.id].toSorted(),
    );
    expect(value.dependantChanges.at(-1)).toEqual({
      added: [value.survivor.id],
      removed: [value.source.id],
    });
    expect(value.bothChanges.at(-1)).toEqual({ added: [], removed: [value.source.id] });
    expect(derivedIds(announced)).toContain(value.dependant.id);
    expect(derivedIds(announced)).toContain(value.onlySource.id);
    expect(value.waits.task.id).toBe(value.survivor.id);
    expect(value.waits.changed).toBe(true);
    expect(value.isWaitedOn.changed).toBe(true);
    expect(value.finalEdges).toContainEqual(["Survivor", "Other"]);
    expect(value.finalEdges).toContainEqual(["Third", "Survivor"]);
  });
});

describe("checking a merge before it is made", () => {
  it("returns empty for a valid merge (even with task.read only) and matches merge refusals for every failure reason", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const [source, middle, survivor, finished, blocker] = yield* createTasks(
          "Source",
          "Middle",
          "Survivor",
          "Finished",
          "Blocker",
        );
        yield* tasks.update({ taskId: finished.id, stage: "done" });
        yield* block(source, blocker);
        const okCheck = yield* tasks.checkMerge(source.id, survivor.id);
        const readOnlyCheck = yield* tasks
          .checkMerge(source.id, survivor.id)
          .pipe(Effect.provideService(CurrentActor, buildSessionActor(["task.read"])));
        const resolvedAfterCheck = yield* tasks.resolveTaskId(source.id);

        yield* block(source, middle);
        yield* block(middle, survivor);
        const unknown = uuidToString(mintUuid());
        const cases = {
          loop: [source.id, survivor.id],
          sameTask: [source.id, source.id],
          finished: [source.id, finished.id],
          unknown: [source.id, unknown],
        } as const;
        const outcomes: Record<string, { refusal: string | undefined; failure: unknown }> = {};
        for (const [name, [from, into]] of Object.entries(cases)) {
          const check = yield* tasks.checkMerge(from, into);
          const failure = yield* Effect.flip(tasks.merge(from, { intoTaskId: into }));
          outcomes[name] = { refusal: check.refusal, failure };
        }
        return { source, okCheck, readOnlyCheck, resolvedAfterCheck, outcomes };
      }),
    );
    expect(result.okCheck).toEqual({});
    expect(result.readOnlyCheck).toEqual({});
    expect(result.resolvedAfterCheck).toBe(result.source.id);
    for (const outcome of Object.values(result.outcomes)) {
      expect(outcome.refusal).toBeDefined();
      const failure = outcome.failure as {
        error: { message: string; details?: { issues?: Array<{ message: string }> } };
      };
      expect(outcome.refusal).toBe(
        failure.error.details?.issues?.[0]?.message ?? failure.error.message,
      );
    }
    expect(result.outcomes.loop!.refusal).toBe(
      "Merging these Tasks would make Survivor wait on itself, through Middle.",
    );
  });

  it("returns a refusal, never a defect, when a Task is deleted between the reads of the check", async () => {
    const check = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tasks = yield* TaskService;
        const [source, survivor] = yield* createTasks("Source", "Survivor");
        // Deletes the survivor just before the check reads the Task row, after
        // it has read the survivor's state. The deletion runs once.
        let deleted = false;
        return yield* tasks.checkMerge(source.id, survivor.id).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.gen(function* () {
              const [text] = statement.compile();
              if (!deleted && text.includes("FROM tasks") && text.includes("labels")) {
                deleted = true;
                yield* withTransaction(
                  sql,
                  sql`UPDATE tasks SET deleted_at = '2026-11-01T09:00:00.000Z'
                      WHERE id = ${uuidFromString(survivor.id)}`,
                ).pipe(
                  Effect.provideService(Statement.CurrentTransformer, (inner) =>
                    Effect.succeed(inner),
                  ),
                );
              }
              return statement;
            }).pipe(Effect.orDie),
          ),
        );
      }),
    );
    expect(check).toEqual({ refusal: "no such task" });
  });
});

describe("announcing the Tasks on the other end of an edge when a Task is edited", () => {
  const editMiddle = async (patch: {
    readonly title?: string;
    readonly stage?: TaskStage;
    readonly priority?: "high";
  }) => {
    const { listener, announced } = buildAnnouncementRecorder();
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const [upstream, middle, downstream, stranger] = yield* createTasks(
          "Upstream",
          "Middle",
          "Downstream",
          "Stranger",
        );
        yield* block(middle, upstream);
        yield* block(downstream, middle);
        const announcedBefore = announced.length;
        yield* tasks.update({ taskId: middle.id, ...patch });
        return {
          upstream,
          middle,
          downstream,
          stranger,
          derived: derivedIds(announced.slice(announcedBefore)).filter((id) => id !== middle.id),
        };
      }).pipe(Effect.provide(listener)),
    );
    return result;
  };

  it("announces neighbours on title or stage change, and none on priority change", async () => {
    const onTitle = await editMiddle({ title: "Middle, renamed" });
    expect(onTitle.derived).toEqual([onTitle.upstream.id, onTitle.downstream.id].toSorted());

    const onStage = await editMiddle({ stage: "in-review" });
    expect(onStage.derived).toEqual([onStage.upstream.id, onStage.downstream.id].toSorted());

    const onPriority = await editMiddle({ priority: "high" });
    expect(onPriority.derived).toEqual([]);
  });
});

describe("what the board and the pane read of blockers", () => {
  it("lists cross-project blockers on cards, caps at MAX_CARD_BLOCKERS in order, and counts all", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const projectId = uuidToString(mintUuid());
        yield* withTransaction(
          sql,
          sql`INSERT INTO projects (id, name, created_at, updated_at)
              VALUES (${uuidFromString(projectId)}, 'Storefront', '2026-11-01T09:00:00.000Z',
                      '2026-11-01T09:00:00.000Z')`,
        );
        const waiting = yield* createTask("Waits on many", { stage: "building" });
        const elsewhere = yield* createTask("Add a refund button", { stage: "planned", projectId });
        yield* block(waiting, elsewhere);
        const added: Array<Task> = [elsewhere];
        const total = MAX_CARD_BLOCKERS + 2;
        for (let index = 1; index < total; index += 1) {
          const blocker = yield* createTask(`Blocker ${String(index)}`, { stage: "exploring" });
          yield* block(waiting, blocker);
          added.push(blocker);
        }
        const board = yield* Effect.flatMap(TaskBoard, (reader) => reader.query());
        return {
          card: board.cards.find((candidate) => candidate.id === waiting.id)!,
          elsewhere,
          added,
          total,
        };
      }),
    );
    expect(result.card.blockedBy[0]).toEqual({
      id: result.elsewhere.id,
      title: "Add a refund button",
      stage: "planned",
    });
    expect(result.card.blockedBy.map((blocker) => blocker.id)).toEqual(
      result.added.slice(0, MAX_CARD_BLOCKERS).map((task) => task.id),
    );
    expect(result.card.blockedByCount).toBe(result.total);
  });

  it("stops counting landed/done/dropped blockers on cards while keeping both blockers and blocks in the pane", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const details = yield* TaskDetails;
        const waiting = yield* createTask("Waits", { stage: "building" });
        const downstream = yield* createTask("Downstream", { stage: "building" });
        const landed = yield* createTask("Landed blocker", { stage: "building" });
        const done = yield* createTask("Done blocker", { stage: "building" });
        const dropped = yield* createTask("Dropped blocker", { stage: "building" });
        const open = yield* createTask("Open blocker", { stage: "building" });
        for (const blocker of [landed, done, dropped, open]) yield* block(waiting, blocker);
        yield* block(downstream, waiting);
        yield* tasks.update({ taskId: landed.id, stage: "landed" });
        yield* tasks.update({ taskId: done.id, stage: "done" });
        yield* tasks.update({ taskId: dropped.id, stage: "dropped" });
        const board = yield* Effect.flatMap(TaskBoard, (reader) => reader.query());
        const detail = yield* details.read(waiting.id);
        return {
          card: board.cards.find((candidate) => candidate.id === waiting.id)!,
          detail,
          open,
        };
      }),
    );
    expect(result.card.blockedBy.map((blocker) => blocker.id)).toEqual([result.open.id]);
    expect(result.card.blockedByCount).toBe(1);
    expect(result.detail.card.blockedBy).toEqual(result.card.blockedBy);
    expect(result.detail.card.blockedByCount).toBe(1);
    expect(result.detail.blockers.map((blocker) => [blocker.title, blocker.stage])).toEqual([
      ["Landed blocker", "landed"],
      ["Done blocker", "done"],
      ["Dropped blocker", "dropped"],
      ["Open blocker", "building"],
    ]);
    expect(result.detail.blocks.map((blocker) => blocker.title)).toEqual(["Downstream"]);
    expect([result.detail.blockerCount, result.detail.blockCount]).toEqual([4, 1]);
  });

  it("reads the blockers of every card in one statement, whatever the number of cards", async () => {
    const counts = await run(
      Effect.gen(function* () {
        const board = Effect.flatMap(TaskBoard, (reader) => reader.query());
        const countStatements = Effect.gen(function* () {
          let count = 0;
          yield* board.pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              Effect.sync(() => {
                count += 1;
                return statement;
              }),
            ),
          );
          return count;
        });
        const blocker = yield* createTask("Blocker", { stage: "building" });
        const first = yield* countStatements;
        for (let index = 0; index < 5; index += 1) {
          const waiting = yield* createTask(`Waiting ${String(index)}`, { stage: "building" });
          yield* block(waiting, blocker);
        }
        return { first, second: yield* countStatements };
      }),
    );
    expect(counts.second).toBe(counts.first);
  });

  it("reads the edges of the listed cards by the primary key of task_blockers, not by a scan", async () => {
    const plan = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const blocker = yield* createTask("Blocker", { stage: "building" });
        const waiting = yield* createTask("Waiting", { stage: "building" });
        yield* block(waiting, blocker);
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* Effect.flatMap(TaskBoard, (reader) => reader.query()).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile());
              return statement;
            }),
          ),
        );
        const [text, params] = statements.find(([text]) => text.includes("task_blockers"))!;
        const rows = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${text}`,
          params,
        );
        return rows.map((row) => row.detail);
      }),
    );
    expect(plan.some((step) => step === "SEARCH task_blockers USING PRIMARY KEY (task_id=?)")).toBe(
      true,
    );
    expect(plan.some((step) => step.startsWith("SCAN task_blockers"))).toBe(false);
  });
});

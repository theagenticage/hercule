/**
 * Tests the Initiative of a Task through the Task service and the board read
 * on real rows: putting a Task on an Initiative and taking it off (create,
 * update and move), which Initiatives refuse a Task, the `initiativeId` filter,
 * what deleting an Initiative does to its Tasks (`clearInitiative`), what a
 * merge does with the two Initiatives, and what the board carries (the cards'
 * `initiativeId` and the Done count of each Initiative).
 *
 * The Initiative rows are written in SQL: the initiatives domain imports this
 * one, and this domain only reads the table.
 */
import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import type { Task, TaskStage } from "@hercule/contract";
import { CurrentActor, type Actor } from "../actor";
import { mintUuid, uuidFromString, uuidToString, withTransaction } from "../db";
import { buildAnnouncementRecorder } from "../db/testing";
import { TaskBoardFactsLayer, TaskServicePortsLayer } from "../daemon/tasks";
import { TaskRunsLayer } from "../daemon/runs";
import { PlatformEventsLayer } from "../events";
import { readEventsOfKind } from "../events/testing";
import { NotifierLayer } from "../notifications";
import { buildPluginStack } from "../plugins/testing";
import { TaskBoard, TaskBoardLayer } from "./board";
import { TaskService, TaskServiceLayer } from "./index";
import { taskRepository } from "./repository";
import { A_MINUTE, USER } from "./testing";

const reads = TaskBoardLayer.pipe(
  Layer.provide(Layer.mergeAll(TaskBoardFactsLayer, TaskRunsLayer)),
  Layer.provideMerge(buildPluginStack()),
);

const layer = TaskServiceLayer.pipe(
  Layer.provideMerge(NotifierLayer),
  Layer.provideMerge(TaskServicePortsLayer),
  Layer.provideMerge(PlatformEventsLayer),
  Layer.provideMerge(reads),
);

type Deps = TaskService | TaskBoard | SqlClient.SqlClient;

const SESSION = {
  _tag: "session",
  sessionId: "0199e0e7-0002-7000-8000-000000000000",
  profileId: "0199e0e7-0003-7000-8000-000000000000",
  grants: ["task.read", "task.update", "task.create"],
  profileGrants: ["task.read", "task.update", "task.create"],
  assistantId: null,
  agentId: null,
} as unknown as Actor;

const run = <A, E>(effect: Effect.Effect<A, E, Deps>, actor: Actor = USER) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provideService(CurrentActor, actor),
      Effect.provide(layer),
      Effect.provide(TestClock.layer()),
    ),
  );

const AT = "2026-11-01T09:00:00.000Z";

/** Writes an Initiative row and returns its id. */
const insertInitiative = (
  name: string,
  state: { readonly closed?: boolean; readonly deleted?: boolean } = {},
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = mintUuid();
    yield* withTransaction(
      sql,
      sql`INSERT INTO initiatives (id, name, intent, hue, closed_at, created_at, updated_at,
                                   created_by, updated_by, deleted_at)
          VALUES (${id}, ${name}, '', 245, ${state.closed === true ? AT : null}, ${AT}, ${AT},
                  'user', 'user', ${state.deleted === true ? AT : null})`,
    );
    return uuidToString(id);
  });

/** Closes or deletes an Initiative that exists. */
const setInitiativeState = (id: string, column: "closed_at" | "deleted_at") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* withTransaction(
      sql,
      sql`UPDATE initiatives SET ${sql.literal(column)} = ${AT} WHERE id = ${uuidFromString(id)}`,
    );
  });

const createTask = (title: string, fields: { readonly stage?: TaskStage; initiativeId?: string }) =>
  Effect.flatMap(TaskService, (tasks) => tasks.create({ title, description: "", ...fields }));

/** Returns the `changes` of every `task.updated` event of the Task, oldest first. */
const readChanges = (taskId: string) =>
  Effect.map(readEventsOfKind("task.updated"), (events) =>
    events
      .filter((event) => (event.payload as { taskId: string }).taskId === taskId)
      .map((event) => (event.payload as { changes: Record<string, unknown> }).changes),
  );

describe("putting a Task on an Initiative", () => {
  it("creates, reads, updates, clears, no-ops, and allows sessions on an Initiative", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const initiative = yield* insertInitiative("Platform");
        const created = yield* createTask("Add a refund button", { initiativeId: initiative });
        const read = yield* tasks.read(created.id);

        yield* TestClock.adjust(A_MINUTE);
        const again = yield* tasks.update({ taskId: created.id, initiativeId: initiative });
        const noopChanges = yield* readChanges(created.id);

        const blank = yield* createTask("Second", {});
        yield* TestClock.adjust(A_MINUTE);
        const put = yield* tasks.update({ taskId: blank.id, initiativeId: initiative });
        yield* TestClock.adjust(A_MINUTE);
        const cleared = yield* tasks.update({ taskId: blank.id, initiativeId: null });
        const changes = yield* readChanges(blank.id);

        const bySession = yield* Effect.provideService(
          tasks.update({ taskId: blank.id, initiativeId: initiative }),
          CurrentActor,
          SESSION,
        );
        return { initiative, created, read, again, noopChanges, put, cleared, changes, bySession };
      }),
    );
    expect(result.created.initiativeId).toBe(result.initiative);
    expect(result.read.initiativeId).toBe(result.initiative);
    expect(result.again.updatedAt).toBe(result.created.updatedAt);
    expect(result.noopChanges).toEqual([]);
    expect(result.put.initiativeId).toBe(result.initiative);
    expect(result.cleared.initiativeId).toBeUndefined();
    expect(result.changes).toEqual([
      { initiativeId: { old: null, new: result.initiative } },
      { initiativeId: { old: result.initiative, new: null } },
    ]);
    expect(result.bySession.initiativeId).toBe(result.initiative);
  });

  it("moves a Task across Initiatives with a stage change or alone while keeping its cell order", async () => {
    const withStage = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const initiative = yield* insertInitiative("Platform");
        const task = yield* createTask("Add a refund button", { stage: "planned" });
        yield* TestClock.adjust(A_MINUTE);
        const moved = yield* tasks.move({
          id: task.id,
          stage: "building",
          initiativeId: initiative,
        });
        yield* TestClock.adjust(A_MINUTE);
        const taken = yield* tasks.move({ id: task.id, initiativeId: null });
        return { initiative, moved, taken, changes: yield* readChanges(task.id) };
      }),
    );
    expect(withStage.moved).toMatchObject({
      stage: "building",
      initiativeId: withStage.initiative,
    });
    expect(withStage.taken.initiativeId).toBeUndefined();
    expect(withStage.changes.map((changes) => Object.keys(changes).sort())).toEqual([
      ["initiativeId", "stage", "status"],
      ["initiativeId"],
    ]);

    const alone = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const initiative = yield* insertInitiative("Platform");
        const first = yield* createTask("First", { stage: "building" });
        const middle = yield* createTask("Middle", { stage: "building" });
        const last = yield* createTask("Last", { stage: "building" });
        const order = () =>
          Effect.map(
            Effect.flatMap(TaskBoard, (reader) => reader.query()),
            (board) => board.cards.map((card) => card.id),
          );
        const before = yield* order();
        yield* TestClock.adjust(A_MINUTE);
        const moved = yield* tasks.move({ id: middle.id, initiativeId: initiative });
        const after = yield* order();
        return {
          initiative,
          first,
          middle,
          last,
          before,
          after,
          moved,
          changes: yield* readChanges(middle.id),
        };
      }),
    );
    expect(alone.before).toEqual([alone.first.id, alone.middle.id, alone.last.id]);
    expect(alone.after).toEqual(alone.before);
    expect(alone.moved).toMatchObject({ stage: "building" });
    expect(alone.changes).toEqual([{ initiativeId: { old: null, new: alone.initiative } }]);
  });

  it("refuses missing, deleted, and closed Initiatives on create, update, and move, leaving the Task untouched", async () => {
    const writes: ReadonlyArray<
      readonly [
        string,
        (
          initiativeId: string,
        ) => Effect.Effect<unknown, unknown, TaskService | SqlClient.SqlClient>,
      ]
    > = [
      ["create", (initiativeId) => createTask("New", { initiativeId })],
      [
        "update",
        (initiativeId) =>
          Effect.gen(function* () {
            const task = yield* createTask("Existing", {});
            return yield* Effect.flatMap(TaskService, (tasks) =>
              tasks.update({ taskId: task.id, initiativeId }),
            );
          }),
      ],
      [
        "move",
        (initiativeId) =>
          Effect.gen(function* () {
            const task = yield* createTask("Existing", {});
            return yield* Effect.flatMap(TaskService, (tasks) =>
              tasks.move({ id: task.id, initiativeId }),
            );
          }),
      ],
    ];

    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const deleted = yield* insertInitiative("Gone", { deleted: true });
        const closed = yield* insertInitiative("Done", { closed: true });
        const missing = uuidToString(mintUuid());
        const outcomes: Array<readonly [string, unknown, string]> = [];
        for (const [name, write] of writes) {
          outcomes.push([`${name}/missing`, yield* Effect.flip(write(missing)), "not_found"]);
          outcomes.push([`${name}/deleted`, yield* Effect.flip(write(deleted)), "not_found"]);
          outcomes.push([`${name}/closed`, yield* Effect.flip(write(closed)), "invalid_state"]);
        }
        const untouched = yield* createTask("Add a refund button", {});
        yield* Effect.flip(
          tasks.update({ taskId: untouched.id, title: "Renamed", initiativeId: closed }),
        );
        return { outcomes, after: yield* tasks.read(untouched.id) };
      }),
    );
    for (const [label, error, code] of result.outcomes) {
      expect(error, label).toMatchObject({ error: { code } });
    }
    expect(result.after).toMatchObject({ title: "Add a refund button" });
    expect(result.after.initiativeId).toBeUndefined();
  });

  it("allows editing a Task that stays on a closed Initiative, but refuses moving onto a closed one", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const initiative = yield* insertInitiative("Platform");
        const closed = yield* insertInitiative("Done", { closed: true });
        const open = yield* insertInitiative("Open");
        const task = yield* createTask("Add a refund button", { initiativeId: initiative });
        yield* setInitiativeState(initiative, "closed_at");
        yield* TestClock.adjust(A_MINUTE);
        const renamed = yield* tasks.update({ taskId: task.id, title: "Renamed" });
        const named = yield* tasks.update({
          taskId: task.id,
          initiativeId: initiative,
          priority: "high",
        });
        const moved = yield* tasks.move({
          id: task.id,
          stage: "building",
          initiativeId: initiative,
        });
        const cleared = yield* tasks.update({ taskId: task.id, initiativeId: null });
        const fromOpen = yield* createTask("Other", { initiativeId: open });
        const moveToClosed = yield* Effect.flip(
          tasks.update({ taskId: fromOpen.id, initiativeId: closed }),
        );
        return { initiative, renamed, named, moved, cleared, moveToClosed };
      }),
    );
    expect(result.renamed).toMatchObject({ title: "Renamed", initiativeId: result.initiative });
    expect(result.named).toMatchObject({ priority: "high", initiativeId: result.initiative });
    expect(result.moved).toMatchObject({ stage: "building", initiativeId: result.initiative });
    expect(result.cleared.initiativeId).toBeUndefined();
    expect(result.moveToClosed).toMatchObject({ error: { code: "invalid_state" } });
  });
});

describe("listing the Tasks of an Initiative", () => {
  it("lists only live Tasks of that Initiative and binds search cursors to the initiativeId filter", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const platform = yield* insertInitiative("Platform");
        const other = yield* insertInitiative("Storefront");
        yield* createTask("Refund one", { initiativeId: platform });
        yield* createTask("Refund two", { initiativeId: platform, stage: "landed" });
        const gone = yield* createTask("Deleted", { initiativeId: platform });
        yield* tasks.delete(gone.id);
        yield* createTask("Elsewhere", { initiativeId: other });
        yield* createTask("Loose", {});
        const page = yield* tasks.query({ initiativeId: platform });
        const first = yield* tasks.query({ initiativeId: platform, text: "refund", limit: 1 });
        const badCursor = yield* Effect.flip(
          tasks.query({
            initiativeId: other,
            text: "refund",
            limit: 1,
            cursor: first.nextCursor!,
          }),
        );
        return { titles: page.items.map((task) => task.title).sort(), badCursor };
      }),
    );
    expect(result.titles).toEqual(["Refund one", "Refund two"]);
    expect(result.badCursor).toMatchObject({ error: { code: "validation" } });
  });
});

describe("clearInitiative", () => {
  it("takes every live Task off the Initiative, announces each, and is a no-op on an empty Initiative", async () => {
    const { result, announced } = await (async () => {
      const recorder = buildAnnouncementRecorder();
      const result = await run(
        Effect.gen(function* () {
          const tasks = yield* TaskService;
          const empty = yield* insertInitiative("Empty");
          const emptyCleared = yield* tasks.clearInitiative(empty);
          const emptyEvents = yield* readEventsOfKind("task.updated");

          const initiative = yield* insertInitiative("Platform");
          const other = yield* insertInitiative("Storefront");
          const building = yield* createTask("Building", { initiativeId: initiative });
          const finished = yield* createTask("Finished", { initiativeId: initiative });
          yield* tasks.update({ taskId: finished.id, stage: "done" });
          const deleted = yield* createTask("Deleted", { initiativeId: initiative });
          yield* tasks.delete(deleted.id);
          const kept = yield* createTask("Elsewhere", { initiativeId: other });
          const cleared = yield* tasks.clearInitiative(initiative);
          return {
            emptyCleared,
            emptyEvents,
            initiative,
            cleared,
            expected: [building.id, finished.id].sort(),
            building: yield* tasks.read(building.id),
            finished: yield* tasks.read(finished.id),
            kept: yield* tasks.read(kept.id),
            events: yield* readChanges(building.id),
            finishedEvents: yield* readChanges(finished.id),
          };
        }).pipe(Effect.provide(recorder.listener)),
      );
      return { result, announced: recorder.announced };
    })();
    expect(result.emptyCleared).toEqual([]);
    expect(result.emptyEvents).toEqual([]);
    expect(result.cleared).toEqual(result.expected);
    expect(result.building.initiativeId).toBeUndefined();
    expect(result.finished.initiativeId).toBeUndefined();
    expect(result.kept.initiativeId).toBeDefined();
    const cleared = { initiativeId: { old: result.initiative, new: null } };
    expect(result.events.at(-1)).toEqual(cleared);
    expect(result.finishedEvents.at(-1)).toEqual(cleared);
    const afterClear = announced.filter(
      (change) => change._tag === "record" && change.id === result.building.id,
    );
    expect(afterClear.at(-1)).toEqual({
      _tag: "record",
      topic: "task",
      id: result.building.id,
      kind: "updated",
    });
  });

  it("refuses a caller who is not the user, even one who holds the grants", async () => {
    const error = await run(
      Effect.flatMap(insertInitiative("Platform"), (initiative) =>
        Effect.flip(Effect.flatMap(TaskService, (tasks) => tasks.clearInitiative(initiative))),
      ),
      SESSION,
    );
    expect(error).toMatchObject({ error: { code: "forbidden" } });
  });
});

describe("merging Tasks that belong to Initiatives", () => {
  const mergeInto = (
    sourceInitiative: "none" | "same" | "other" | "closed",
    survivorInitiative: "none" | "platform",
  ) =>
    run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const platform = yield* insertInitiative("Platform");
        const storefront = yield* insertInitiative("Storefront");
        const closed = yield* insertInitiative("Done");
        const fieldsOf = (initiativeId: string | undefined) =>
          initiativeId === undefined ? {} : { initiativeId };
        const source = yield* createTask("Source", {
          ...fieldsOf(
            { none: undefined, same: platform, other: storefront, closed }[sourceInitiative],
          ),
        });
        const survivor = yield* createTask("Survivor", {
          ...fieldsOf(survivorInitiative === "platform" ? platform : undefined),
        });
        if (sourceInitiative === "closed") yield* setInitiativeState(closed, "closed_at");
        yield* TestClock.adjust(A_MINUTE);
        const merged = yield* tasks.merge(source.id, { intoTaskId: survivor.id });
        return {
          ids: { platform, storefront, closed },
          merged,
          members: (yield* tasks.query({ initiativeId: platform })).items.map((task) => task.id),
          survivorChanges: yield* readChanges(survivor.id),
        };
      }),
    );

  it("preserves survivor's Initiative, inherits source's (even if closed) when survivor has none, and clears source from partial index", async () => {
    const otherIntoPlatform = await mergeInto("other", "platform");
    expect(otherIntoPlatform.merged.initiativeId).toBe(otherIntoPlatform.ids.platform);
    expect(otherIntoPlatform.survivorChanges.some((changes) => "initiativeId" in changes)).toBe(
      false,
    );

    const sameIntoPlatform = await mergeInto("same", "platform");
    expect(sameIntoPlatform.merged.initiativeId).toBe(sameIntoPlatform.ids.platform);
    expect(sameIntoPlatform.members).toEqual([sameIntoPlatform.merged.id]);

    const otherIntoNone = await mergeInto("other", "none");
    expect(otherIntoNone.merged.initiativeId).toBe(otherIntoNone.ids.storefront);
    expect(otherIntoNone.survivorChanges.at(-1)).toMatchObject({
      initiativeId: { old: null, new: otherIntoNone.ids.storefront },
    });

    const closedIntoNone = await mergeInto("closed", "none");
    expect(closedIntoNone.merged.initiativeId).toBe(closedIntoNone.ids.closed);

    const noneIntoNone = await mergeInto("none", "none");
    expect(noneIntoNone.merged.initiativeId).toBeUndefined();

    const left = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const sql = yield* SqlClient.SqlClient;
        const platform = yield* insertInitiative("Platform");
        const source = yield* createTask("Source", { initiativeId: platform });
        const survivor = yield* createTask("Survivor", {});
        yield* tasks.merge(source.id, { intoTaskId: survivor.id });
        const rows = yield* sql<{ readonly id: Uint8Array }>`
          SELECT id FROM tasks WHERE id = ${uuidFromString(source.id)} AND initiative_id IS NOT NULL`;
        return rows.length;
      }),
    );
    expect(left).toBe(0);
  });
});

describe("the Initiative on the board", () => {
  const insertTaskAt = (
    title: string,
    stage: TaskStage,
    initiativeId: string | undefined,
  ): Effect.Effect<Task, unknown, TaskService | SqlClient.SqlClient> =>
    createTask(title, { stage, ...(initiativeId === undefined ? {} : { initiativeId }) });

  it("puts initiativeId on cards and counts Done Tasks per open Initiative, excluding Dropped, deleted, merged, and closed", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tasks = yield* TaskService;
        const sql = yield* SqlClient.SqlClient;
        const platform = yield* insertInitiative("Platform");
        const storefront = yield* insertInitiative("Storefront");
        const noDone = yield* insertInitiative("Nothing landed");
        const member = yield* insertTaskAt("Open", "building", platform);
        const loose = yield* insertTaskAt("Loose", "building", undefined);
        yield* insertTaskAt("Landed", "landed", platform);
        yield* insertTaskAt("Done one", "done", platform);
        yield* insertTaskAt("Done two", "done", platform);
        yield* insertTaskAt("Dropped", "dropped", platform);
        const deleted = yield* insertTaskAt("Done then deleted", "done", platform);
        yield* tasks.delete(deleted.id);
        const merged = yield* insertTaskAt("Done then merged", "done", platform);
        yield* withTransaction(
          sql,
          sql`UPDATE tasks SET merged_into_id = ${uuidFromString(merged.id)}
              WHERE id = ${uuidFromString(merged.id)}`,
        );
        yield* insertTaskAt("Done elsewhere", "done", storefront);
        yield* insertTaskAt("Done and loose", "done", undefined);
        const closed = yield* insertInitiative("Shipped");
        yield* insertTaskAt("Done on a closed one", "done", closed);
        yield* setInitiativeState(closed, "closed_at");
        const gone = yield* insertInitiative("Gone");
        yield* insertTaskAt("Done on a deleted one", "done", gone);
        yield* setInitiativeState(gone, "deleted_at");
        const board = yield* Effect.flatMap(TaskBoard, (reader) => reader.query());
        return {
          platform,
          storefront,
          noDone,
          member: board.cards.find((card) => card.id === member.id),
          loose: board.cards.find((card) => card.id === loose.id),
          counts: board.initiativeDoneCounts,
        };
      }),
    );
    expect(result.member?.initiativeId).toBe(result.platform);
    expect(result.loose).toBeDefined();
    expect(result.loose?.initiativeId).toBeUndefined();
    expect(result.counts).toEqual({ [result.platform]: 2, [result.storefront]: 1 });
  });

  it("reads the Done counts from the index of Done Tasks alone, with no scan of Tasks", async () => {
    const plan = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tasks = yield* taskRepository;
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* tasks.countDoneTasksByInitiative().pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile());
              return statement;
            }),
          ),
        );
        const [text, params] = statements[0]!;
        const rows = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${text}`,
          params,
        );
        return rows.map((row) => row.detail);
      }),
    );
    expect(plan.join("\n")).toContain("USING COVERING INDEX tasks_initiative_done");
    expect(plan.some((step) => step.startsWith("SCAN t") || step.startsWith("SCAN tasks"))).toBe(
      false,
    );
  });
});

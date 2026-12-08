/**
 * Tests the `trigger_effects` repository: a start trigger's match on an event
 * is written once, waits as `pending` in the order it was written, and stops
 * being pending once its run starts or it is discarded.
 *
 * Also tests what `TriggerEffects.startRun` does when the run cannot start:
 * a failure a later try may get past leaves the match pending, and any other
 * failure discards it and records the error on the trigger's health.
 *
 * And tests the spawn bound: a match over the bound trips the breaker and is
 * held, and held events start oldest first, as the window has room, once the
 * trigger is resumed.
 */
import { describe, expect, it } from "vitest";
import { Clock, Duration, Effect, Exit, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import { ConstraintError, LockTimeoutError, SqlError } from "effect/sql/SqlError";
import { DEFAULT_SPAWN_BOUND, type TriggerKey } from "@hercule/contract";
import { mintUuid, uuidFromString, uuidToString, withTransaction } from "../db";
import { buildAnnouncementRecorder, inTransaction, TestDatabase } from "../db/testing";
import { appendCronTickEvent, AuditLogLayer, readPipelineEvent } from "../events";
import { readEventsOfKind } from "../events/testing";
import { NotifierLayer } from "../notifications";
import { SettingsLayer } from "../settings";
import { workflowRepository } from "./repository";
import { buildWindowStart } from "./spawn-bounds";
import { declareStartTrigger } from "./testing";
import { TriggeredRuns } from "./runs";
import { TriggerEffects, TriggerEffectsLayer, triggerEffectRepository } from "./trigger-effects";
import { TriggerHealthLayer } from "./trigger-health";

const SAVED_AT = "2026-09-22T10:00:00.000Z";
const MATCHED_AT = "2026-09-22T10:05:00.000Z";
const SPAWNED_AT = "2026-09-22T10:05:01.000Z";
const RUN_ID = "0199e0e7-0000-7000-8000-00000000e001";

/** Inserts a workflow with start triggers `a` and `b`. Returns the workflow id. */
const storeWorkflow = inTransaction(
  Effect.gen(function* () {
    const workflows = yield* workflowRepository;
    const stored = yield* workflows.insert(
      { source: "name: Routed\nsteps: []\n", definition: { name: "Routed", steps: [] } },
      SAVED_AT,
    );
    yield* workflows.reconcileTriggers(
      stored.id,
      [declareStartTrigger("a"), declareStartTrigger("b")],
      SAVED_AT,
    );
    return stored.id;
  }),
);

const run = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(effect.pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie));

describe("the trigger effect repository", () => {
  it("deduplicates (trigger, event), writes distinct matches, lists pending in order, and reads inputs faithfully", async () => {
    const inputs = {
      title: "Fix the build",
      labels: ["ci", "urgent"],
      count: 3,
      nested: { a: null },
    };
    const result = await run(
      Effect.gen(function* () {
        const effects = yield* triggerEffectRepository;
        const workflowId = yield* storeWorkflow;
        const first = yield* effects.insertMatch(
          {
            workflowId,
            triggerId: "a",
            eventId: 7,
            inputs: { title: "first" },
            matchedAt: MATCHED_AT,
          },
          "pending",
        );
        const dup = yield* effects.insertMatch(
          {
            workflowId,
            triggerId: "a",
            eventId: 7,
            inputs: { title: "second" },
            matchedAt: MATCHED_AT,
          },
          "held",
        );
        yield* effects.insertMatch(
          { workflowId, triggerId: "b", eventId: 7, inputs, matchedAt: MATCHED_AT },
          "pending",
        );
        yield* effects.insertMatch(
          { workflowId, triggerId: "a", eventId: 8, inputs: {}, matchedAt: MATCHED_AT },
          "pending",
        );
        const written = yield* effects.listPendingIds();
        const storedFirst = yield* effects.readPending(written[0]!);
        const storedSecond = yield* effects.readPending(written[1]!);
        return { workflowId, wrote: [first, dup], written, storedFirst, storedSecond };
      }),
    );

    expect(result.wrote).toEqual([true, false]);
    expect(result.written).toHaveLength(3);
    expect(result.written).toEqual([...result.written].sort((l, r) => l - r));
    expect(Option.getOrThrow(result.storedFirst).inputs).toEqual({ title: "first" });
    expect(Option.getOrThrow(result.storedSecond)).toMatchObject({
      workflowId: result.workflowId,
      triggerId: "b",
      eventId: 7,
      inputs,
    });
  });

  it("marks spawned or discarded once, omits terminal rows from pending lists/reads, and records run_id and timestamps", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const effects = yield* triggerEffectRepository;
        const workflowId = yield* storeWorkflow;
        for (const [triggerId, eventId] of [
          ["a", 1],
          ["a", 2],
          ["b", 5],
          ["a", 4],
        ] as const) {
          yield* effects.insertMatch(
            { workflowId, triggerId, eventId, inputs: {}, matchedAt: MATCHED_AT },
            "pending",
          );
        }
        const written = yield* effects.listPendingIds();
        yield* effects.markSpawned(written[0]!, RUN_ID, SPAWNED_AT);
        const firstDiscard = yield* effects.discardIfPending(written[2]!);
        const secondDiscard = yield* effects.discardIfPending(written[2]!);
        const remaining = yield* effects.listPendingIds();
        const terminalReads = [
          yield* effects.readPending(written[0]!),
          yield* effects.readPending(written[2]!),
          yield* effects.readPending(999),
        ];
        const spawnedRows = yield* sql<{
          readonly state: string;
          readonly run_id: string;
          readonly matched_at: string;
          readonly spawned_at: string;
        }>`SELECT state, lower(hex(run_id)) AS run_id, matched_at, spawned_at FROM trigger_effects WHERE id = ${written[0]!}`;
        return {
          workflowId,
          written,
          firstDiscard,
          secondDiscard,
          remaining,
          terminalReads,
          spawnedRows,
        };
      }),
    );

    expect(Option.getOrThrow(result.firstDiscard)).toEqual({
      workflowId: result.workflowId,
      triggerId: "b",
      eventId: 5,
    });
    expect(Option.isNone(result.secondDiscard)).toBe(true);
    expect(result.remaining).toEqual([result.written[1], result.written[3]]);
    for (const read of result.terminalReads) expect(Option.isNone(read)).toBe(true);
    expect(result.spawnedRows).toEqual([
      {
        state: "spawned",
        run_id: RUN_ID.replaceAll("-", ""),
        matched_at: MATCHED_AT,
        spawned_at: SPAWNED_AT,
      },
    ]);
  });
});

describe("starting the run of a pending trigger effect", () => {
  /**
   * Runs `effect` with a `TriggerEffects` whose every run start fails with
   * `error`, so the test sees only what `startRun` does with the failure.
   */
  const runWithFailingStart = <A, E>(
    error: SqlError,
    effect: Effect.Effect<A, E, TriggerEffects | SqlClient.SqlClient>,
  ): Promise<A> =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          TriggerEffectsLayer.pipe(
            Layer.provide(Layer.succeed(TriggeredRuns)({ start: () => Effect.fail(error) })),
            Layer.provide(TriggerHealthLayer),
            Layer.provide(NotifierLayer),
            Layer.provide(SettingsLayer),
            Layer.provide(AuditLogLayer),
            Layer.provideMerge(TestDatabase),
          ),
        ),
        Effect.orDie,
      ),
    );

  /**
   * Stores an enabled workflow with start triggers `a` and `b`, appends an
   * event, and writes trigger `a`'s match on it. Then calls `startRun` on the
   * match, and returns how the call ended, the match's state, and trigger
   * `a` as the API reads it.
   */
  const startMatchedRun = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const workflows = yield* workflowRepository;
    const effects = yield* triggerEffectRepository;
    const triggerEffects = yield* TriggerEffects;
    const workflowId = yield* storeWorkflow;
    yield* inTransaction(workflows.update(workflowId, { enabled: true }, SAVED_AT));
    yield* inTransaction(
      appendCronTickEvent(
        sql,
        { workflowId, triggerId: "a", scheduledFor: MATCHED_AT, previousFiredAt: null },
        MATCHED_AT,
      ),
    );
    const [event] = yield* sql<{ readonly id: number }>`SELECT id FROM events`;
    yield* inTransaction(
      effects.insertMatch(
        {
          workflowId,
          triggerId: "a",
          eventId: event!.id,
          inputs: {},
          matchedAt: MATCHED_AT,
        },
        "pending",
      ),
    );
    const [id] = yield* effects.listPendingIds();

    const exit = yield* Effect.exit(triggerEffects.startRun(id!));
    const [row] = yield* sql<{ readonly state: string }>`SELECT state FROM trigger_effects`;
    const trigger = yield* workflows.readTrigger(
      { workflowId, triggerId: "a" },
      DEFAULT_SPAWN_BOUND,
      MATCHED_AT,
    );
    return { exit, state: row!.state, trigger: Option.getOrThrow(trigger) };
  });

  it("leaves the effect pending on lock timeout, and discards with a health error on constraint refusal", async () => {
    const busy = new SqlError({
      reason: new LockTimeoutError({ cause: undefined, message: "database is locked" }),
    });
    const busyResult = await runWithFailingStart(busy, startMatchedRun);
    expect(busyResult.exit).toEqual(Exit.fail(busy));
    expect(busyResult.state).toBe("pending");
    expect(busyResult.trigger.health).toEqual({ state: "ok" });

    const refused = new SqlError({
      reason: new ConstraintError({ cause: undefined, message: "CHECK constraint failed" }),
    });
    const refusedResult = await runWithFailingStart(refused, startMatchedRun);
    expect(Exit.isSuccess(refusedResult.exit)).toBe(true);
    expect(refusedResult.state).toBe("discarded");
    if (refusedResult.trigger.health?.state !== "error") {
      expect.fail(`the trigger's health is not error: ${JSON.stringify(refusedResult.trigger)}`);
    }
    expect(refusedResult.trigger.health.message).toContain(
      "could not start, because the database refused it: CHECK constraint failed",
    );
  });
});

describe("the spawn bound", () => {
  /** When the tests start. Every time below is this plus some seconds. */
  const START = Date.parse("2026-09-22T10:00:00.000Z");

  /** The bound of trigger `a`: two runs in any hour. */
  const BOUND = { maxRuns: 2, windowSeconds: 3600 };

  const layer = TriggerEffectsLayer.pipe(
    Layer.provide(
      Layer.succeed(TriggeredRuns)({ start: () => Effect.sync(() => uuidToString(mintUuid())) }),
    ),
    Layer.provide(TriggerHealthLayer),
    Layer.provideMerge(NotifierLayer),
    Layer.provideMerge(SettingsLayer),
    Layer.provideMerge(AuditLogLayer),
    Layer.provideMerge(TestDatabase),
  );

  /** Runs `effect` on a `TestClock` set to `START`. */
  const runBounded = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof layer>>): Promise<A> =>
    Effect.runPromise(
      Effect.andThen(TestClock.setTime(START), effect).pipe(
        Effect.provide(layer),
        Effect.provide(TestClock.layer()),
        Effect.orDie,
      ),
    );

  /** Stores an enabled workflow whose start trigger `a` runs under `BOUND`. Returns the key of `a`. */
  const storeBoundedTrigger = inTransaction(
    Effect.gen(function* () {
      const workflows = yield* workflowRepository;
      const stored = yield* workflows.insert(
        { source: "name: Bounded\nsteps: []\n", definition: { name: "Bounded", steps: [] } },
        SAVED_AT,
      );
      yield* workflows.reconcileTriggers(
        stored.id,
        [declareStartTrigger("a", { spawnBound: BOUND })],
        SAVED_AT,
      );
      yield* workflows.update(stored.id, { enabled: true }, SAVED_AT);
      return { workflowId: stored.id, triggerId: "a" };
    }),
  );

  /** Resumes a trigger as `trigger.resume` does, keeping the events it holds. */
  const resume = (key: TriggerKey) =>
    inTransaction(
      Effect.gen(function* () {
        const workflows = yield* workflowRepository;
        const effects = yield* triggerEffectRepository;
        yield* workflows.setTriggerStatus(key, { status: "active" }, SAVED_AT);
        yield* effects.recordHeldAtResume(key);
      }),
    );

  /** Pauses a trigger manually, as `trigger.pause` does. */
  const pauseManually = (key: TriggerKey) =>
    inTransaction(
      Effect.gen(function* () {
        const workflows = yield* workflowRepository;
        const effects = yield* triggerEffectRepository;
        yield* workflows.setTriggerStatus(key, { status: "paused", pausedBy: "manual" }, SAVED_AT);
        yield* effects.holdPending(key);
      }),
    );

  /**
   * Appends a new event and records trigger `a`'s match on it, as the event
   * router does. Returns the event's id.
   */
  const matchNewEvent = (key: TriggerKey) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = new Date(yield* Clock.currentTimeMillis).toISOString();
      const [{ count } = { count: 0 }] = yield* sql<{ readonly count: number }>`
        SELECT count(*) AS count FROM events`;
      yield* inTransaction(
        appendCronTickEvent(
          sql,
          {
            ...key,
            scheduledFor: `2026-01-01T00:00:${String(count).padStart(2, "0")}.000Z`,
            previousFiredAt: null,
          },
          now,
        ),
      );
      const [row] = yield* sql<{ readonly id: number }>`SELECT max(id) AS id FROM events`;
      return yield* matchEvent(key, row!.id);
    });

  /** Records trigger `a`'s match on the event `eventId`. Returns the event's id. */
  const matchEvent = (key: TriggerKey, eventId: number) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const triggerEffects = yield* TriggerEffects;
      const routable = yield* triggerEffects.listRoutableStartTriggers();
      const trigger = routable.find((candidate) => candidate.triggerId === key.triggerId)!;
      const event = Option.getOrThrow(yield* readPipelineEvent(sql, eventId));
      yield* withTransaction(sql, triggerEffects.recordMatch(trigger, event, {}));
      return eventId;
    });

  /** Does what the delivery does on one tick: moves held events to pending, then starts every pending run. */
  const deliver = Effect.gen(function* () {
    const triggerEffects = yield* TriggerEffects;
    yield* triggerEffects.promoteHeldEvents();
    for (const id of yield* triggerEffects.listPendingIds()) yield* triggerEffects.startRun(id);
  });

  /** Returns the state of every trigger effect, in the order they were written. */
  const readStates = Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<{ readonly state: string }>`SELECT state FROM trigger_effects ORDER BY id`,
      (rows) => rows.map((row) => row.state),
    ),
  );

  /** Returns the event id and start time of every spawned effect, in the order they started. */
  const readSpawned = Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql<{ readonly event_id: number; readonly spawned_at: string }>`
      SELECT event_id, spawned_at FROM trigger_effects WHERE state = 'spawned'
      ORDER BY spawned_at, id`,
  );

  /** Reads trigger `a` as the API does. */
  const readBoundedTrigger = (key: TriggerKey) =>
    Effect.gen(function* () {
      const workflows = yield* workflowRepository;
      const now = new Date(yield* Clock.currentTimeMillis).toISOString();
      return Option.getOrThrow(yield* workflows.readTrigger(key, DEFAULT_SPAWN_BOUND, now));
    });

  /** Returns the kind and status of every notification. */
  const readNotifications = Effect.flatMap(
    SqlClient.SqlClient,
    (sql) =>
      sql<{ readonly kind: string; readonly status: string }>`
      SELECT kind, status FROM notifications ORDER BY created_at, id`,
  );

  /** Moves the clock on by `seconds`. */
  const wait = (seconds: number) => TestClock.adjust(Duration.seconds(seconds));

  /**
   * Trips the breaker of a new bounded trigger with four matches, starts the
   * two runs the window has room for, and resumes the trigger with the other
   * two still held. Returns the trigger's key.
   */
  const tripAndResume = Effect.gen(function* () {
    const key = yield* storeBoundedTrigger;
    for (let index = 0; index < 4; index++) yield* matchNewEvent(key);
    yield* deliver;
    yield* resume(key);
    return key;
  });

  /** Sets or clears the invalid mark of the workflow, as the validity check does. */
  const markInvalid = (workflowId: string, invalid: boolean) =>
    Effect.flatMap(SqlClient.SqlClient, (sql) =>
      withTransaction(
        sql,
        sql`
        UPDATE workflows SET invalid_since = ${invalid ? SAVED_AT : null}
        WHERE id = ${uuidFromString(workflowId)}`,
      ),
    );

  it("counts pending matches within the bound, announces derived updates, ignores duplicate routing and stale manual pauses, and trips the breaker once over the bound", async () => {
    const { listener, announced } = buildAnnouncementRecorder();
    const within = await runBounded(
      Effect.gen(function* () {
        const key = yield* storeBoundedTrigger;
        yield* matchNewEvent(key);
        const second = yield* matchNewEvent(key);
        // Re-routing an already-matched event does not trip the breaker.
        yield* matchEvent(key, second);
        return {
          workflowId: key.workflowId,
          states: yield* readStates,
          trigger: yield* readBoundedTrigger(key),
          notifications: yield* readNotifications,
        };
      }).pipe(Effect.provide(listener)),
    );
    expect(within.states).toEqual(["pending", "pending"]);
    expect(within.trigger).toMatchObject({
      status: "active",
      spawnBound: { ...BOUND, isDefault: false },
      runsInWindow: 2,
      heldCount: 0,
    });
    expect(within.notifications).toEqual([]);
    expect(announced).toContainEqual({
      _tag: "record",
      topic: "workflow",
      id: within.workflowId,
      kind: "updated",
      derived: true,
    });

    const tripped = await runBounded(
      Effect.gen(function* () {
        const key = yield* storeBoundedTrigger;
        for (let index = 0; index < 4; index++) yield* matchNewEvent(key);
        return {
          states: yield* readStates,
          trigger: yield* readBoundedTrigger(key),
          notifications: yield* readNotifications,
          paused: yield* readEventsOfKind("trigger.paused"),
        };
      }),
    );
    expect(tripped.states).toEqual(["pending", "pending", "held", "held"]);
    expect(tripped.trigger).toMatchObject({
      status: "paused",
      pausedBy: "breaker",
      runsInWindow: 2,
      heldCount: 2,
    });
    expect(tripped.notifications).toEqual([{ kind: "core.breaker-tripped", status: "open" }]);
    expect(tripped.paused).toHaveLength(1);
    expect(tripped.paused[0]).toMatchObject({
      actor: "system",
      payload: { workflowId: tripped.trigger.workflowId, triggerId: "a", pausedBy: "breaker" },
    });

    const manualPauseRace = await runBounded(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const workflows = yield* workflowRepository;
        const triggerEffects = yield* TriggerEffects;
        const key = yield* storeBoundedTrigger;
        const [trigger] = yield* triggerEffects.listRoutableStartTriggers();
        yield* inTransaction(
          workflows.setTriggerStatus(key, { status: "paused", pausedBy: "manual" }, SAVED_AT),
        );
        yield* inTransaction(
          appendCronTickEvent(
            sql,
            { ...key, scheduledFor: MATCHED_AT, previousFiredAt: null },
            MATCHED_AT,
          ),
        );
        const [row] = yield* sql<{ readonly id: number }>`SELECT max(id) AS id FROM events`;
        const event = Option.getOrThrow(yield* readPipelineEvent(sql, row!.id));
        yield* inTransaction(triggerEffects.recordMatch(trigger!, event, {}));
        return yield* readStates;
      }),
    );
    expect(manualPauseRace).toEqual([]);
  });

  it("ages runs out of the window on exact millisecond boundaries and drains held events oldest-first after resume", async () => {
    const boundary = await runBounded(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const effects = yield* triggerEffectRepository;
        const key = yield* storeBoundedTrigger;
        const now = new Date(START).toISOString();
        const [row] = yield* sql<{ readonly start: string }>`
          SELECT ${buildWindowStart(sql, DEFAULT_SPAWN_BOUND, now)} AS start
          FROM triggers WHERE trigger_id = 'a'`;
        yield* matchNewEvent(key);
        yield* matchNewEvent(key);
        const [atStart, justAfter] = yield* effects.listPendingIds();
        yield* inTransaction(
          effects.markSpawned(atStart!, RUN_ID, new Date(START - 3_600_000).toISOString()),
        );
        yield* inTransaction(
          effects.markSpawned(
            justAfter!,
            "0199e0e7-0000-7000-8000-00000000e002",
            new Date(START - 3_599_999).toISOString(),
          ),
        );
        return { start: row!.start, trigger: yield* readBoundedTrigger(key) };
      }),
    );
    expect(boundary.start).toBe(new Date(START - 3_600_000).toISOString());
    expect(boundary.trigger).toMatchObject({ runsInWindow: 1 });

    const aged = await runBounded(
      Effect.gen(function* () {
        const key = yield* storeBoundedTrigger;
        yield* matchNewEvent(key);
        yield* matchNewEvent(key);
        yield* deliver;
        const before = yield* readBoundedTrigger(key);
        yield* wait(3601);
        yield* matchNewEvent(key);
        return { before, after: yield* readBoundedTrigger(key) };
      }),
    );
    expect(aged.before).toMatchObject({ runsInWindow: 2, heldCount: 0 });
    expect(aged.after).toMatchObject({ status: "active", runsInWindow: 1, heldCount: 0 });

    const drained = await runBounded(
      Effect.gen(function* () {
        const key = yield* storeBoundedTrigger;
        const events: Array<number> = [];
        for (let index = 0; index < 4; index++) events.push(yield* matchNewEvent(key));
        yield* deliver;
        const whilePaused = yield* readStates;

        yield* resume(key);
        events.push(yield* matchNewEvent(key));
        yield* deliver;
        const resumedInFullWindow = yield* readStates;

        yield* wait(3601);
        yield* deliver;
        const afterOneWindow = yield* readStates;
        const midway = yield* readBoundedTrigger(key);

        yield* wait(3601);
        yield* deliver;
        return {
          events,
          whilePaused,
          resumedInFullWindow,
          afterOneWindow,
          midway,
          trigger: yield* readBoundedTrigger(key),
          spawned: yield* readSpawned,
          notifications: yield* readNotifications,
        };
      }),
    );
    expect(drained.whilePaused).toEqual(["spawned", "spawned", "held", "held"]);
    expect(drained.resumedInFullWindow).toEqual(["spawned", "spawned", "held", "held", "held"]);
    expect(drained.afterOneWindow).toEqual(["spawned", "spawned", "spawned", "spawned", "held"]);
    expect(drained.midway).toMatchObject({ status: "active", runsInWindow: 2, heldCount: 1 });
    expect(drained.trigger).toMatchObject({ status: "active", heldCount: 0 });
    expect(drained.spawned.map((row) => row.event_id)).toEqual(drained.events);
    expect(drained.notifications).toEqual([{ kind: "core.breaker-tripped", status: "open" }]);
  });

  it("holds matches on manual pause, disabled workflow, and invalid workflow, and discards held events on trigger kind change", async () => {
    const manualOnBreaker = await runBounded(
      Effect.gen(function* () {
        const key = yield* storeBoundedTrigger;
        for (let index = 0; index < 3; index++) yield* matchNewEvent(key);
        yield* pauseManually(key);
        yield* wait(3601);
        yield* deliver;
        return yield* readStates;
      }),
    );
    expect(manualOnBreaker).toEqual(["held", "held", "held"]);

    const manualOnPromoted = await runBounded(
      Effect.gen(function* () {
        const triggerEffects = yield* TriggerEffects;
        const key = yield* tripAndResume;
        yield* wait(3601);
        yield* triggerEffects.promoteHeldEvents();
        const promoted = yield* readStates;
        yield* pauseManually(key);
        yield* deliver;
        return { promoted, afterPause: yield* readStates };
      }),
    );
    expect(manualOnPromoted.promoted).toEqual(["spawned", "spawned", "pending", "pending"]);
    expect(manualOnPromoted.afterPause).toEqual(["spawned", "spawned", "held", "held"]);

    const disabledWorkflow = await runBounded(
      Effect.gen(function* () {
        const workflows = yield* workflowRepository;
        const key = yield* storeBoundedTrigger;
        for (let index = 0; index < 4; index++) yield* matchNewEvent(key);
        yield* deliver;
        yield* inTransaction(workflows.update(key.workflowId, { enabled: false }, SAVED_AT));
        yield* resume(key);
        yield* wait(3601);
        yield* deliver;
        const whileDisabled = yield* readStates;
        yield* inTransaction(workflows.update(key.workflowId, { enabled: true }, SAVED_AT));
        yield* deliver;
        return { whileDisabled, afterEnable: yield* readStates };
      }),
    );
    expect(disabledWorkflow.whileDisabled).toEqual(["spawned", "spawned", "held", "held"]);
    expect(disabledWorkflow.afterEnable).toEqual(["spawned", "spawned", "spawned", "spawned"]);

    const invalidWorkflow = await runBounded(
      Effect.gen(function* () {
        const triggerEffects = yield* TriggerEffects;
        const key = yield* storeBoundedTrigger;
        yield* matchNewEvent(key);
        yield* matchNewEvent(key);
        yield* markInvalid(key.workflowId, true);
        const listedWhileInvalid = yield* triggerEffects.listPendingIds();
        yield* deliver;
        const whileInvalid = yield* readStates;
        yield* markInvalid(key.workflowId, false);
        yield* deliver;
        return { listedWhileInvalid, whileInvalid, afterFix: yield* readStates };
      }),
    );
    expect(invalidWorkflow.listedWhileInvalid).toEqual([]);
    expect(invalidWorkflow.whileInvalid).toEqual(["pending", "pending"]);
    expect(invalidWorkflow.afterFix).toEqual(["spawned", "spawned"]);

    const kindChanged = await runBounded(
      Effect.gen(function* () {
        const workflows = yield* workflowRepository;
        const key = yield* storeBoundedTrigger;
        for (let index = 0; index < 3; index++) yield* matchNewEvent(key);
        yield* inTransaction(
          workflows.reconcileTriggers(
            key.workflowId,
            [declareStartTrigger("a", { kind: "signal" })],
            SAVED_AT,
          ),
        );
        return yield* readStates;
      }),
    );
    expect(kindChanged).toEqual(["pending", "pending", "discarded"]);
  });

  it("handles post-resume steady inflow, lowered spawn bounds, and re-tripping on held-count growth", async () => {
    const steady = await runBounded(
      Effect.gen(function* () {
        const key = yield* tripAndResume;
        for (let window = 0; window < 3; window++) {
          yield* wait(3601);
          yield* matchNewEvent(key);
          yield* matchNewEvent(key);
          yield* deliver;
        }
        return {
          trigger: yield* readBoundedTrigger(key),
          paused: yield* readEventsOfKind("trigger.paused"),
        };
      }),
    );
    expect(steady.trigger).toMatchObject({ status: "active", heldCount: 2 });
    expect(steady.paused).toHaveLength(1);

    const lowered = await runBounded(
      Effect.gen(function* () {
        const workflows = yield* workflowRepository;
        const key = yield* storeBoundedTrigger;
        yield* matchNewEvent(key);
        yield* matchNewEvent(key);
        yield* inTransaction(
          workflows.reconcileTriggers(
            key.workflowId,
            [declareStartTrigger("a", { spawnBound: { maxRuns: 1, windowSeconds: 3600 } })],
            SAVED_AT,
          ),
        );
        yield* deliver;
        const afterSave = { states: yield* readStates, trigger: yield* readBoundedTrigger(key) };
        yield* matchNewEvent(key);
        const afterMatch = yield* readBoundedTrigger(key);
        yield* wait(3601);
        yield* deliver;
        return { afterSave, afterMatch, afterWindow: yield* readStates };
      }),
    );
    expect(lowered.afterSave.states).toEqual(["spawned", "held"]);
    expect(lowered.afterSave.trigger).toMatchObject({
      status: "active",
      runsInWindow: 1,
      heldCount: 1,
    });
    expect(lowered.afterMatch).toMatchObject({ status: "active", heldCount: 2 });
    expect(lowered.afterWindow).toEqual(["spawned", "spawned", "held"]);

    const retripped = await runBounded(
      Effect.gen(function* () {
        const key = yield* tripAndResume;
        yield* wait(3601);
        for (let index = 0; index < 4; index++) yield* matchNewEvent(key);
        return {
          states: yield* readStates,
          trigger: yield* readBoundedTrigger(key),
          paused: yield* readEventsOfKind("trigger.paused"),
        };
      }),
    );
    expect(retripped.states).toEqual([
      "spawned",
      "spawned",
      "held",
      "held",
      "held",
      "held",
      "held",
      "held",
    ]);
    expect(retripped.trigger).toMatchObject({
      status: "paused",
      pausedBy: "breaker",
      heldCount: 6,
    });
    expect(retripped.paused).toHaveLength(2);
  });
});

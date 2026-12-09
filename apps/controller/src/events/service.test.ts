/**
 * Tests `event.query` on a migrated test database: its filters, the set
 * of events Intake shows, the facts each event carries, the security entries
 * it hides, and the query plans of the filters and the facts that read other
 * tables.
 *
 * Every row is written with plain SQL, because the events domain cannot
 * import the domains that own these tables. The plugins' settings come from a
 * stub of the `PluginIntake` port, as the plugins domain does not run here.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";
import type { IntakeOverrides, IntakeSettings } from "@hercule/contract";
import { CurrentActor, type Actor } from "../actor";
import { inTransaction, TestDatabase } from "../db/testing";
import { uuidFromString, withTransaction } from "../db";
import { PluginIntake } from "../intake-settings";
import { SECURITY_KINDS } from "./audit-log";
import { EventKindCatalog } from "./catalog";
import { EventService, EventServiceLayer, type QueryInput } from "./service";

const AT = "2026-10-11T10:00:00.000Z";
const LATER = "2026-10-12T10:00:00.000Z";

/** What the stubbed plugins give at their own level: each plugin's event kinds and whether each is on. */
const PLUGIN_LEVELS: Readonly<Record<string, Readonly<Record<string, boolean>>>> = {
  acme: { "acme.thing.opened": true, "acme.thing.noisy": false },
  other: { "other.thing.opened": true },
};

const buildPluginLevel = (pluginId: string): IntakeSettings => ({
  eventKinds: Object.entries(PLUGIN_LEVELS[pluginId] ?? {}).map(([kind, on]) => ({
    kind,
    description: kind,
    on,
    level: "default",
  })),
  signalKinds: [],
});

const PluginIntakeStub = Layer.mock(PluginIntake)({
  read: (pluginId) => Effect.succeed(buildPluginLevel(pluginId)),
});

const layer = EventServiceLayer.pipe(
  Layer.provide(PluginIntakeStub),
  Layer.provide(Layer.mock(EventKindCatalog)({})),
  Layer.provideMerge(TestDatabase),
);

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

const buildSessionActor = (grants: ReadonlyArray<"event.read" | "event.audit">): Actor => ({
  _tag: "session",
  sessionId: "0199e0e7-0000-7000-8000-00000000b501",
  profileId: "0199e0e7-0000-7000-8000-00000000d001",
  grants: [...grants],
  profileGrants: [...grants],
  assistantId: null,
  agentId: null,
});

type Deps = EventService | SqlClient.SqlClient;

const run = <A, E>(effect: Effect.Effect<A, E, Deps>, actor: Actor = USER): Promise<A> =>
  Effect.runPromise(Effect.provide(Effect.provideService(effect, CurrentActor, actor), layer));

/** Returns the id written as a UUID: `n` in the last digits. */
const idOf = (n: number): string => `0199e0e7-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

const bytesOf = (n: number): Uint8Array => uuidFromString(idOf(n));

let counter = 0;

interface NewEvent {
  readonly source?: string;
  readonly connection?: number;
  readonly kind?: string;
  readonly title?: string;
  readonly author?: string;
  /** The runner the event is about, as `idOf` spells it. */
  readonly runner?: number;
}

/** Writes one event and returns its position in the log. */
const insertEvent = (event: NewEvent = {}) =>
  inTransaction(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      counter += 1;
      const rows = yield* sql<{ readonly id: number }>`
      INSERT INTO events (source, connection_id, system, kind, occurred_at, received_at,
                          dedup_key, payload, title, author, runner_id)
      VALUES (${event.source ?? "acme"},
              ${event.connection === undefined ? null : bytesOf(event.connection)},
              'acme', ${event.kind ?? "acme.thing.opened"}, ${AT}, ${AT},
              ${`key-${String(counter)}`}, '{}', ${event.title ?? null}, ${event.author ?? null},
              ${event.runner === undefined ? null : bytesOf(event.runner)})
      RETURNING id`;
      return rows[0]!.id;
    }),
  );

const insertPlugin = (pluginId: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    withTransaction(
      sql,
      sql`INSERT INTO plugins (id, enabled, config, created_at, updated_at)
        VALUES (${pluginId}, 1, '{}', ${AT}, ${AT})`,
    ),
  );

const insertConnection = (n: number, pluginId: string, intake: IntakeOverrides) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    withTransaction(
      sql,
      sql`INSERT INTO connections (id, plugin_id, type, label, display_name, account_id, status,
                                 labels, config, intake, created_at, updated_at)
        VALUES (${bytesOf(n)}, ${pluginId}, ${`${pluginId}/${pluginId}`}, 'L', 'D', ${`a-${String(n)}`},
                'connected', '[]', '{}', ${JSON.stringify(intake)}, ${AT}, ${AT})`,
    ),
  );

const deleteConnection = (n: number) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    withTransaction(sql, sql`DELETE FROM connections WHERE id = ${bytesOf(n)}`),
  );

interface NewSignal {
  readonly kind: string;
  readonly title?: string;
  readonly eventIds?: ReadonlyArray<number>;
  readonly resolution?: { readonly eventId?: number; readonly outcome: string };
  readonly createdAt?: string;
}

/** Writes one signal with its `signal_events` rows. */
const insertSignal = (n: number, signal: NewSignal) =>
  inTransaction(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const resolution =
        signal.resolution === undefined
          ? null
          : JSON.stringify({
              kind: "decided",
              actor: "user",
              origin: "user",
              at: AT,
              ...signal.resolution,
            });
      yield* sql`
      INSERT INTO signals (id, kind, origin, title, priority, blocks, actions, match, status,
                           resolution, created_at)
      VALUES (${bytesOf(n)}, ${signal.kind}, '{}', ${signal.title ?? `Signal ${String(n)}`},
              'normal', '[]', '[]', '{}', ${resolution === null ? "open" : "resolved"},
              ${resolution}, ${signal.createdAt ?? AT})`;
      for (const eventId of signal.eventIds ?? []) {
        yield* sql`INSERT INTO signal_events (signal_id, event_id) VALUES (${bytesOf(n)}, ${eventId})`;
      }
    }),
  );

/** Writes a Subscription held by the session or the run with the id `holderId`. */
const insertSubscription = (
  n: number,
  holderKind: "session" | "run",
  holderId: number,
  options: { readonly triggerId?: string; readonly ended?: boolean } = {},
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    withTransaction(
      sql,
      sql`
      INSERT INTO subscriptions (id, holder_kind, holder_id, target, condition, created_at,
                                 ended_at, actor)
      VALUES (${bytesOf(n)}, ${holderKind}, ${bytesOf(holderId)},
              ${JSON.stringify({ kind: "signal", triggerId: options.triggerId ?? "t" })}, 'true',
              ${AT}, ${options.ended === true ? LATER : null}, 'user')`,
    ),
  );

const insertRun = (n: number) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    withTransaction(
      sql,
      sql`
      INSERT INTO runs (id, plan, inputs, origin, status, created_at)
      VALUES (${bytesOf(n)}, '{"name":"Nightly"}', '{}', '{}', 'running', ${AT})`,
    ),
  );

/** Records that a session queued the event as an input from the Subscription. */
const insertSessionInput = (
  n: number,
  sessionId: number,
  subscriptionId: number,
  eventId: number,
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    withTransaction(
      sql,
      sql`
      INSERT INTO session_inputs (id, session_id, source, actor, text, status, created_at,
                                  subscription_id, event_id)
      VALUES (${bytesOf(n)}, ${bytesOf(sessionId)}, 'subscription', 'user', 'x', 'queued', ${AT},
              ${bytesOf(subscriptionId)}, ${eventId})`,
    ),
  );

/** Records that a run's trigger started a step for the event. */
const insertRunStep = (runId: number, stepId: string, eventId: number) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    withTransaction(
      sql,
      sql`
      INSERT INTO run_steps (run_id, step_id, iteration, status, created_at, event_id)
      VALUES (${bytesOf(runId)}, ${stepId}, 1, 'completed', ${AT}, ${eventId})`,
    ),
  );

/** Records that the Ignore Rule `ruleId` caught the event, with a copy of `ruleText`. */
const insertIgnoreRuleCatch = (
  eventId: number,
  ruleId: number,
  ruleText: string,
  kind = "acme/asked",
  at = AT,
) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    withTransaction(
      sql,
      sql`
      INSERT INTO ignore_rule_catches (event_id, rule_id, kind, rule_text, at)
      VALUES (${eventId}, ${bytesOf(ruleId)}, ${kind}, ${ruleText}, ${at})`,
    ),
  );

/** Returns the ids of the events a query returns, in the order returned. */
const queryIds = (input: QueryInput = {}) =>
  Effect.gen(function* () {
    const events = yield* EventService;
    const page = yield* events.query(input);
    return page.items.map((item) => item.id);
  });

describe("event.query facts", () => {
  it("lists signals oldest-first (excluding resolution-only) and live Subscriptions (excluding ended), or empty lists when none", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const plainId = yield* insertEvent();
        const eventId = yield* insertEvent();
        yield* insertSignal(1, {
          kind: "acme/asked",
          title: "Review it",
          eventIds: [eventId],
          createdAt: "2026-10-11T10:00:00.000Z",
        });
        yield* insertSignal(2, {
          kind: "unsure",
          title: "Done already",
          eventIds: [eventId],
          resolution: { outcome: "Replied" },
          createdAt: "2026-10-11T11:00:00.000Z",
        });
        // A signal the event only ended does not name it.
        yield* insertSignal(3, {
          kind: "acme/asked",
          resolution: { eventId, outcome: "Merged" },
        });
        yield* insertSubscription(30, "session", 20);
        yield* insertSessionInput(40, 20, 30, eventId);
        yield* insertSubscription(31, "session", 20, { ended: true });
        yield* insertSessionInput(41, 20, 31, eventId);
        yield* insertRun(50);
        yield* insertSubscription(60, "run", 50, { triggerId: "wanted" });
        yield* insertSubscription(61, "run", 50, { triggerId: "unrelated" });
        yield* insertRunStep(50, "wanted", eventId);

        const events = yield* EventService;
        const items = (yield* events.query({})).items;
        return {
          rich: items.find((item) => item.id === eventId)!,
          plain: items.find((item) => item.id === plainId)!,
        };
      }),
    );

    expect(outcome.rich.signals).toEqual([
      { signalId: idOf(1), kind: "acme/asked", status: "open", title: "Review it" },
      {
        signalId: idOf(2),
        kind: "unsure",
        status: "resolved",
        title: "Done already",
        outcome: "Replied",
      },
    ]);
    expect(outcome.rich.knownBy).toEqual([
      { subscriptionId: idOf(30), holder: { kind: "session", id: idOf(20) } },
      { subscriptionId: idOf(60), holder: { kind: "run", id: idOf(50) } },
    ]);
    expect(outcome.plain).toMatchObject({ signals: [], knownBy: [] });
  });

  it("reads each kind of fact with one query, whatever the size of the page", async () => {
    const statements = await run(
      Effect.gen(function* () {
        for (let index = 0; index < 5; index += 1) {
          const eventId = yield* insertEvent();
          yield* insertSignal(index + 1, { kind: "acme/asked", eventIds: [eventId] });
        }
        const compiled: Array<string> = [];
        const events = yield* EventService;
        yield* events.query({}).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              compiled.push(statement.compile()[0]);
              return statement;
            }),
          ),
        );
        return compiled;
      }),
    );
    // The page, then one query for the signals and one for the Subscriptions.
    expect(statements).toHaveLength(3);
    expect(statements.filter((text) => text.includes("signal_events"))).toHaveLength(1);
  });
});

describe("event.query filters", () => {
  it("searches title/author newest-first with paging, accent folding, and empty punctuation queries", async () => {
    const decomposed = "re\u0301sume\u0301";
    const composed = "r\u00e9sum\u00e9";
    const outcome = await run(
      Effect.gen(function* () {
        const events = yield* EventService;
        const a = yield* insertEvent({ title: "Login page crashes" });
        yield* insertEvent({ title: "Unrelated" });
        const b = yield* insertEvent({ title: "Fix the login form" });
        const c = yield* insertEvent({ author: "Logina" });
        const d = yield* insertEvent({ title: "LOGIN broken" });
        const r1 = yield* insertEvent({ title: `My ${decomposed} draft` });
        const r2 = yield* insertEvent({ title: `Your ${composed} draft` });

        const first = yield* events.query({ text: "login", limit: 2 });
        const second = yield* events.query({ text: "login", limit: 2, cursor: first.nextCursor! });
        return {
          firstPage: first.items.map((item) => item.id),
          secondPage: second.items.map((item) => item.id),
          loginExpected: [d, b, a, c],
          punctuation: yield* queryIds({ text: "!!!" }),
          byDecomposed: yield* queryIds({ text: decomposed }),
          byComposed: yield* queryIds({ text: composed }),
          byPlain: yield* queryIds({ text: "resume" }),
          resumeExpected: [r2, r1],
        };
      }),
    );

    expect(outcome.firstPage).toEqual([outcome.loginExpected[0], outcome.loginExpected[1]]);
    expect(outcome.secondPage).toEqual([outcome.loginExpected[2]]);
    expect(outcome.punctuation).toEqual([]);
    expect(outcome.byDecomposed).toEqual(outcome.resumeExpected);
    expect(outcome.byComposed).toEqual(outcome.resumeExpected);
    expect(outcome.byPlain).toEqual(outcome.resumeExpected);
  });

  it("filters by source, runnerId (with paging and empty results), and combines filters with AND", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const events = yield* EventService;
        const r1a = yield* insertEvent({ runner: 1, source: "acme", title: "pager alert" });
        yield* insertEvent({ runner: 2, source: "manual", title: "pager alert" });
        const r1b = yield* insertEvent({ runner: 1, source: "acme", title: "calm" });
        const manual = yield* insertEvent({ source: "manual" });
        const r1c = yield* insertEvent({ runner: 1 });
        yield* insertSignal(1, { kind: "acme/asked", eventIds: [r1a] });

        const firstRunner = yield* events.query({ runnerId: idOf(1), limit: 2 });
        const secondRunner = yield* events.query({
          runnerId: idOf(1),
          limit: 2,
          cursor: firstRunner.nextCursor!,
        });
        return {
          r1a,
          r1b,
          r1c,
          manual,
          bySource: yield* queryIds({ source: "manual" }),
          firstRunner: firstRunner.items.map((i) => i.id),
          secondRunner: secondRunner.items.map((i) => i.id),
          emptyRunner: yield* queryIds({ runnerId: idOf(9) }),
          combined: yield* queryIds({ source: "acme", text: "pager", intake: true }),
        };
      }),
    );

    expect(outcome.bySource).toContain(outcome.manual);
    expect(outcome.firstRunner).toEqual([outcome.r1c, outcome.r1b]);
    expect(outcome.secondRunner).toEqual([outcome.r1a]);
    expect(outcome.emptyRunner).toEqual([]);
    expect(outcome.combined).toEqual([outcome.r1a]);
  });
});

describe("event.query intake", () => {
  const NONE: IntakeOverrides = { eventKinds: {}, signalKinds: {} };

  it("respects plugin defaults, connection overrides, deleted-connection fallback, and excludes non-connection/manual/unknown events", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        yield* insertPlugin("acme");
        yield* insertConnection(1, "acme", {
          eventKinds: { "acme.thing.noisy": true, "acme.thing.opened": false },
          signalKinds: {},
        });
        yield* insertConnection(2, "acme", NONE);

        const c1Opened = yield* insertEvent({ connection: 1, kind: "acme.thing.opened" });
        const c1Noisy = yield* insertEvent({ connection: 1, kind: "acme.thing.noisy" });
        const c2Opened = yield* insertEvent({ connection: 2, kind: "acme.thing.opened" });
        yield* insertEvent({ connection: 2, kind: "acme.thing.noisy" });
        // Excluded: no connection, manual, unknown plugin.
        yield* insertEvent({ kind: "acme.thing.opened" });
        yield* insertEvent({ source: "manual", connection: 2, kind: "acme.thing.opened" });
        yield* insertEvent({ source: "ghost", connection: 3, kind: "ghost.thing.opened" });

        const beforeDelete = yield* queryIds({ intake: true });
        yield* deleteConnection(1);
        const afterDelete = yield* queryIds({ intake: true });
        const allNoIntake = yield* queryIds({});
        const allIntakeFalse = yield* queryIds({ intake: false });

        return {
          c1Opened,
          c1Noisy,
          c2Opened,
          beforeDelete,
          afterDelete,
          allNoIntake,
          allIntakeFalse,
        };
      }),
    );

    expect(outcome.beforeDelete).toEqual([outcome.c2Opened, outcome.c1Noisy]);
    // After deleting connection 1, c1Opened falls back to plugin default (on) and c1Noisy falls back to off.
    expect(outcome.afterDelete).toEqual([outcome.c2Opened, outcome.c1Opened]);
    expect(outcome.allNoIntake).toHaveLength(7);
    expect(outcome.allIntakeFalse).toHaveLength(7);
  });

  it("includes events caught by an Ignore Rule or linked to a signal even when their kind is off", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        yield* insertPlugin("acme");
        yield* insertConnection(1, "acme", NONE);
        const caught = yield* insertEvent({ connection: 1, kind: "acme.thing.noisy" });
        const raised = yield* insertEvent({ connection: 1, kind: "acme.thing.noisy" });
        const evidence = yield* insertEvent({ kind: "acme.thing.noisy" });
        const ended = yield* insertEvent({ connection: 1, kind: "acme.thing.noisy" });
        yield* insertEvent({ connection: 1, kind: "acme.thing.noisy" });

        yield* insertIgnoreRuleCatch(caught, 5, "Asked · Author bot");
        yield* insertSignal(1, { kind: "acme/asked", eventIds: [raised] });
        yield* insertSignal(2, { kind: "unsure", eventIds: [evidence] });
        yield* insertSignal(3, {
          kind: "acme/asked",
          resolution: { eventId: ended, outcome: "Merged" },
        });
        return {
          found: yield* queryIds({ intake: true }),
          expected: [ended, evidence, raised, caught],
        };
      }),
    );
    expect(outcome.found).toEqual(outcome.expected);
  });
});

describe("event.query security entries", () => {
  const SECURITY_KIND = SECURITY_KINDS[0]!;

  const arrangeSecurityEntry = Effect.gen(function* () {
    yield* insertPlugin("acme");
    yield* insertConnection(1, "acme", { eventKinds: { [SECURITY_KIND]: true }, signalKinds: {} });
    const entry = yield* insertEvent({
      source: "acme",
      connection: 1,
      kind: SECURITY_KIND,
      title: "findme",
    });
    const ordinary = yield* insertEvent({ connection: 1, title: "findme" });
    yield* insertSignal(1, { kind: "acme/asked", eventIds: [entry, ordinary] });
    return { entry, ordinary };
  });

  const FILTERS: ReadonlyArray<readonly [string, QueryInput]> = [
    ["intake", { intake: true }],
    ["text", { text: "findme" }],
    ["source", { source: "acme" }],
    ["all of them", { intake: true, text: "findme", source: "acme" }],
  ];

  it("hides security entries from sessions without event.audit across all filters, and shows them to users and event.audit sessions", async () => {
    const outcome = await run(
      Effect.gen(function* () {
        const arranged = yield* arrangeSecurityEntry;
        const asUser: Record<string, ReadonlyArray<number>> = {};
        const asReadOnly: Record<string, ReadonlyArray<number>> = {};
        for (const [name, filter] of FILTERS) {
          asUser[name] = yield* queryIds(filter);
          asReadOnly[name] = yield* Effect.provideService(
            queryIds(filter),
            CurrentActor,
            buildSessionActor(["event.read"]),
          );
        }
        const asAuditSession = yield* Effect.provideService(
          queryIds({ intake: true }),
          CurrentActor,
          buildSessionActor(["event.read", "event.audit"]),
        );
        return { arranged, asUser, asReadOnly, asAuditSession };
      }),
    );

    const both = [outcome.arranged.ordinary, outcome.arranged.entry].sort((a, b) => b - a);
    for (const [name] of FILTERS) {
      expect(outcome.asReadOnly[name], `read-only ${name}`).toEqual([outcome.arranged.ordinary]);
      expect(outcome.asUser[name], `user ${name}`).toEqual(both);
    }
    expect(outcome.asAuditSession).toContain(outcome.arranged.entry);
  });
});

/**
 * Returns SQLite's plan for every statement `event.query` sends for `input`,
 * in the order sent, each as its steps joined with " / ". The statements are
 * captured as the service builds them, so the plans are the plans of the real
 * queries. `arrange` writes rows first. An empty database is enough otherwise:
 * with no statistics gathered by `ANALYZE`, SQLite chooses a plan without
 * regard to table sizes.
 */
const explainQuery = (
  input: QueryInput,
  arrange: Effect.Effect<unknown, unknown, SqlClient.SqlClient> = Effect.void,
) =>
  run(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* EventService;
      yield* arrange;
      const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
      yield* events.query(input).pipe(
        Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.sync(() => {
            statements.push(statement.compile());
            return statement;
          }),
        ),
      );
      const plans: Array<string> = [];
      for (const [text, params] of statements) {
        const plan = yield* sql.unsafe<{ readonly detail: string }>(
          `EXPLAIN QUERY PLAN ${text}`,
          params,
        );
        plans.push(plan.map((row) => row.detail).join(" / "));
      }
      return plans;
    }).pipe(Effect.orDie),
  );

/** Returns the plan of the statement that reads the page of events. */
const explainPageQuery = async (input: QueryInput): Promise<string> =>
  (await explainQuery(input))[0]!;

/**
 * Returns the tables a plan reads in full, by the name or alias the plan
 * gives them. `SCAN events` is the page read in id order, and the events
 * index is `SCAN events_fts VIRTUAL TABLE`, which only walks the matches.
 */
const listScans = (plan: string): ReadonlyArray<string> =>
  (plan.match(/SCAN \w+/g) ?? []).filter(
    (scan) => scan !== "SCAN events" && scan !== "SCAN events_fts",
  );

describe("event.query plans", () => {
  it("reads a text search through the full-text index, with a keyset cursor", async () => {
    const first = await run(
      Effect.gen(function* () {
        for (let index = 0; index < 3; index += 1) yield* insertEvent({ title: "login" });
        const events = yield* EventService;
        return (yield* events.query({ text: "login", limit: 1 })).nextCursor!;
      }),
    );
    const plan = await explainPageQuery({ text: "login", limit: 1, cursor: first });
    expect(plan).toContain("SCAN events_fts VIRTUAL TABLE");
    expect(plan).toContain("SEARCH events USING INTEGER PRIMARY KEY");
    expect(listScans(plan)).toEqual([]);
  });

  it("reads the source filter through the events_source index", async () => {
    const plan = await explainPageQuery({ source: "acme" });
    expect(plan).toMatch(/SEARCH events USING (COVERING )?INDEX events_source \(/);
  });

  it("reads the runner filter through the events_runner_id index, without a scan", async () => {
    const plan = await explainPageQuery({ runnerId: idOf(1) });
    expect(plan).toMatch(/SEARCH events USING (COVERING )?INDEX events_runner_id \(/);
    expect(listScans(plan)).toEqual([]);
  });

  it("reads the signals behind an event for the intake filter by listing their event ids", async () => {
    // The switches are read first, so the page of events is the last statement.
    const plan = (await explainQuery({ intake: true })).at(-1)!;
    // Few events have a signal behind them, so each part of the filter reads
    // the index of its own table and never the whole log for it.
    expect(plan).toContain("signal_events_event");
    expect(plan).toContain("signals_resolution_event");
    expect(plan).toContain("ignore_rule_catches");
  });

  it("reads the facts of a page through indexes", async () => {
    const plans = await explainQuery({}, insertEvent());
    // The page, then the signals, then the Subscriptions.
    expect(plans).toHaveLength(3);
    expect(plans.flatMap(listScans)).toEqual([]);
    expect(plans[1]).toContain("signal_events_event");
    expect(plans[2]).toContain("session_inputs_event");
    expect(plans[2]).toContain("run_steps_event");
  });
});

describe("event.countByConnection", () => {
  const NOW = Date.parse("2026-10-17T12:00:00.000Z");
  const HOUR = 60 * 60 * 1000;

  /** Writes one event received `msAgo` milliseconds before `NOW`. */
  const insertEventReceived = (msAgo: number, connection?: number) =>
    inTransaction(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        counter += 1;
        const receivedAt = new Date(NOW - msAgo).toISOString();
        yield* sql`
        INSERT INTO events (source, connection_id, system, kind, occurred_at, received_at,
                            dedup_key, payload)
        VALUES ('acme', ${connection === undefined ? null : bytesOf(connection)}, 'acme',
                'acme.thing.opened', ${receivedAt}, ${receivedAt}, ${`key-${String(counter)}`}, '{}')`;
      }),
    );

  /** Returns 24 hourly counts, oldest first, with the given counts by hours ago. */
  const buildHourly = (byHoursAgo: Readonly<Record<number, number>>): ReadonlyArray<number> =>
    Array.from({ length: 24 }, (_, index) => byHoursAgo[23 - index] ?? 0);

  it("puts each event in the hour it arrived in, an hour's start in that hour, and leaves out 24 hours ago and later than now", async () => {
    const counts = await run(
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW);
        for (const msAgo of [0, 1, HOUR, HOUR + 1, 2 * HOUR - 1, 2 * HOUR, 24 * HOUR - 1]) {
          yield* insertEventReceived(msAgo, 1);
        }
        yield* insertEventReceived(30 * 60 * 1000, 2);
        // Exactly 24 hours ago, a millisecond from now, and through no
        // Connection: none of them is counted.
        yield* insertEventReceived(24 * HOUR, 1);
        yield* insertEventReceived(-1, 1);
        yield* insertEventReceived(10);
        // A Connection whose only event is older than 24 hours has no entry.
        yield* insertEventReceived(25 * HOUR, 3);
        const events = yield* EventService;
        return yield* events.countByConnection();
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(counts.connections).toHaveLength(2);
    expect(counts.connections).toEqual(
      expect.arrayContaining([
        { connectionId: idOf(1), hourly: buildHourly({ 0: 2, 1: 3, 2: 1, 23: 1 }) },
        { connectionId: idOf(2), hourly: buildHourly({ 0: 1 }) },
      ]),
    );
  });

  it("refuses a session without event.read", async () => {
    const refusal = await run(
      Effect.flip(Effect.flatMap(EventService, (events) => events.countByConnection())),
      buildSessionActor([]),
    );
    expect(refusal).toMatchObject({ error: { code: "forbidden" } });
  });

  it("counts from the index alone, without reading the event rows", async () => {
    const plan = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const events = yield* EventService;
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* events.countByConnection().pipe(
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
        return rows.map((row) => row.detail).join(" / ");
      }).pipe(Effect.orDie),
    );
    expect(plan).toMatch(/SEARCH events USING COVERING INDEX events_received_at_connection \(/);
  });
});

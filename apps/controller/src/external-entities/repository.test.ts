/**
 * Tests the External Entities repository against a migrated database, with an
 * invented tracker plugin: tickets (a compact, fast kind), epics (a rich, slow
 * kind) and projects (a place with no card).
 *
 * - what a reconcile stores: first sight, several Connections, which one wins
 *   the shared fields, partial records, access, a deleted Connection
 * - the Inbox: membership, counts, the arrival counter and dismissal; the places and
 *   context above a thing
 * - what a Connection is asked to read (`listWanted`), and failed reads
 * - the sweep that prunes
 *
 * Every body runs in one transaction on a fresh database, as the service runs
 * the repository. Each step passes its own minute, so the time is exact.
 */
import { describe, expect, it } from "vitest";
import { Effect, Option } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Statement from "effect/sql/Statement";
import { MAX_CONTEXT_DEPTH, MAX_CONTEXT_PARENTS, MAX_ENTITY_ANCESTORS } from "@hercule/contract";
import { mintUuid, uuidFromString, uuidToString } from "../db";
import { inTransaction, TestDatabase } from "../db/testing";
import { taskRepository } from "../tasks";
import {
  externalEntityRepository,
  type EntityWriteChanges,
  type FullObservedEntity,
  type ObservedEntity,
  type ReconcileChanges,
} from "./repository";
import { inbox } from "./inbox.testing";
import type { ActiveEntityKind } from "./entity-records";
import type { EntitySlots, FullEntityObservation } from "./slots";

type Repository = Effect.Success<typeof externalEntityRepository>;

const BASE = Date.parse("2026-03-01T00:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Returns the instant `minutes` after the start of the test, as the ISO string the database stores. */
const at = (minutes: number): string => new Date(BASE + minutes * MINUTE).toISOString();
const atDay = (days: number): string => new Date(BASE + days * DAY).toISOString();

const PLUGIN = "acme-tracker";
const COPY_PLUGIN = "acme-tracker-copy";
const TICKET_KIND = "acme-tracker/ticket";
const EPIC_KIND = "acme-tracker/epic";
const PROJECT_KIND = "acme-tracker/project";
const TICKET_PREFIX = "acme-tracker:ticket:";

const ACCOUNT_A = "0190c000-0000-7000-8000-0000000000a1";
const ACCOUNT_B = "0190c000-0000-7000-8000-0000000000a2";
const COPY_ACCOUNT = "0190c000-0000-7000-8000-0000000000a3";

const ticketRef = (name: string) => `${TICKET_PREFIX}${name}`;
const epicRef = (name: string) => `acme-tracker:epic:${name}`;
const PROJECT = "acme-tracker:project:harbour";

const TICKET_SLOTS = (name: string): EntitySlots => ({
  noun: "Ticket",
  card: "compact",
  pace: "fast",
  patience: 24,
  identifier: name.toUpperCase(),
  facts: [],
});
const EPIC_SLOTS: EntitySlots = {
  noun: "Epic",
  card: "rich",
  pace: "slow",
  patience: 336,
  identifier: "EPIC",
  facts: [],
};
const PROJECT_SLOTS: EntitySlots = { noun: "Project", pace: "context", caption: "Tracker project" };

interface ObservationOptions extends Partial<Omit<FullEntityObservation, "kind" | "ref">> {
  readonly slots?: EntitySlots;
}

/** Builds the observation of a ticket: compact, fast, concerning the user unless told otherwise. */
const ticket = (name: string, options: ObservationOptions = {}): FullObservedEntity => {
  const { slots, ...rest } = options;
  return {
    kind: TICKET_KIND,
    slots: slots ?? TICKET_SLOTS(name),
    observation: {
      kind: "ticket",
      ref: ticketRef(name),
      title: `Ticket ${name}`,
      url: `https://tracker.example/${name}`,
      lifecycle: "open",
      fields: {},
      concerns: ["assigned"],
      sourceUpdatedAt: at(1),
      ...rest,
    },
    fieldRows: [],
  };
};

/** Builds the observation of an epic: rich, slow. */
const epic = (name: string, options: Partial<FullEntityObservation> = {}): FullObservedEntity => ({
  kind: EPIC_KIND,
  slots: EPIC_SLOTS,
  observation: {
    kind: "epic",
    ref: epicRef(name),
    title: `Epic ${name}`,
    url: `https://tracker.example/epic/${name}`,
    lifecycle: "open",
    fields: {},
    concerns: ["assigned"],
    sourceUpdatedAt: at(1),
    ...options,
  },
  fieldRows: [],
});

/** Builds the observation of the project: a place with no concern. */
const project = (options: Partial<FullEntityObservation> = {}): FullObservedEntity => ({
  kind: PROJECT_KIND,
  slots: PROJECT_SLOTS,
  observation: {
    kind: "project",
    ref: PROJECT,
    title: "Harbour",
    fields: {},
    concerns: [],
    sourceUpdatedAt: at(1),
    ...options,
  },
  fieldRows: [],
});

/** Builds a partial observation of a ticket: only its kind, ref and title. */
const partialTicket = (name: string, title: string): ObservedEntity => ({
  kind: TICKET_KIND,
  slots: { noun: "Ticket", pace: "context" },
  observation: { kind: "ticket", ref: ticketRef(name), title, partial: true },
});

const environment = (
  minutes: number,
  activePluginIds: ReadonlyArray<string> = [PLUGIN, COPY_PLUGIN],
) => ({
  now: at(minutes),
  activePluginIds,
  askingKinds: [],
});

/** Adds `changedRefs` to what a write changed: the refs of the entities it names, sorted. */
const named = <Changes extends EntityWriteChanges>(sql: SqlClient.SqlClient, changes: Changes) =>
  Effect.gen(function* () {
    const refs: Array<string> = [];
    for (const id of changes.entityIds) {
      const rows = yield* sql<{ readonly ref: string }>`
        SELECT ref FROM external_entities WHERE id = ${uuidFromString(id)}`;
      refs.push(rows[0]!.ref);
    }
    return { ...changes, changedRefs: refs.sort() };
  });

/** Runs `body` on a fresh migrated database with three Connections, in one transaction. */
const run = <A>(
  body: (context: {
    readonly repository: Repository;
    readonly sql: SqlClient.SqlClient;
    readonly reconcile: (
      connectionId: string,
      observed: ReadonlyArray<ObservedEntity>,
      options: { readonly minutes: number; readonly complete?: boolean; readonly kind?: string },
    ) => Effect.Effect<Effect.Success<ReturnType<typeof named<ReconcileChanges>>>, SqlError>;
  }) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      for (const plugin of [PLUGIN, COPY_PLUGIN]) {
        yield* sql`INSERT INTO plugins (id, enabled, config, created_at, updated_at)
          VALUES (${plugin}, 1, '{}', ${at(0)}, ${at(0)})`;
      }
      for (const [id, plugin, name] of [
        [ACCOUNT_A, PLUGIN, "a"],
        [ACCOUNT_B, PLUGIN, "b"],
        [COPY_ACCOUNT, COPY_PLUGIN, "copy"],
      ] as const) {
        yield* sql`INSERT INTO connections (id, plugin_id, type, label, display_name, account_id,
            status, labels, config, created_at, updated_at)
          VALUES (${uuidFromString(id)}, ${plugin}, ${`${plugin}/account`}, ${name}, ${name},
            ${name}, 'connected', '[]', '{}', ${at(0)}, ${at(0)})`;
      }
      const repository = yield* externalEntityRepository;
      const reconcile = (
        connectionId: string,
        observed: ReadonlyArray<ObservedEntity>,
        options: { readonly minutes: number; readonly complete?: boolean; readonly kind?: string },
      ) =>
        Effect.flatMap(
          repository.reconcile({
            connectionId,
            kind: options.kind ?? TICKET_KIND,
            complete: options.complete ?? true,
            observed,
            actor: `plugin:${PLUGIN}`,
            environment: environment(options.minutes),
          }),
          (changes) => named(sql, changes),
        );
      return yield* body({ repository, sql, reconcile });
    }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
  );

/** The environment of an Inbox read: no signal kinds, so nothing asks and no saved query is declared. */
const inboxEnvironment = (minutes: number) => ({
  ...environment(minutes),
  signalKinds: [],
  savedQueries: [],
  askingKinds: [],
});

/** Reads the whole Inbox, the latest change first. */
const readInbox = (minutes: number) =>
  inbox.readFirstPage(inboxEnvironment(minutes), { list: { savedQuery: "everything" } });

const countInbox = (minutes: number) =>
  inbox.readInboxOutline(inboxEnvironment(minutes), { pins: [], browseFolded: [] });

/** Reads the arrival number a thing took, or null when it took none. */
const arrivalOf = (sql: SqlClient.SqlClient, ref: string) =>
  Effect.map(
    sql<{ readonly arrival_sequence: number | null }>`
      SELECT arrival_sequence FROM external_entities WHERE ref = ${ref}`,
    (rows) => rows[0]?.arrival_sequence ?? null,
  );

/** The most places a read of context returns in these tests. */
const MAX_PLACES = 500;

/** Reads what lies above one thing, as a detail reads it. */
const readAbove = (repository: Repository, ref: string, minutes: number) =>
  Effect.gen(function* () {
    const context = yield* repository.readContext({
      starts: [ref],
      maxAncestors: MAX_ENTITY_ANCESTORS,
      maxPlaces: MAX_PLACES,
      environment: environment(minutes),
    });
    return {
      ancestors: context.ancestors.get(ref) ?? [],
      contextComplete: context.contextComplete.get(ref),
      places: context.places,
      edges: context.edges,
      latestChange: context.latestChanges.get(ref),
    };
  });

/** Reads the highest arrival number any thing took: the counter's last number that is still in a row. */
const latestArrival = (sql: SqlClient.SqlClient) =>
  Effect.map(
    sql<{ readonly last: number }>`
      SELECT COALESCE(MAX(arrival_sequence), 0) AS last FROM external_entities`,
    (rows) => rows[0]!.last,
  );

const thingRefs = (inbox: { readonly things: ReadonlyArray<{ readonly ref: string }> }) =>
  inbox.things.map((thing) => thing.ref);

const countRows = (sql: SqlClient.SqlClient, table: string) =>
  Effect.map(
    sql.unsafe<{ readonly n: number }>(`SELECT count(*) AS n FROM ${table}`),
    (rows) => rows[0]!.n,
  );

/** Reads every row that a poll could write, to see that an unchanged poll leaves them as they were. */
const snapshotRows = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const entities = yield* sql`SELECT * FROM external_entities ORDER BY ref`;
    const observations =
      yield* sql`SELECT * FROM external_entity_observations ORDER BY ref, connection_id`;
    const claims = yield* sql`SELECT * FROM external_entity_relation_claims ORDER BY id`;
    return { entities, observations, claims };
  });

const linkTaskToRef = (ref: string, minutes: number, stage: "planned" | "done" = "planned") =>
  Effect.gen(function* () {
    const tasks = yield* taskRepository;
    return yield* tasks.insert({
      title: `Work on ${ref}`,
      description: "",
      status: stage === "done" ? "done" : "open",
      stage,
      priority: "normal",
      labels: [],
      projectId: undefined,
      provenance: [{ ref }],
      at: at(minutes),
      actor: "user",
    });
  });

describe("reconcile: first sight and several Connections", () => {
  it("stores first sight with arrival, keeps across multiple Connections, ignores incomplete drops, and records loops as conflicts", async () => {
    const firstSight = await run(({ reconcile }) =>
      Effect.gen(function* () {
        const changes = yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 5 });
        return { changes, inbox: yield* readInbox(6), counts: yield* countInbox(6) };
      }),
    );
    expect(firstSight.changes.changedRefs).toEqual([ticketRef("t1")]);
    expect(firstSight.inbox.things).toHaveLength(1);
    expect(firstSight.inbox.things[0]).toMatchObject({
      ref: ticketRef("t1"),
      access: "ok",
      stale: false,
      askCount: 0,
    });
    expect(firstSight.inbox.things[0]!.waitingSince).toBeUndefined();
    expect(firstSight.counts.savedQueries.find((q) => q.id === "everything")!.count).toBe(1);
    expect(firstSight.counts.savedQueries.find((q) => q.id === "waits")!.count).toBe(0);

    const multiConn = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1", { concerns: ["assigned"] })], { minutes: 1 });
        yield* reconcile(ACCOUNT_B, [ticket("t1", { concerns: ["review-requested"] })], {
          minutes: 2,
        });
        const both = yield* readInbox(3);
        yield* reconcile(ACCOUNT_A, [], { minutes: 4 });
        const onlyB = yield* readInbox(5);
        yield* reconcile(ACCOUNT_B, [], { minutes: 6 });
        const none = yield* readInbox(7);
        const standings = yield* repository.readStandings([ticketRef("t1")]);
        return { both, onlyB, none, standings };
      }),
    );
    expect(multiConn.both.things[0]!.accounts.slice().sort()).toEqual([ACCOUNT_A, ACCOUNT_B]);
    expect(multiConn.onlyB.things[0]!.accounts).toContain(ACCOUNT_B);
    expect(multiConn.none.things).toEqual([]);
    expect(multiConn.standings.get(ticketRef("t1"))).toEqual({
      standing: "known",
      taskId: undefined,
    });

    const partialAndLoop = await run(({ reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1"), ticket("t2")], { minutes: 1 });
        yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 2, complete: false });
        const afterPartial = yield* readInbox(3);
        const loopChanges = yield* reconcile(
          ACCOUNT_A,
          [
            epic("a", { relations: { complete: true, partOf: [epicRef("b")], linked: [] } }),
            epic("b", { relations: { complete: true, partOf: [epicRef("a")], linked: [] } }),
          ],
          { minutes: 4, kind: EPIC_KIND },
        );
        return { afterPartial, loopChanges, inbox: yield* readInbox(5) };
      }),
    );
    expect(thingRefs(partialAndLoop.afterPartial)).toEqual([ticketRef("t1"), ticketRef("t2")]);
    expect(partialAndLoop.loopChanges.conflicts).toHaveLength(1);
    expect(partialAndLoop.loopChanges.changedRefs).toEqual([epicRef("a"), epicRef("b")]);
    expect(thingRefs(partialAndLoop.inbox)).toContain(epicRef("a"));
    expect(thingRefs(partialAndLoop.inbox)).toContain(epicRef("b"));
  });
});

describe("reconcile: relations of one inventory", () => {
  it("stores a reversed parent as current, and leaves an unchanged claim as it was", async () => {
    const outcome = await run(({ reconcile, sql }) =>
      Effect.gen(function* () {
        const partOf = (...refs: Array<string>) => ({ complete: true, partOf: refs, linked: [] });
        yield* reconcile(
          ACCOUNT_A,
          [
            epic("a", { relations: partOf(PROJECT) }),
            epic("b", { relations: partOf(epicRef("a")) }),
          ],
          { minutes: 1, kind: EPIC_KIND },
        );
        const readClaims = sql<{
          readonly id: number;
          readonly from_ref: string;
          readonly to_ref: string;
          readonly state: string;
          readonly observed_at: string;
        }>`SELECT id, from_ref, to_ref, state, observed_at
          FROM external_entity_relation_claims ORDER BY from_ref`;
        const before = yield* readClaims;
        // One inventory turns "b is part of a" around.
        const changes = yield* reconcile(
          ACCOUNT_A,
          [
            epic("a", { relations: partOf(PROJECT, epicRef("b")) }),
            epic("b", { relations: partOf() }),
          ],
          { minutes: 2, kind: EPIC_KIND },
        );
        return { before, changes, after: yield* readClaims };
      }),
    );
    expect(outcome.changes.conflicts).toEqual([]);
    expect(outcome.after.map((claim) => [claim.from_ref, claim.to_ref, claim.state])).toEqual([
      [epicRef("a"), PROJECT, "current"],
      [epicRef("a"), epicRef("b"), "current"],
    ]);
    const unchanged = (claims: typeof outcome.before) =>
      claims.find((claim) => claim.to_ref === PROJECT);
    expect(unchanged(outcome.after)).toEqual(unchanged(outcome.before));
  });
});

describe("reconcile: which Connection wins the shared fields", () => {
  it("resolves shared-field ownership by timestamp, revision, and writer health/access takeover", async () => {
    const timeCases = [
      { name: "older from other", account: ACCOUNT_B, time: 4, expected: "First" },
      { name: "newer from other", account: ACCOUNT_B, time: 6, expected: "Second" },
      { name: "equal from writer", account: ACCOUNT_A, time: 5, expected: "Second" },
      { name: "equal from other while healthy", account: ACCOUNT_B, time: 5, expected: "First" },
    ] as const;
    for (const c of timeCases) {
      const title = await run(({ reconcile }) =>
        Effect.gen(function* () {
          yield* reconcile(ACCOUNT_A, [ticket("t1", { title: "First", sourceUpdatedAt: at(5) })], {
            minutes: 6,
          });
          yield* reconcile(
            c.account,
            [ticket("t1", { title: "Second", sourceUpdatedAt: at(c.time) })],
            { minutes: 10 },
          );
          return (yield* readInbox(30)).things[0]!.title;
        }),
      );
      expect(title, c.name).toBe(c.expected);
    }

    const revCases = [
      { name: "equal time, same rev", time: 5, revision: "r1", expected: "First" },
      { name: "equal time, new rev", time: 5, revision: "r2", expected: "Second" },
      { name: "newer time, same rev", time: 6, revision: "r1", expected: "Second" },
    ] as const;
    for (const c of revCases) {
      const title = await run(({ reconcile }) =>
        Effect.gen(function* () {
          yield* reconcile(
            ACCOUNT_A,
            [ticket("t1", { title: "First", sourceUpdatedAt: at(5), sourceRevision: "r1" })],
            { minutes: 6 },
          );
          yield* reconcile(
            ACCOUNT_A,
            [
              ticket("t1", {
                title: "Second",
                sourceUpdatedAt: at(c.time),
                sourceRevision: c.revision,
              }),
            ],
            { minutes: 10 },
          );
          return (yield* readInbox(30)).things[0]!.title;
        }),
      );
      expect(title, c.name).toBe(c.expected);
    }

    const takeoverCases = [
      {
        name: "writer deleted",
        breakWriter: (sql: SqlClient.SqlClient) =>
          sql`DELETE FROM connections WHERE id = ${uuidFromString(ACCOUNT_A)}`,
        reporter: ACCOUNT_B,
        active: [PLUGIN, COPY_PLUGIN],
      },
      {
        name: "writer disabled",
        breakWriter: (sql: SqlClient.SqlClient) =>
          sql`UPDATE connections SET status = 'disabled' WHERE id = ${uuidFromString(ACCOUNT_A)}`,
        reporter: ACCOUNT_B,
        active: [PLUGIN, COPY_PLUGIN],
      },
      {
        name: "writer plugin inactive",
        breakWriter: () => Effect.void,
        reporter: COPY_ACCOUNT,
        active: [COPY_PLUGIN],
      },
    ] as const;
    for (const c of takeoverCases) {
      const title = await run(({ repository, reconcile, sql }) =>
        Effect.gen(function* () {
          yield* reconcile(ACCOUNT_A, [ticket("t1", { title: "First", sourceUpdatedAt: at(5) })], {
            minutes: 6,
          });
          yield* c.breakWriter(sql);
          yield* repository.reconcile({
            connectionId: c.reporter,
            kind: TICKET_KIND,
            complete: true,
            observed: [ticket("t1", { title: "Second", sourceUpdatedAt: at(5) })],
            actor: `plugin:${PLUGIN}`,
            environment: environment(10, [...c.active]),
          });
          return (yield* readInbox(30)).things[0]!.title;
        }),
      );
      expect(title, c.name).toBe("Second");
    }

    const lostAccessTitle = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1", { title: "First", sourceUpdatedAt: at(5) })], {
          minutes: 6,
        });
        yield* repository.reportMissing({
          connectionId: ACCOUNT_A,
          ref: ticketRef("t1"),
          reason: "inaccessible",
          environment: environment(7),
        });
        yield* reconcile(ACCOUNT_B, [ticket("t1", { title: "Second", sourceUpdatedAt: at(5) })], {
          minutes: 10,
        });
        return (yield* readInbox(30)).things[0]!.title;
      }),
    );
    expect(lostAccessTitle, "writer lost access").toBe("Second");
  });
});

describe("reconcile: writing only what changed", () => {
  it("skips writes on identical inventory, updates card and reports changed refs and affected Tasks on change", async () => {
    const outcome = await run(({ reconcile, sql }) =>
      Effect.gen(function* () {
        const observed = [
          ticket("t1", { sourceUpdatedAt: at(1) }),
          ticket("t2", { concerns: ["opened"], ownedByYou: true }),
        ];
        yield* reconcile(ACCOUNT_A, observed, { minutes: 1 });
        const task = yield* linkTaskToRef(ticketRef("t1"), 2);
        const before = yield* snapshotRows(sql);
        const scanBefore = yield* sql`SELECT last_complete_at FROM external_entity_scans`;
        const repeat = yield* reconcile(ACCOUNT_A, observed, { minutes: 9 });
        const afterRepeat = yield* snapshotRows(sql);
        const scanAfter = yield* sql`SELECT last_complete_at FROM external_entity_scans`;

        const changed = yield* reconcile(
          ACCOUNT_A,
          [
            ticket("t1", { title: "Renamed", sourceUpdatedAt: at(10) }),
            ticket("t2", { concerns: ["opened"], ownedByYou: true }),
          ],
          { minutes: 11 },
        );
        return {
          task,
          before,
          afterRepeat,
          repeat,
          scanBefore,
          scanAfter,
          changed,
          inbox: yield* readInbox(12),
        };
      }),
    );
    expect(outcome.afterRepeat).toEqual(outcome.before);
    expect(outcome.repeat.changedRefs).toEqual([]);
    expect(outcome.repeat.affectedTaskIds).toEqual([]);
    expect(outcome.scanBefore).toEqual([{ last_complete_at: at(1) }]);
    expect(outcome.scanAfter).toEqual([{ last_complete_at: at(9) }]);
    expect(outcome.changed.changedRefs).toEqual([ticketRef("t1")]);
    expect(outcome.changed.affectedTaskIds).toEqual([outcome.task.id]);
    expect(outcome.inbox.things.find((t) => t.ref === ticketRef("t1"))!.title).toBe("Renamed");
  });
});

describe("access and Connections that go away", () => {
  it("tracks access precedence (ok > deleted > inaccessible), staleness on disable/delete, and observedAt across failed/successful refreshes", async () => {
    const accesses = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 1 });
        yield* reconcile(ACCOUNT_B, [ticket("t1")], { minutes: 2 });
        const missing = (
          connectionId: string,
          reason: "inaccessible" | "deleted",
          minutes: number,
        ) =>
          Effect.flatMap(
            repository.reportMissing({
              connectionId,
              ref: ticketRef("t1"),
              reason,
              environment: environment(minutes),
            }),
            (changes) => named(sql, changes),
          );
        const read = (minutes: number) =>
          Effect.map(readInbox(minutes), (inbox) => inbox.things[0]!.access);
        yield* missing(ACCOUNT_A, "inaccessible", 3);
        const oneRefused = yield* read(4);
        const second = yield* missing(ACCOUNT_B, "inaccessible", 5);
        const bothRefused = yield* read(6);
        yield* missing(ACCOUNT_A, "deleted", 7);
        const oneDeleted = yield* read(8);
        return { oneRefused, bothRefused, oneDeleted, second };
      }),
    );
    expect(accesses.oneRefused).toBe("ok");
    expect(accesses.bothRefused).toBe("inaccessible");
    expect(accesses.oneDeleted).toBe("deleted");
    expect(accesses.second.changedRefs).toEqual([ticketRef("t1")]);

    const disabledAndDeleted = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1", { title: "Known" })], { minutes: 1 });
        yield* sql`UPDATE connections SET status = 'disabled' WHERE id = ${uuidFromString(ACCOUNT_A)}`;
        const staleCard = (yield* readInbox(2)).things[0]!;
        yield* sql`DELETE FROM connections WHERE id = ${uuidFromString(ACCOUNT_A)}`;
        return {
          staleCard,
          inbox: yield* readInbox(3),
          standings: yield* repository.readStandings([ticketRef("t1")]),
          presenters: yield* sql`SELECT presented_by FROM external_entities`,
          observations: yield* countRows(sql, "external_entity_observations"),
        };
      }),
    );
    expect(disabledAndDeleted.staleCard).toMatchObject({
      title: "Known",
      access: "ok",
      stale: true,
    });
    expect(disabledAndDeleted.inbox.things).toEqual([]);
    expect(disabledAndDeleted.standings.has(ticketRef("t1"))).toBe(true);
    expect(disabledAndDeleted.presenters).toEqual([{ presented_by: null }]);
    expect(disabledAndDeleted.observations).toBe(0);

    const times = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 1 });
        yield* linkTaskToRef(ticketRef("t1"), 2);
        yield* reconcile(ACCOUNT_A, [], { minutes: 5 });
        const observedAt = (minutes: number) =>
          Effect.map(readInbox(minutes), (inbox) => inbox.things[0]!.observedAt);
        const wanted = yield* repository.listWanted({
          connectionId: ACCOUNT_A,
          refPrefix: TICKET_PREFIX,
          includesSignalRefs: true,
          limit: 50,
          now: at(6),
        });
        const beforeRead = yield* observedAt(7);
        yield* reconcile(ACCOUNT_A, [], { minutes: 8 });
        yield* repository.reportMissing({
          connectionId: ACCOUNT_A,
          ref: ticketRef("t1"),
          reason: "inaccessible",
          environment: environment(9),
        });
        const afterFailure = yield* observedAt(10);
        yield* repository.refresh({
          connectionId: ACCOUNT_A,
          observed: [ticket("t1", { concerns: [] })],
          environment: environment(12),
        });
        return { wanted, beforeRead, afterFailure, afterRefresh: yield* observedAt(13) };
      }),
    );
    expect(times.wanted).toEqual([ticketRef("t1")]);
    expect(times.beforeRead).toBe(at(1));
    expect(times.afterFailure).toBe(at(1));
    expect(times.afterRefresh).toBe(at(12));
  });

  it("announces a card that turns stale or recovers while another account still reads it", async () => {
    const outcome = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_B, [epic("e1")], { minutes: 1, kind: EPIC_KIND });
        yield* reconcile(ACCOUNT_A, [epic("e1")], { minutes: 2, kind: EPIC_KIND });
        yield* reconcile(
          ACCOUNT_A,
          [ticket("t1", { relations: { complete: true, partOf: [epicRef("e1")], linked: [] } })],
          { minutes: 3 },
        );
        const task = yield* linkTaskToRef(ticketRef("t1"), 4);
        yield* sql`UPDATE connections SET status = 'disabled' WHERE id = ${uuidFromString(ACCOUNT_B)}`;
        const epicCard = (minutes: number) =>
          Effect.map(readInbox(minutes), (inbox) =>
            inbox.things.find((card) => card.ref === epicRef("e1")),
          );
        const lost = yield* repository.reportMissing({
          connectionId: ACCOUNT_A,
          ref: epicRef("e1"),
          reason: "inaccessible",
          environment: environment(5),
        });
        const staleCard = yield* epicCard(6);
        const repeated = yield* repository.reportMissing({
          connectionId: ACCOUNT_A,
          ref: epicRef("e1"),
          reason: "inaccessible",
          environment: environment(7),
        });
        const recovered = yield* repository.refresh({
          connectionId: ACCOUNT_A,
          observed: [epic("e1")],
          environment: environment(8),
        });
        const freshCard = yield* epicCard(9);
        const again = yield* repository.refresh({
          connectionId: ACCOUNT_A,
          observed: [epic("e1")],
          environment: environment(10),
        });
        return {
          task,
          lost: yield* named(sql, lost),
          staleCard,
          repeated: yield* named(sql, repeated),
          recovered: yield* named(sql, recovered),
          freshCard,
          again: yield* named(sql, again),
        };
      }),
    );
    expect(outcome.staleCard).toMatchObject({ access: "ok", stale: true });
    expect(outcome.lost.changedRefs).toEqual([epicRef("e1")]);
    expect(outcome.lost.affectedTaskIds).toEqual([outcome.task.id]);
    expect(outcome.repeated.changedRefs).toEqual([]);
    expect(outcome.freshCard).toMatchObject({ access: "ok", stale: false });
    expect(outcome.recovered.changedRefs).toEqual([epicRef("e1")]);
    expect(outcome.recovered.affectedTaskIds).toEqual([outcome.task.id]);
    expect(outcome.again.changedRefs).toEqual([]);
  });
});

describe("observedAt with retained things and listed refs", () => {
  const reconcileRetaining = (
    repository: Repository,
    input: {
      readonly minutes: number;
      readonly complete: boolean;
      readonly observed: ReadonlyArray<ObservedEntity>;
      readonly retained: ReadonlyArray<string>;
      readonly listedRefs?: ReadonlyArray<string>;
    },
  ) =>
    repository.reconcile({
      connectionId: ACCOUNT_A,
      kind: TICKET_KIND,
      complete: input.complete,
      observed: input.observed,
      retained: input.retained.map((ref) => ({ ref, concerns: ["assigned" as const] })),
      ...(input.listedRefs === undefined ? {} : { listedRefs: input.listedRefs }),
      actor: `plugin:${PLUGIN}`,
      environment: environment(input.minutes),
    });

  const readObservedAt = (minutes: number) =>
    Effect.map(
      readInbox(minutes),
      (inbox) => new Map(inbox.things.map((thing) => [thing.ref, thing.observedAt])),
    );

  it("dates newly read things, leaves retained/inaccessible/re-listed things at their read time, and unlists omitted refs", async () => {
    for (const complete of [true, false]) {
      const times = await run(({ repository, reconcile }) =>
        Effect.gen(function* () {
          yield* reconcile(ACCOUNT_A, [ticket("t1"), ticket("t2")], { minutes: 1 });
          yield* reconcileRetaining(repository, {
            minutes: 10,
            complete,
            observed: [ticket("t2", { title: "Renamed" })],
            retained: [ticketRef("t1")],
          });
          return yield* readObservedAt(11);
        }),
      );
      expect(times.get(ticketRef("t1")), `complete=${complete} retained`).toBe(at(1));
      expect(times.get(ticketRef("t2")), `complete=${complete} observed`).toBe(at(10));
    }

    const inaccessibleRetained = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1"), ticket("t2")], { minutes: 1 });
        yield* repository.reportMissing({
          connectionId: ACCOUNT_A,
          ref: ticketRef("t1"),
          reason: "inaccessible",
          environment: environment(5),
        });
        yield* reconcileRetaining(repository, {
          minutes: 10,
          complete: true,
          observed: [ticket("t2")],
          retained: [ticketRef("t1")],
        });
        return yield* readObservedAt(21);
      }),
    );
    expect(inaccessibleRetained.get(ticketRef("t1"))).toBe(at(1));

    const relisted = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 5, complete: false });
        yield* reconcile(ACCOUNT_A, [ticket("t2")], { minutes: 10 });
        yield* reconcileRetaining(repository, {
          minutes: 20,
          complete: true,
          observed: [],
          retained: [ticketRef("t1"), ticketRef("t2")],
        });
        return yield* readObservedAt(21);
      }),
    );
    expect(relisted.get(ticketRef("t1"))).toBe(at(5));
    expect(relisted.get(ticketRef("t2"))).toBe(at(10));

    const lostAfterScan = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 5, complete: false });
        yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 10 });
        yield* repository.reportMissing({
          connectionId: ACCOUNT_A,
          ref: ticketRef("t1"),
          reason: "inaccessible",
          environment: environment(12),
        });
        const afterMissing = yield* readObservedAt(13);
        yield* reconcileRetaining(repository, {
          minutes: 20,
          complete: true,
          observed: [],
          retained: [ticketRef("t1")],
        });
        return { afterMissing, afterRetained: yield* readObservedAt(21) };
      }),
    );
    expect(lostAfterScan.afterMissing.get(ticketRef("t1"))).toBe(at(10));
    expect(lostAfterScan.afterRetained.get(ticketRef("t1"))).toBe(at(10));

    const unlisted = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1"), ticket("t2"), ticket("t3")], { minutes: 1 });
        yield* reconcileRetaining(repository, {
          minutes: 10,
          complete: false,
          observed: [],
          retained: [ticketRef("t1")],
          listedRefs: [ticketRef("t1"), ticketRef("t2")],
        });
        return {
          observations: yield* sql<{
            readonly ref: string;
            readonly listed: number;
            readonly concerns: string;
          }>`SELECT ref, listed, concerns FROM external_entity_observations ORDER BY ref`,
          scans: yield* sql<{ readonly last_complete_at: string }>`
            SELECT last_complete_at FROM external_entity_scans`,
        };
      }),
    );
    expect(unlisted.observations).toEqual([
      { ref: ticketRef("t1"), listed: 1, concerns: JSON.stringify(["assigned"]) },
      { ref: ticketRef("t2"), listed: 1, concerns: JSON.stringify(["assigned"]) },
      { ref: ticketRef("t3"), listed: 0, concerns: "[]" },
    ]);
    expect(unlisted.scans).toEqual([]);
  });

  it("rejects relations from an older read, but accepts relations from a partial read with no source time", async () => {
    const olderClaims = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(
          ACCOUNT_A,
          [
            ticket("t1", {
              sourceUpdatedAt: at(10),
              relations: { complete: true, partOf: [], linked: [] },
            }),
          ],
          { minutes: 10 },
        );
        yield* repository.refresh({
          connectionId: ACCOUNT_A,
          observed: [
            ticket("t1", {
              sourceUpdatedAt: at(5),
              relations: { complete: true, partOf: [epicRef("e1")], linked: [] },
            }),
          ],
          environment: environment(12),
        });
        return yield* sql`SELECT * FROM external_entity_relation_claims`;
      }),
    );
    expect(olderClaims).toEqual([]);

    const partialClaims = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 10 });
        const partial: ObservedEntity = {
          kind: TICKET_KIND,
          slots: { noun: "Ticket", pace: "context" },
          observation: {
            kind: "ticket",
            ref: ticketRef("t1"),
            title: "Ticket t1",
            partial: true,
            relations: { complete: true, partOf: [epicRef("e1")], linked: [] },
          },
        };
        yield* repository.refresh({
          connectionId: ACCOUNT_A,
          observed: [partial],
          environment: environment(12),
        });
        return yield* sql<{ readonly to_ref: string }>`
          SELECT to_ref FROM external_entity_relation_claims`;
      }),
    );
    expect(partialClaims.map(({ to_ref }) => to_ref)).toEqual([epicRef("e1")]);
  });
});

describe("observedAt of a listed record with no concerns", () => {
  it("is dated by the complete scan that lists it, with or without concerns, and keeps that time once the inventory leaves it out", async () => {
    const times = await run(({ reconcile }) =>
      Effect.gen(function* () {
        const observedAt = (minutes: number) =>
          Effect.map(readInbox(minutes), (inbox) => inbox.things[0]!.observedAt);
        yield* reconcile(ACCOUNT_A, [ticket("t1", { concerns: [] })], { minutes: 1 });
        yield* linkTaskToRef(ticketRef("t1"), 2);
        // The title changes in a later complete scan: the card shows facts read at minute 10.
        yield* reconcile(ACCOUNT_A, [ticket("t1", { concerns: [], title: "Renamed" })], {
          minutes: 10,
        });
        const listed = yield* observedAt(11);
        // A scan that leaves it out does not date it: it keeps the time of the scan that read it last.
        yield* reconcile(ACCOUNT_A, [ticket("t2")], { minutes: 20 });
        return { listed, departed: yield* observedAt(21) };
      }),
    );
    expect(times).toEqual({ listed: at(10), departed: at(10) });
  });
});

describe("a complete inventory is the whole kind", () => {
  it("unlists what an earlier complete call listed, so the refresh wants it again", async () => {
    const wantedAfter = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [project()], { minutes: 1, kind: PROJECT_KIND });
        yield* reconcile(
          ACCOUNT_A,
          [ticket("t1", { relations: { complete: true, partOf: [PROJECT], linked: [] } })],
          {
            minutes: 1,
          },
        );
        const ask = (minutes: number) =>
          repository.listWanted({
            connectionId: ACCOUNT_A,
            refPrefix: "acme-tracker:project:",
            includesSignalRefs: false,
            limit: 50,
            now: at(minutes),
          });
        const whileListed = yield* ask(2);
        // A second complete call for the same kind, with other members only.
        const other = {
          ...project(),
          observation: { ...project().observation, ref: "acme-tracker:project:other" },
        };
        yield* reconcile(ACCOUNT_A, [other], { minutes: 3, kind: PROJECT_KIND });
        return { whileListed, afterSecondCall: yield* ask(4) };
      }),
    );
    expect(wantedAfter).toEqual({ whileListed: [], afterSecondCall: [PROJECT] });
  });
});

describe("partial records", () => {
  it("upgrades partial to full with arrival, preserves full fields on later partial refresh, and restricts detail to full work records", async () => {
    const steps = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [partialTicket("t1", "Only a title")], { minutes: 1 });
        yield* reconcile(ACCOUNT_A, [project()], { minutes: 1, kind: PROJECT_KIND });
        const first = yield* readInbox(2);
        const standing = yield* repository.readStandings([ticketRef("t1")]);

        const read = (ref: string) =>
          Effect.gen(function* () {
            const rows = yield* sql<{ readonly id: Uint8Array }>`
              SELECT id FROM external_entities WHERE ref = ${ref}`;
            return yield* repository.readEntity(uuidToString(rows[0]!.id), {
              ...environment(3),
              activeKinds: new Set([TICKET_KIND]),
            });
          });
        const partialDetail = yield* read(ticketRef("t1"));
        const placeDetail = yield* read(PROJECT);

        yield* reconcile(
          ACCOUNT_A,
          [ticket("t1", { title: "Full title", sourceUpdatedAt: at(3) })],
          {
            minutes: 3,
          },
        );
        const arrival = yield* arrivalOf(sql, ticketRef("t1"));
        const fullDetail = yield* read(ticketRef("t1"));

        yield* repository.refresh({
          connectionId: ACCOUNT_A,
          observed: [partialTicket("t1", "Partial title")],
          environment: environment(4),
        });
        const afterPartialRefresh = (yield* readInbox(5)).things[0]!;
        return {
          first,
          standing,
          partialDetail,
          placeDetail,
          arrival,
          fullDetail,
          afterPartialRefresh,
        };
      }),
    );

    expect(steps.first.things).toEqual([]);
    expect(steps.standing.has(ticketRef("t1"))).toBe(true);
    expect(Option.isNone(steps.partialDetail)).toBe(true);
    expect(Option.isNone(steps.placeDetail)).toBe(true);
    expect(steps.arrival).toBe(1);
    expect(Option.getOrThrow(steps.fullDetail)).toMatchObject({
      ref: ticketRef("t1"),
      kindAvailable: true,
      places: [],
      links: [],
      conflicts: [],
    });
    expect(steps.afterPartialRefresh).toMatchObject({
      title: "Full title",
      identifier: "T1",
      url: "https://tracker.example/t1",
    });
  });

  it("reads fields and card face while kind is active, and hides project field/face when project becomes inaccessible", async () => {
    const kind: ActiveEntityKind = {
      kind: TICKET_KIND,
      noun: "Ticket",
      refPrefix: TICKET_PREFIX,
      fields: [
        {
          key: "project",
          label: "Project",
          type: "text",
          facet: { plural: "Projects", values: PROJECT_KIND },
        },
        { key: "estimate", label: "Estimate", type: "number" },
      ],
      face: { place: "project", fact: "estimate", context: "project" },
    };
    const details = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 1 });
        yield* reconcile(ACCOUNT_A, [project()], { minutes: 2, kind: PROJECT_KIND });
        yield* sql`
          INSERT INTO external_entity_fields (ref, key, text_value, number_value)
          VALUES (${ticketRef("t1")}, 'project', ${PROJECT}, NULL),
                 (${ticketRef("t1")}, 'estimate', NULL, 5)`;
        const rows = yield* sql<{ readonly id: Uint8Array }>`
          SELECT id FROM external_entities WHERE ref = ${ticketRef("t1")}`;
        const id = uuidToString(rows[0]!.id);
        const read = (minutes: number, activeEntityKinds: ReadonlyArray<ActiveEntityKind>) =>
          repository.readEntity(id, {
            ...environment(minutes),
            activeKinds: new Set([TICKET_KIND]),
            activeEntityKinds,
          });
        const active = yield* read(3, [kind]);
        const inactive = yield* read(3, []);
        yield* Effect.flatMap(
          repository.reportMissing({
            connectionId: ACCOUNT_A,
            ref: PROJECT,
            reason: "inaccessible",
            environment: environment(4),
          }),
          (changes) => named(sql, changes),
        );
        const restricted = yield* read(5, [kind]);
        return { active, inactive, restricted };
      }),
    );
    const project1 = {
      key: "project",
      label: "Project",
      type: "text",
      text: "Harbour",
      ref: PROJECT,
    };
    const estimate = { key: "estimate", label: "Estimate", type: "number", number: 5 };
    expect(Option.getOrThrow(details.active)).toMatchObject({
      fields: [project1, estimate],
      face: { place: project1, fact: estimate, context: project1 },
    });
    expect(Option.getOrThrow(details.inactive)).toMatchObject({ fields: [], face: null });
    expect(Option.getOrThrow(details.restricted)).toMatchObject({
      fields: [estimate],
      face: { fact: estimate },
    });
  });
});

describe("places and context", () => {
  it("handles unread, readable, restricted, and replaced parent places and reports affected Tasks", async () => {
    const result = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        const relations = { complete: true, partOf: [PROJECT], linked: [] };
        yield* reconcile(ACCOUNT_A, [ticket("t1", { relations })], { minutes: 1 });
        const unread = yield* readAbove(repository, ticketRef("t1"), 2);

        yield* reconcile(ACCOUNT_A, [project()], { minutes: 3, kind: PROJECT_KIND });
        const readable = yield* readAbove(repository, ticketRef("t1"), 4);

        yield* repository.reportMissing({
          connectionId: ACCOUNT_A,
          ref: PROJECT,
          reason: "inaccessible",
          environment: environment(5),
        });
        const restricted = yield* readAbove(repository, ticketRef("t1"), 6);

        const task = yield* linkTaskToRef(ticketRef("t1"), 7);
        const moved = yield* reconcile(
          ACCOUNT_A,
          [ticket("t1", { relations: { complete: true, partOf: [], linked: [] } })],
          { minutes: 8 },
        );
        return { unread, readable, restricted, task, moved };
      }),
    );

    expect(result.unread).toMatchObject({
      ancestors: [PROJECT],
      contextComplete: false,
      places: [],
    });
    expect(result.readable).toMatchObject({ ancestors: [PROJECT], contextComplete: true });
    expect(result.readable.places).toEqual([
      {
        ref: PROJECT,
        kind: PROJECT_KIND,
        noun: "Project",
        caption: "Tracker project",
        title: "Harbour",
        restricted: false,
      },
    ]);
    expect(result.readable.edges).toEqual([{ fromRef: ticketRef("t1"), toRef: PROJECT }]);
    expect(result.restricted.contextComplete).toBe(false);
    expect(result.restricted.places).toEqual([
      {
        ref: PROJECT,
        kind: PROJECT_KIND,
        noun: "Project",
        caption: "Tracker project",
        restricted: true,
      },
    ]);
    expect(result.moved.changedRefs).toEqual([ticketRef("t1")]);
    expect(result.moved.affectedTaskIds).toEqual([result.task.id]);
  });

  it("cuts the places at the bound when every thing has its own parents", async () => {
    const cardCount = 101;
    const parentsPerCard = MAX_ENTITY_ANCESTORS;
    const parentRef = (card: number, parent: number) => `acme-tracker:project:p${card}-${parent}`;
    const context = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        const cards = Array.from({ length: cardCount }, (_, card) =>
          ticket(`t${String(card).padStart(3, "0")}`, {
            relations: {
              complete: true,
              partOf: Array.from({ length: parentsPerCard }, (_, parent) =>
                parentRef(card, parent),
              ),
              linked: [],
            },
          }),
        );
        yield* reconcile(ACCOUNT_A, cards, { minutes: 1 });
        const projects = cards.flatMap((_, card) =>
          Array.from({ length: parentsPerCard }, (_, parent) =>
            project({ ref: parentRef(card, parent), title: `Project ${card}-${parent}` }),
          ),
        );
        yield* reconcile(ACCOUNT_A, projects, { minutes: 2, kind: PROJECT_KIND });
        return yield* repository.readContext({
          starts: cards.map((card) => card.observation.ref),
          maxAncestors: parentsPerCard,
          maxPlaces: MAX_PLACES,
          environment: environment(3),
        });
      }),
    );
    expect(context.places).toHaveLength(MAX_PLACES);
    const placeRefs = new Set(context.places.map((place) => place.ref));
    const startRefs = new Set(context.ancestors.keys());
    // A thing that lost an ancestor lists none it cannot show, and says its context is incomplete.
    const cut = [...context.ancestors].filter(([, ancestors]) => ancestors.length < parentsPerCard);
    expect(cut.length).toBeGreaterThan(0);
    expect(cut.every(([start]) => context.contextComplete.get(start) === false)).toBe(true);
    for (const [, ancestors] of context.ancestors) {
      expect(ancestors.every((ref) => placeRefs.has(ref))).toBe(true);
    }
    for (const edge of context.edges) {
      const known = (ref: string) => placeRefs.has(ref) || startRefs.has(ref);
      expect(known(edge.fromRef) && known(edge.toRef)).toBe(true);
    }
  });
});

describe("readContext", () => {
  const partOf = (...parents: ReadonlyArray<string>) => ({
    complete: true,
    partOf: [...parents],
    linked: [],
  });
  const T2 = ticketRef("t2");
  const [E1, E2, E3] = [epicRef("e1"), epicRef("e2"), epicRef("e3")];

  /**
   * Stores a diamond (`t2` is part of `e1` and `e3`, both part of `e2`) and a
   * chain of ten epics, `c0` up to `c9`, then reads the context of `starts`.
   * The refs in `unread` are left unread, so they are refs with no record.
   */
  const read = (
    starts: ReadonlyArray<string>,
    options: {
      readonly maxAncestors?: number;
      readonly maxPlaces?: number;
      readonly alsoPlaces?: ReadonlyArray<string>;
      readonly unread?: ReadonlyArray<string>;
      readonly activePluginIds?: ReadonlyArray<string>;
    } = {},
  ) =>
    run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t2", { relations: partOf(E1, E3) })], { minutes: 1 });
        const chain = Array.from({ length: 10 }, (_, n) =>
          epic(`c${n}`, { relations: partOf(...(n < 9 ? [epicRef(`c${n + 1}`)] : [])) }),
        );
        const epics = [
          epic("e1", { relations: partOf(E2) }),
          epic("e2"),
          epic("e3", { relations: partOf(E2) }),
          ...chain,
        ].filter((entry) => !(options.unread ?? []).includes(entry.observation.ref));
        yield* reconcile(ACCOUNT_A, epics, { minutes: 2, kind: EPIC_KIND });
        return yield* repository.readContext({
          starts,
          alsoPlaces: options.alsoPlaces ?? [],
          maxAncestors: options.maxAncestors ?? MAX_ENTITY_ANCESTORS,
          maxPlaces: options.maxPlaces ?? MAX_PLACES,
          environment: environment(3, options.activePluginIds),
        });
      }),
    );

  const sorted = (refs: Iterable<string>) => [...refs].sort();
  const edgePairs = (edges: ReadonlyArray<{ fromRef: string; toRef: string }>) =>
    sorted(edges.map((edge) => `${edge.fromRef} > ${edge.toRef}`));

  it("walks diamonds, depth limits, maxPlaces/maxAncestors/alsoPlaces, stale/unread ancestors, and independent starts", async () => {
    const results = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t2", { relations: partOf(E1, E3) })], { minutes: 1 });
        const chain = Array.from({ length: 10 }, (_, n) =>
          epic(`c${n}`, { relations: partOf(...(n < 9 ? [epicRef(`c${n + 1}`)] : [])) }),
        );
        const epics = [
          epic("e1", { relations: partOf(E2) }),
          epic("e2"),
          epic("e3", { relations: partOf(E2) }),
          ...chain,
        ];
        yield* reconcile(ACCOUNT_A, epics, { minutes: 2, kind: EPIC_KIND });

        const q = (
          starts: ReadonlyArray<string>,
          opts: {
            readonly maxAncestors?: number;
            readonly maxPlaces?: number;
            readonly alsoPlaces?: ReadonlyArray<string>;
            readonly activePluginIds?: ReadonlyArray<string>;
          } = {},
        ) =>
          repository.readContext({
            starts,
            alsoPlaces: opts.alsoPlaces ?? [],
            maxAncestors: opts.maxAncestors ?? MAX_ENTITY_ANCESTORS,
            maxPlaces: opts.maxPlaces ?? MAX_PLACES,
            environment: environment(3, opts.activePluginIds),
          });

        return {
          diamond: yield* q([T2]),
          overDepth: yield* q([epicRef("c0")]),
          exactDepth: yield* q([epicRef("c1")]),
          maxPlaces1: yield* q([T2], { maxPlaces: 1 }),
          maxAncestors1: yield* q([T2], { maxAncestors: 1 }),
          alsoRoomy: yield* q([T2], { alsoPlaces: [E2], maxPlaces: 2 }),
          alsoFull: yield* q([T2], { alsoPlaces: [epicRef("c0")], maxPlaces: 4 }),
          alsoCrowded: yield* q([T2], { alsoPlaces: [E2, E1], maxPlaces: 1 }),
          stale: yield* q([T2], { activePluginIds: [] }),
          multiStart: yield* q([T2, E2], { maxPlaces: 3 }),
        };
      }),
    );

    expect(results.diamond.ancestors.get(T2)).toEqual([E1, E3, E2]);
    expect(sorted(results.diamond.places.map((p) => p.ref))).toEqual([E1, E2, E3]);
    expect(edgePairs(results.diamond.edges)).toEqual(
      sorted([`${T2} > ${E1}`, `${T2} > ${E3}`, `${E1} > ${E2}`, `${E3} > ${E2}`]),
    );
    expect(results.diamond.contextComplete.get(T2)).toBe(true);

    expect(results.overDepth.ancestors.get(epicRef("c0"))).toEqual(
      Array.from({ length: MAX_CONTEXT_DEPTH }, (_, n) => epicRef(`c${n + 1}`)),
    );
    expect(results.overDepth.contextComplete.get(epicRef("c0"))).toBe(false);
    expect(results.overDepth.edges).toHaveLength(MAX_CONTEXT_DEPTH);

    expect(results.exactDepth.ancestors.get(epicRef("c1"))).toHaveLength(MAX_CONTEXT_DEPTH);
    expect(results.exactDepth.contextComplete.get(epicRef("c1"))).toBe(true);

    for (const ctx of [results.maxPlaces1, results.maxAncestors1]) {
      expect(ctx.ancestors.get(T2)).toEqual([E1]);
      expect(ctx.places.map((p) => p.ref)).toEqual([E1]);
      expect(edgePairs(ctx.edges)).toEqual([`${T2} > ${E1}`]);
      expect(ctx.contextComplete.get(T2)).toBe(false);
    }

    expect(results.alsoRoomy.places.map((p) => p.ref)).toEqual([E1, E2]);
    expect(results.alsoRoomy.contextComplete.get(T2)).toBe(false);
    expect(sorted(results.alsoFull.places.map((p) => p.ref))).toEqual(
      sorted([E1, E2, E3, epicRef("c0")]),
    );
    expect(results.alsoFull.contextComplete.get(T2)).toBe(true);
    expect(results.alsoCrowded.places.map((p) => p.ref)).toEqual([E2]);
    expect(results.alsoCrowded.contextComplete.get(T2)).toBe(false);

    expect(results.stale.ancestors.get(T2)).toEqual([E1, E3, E2]);
    expect(results.stale.contextComplete.get(T2)).toBe(false);

    expect(results.multiStart.ancestors.get(E2)).toEqual([]);
    expect(results.multiStart.contextComplete.get(E2)).toBe(true);
    expect(results.multiStart.contextComplete.get(T2)).toBe(true);

    const unread = await read([T2], { unread: [E3] });
    expect(unread.ancestors.get(T2)).toEqual([E1, E3, E2]);
    expect(sorted(unread.places.map((p) => p.ref))).toEqual([E1, E2]);
    expect(edgePairs(unread.edges)).toContain(`${T2} > ${E3}`);
    expect(unread.contextComplete.get(T2)).toBe(false);
  });
});

describe("listSuggestions under a context", () => {
  it("lists the things at any depth below the context, oldest first, and applies the limit in the same read", async () => {
    const { limited, all, unscoped } = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        const under = (...parents: ReadonlyArray<string>) => ({
          relations: { complete: true, partOf: [...parents], linked: [] },
        });
        const add = (entity: ObservedEntity, minutes: number, kind = TICKET_KIND) =>
          reconcile(ACCOUNT_A, [entity], { minutes, complete: false, kind });
        yield* add(epic("e1", { concerns: [], ...under(PROJECT) }), 1, EPIC_KIND);
        yield* add(ticket("direct1", under(PROJECT)), 2);
        yield* add(ticket("deep1", under(epicRef("e1"))), 3);
        yield* add(ticket("outside"), 4);
        yield* add(ticket("direct2", under(PROJECT)), 5);
        yield* add(ticket("deep2", under(epicRef("e1"))), 6);
        const refsOf = (rows: ReadonlyArray<{ readonly ref: string }>) =>
          rows.map((row) => row.ref);
        return {
          limited: refsOf(
            yield* repository.listSuggestions({
              contextRef: PROJECT,
              limit: 3,
              now: at(3),
              askingKinds: [],
            }),
          ),
          all: refsOf(
            yield* repository.listSuggestions({
              contextRef: PROJECT,
              limit: 10,
              now: at(3),
              askingKinds: [],
            }),
          ),
          unscoped: refsOf(
            yield* repository.listSuggestions({
              contextRef: undefined,
              limit: 10,
              now: at(3),
              askingKinds: [],
            }),
          ),
        };
      }),
    );
    expect(limited).toEqual([ticketRef("direct1"), ticketRef("deep1"), ticketRef("direct2")]);
    expect(all).toEqual([
      ticketRef("direct1"),
      ticketRef("deep1"),
      ticketRef("direct2"),
      ticketRef("deep2"),
    ]);
    expect(unscoped).toEqual([...all.slice(0, 2), ticketRef("outside"), ...all.slice(2)]);
  });
});

describe("the Inbox: membership and counts", () => {
  it("deduplicates multi-account concerns, lists slow kinds beside fast, and routes Tasks to With Hercule even after concerns clear", async () => {
    const multi = await run(({ reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1", { concerns: ["assigned", "opened"] })], {
          minutes: 1,
        });
        yield* reconcile(ACCOUNT_B, [ticket("t1", { concerns: ["review-requested"] })], {
          minutes: 2,
        });
        yield* reconcile(ACCOUNT_A, [epic("e1")], { minutes: 2, kind: EPIC_KIND });
        return { inbox: yield* readInbox(3), counts: yield* countInbox(3) };
      }),
    );
    expect(multi.inbox.things).toHaveLength(2);
    expect(multi.inbox.total).toBe(2);
    expect(thingRefs(multi.inbox)).toEqual([epicRef("e1"), ticketRef("t1")]);
    expect(multi.counts.savedQueries.find((q) => q.id === "everything")!.count).toBe(2);
    expect(multi.counts.sources).toMatchObject([{ source: PLUGIN, count: 2 }]);

    const taskSteps = await run(({ reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1"), ticket("t2")], { minutes: 1 });
        const task = yield* linkTaskToRef(ticketRef("t1"), 2);
        const everything = yield* readInbox(3);
        const held = yield* inbox.readFirstPage(inboxEnvironment(3), {
          list: { savedQuery: "with-hercule" },
        });
        const counts = yield* countInbox(3);
        yield* reconcile(ACCOUNT_A, [], { minutes: 4 });
        const afterClear = yield* readInbox(5);
        return { task, inbox: everything, held, counts, afterClear };
      }),
    );
    const byRef = new Map(taskSteps.inbox.things.map((thing) => [thing.ref, thing]));
    expect(byRef.get(ticketRef("t1"))).toMatchObject({ task: { id: taskSteps.task.id } });
    expect(byRef.get(ticketRef("t2"))!.task).toBeUndefined();
    expect(thingRefs(taskSteps.held)).toEqual([ticketRef("t1")]);
    expect(taskSteps.counts.savedQueries.map((query) => [query.id, query.count])).toEqual([
      ["waits", 0],
      ["mine", 0],
      ["updates", 1],
      ["with-hercule", 1],
      ["everything", 2],
    ]);
    expect(
      taskSteps.afterClear.things.map((thing) => [thing.ref, thing.task?.id, thing.accounts]),
    ).toEqual([[ticketRef("t1"), taskSteps.task.id, [ACCOUNT_A]]]);
  });

  it("sends the same number of statements for 10 things as for 100", async () => {
    const countStatements = (cards: number) =>
      run(({ reconcile }) =>
        Effect.gen(function* () {
          const relations = { complete: true, partOf: [PROJECT], linked: [] };
          yield* reconcile(
            ACCOUNT_A,
            Array.from({ length: cards }, (_, index) => ticket(`t${index}`, { relations })),
            { minutes: 1 },
          );
          yield* reconcile(ACCOUNT_A, [project()], { minutes: 2, kind: PROJECT_KIND });
          const statements: Array<string> = [];
          const inbox = yield* readInbox(3).pipe(
            Effect.provideService(Statement.CurrentTransformer, (statement) =>
              Effect.sync(() => {
                statements.push(statement.compile()[0]);
                return statement;
              }),
            ),
          );
          return { statements, inbox };
        }),
      );
    const small = await countStatements(10);
    const large = await countStatements(100);
    expect(small.inbox.things).toHaveLength(10);
    expect(large.inbox.things).toHaveLength(100);
    expect(large.statements).toHaveLength(small.statements.length);
    expect(small.statements.length).toBeLessThanOrEqual(14);
  });
});

describe("the arrival counter", () => {
  it("rises only for new things and returning concerns, not restore, and never resets after prune", async () => {
    const newest = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        const steps: Array<number> = [];
        yield* reconcile(ACCOUNT_A, [ticket("t1", { sourceUpdatedAt: at(1) })], { minutes: 1 });
        steps.push(yield* latestArrival(sql));
        yield* repository.refresh({
          connectionId: ACCOUNT_A,
          observed: [ticket("t1", { sourceUpdatedAt: at(1) })],
          environment: environment(2),
        });
        steps.push(yield* latestArrival(sql));
        yield* reconcile(ACCOUNT_A, [ticket("t1", { title: "Renamed", sourceUpdatedAt: at(3) })], {
          minutes: 3,
        });
        steps.push(yield* latestArrival(sql));
        yield* reconcile(
          ACCOUNT_B,
          [ticket("t1", { concerns: ["opened"], sourceUpdatedAt: at(3) })],
          { minutes: 4 },
        );
        steps.push(yield* latestArrival(sql));
        yield* reconcile(ACCOUNT_A, [], { minutes: 5 });
        yield* reconcile(ACCOUNT_B, [], { minutes: 5 });
        yield* reconcile(ACCOUNT_A, [ticket("t1", { sourceUpdatedAt: at(3), title: "Renamed" })], {
          minutes: 6,
        });
        steps.push(yield* latestArrival(sql));
        const id = (yield* readInbox(6)).things[0]!.id;
        yield* repository.dismiss([id], "user", at(7));
        yield* repository.restore([id], "user", at(8));
        steps.push(yield* latestArrival(sql));
        yield* reconcile(ACCOUNT_A, [], { minutes: 9 });
        yield* repository.pruneEntities(atDay(40));
        yield* reconcile(ACCOUNT_A, [ticket("t2")], { minutes: 41 * 24 * 60 });
        steps.push(yield* latestArrival(sql));
        return steps;
      }),
    );
    expect(newest).toEqual([1, 1, 1, 1, 2, 2, 3]);
  });
});

describe("dismissal", () => {
  it("keeps a dismissed thing out through a new concern, its concerns emptying, 30 days and a concern returning, until restore", async () => {
    const steps = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 1 });
        const id = (yield* readInbox(2)).things[0]!.id;
        const dismissed = yield* repository.dismiss([id], "user", at(3));
        const again = yield* repository.dismiss([id], "user", at(4));
        yield* reconcile(
          ACCOUNT_A,
          [ticket("t1", { concerns: ["assigned", "review-requested"] })],
          {
            minutes: 5,
          },
        );
        const afterNewConcern = yield* readInbox(6);
        yield* reconcile(ACCOUNT_A, [], { minutes: 7 });
        const pruned = yield* repository.pruneEntities(atDay(31));
        yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 32 * 24 * 60 });
        const afterReturn = yield* readInbox(32 * 24 * 60 + 1);
        const restored = yield* repository.restore([id], "session:abc", atDay(33));
        const restoredBy = yield* sql<{
          readonly restored_by: string | null;
          readonly dismissed_by: string | null;
        }>`
          SELECT restored_by, dismissed_by FROM external_entities WHERE id = ${uuidFromString(id)}`;
        const afterRestore = yield* readInbox(33 * 24 * 60 + 1);
        const unknownId = uuidToString(mintUuid());
        const unknown = yield* repository.dismiss([id, unknownId], "user", at(1));
        return {
          id,
          unknownId,
          dismissed,
          again,
          afterNewConcern,
          pruned,
          afterReturn,
          restored,
          restoredBy,
          afterRestore,
          unknown,
        };
      }),
    );
    const moved = (changed: boolean) => ({
      moved: [{ id: steps.id, ref: ticketRef("t1"), changed }],
    });
    expect(steps.dismissed).toEqual(moved(true));
    // Dismissing again moves the dismissal to the new time.
    expect(steps.again).toEqual(moved(true));
    expect(steps.afterNewConcern.things).toEqual([]);
    expect(steps.pruned.entities).toBe(0);
    expect(steps.afterReturn.things).toEqual([]);
    expect(steps.restored).toEqual(moved(true));
    expect(steps.restoredBy).toEqual([{ restored_by: "session:abc", dismissed_by: null }]);
    expect(thingRefs(steps.afterRestore)).toEqual([ticketRef("t1")]);
    // An unknown id refuses the whole call, naming it.
    expect(steps.unknown).toEqual({ missing: [steps.unknownId] });
  });
});

describe("listWanted and failed reads", () => {
  const names = Array.from({ length: 51 }, (_, index) => `t${String(index).padStart(2, "0")}`);

  it("rotates across 51 wanted refs, filters by prefix/own inventory/places, wants projects/peers once, and caps parents at MAX_CONTEXT_PARENTS", async () => {
    const calls = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(
          ACCOUNT_A,
          names.map((name) => ticket(name)),
          { minutes: 1 },
        );
        const ask = (minutes: number) =>
          repository.listWanted({
            connectionId: ACCOUNT_B,
            refPrefix: TICKET_PREFIX,
            includesSignalRefs: true,
            limit: 50,
            now: at(minutes),
          });
        return [yield* ask(2), yield* ask(3), yield* ask(4)];
      }),
    );
    expect(calls[0]).toHaveLength(50);
    expect(new Set([...calls[0]!, ...calls[1]!]).size).toBe(51);
    expect(calls[1]![0]).toBe(ticketRef(names[50]!));

    const scoping = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        const relations = { complete: true, partOf: [PROJECT], linked: [ticketRef("peer")] };
        yield* reconcile(ACCOUNT_A, [ticket("t1", { relations })], { minutes: 1 });
        yield* reconcile(ACCOUNT_A, [epic("e1")], { minutes: 1, kind: EPIC_KIND });
        const ask = (connectionId: string, refPrefix: string, minutes: number) =>
          repository.listWanted({
            connectionId,
            refPrefix,
            includesSignalRefs: refPrefix === TICKET_PREFIX,
            limit: 50,
            now: at(minutes),
          });
        const ownTicket = yield* ask(ACCOUNT_A, TICKET_PREFIX, 2);
        const otherTicket = yield* ask(ACCOUNT_B, TICKET_PREFIX, 2);
        const projectBefore = yield* ask(ACCOUNT_A, "acme-tracker:project:", 2);
        yield* repository.refresh({
          connectionId: ACCOUNT_A,
          observed: [partialTicket("peer", "A peer")],
          environment: environment(3),
        });
        const peerAfter = yield* ask(ACCOUNT_A, TICKET_PREFIX, 10);

        yield* reconcile(ACCOUNT_A, [project()], { minutes: 4, kind: PROJECT_KIND });
        const beforeSnap = yield* snapshotRows(sql);
        const listedByOwner = yield* ask(ACCOUNT_A, "acme-tracker:project:", 5);
        const unchanged =
          (yield* snapshotRows(sql)).observations.length === beforeSnap.observations.length;
        const wantedByOther = yield* ask(ACCOUNT_B, "acme-tracker:project:", 6);
        yield* reconcile(ACCOUNT_A, [], { minutes: 7, kind: PROJECT_KIND });
        const afterDropped = yield* ask(ACCOUNT_A, "acme-tracker:project:", 40);
        return {
          ownTicket,
          otherTicket,
          projectBefore,
          peerAfter,
          listedByOwner,
          unchanged,
          wantedByOther,
          afterDropped,
        };
      }),
    );
    expect(scoping.ownTicket).toEqual([ticketRef("peer")]);
    expect([...scoping.otherTicket].sort()).toEqual([ticketRef("peer"), ticketRef("t1")]);
    expect(scoping.projectBefore).toEqual([PROJECT]);
    expect(scoping.peerAfter).toEqual([]);
    expect(scoping.listedByOwner).toEqual([]);
    expect(scoping.unchanged).toBe(true);
    expect(scoping.wantedByOther).toEqual([PROJECT]);
    expect(scoping.afterDropped).toEqual([PROJECT]);

    const parentCap = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        const parents = Array.from(
          { length: 50 },
          (_, index) => `acme-tracker:project:p${String(index).padStart(2, "0")}`,
        );
        yield* reconcile(
          ACCOUNT_A,
          [ticket("t1", { relations: { complete: true, partOf: parents, linked: [] } })],
          { minutes: 1 },
        );
        return yield* repository.listWanted({
          connectionId: ACCOUNT_A,
          refPrefix: "acme-tracker:project:",
          includesSignalRefs: false,
          limit: 50,
          now: at(2),
        });
      }),
    );
    expect(parentCap).toHaveLength(MAX_CONTEXT_PARENTS);
    expect(parentCap).toEqual(
      Array.from(
        { length: MAX_CONTEXT_PARENTS },
        (_, index) => `acme-tracker:project:p${String(index).padStart(2, "0")}`,
      ),
    );
  });

  it("makes a ref that failed wait 120 seconds, then 240, and a good read resets the wait", async () => {
    const waits = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1")], { minutes: 0 });
        const fail = (seconds: number) =>
          repository.reportMissing({
            connectionId: ACCOUNT_B,
            ref: ticketRef("t1"),
            reason: "inaccessible",
            environment: {
              now: new Date(BASE + seconds * 1000).toISOString(),
              activePluginIds: [PLUGIN],
            },
          });
        const asks = (seconds: number) =>
          Effect.map(
            repository.listWanted({
              connectionId: ACCOUNT_B,
              refPrefix: TICKET_PREFIX,
              includesSignalRefs: true,
              limit: 50,
              now: new Date(BASE + seconds * 1000).toISOString(),
            }),
            (refs) => refs.length,
          );
        yield* fail(10);
        const results: Array<number> = [];
        results.push(yield* asks(100)); // 90 s after the first failure: waits
        results.push(yield* asks(130)); // 120 s after: asked again
        yield* fail(130);
        results.push(yield* asks(250)); // 120 s after the second failure: still waits (240 s)
        results.push(yield* asks(370)); // 240 s after: asked again
        yield* repository.refresh({
          connectionId: ACCOUNT_B,
          observed: [ticket("t1", { concerns: [] })],
          environment: {
            now: new Date(BASE + 400_000).toISOString(),
            activePluginIds: [PLUGIN],
          },
        });
        yield* fail(500);
        results.push(yield* asks(640)); // the first failure again: 120 s
        return results;
      }),
    );
    expect(waits).toEqual([0, 1, 0, 1, 1]);
  });
});

describe("pruning", () => {
  it("deletes only what nothing needs, and keeps the observations that are still wanted", async () => {
    const outcome = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        const relations = {
          complete: true,
          partOf: [PROJECT, "acme-tracker:project:unread"],
          linked: [],
        };
        yield* reconcile(
          ACCOUNT_A,
          [
            ticket("plain"),
            ticket("linked"),
            ticket("dismissed"),
            ticket("recent"),
            ticket("concerned", { relations }),
          ],
          { minutes: 0 },
        );
        yield* reconcile(ACCOUNT_A, [project(), project({ ref: "acme-tracker:project:orphan" })], {
          minutes: 0,
          kind: PROJECT_KIND,
        });
        const dismissedId = (yield* readInbox(1)).things.find(
          (card) => card.ref === ticketRef("dismissed"),
        )!.id;
        yield* linkTaskToRef(ticketRef("linked"), 1, "done");
        yield* repository.dismiss([dismissedId], "user", atDay(1));
        // Day 1: everything but "concerned" leaves the inventory. "recent" leaves at day 25.
        yield* reconcile(ACCOUNT_A, [ticket("recent"), ticket("concerned", { relations })], {
          minutes: 24 * 60,
        });
        yield* reconcile(ACCOUNT_A, [ticket("concerned", { relations })], {
          minutes: 25 * 24 * 60,
        });
        // A project the inventory still lists is kept, so "orphan" leaves it too.
        yield* reconcile(ACCOUNT_A, [project()], { minutes: 25 * 24 * 60, kind: PROJECT_KIND });
        yield* repository.reportMissing({
          connectionId: ACCOUNT_B,
          ref: ticketRef("ghost"),
          reason: "inaccessible",
          environment: environment(0),
        });
        yield* repository.reportMissing({
          connectionId: ACCOUNT_B,
          ref: "acme-tracker:project:unread",
          reason: "inaccessible",
          environment: environment(0),
        });

        const result = yield* repository.pruneEntities(atDay(32));
        const entities = yield* sql<{
          readonly ref: string;
        }>`SELECT ref FROM external_entities ORDER BY ref`;
        const observations = yield* sql<{ readonly ref: string }>`
          SELECT DISTINCT ref FROM external_entity_observations WHERE connection_id = ${uuidFromString(ACCOUNT_B)}
          ORDER BY ref`;
        return {
          result,
          entities: entities.map((row) => row.ref),
          observations: observations.map((row) => row.ref),
        };
      }),
    );
    expect(outcome.entities).toEqual([
      PROJECT,
      ticketRef("concerned"),
      ticketRef("dismissed"),
      ticketRef("linked"),
      ticketRef("recent"),
    ]);
    // The ghost has no record and nobody wants it. The unread parent is above a concerned ticket.
    expect(outcome.observations).toEqual(["acme-tracker:project:unread"]);
    // The two deleted entities (plain, orphan) take their own observation rows with them.
    expect(outcome.result).toEqual({ entities: 2, observations: 3 });
  });
});

describe("standings for a search", () => {
  it("marks a ref known, on-work with its Task, or leaves it out as new", async () => {
    const standings = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("known"), ticket("busy")], { minutes: 1 });
        const task = yield* linkTaskToRef(ticketRef("busy"), 2);
        const found = yield* repository.readStandings([
          ticketRef("known"),
          ticketRef("busy"),
          ticketRef("new"),
        ]);
        return { task, found };
      }),
    );
    expect([...standings.found.entries()].sort()).toEqual([
      [ticketRef("busy"), { standing: "on-work", taskId: standings.task.id }],
      [ticketRef("known"), { standing: "known", taskId: undefined }],
    ]);
  });
});

describe("what changed outside", () => {
  type WorkSlots = Extract<EntitySlots, { readonly card: string }>;
  const STATUS_OPEN = { shape: "ring", tone: "quiet", label: "Open" } as const;
  const STATUS_REVIEW = { shape: "ring", tone: "active", label: "In review" } as const;
  /** The word the plugin later gives the status whose key is still `open`. */
  const STATUS_RENAMED = { shape: "ring", tone: "quiet", label: "Raised" } as const;

  /** Builds a ticket with an owner and a status, and the kind's own words for a move when `reasonTemplates` is given. */
  const owned = (
    name: string,
    input: {
      readonly owner?: string;
      readonly status?: typeof STATUS_OPEN | typeof STATUS_REVIEW | typeof STATUS_RENAMED;
      /** The key of the status in the kind's table. Defaults to the lower-cased word. */
      readonly statusKey?: string;
      readonly reasonTemplates?: NonNullable<WorkSlots["reasonTemplates"]>;
      readonly sourceUpdatedAt?: string;
    } = {},
  ) => {
    const { sourceUpdatedAt, statusKey, ...slots } = input;
    return ticket(name, {
      slots: { ...(TICKET_SLOTS(name) as WorkSlots), ...slots },
      ...(slots.status === undefined
        ? {}
        : { status: statusKey ?? slots.status.label.toLowerCase().replace(" ", "_") }),
      ...(sourceUpdatedAt === undefined ? {} : { sourceUpdatedAt }),
    });
  };

  const readDetail = (
    context: Pick<Parameters<Parameters<typeof run>[0]>[0], "repository" | "sql">,
    name: string,
    minutes: number,
  ) =>
    Effect.gen(function* () {
      const rows = yield* context.sql<{ readonly id: Uint8Array }>`
        SELECT id FROM external_entities WHERE ref = ${ticketRef(name)}`;
      const found = yield* context.repository.readEntity(uuidToString(rows[0]!.id), {
        ...environment(minutes),
        activeKinds: new Set([TICKET_KIND]),
      });
      return Option.getOrThrow(found);
    });

  it("records owner/status/cleared-owner/template changes (ignoring first sight, word-only renames, older reads) without side effects", async () => {
    const main = await run((context) =>
      Effect.gen(function* () {
        const { reconcile, sql } = context;
        yield* reconcile(
          ACCOUNT_A,
          [
            owned("t1", {
              owner: "Mei",
              status: STATUS_OPEN,
              statusKey: "open",
              sourceUpdatedAt: at(1),
            }),
          ],
          { minutes: 1 },
        );
        const task = yield* linkTaskToRef(ticketRef("t1"), 2);
        const first = yield* countRows(sql, "external_entity_timeline");

        // Older read from another Connection is refused -> no timeline row
        yield* reconcile(
          ACCOUNT_B,
          [owned("t1", { owner: "Kofi", status: STATUS_REVIEW, sourceUpdatedAt: at(0) })],
          { minutes: 2 },
        );
        const afterOlder = yield* countRows(sql, "external_entity_timeline");

        // Word-only rename with same key -> no timeline row
        yield* reconcile(
          ACCOUNT_A,
          [
            owned("t1", {
              owner: "Mei",
              status: STATUS_RENAMED,
              statusKey: "open",
              sourceUpdatedAt: at(2),
            }),
          ],
          { minutes: 3 },
        );
        const afterWordOnly = yield* countRows(sql, "external_entity_timeline");

        const counts = Effect.all({
          signals: countRows(sql, "signals"),
          events: countRows(sql, "events"),
          tasks: sql`SELECT * FROM tasks`,
          claims: countRows(sql, "external_entity_relation_claims"),
        });
        const cardBefore = (yield* readInbox(3)).things[0]!;
        const sideBefore = yield* counts;

        // Owner change, status key change, repeat, and cleared owner
        yield* reconcile(
          ACCOUNT_A,
          [
            owned("t1", {
              owner: "Kofi",
              status: STATUS_RENAMED,
              statusKey: "raised",
              sourceUpdatedAt: at(4),
            }),
          ],
          { minutes: 5 },
        );
        yield* reconcile(
          ACCOUNT_A,
          [
            owned("t1", {
              owner: "Kofi",
              status: STATUS_RENAMED,
              statusKey: "raised",
              sourceUpdatedAt: at(6),
            }),
          ],
          { minutes: 7 },
        );
        yield* reconcile(
          ACCOUNT_A,
          [owned("t1", { status: STATUS_RENAMED, statusKey: "raised", sourceUpdatedAt: at(8) })],
          { minutes: 9 },
        );
        const sideAfter = yield* counts;
        const cardAfter = (yield* readInbox(10)).things[0]!;
        const storedCleared = yield* sql<{
          readonly reason: string;
          readonly person: string | null;
        }>`
          SELECT reason, person FROM external_entity_timeline ORDER BY id DESC LIMIT 1`;
        return {
          task,
          first,
          afterOlder,
          afterWordOnly,
          sideBefore,
          sideAfter,
          cardBefore,
          cardAfter,
          storedCleared,
          detail: yield* readDetail(context, "t1", 10),
        };
      }),
    );

    expect(main.first).toBe(0);
    expect(main.afterOlder).toBe(0);
    expect(main.afterWordOnly).toBe(0);
    expect(main.sideAfter).toEqual(main.sideBefore);
    expect(main.cardAfter).toMatchObject({
      task: { id: main.task.id },
      accounts: main.cardBefore.accounts,
    });
    expect(main.storedCleared).toEqual([{ reason: "reassigned", person: null }]);
    expect(main.detail.timeline).toEqual([
      { reason: "reassigned", sentence: { say: "Now with Kofi", tone: "plain" }, at: at(5) },
      { reason: "moved", sentence: { say: "Moved to Raised", tone: "plain" }, at: at(5) },
      { reason: "reassigned", sentence: { say: "Unassigned", tone: "plain" }, at: at(9) },
    ]);
    expect(main.detail.latestChange).toEqual(main.detail.timeline[2]);

    // Refresh with kind's own template, place latestChange (hidden when restricted), and prune cleanup
    const extra = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        const reasonTemplates = {
          moved: { say: "Now {value} at the tracker", tone: "good" },
        } as const;
        yield* reconcile(ACCOUNT_A, [owned("t1", { status: STATUS_OPEN, reasonTemplates })], {
          minutes: 1,
        });
        yield* repository.refresh({
          connectionId: ACCOUNT_A,
          observed: [
            owned("t1", { status: STATUS_REVIEW, reasonTemplates, sourceUpdatedAt: at(2) }),
          ],
          environment: environment(3),
        });
        const refreshed = yield* readAbove(repository, ticketRef("t1"), 4);

        const placeWith = (label: string, minutes: number) => ({
          ...project({ sourceUpdatedAt: at(minutes), status: label.toLowerCase() }),
          slots: {
            ...PROJECT_SLOTS,
            status: { shape: "ring", tone: "quiet", label },
          } as EntitySlots,
        });
        yield* reconcile(ACCOUNT_A, [placeWith("Planned", 1)], { minutes: 1, kind: PROJECT_KIND });
        yield* reconcile(ACCOUNT_A, [placeWith("Underway", 2)], { minutes: 2, kind: PROJECT_KIND });
        const readPlace = () =>
          repository.readContext({
            starts: [PROJECT],
            alsoPlaces: [PROJECT],
            maxAncestors: MAX_ENTITY_ANCESTORS,
            maxPlaces: MAX_PLACES,
            environment: environment(3),
          });
        const readablePlace = (yield* readPlace()).places;
        yield* repository.reportMissing({
          connectionId: ACCOUNT_A,
          ref: PROJECT,
          reason: "inaccessible",
          environment: environment(4),
        });
        const restrictedPlace = (yield* readPlace()).places;

        yield* reconcile(ACCOUNT_A, [], { minutes: 5 });
        yield* reconcile(ACCOUNT_A, [], { minutes: 5, kind: PROJECT_KIND });
        yield* repository.pruneEntities(atDay(32));
        const remainingTimeline = yield* countRows(sql, "external_entity_timeline");
        return { refreshed, readablePlace, restrictedPlace, remainingTimeline };
      }),
    );
    expect(extra.refreshed.latestChange).toEqual({
      reason: "moved",
      sentence: { say: "Now In review at the tracker", tone: "good" },
      at: at(3),
    });
    expect(extra.readablePlace[0]!.latestChange).toEqual({
      reason: "moved",
      sentence: { say: "Moved to Underway", tone: "plain" },
      at: at(2),
    });
    expect(extra.restrictedPlace[0]).toMatchObject({ restricted: true });
    expect(extra.restrictedPlace[0]).not.toHaveProperty("latestChange");
    expect(extra.remainingTimeline).toBe(0);
  });

  it("reads the latest change of every thing in the same number of statements for 10 things as for 100", async () => {
    const countStatements = (cards: number) =>
      run(({ repository, reconcile }) =>
        Effect.gen(function* () {
          const names = Array.from({ length: cards }, (_, index) => `t${index}`);
          yield* reconcile(
            ACCOUNT_A,
            names.map((name) => owned(name, { owner: "Mei" })),
            { minutes: 1 },
          );
          yield* reconcile(
            ACCOUNT_A,
            names.map((name) => owned(name, { owner: "Kofi", sourceUpdatedAt: at(2) })),
            { minutes: 3 },
          );
          const statements: Array<string> = [];
          const context = yield* repository
            .readContext({
              starts: names.map((name) => ticketRef(name)),
              maxAncestors: MAX_ENTITY_ANCESTORS,
              maxPlaces: MAX_PLACES,
              environment: environment(4),
            })
            .pipe(
              Effect.provideService(Statement.CurrentTransformer, (statement) =>
                Effect.sync(() => {
                  statements.push(statement.compile()[0]);
                  return statement;
                }),
              ),
            );
          return { statements, context };
        }),
      );
    const small = await countStatements(10);
    const large = await countStatements(100);
    expect(
      [...large.context.latestChanges.values()].every((change) => change.reason === "reassigned"),
    ).toBe(true);
    expect(large.context.latestChanges.size).toBe(100);
    expect(large.statements).toHaveLength(small.statements.length);
  });
});

describe("a new link from a source as news", () => {
  const linkedTo = (...refs: ReadonlyArray<string>) => ({
    complete: true,
    partOf: [],
    linked: refs,
  });

  const readLinkedRows = (sql: SqlClient.SqlClient) =>
    sql<{
      readonly ref: string;
      readonly target_ref: string | null;
    }>`SELECT ref, target_ref FROM external_entity_timeline
       WHERE reason = 'linked' ORDER BY id`;

  it("writes one row per end for new source/URL links, and none for first sight, repeats, second Connections, or existing person links", async () => {
    const sourceLink = await run(({ reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1"), ticket("t2")], { minutes: 1 });
        yield* reconcile(
          ACCOUNT_A,
          [
            ticket("t1", { relations: linkedTo(ticketRef("t2")), sourceUpdatedAt: at(2) }),
            ticket("t2"),
          ],
          { minutes: 3 },
        );
        const first = yield* readLinkedRows(sql);
        yield* reconcile(
          ACCOUNT_A,
          [
            ticket("t1", { relations: linkedTo(ticketRef("t2")), sourceUpdatedAt: at(4) }),
            ticket("t2"),
          ],
          { minutes: 5 },
        );
        yield* reconcile(
          ACCOUNT_B,
          [
            ticket("t1", { relations: linkedTo(ticketRef("t2")), sourceUpdatedAt: at(6) }),
            ticket("t2"),
          ],
          { minutes: 7 },
        );
        return { first, last: yield* readLinkedRows(sql) };
      }),
    );
    expect(sourceLink.first).toEqual([
      { ref: ticketRef("t1"), target_ref: ticketRef("t2") },
      { ref: ticketRef("t2"), target_ref: ticketRef("t1") },
    ]);
    expect(sourceLink.last).toEqual(sourceLink.first);

    const url = "https://forge.example/changes/7";
    const withUrl = (name: string, minutes: number): ObservedEntity => ({
      ...ticket(name, {
        relations: { complete: true, partOf: [], linked: [], linkedUrls: [url] },
        sourceUpdatedAt: at(minutes),
      }),
      recognized: {
        urlTargets: new Map([[url, { recognized: "ref", ref: ticketRef("t2") }]]),
        textTargets: new Map(),
      },
    });

    const firstSightAndPerson = await run(({ reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t2"), ticket("t3")], { minutes: 1 });
        yield* reconcile(ACCOUNT_A, [ticket("t1", { relations: linkedTo(ticketRef("t2")) })], {
          minutes: 2,
          complete: false,
        });
        yield* reconcile(ACCOUNT_A, [withUrl("t4", 2)], { minutes: 2, complete: false });
        yield* sql`INSERT INTO external_entity_relation_claims
          (from_ref, relation, to_ref, claim_type, actor, evidence_key, state, observed_at)
          VALUES (${ticketRef("t2")}, 'linked', ${ticketRef("t3")}, 'person', 'user', '', 'current', ${at(1)})`;
        yield* reconcile(
          ACCOUNT_A,
          [
            ticket("t3", { relations: linkedTo(ticketRef("t2")), sourceUpdatedAt: at(2) }),
            ticket("t2"),
          ],
          { minutes: 3 },
        );
        return yield* readLinkedRows(sql);
      }),
    );
    expect(firstSightAndPerson).toEqual([]);

    const urlLater = await run(({ reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(ACCOUNT_A, [ticket("t1"), ticket("t2")], { minutes: 1 });
        yield* reconcile(ACCOUNT_A, [withUrl("t1", 2)], { minutes: 3, complete: false });
        yield* reconcile(ACCOUNT_A, [withUrl("t1", 4)], { minutes: 5, complete: false });
        return yield* readLinkedRows(sql);
      }),
    );
    expect(urlLater.map((row) => [row.ref, row.target_ref])).toEqual([
      [ticketRef("t1"), ticketRef("t2")],
      [ticketRef("t2"), ticketRef("t1")],
    ]);
  });
});

describe("listWanted: how often a ref is read again", () => {
  const SECOND = 1000;
  const HOUR = 60 * MINUTE;

  /** Returns the instant `milliseconds` after the start of the test, as an ISO string. */
  const atMs = (milliseconds: number): string => new Date(BASE + milliseconds).toISOString();

  /** Asks Connection B, which lists nothing, for the tickets it should read at `milliseconds`. */
  const askTickets = (repository: Repository, milliseconds: number, limit = 50) =>
    repository.listWanted({
      connectionId: ACCOUNT_B,
      refPrefix: TICKET_PREFIX,
      includesSignalRefs: true,
      limit,
      now: atMs(milliseconds),
    });

  /** Writes a session of `taskId` with the given status, last active at `lastActivityAt`. */
  const insertSession = (
    sql: SqlClient.SqlClient,
    taskId: string,
    options: {
      readonly status: "idle" | "busy";
      readonly lastActivityAt: string;
      readonly archived?: boolean;
    },
  ) =>
    Effect.gen(function* () {
      const runner = mintUuid();
      yield* sql`INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                                      credential_hash, created_at, updated_at)
                 VALUES (${runner}, ${uuidToString(runner)}, 'online', 'active', 0, '[]',
                         ${uuidToString(runner)}, ${at(0)}, ${at(0)})`;
      yield* sql`INSERT INTO sessions (id, permission_profile_id, provider_account_id, runner_id,
                                       requested_access_mode, access_mode, spec, title, status,
                                       created_at, last_activity_at, task_id, archived_at, archived_by)
                 VALUES (${mintUuid()}, ${mintUuid()}, ${mintUuid()}, ${runner}, 'default', 'default',
                         '{}', 'thread', ${options.status}, ${at(0)}, ${options.lastActivityAt},
                         ${uuidFromString(taskId)},
                         ${options.archived === true ? at(0) : null},
                         ${options.archived === true ? "user" : null})`;
    });

  it("enforces refresh cadence tiers (concerned, hot, warm, cool, cold, and fetched projects)", async () => {
    for (const c of [
      { tier: "concerned", concerned: true, idleFor: 0 },
      { tier: "hot", concerned: false, idleFor: 10 * MINUTE },
    ]) {
      const asked = await run(({ repository, reconcile }) =>
        Effect.gen(function* () {
          yield* reconcile(ACCOUNT_A, [ticket("t1", c.concerned ? {} : { concerns: [] })], {
            minutes: 0,
          });
          if (!c.concerned) yield* linkTaskToRef(ticketRef("t1"), 0);
          return {
            first: yield* askTickets(repository, c.idleFor),
            again: yield* askTickets(repository, c.idleFor),
          };
        }),
      );
      expect(asked, c.tier).toEqual({ first: [ticketRef("t1")], again: [ticketRef("t1")] });
    }

    for (const c of [
      { tier: "warm", idleFor: HOUR, waits: 5 * MINUTE },
      { tier: "cool", idleFor: 2 * DAY, waits: 15 * MINUTE },
      { tier: "cold", idleFor: 8 * DAY, waits: 30 * MINUTE },
    ]) {
      const asked = await run(({ repository, reconcile }) =>
        Effect.gen(function* () {
          yield* reconcile(ACCOUNT_A, [ticket("t1", { concerns: [] })], { minutes: 0 });
          yield* linkTaskToRef(ticketRef("t1"), 0);
          return {
            first: yield* askTickets(repository, c.idleFor),
            early: yield* askTickets(repository, c.idleFor + c.waits - SECOND),
            due: yield* askTickets(repository, c.idleFor + c.waits),
          };
        }),
      );
      expect(asked, c.tier).toEqual({
        first: [ticketRef("t1")],
        early: [],
        due: [ticketRef("t1")],
      });
    }

    const projectAsked = await run(({ repository, reconcile }) =>
      Effect.gen(function* () {
        const relations = { complete: true, partOf: [PROJECT], linked: [] };
        yield* reconcile(ACCOUNT_A, [ticket("t1", { relations })], { minutes: 0 });
        yield* reconcile(ACCOUNT_A, [project()], { minutes: 0, kind: PROJECT_KIND });
        const ask = (milliseconds: number) =>
          repository.listWanted({
            connectionId: ACCOUNT_B,
            refPrefix: "acme-tracker:project:",
            includesSignalRefs: false,
            limit: 50,
            now: atMs(milliseconds),
          });
        return {
          first: yield* ask(MINUTE),
          early: yield* ask(16 * MINUTE),
          due: yield* ask(31 * MINUTE),
        };
      }),
    );
    expect(projectAsked, "project").toEqual({ first: [PROJECT], early: [], due: [PROJECT] });
  });

  it("heats quiet refs for active (non-archived) Threads, prioritizes hot over cold, and prevents cold starvation", async () => {
    const heating = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(
          ACCOUNT_A,
          [
            ticket("busy", { concerns: [] }),
            ticket("moved", { concerns: [] }),
            ticket("archived", { concerns: [] }),
          ],
          { minutes: 0 },
        );
        const busy = yield* linkTaskToRef(ticketRef("busy"), 0);
        const moved = yield* linkTaskToRef(ticketRef("moved"), 0);
        const archived = yield* linkTaskToRef(ticketRef("archived"), 0);
        const quiet = 8 * DAY;
        yield* askTickets(repository, quiet);
        yield* insertSession(sql, busy.id, { status: "busy", lastActivityAt: at(0) });
        yield* insertSession(sql, moved.id, { status: "idle", lastActivityAt: atMs(quiet) });
        yield* insertSession(sql, archived.id, {
          status: "busy",
          lastActivityAt: atMs(quiet),
          archived: true,
        });
        return yield* askTickets(repository, quiet + MINUTE);
      }),
    );
    expect(heating).toEqual([ticketRef("busy"), ticketRef("moved")]);

    const priority = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(
          ACCOUNT_A,
          [ticket("a-cold", { concerns: [] }), ticket("b-hot", { concerns: [] })],
          { minutes: 0 },
        );
        yield* linkTaskToRef(ticketRef("a-cold"), 0);
        const hot = yield* linkTaskToRef(ticketRef("b-hot"), 0);
        yield* insertSession(sql, hot.id, { status: "busy", lastActivityAt: at(0) });
        const quiet = 8 * DAY;
        yield* askTickets(repository, quiet);
        return yield* askTickets(repository, quiet + 30 * MINUTE, 1);
      }),
    );
    expect(priority).toEqual([ticketRef("b-hot")]);

    const fairness = await run(({ repository, reconcile, sql }) =>
      Effect.gen(function* () {
        const hotNames = ["h1", "h2", "h3"];
        yield* reconcile(
          ACCOUNT_A,
          ["z-cold", ...hotNames].map((name) => ticket(name, { concerns: [] })),
          { minutes: 0 },
        );
        yield* linkTaskToRef(ticketRef("z-cold"), 0);
        for (const name of hotNames) {
          const task = yield* linkTaskToRef(ticketRef(name), 0);
          yield* insertSession(sql, task.id, { status: "busy", lastActivityAt: at(0) });
        }
        const quiet = 8 * DAY;
        yield* askTickets(repository, quiet, 4);
        const whenColdBecameDue = yield* askTickets(
          repository,
          quiet + 30 * MINUTE + 10 * SECOND,
          3,
        );
        const aMinuteLater = yield* askTickets(repository, quiet + 31 * MINUTE, 3);
        return { whenColdBecameDue, aMinuteLater };
      }),
    );
    expect(fairness).toEqual({
      whenColdBecameDue: [ticketRef("h1"), ticketRef("h2"), ticketRef("h3")],
      aMinuteLater: [ticketRef("z-cold"), ticketRef("h1"), ticketRef("h2")],
    });
  });
});

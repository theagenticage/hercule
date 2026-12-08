/**
 * Tests what a plugin's poll may report, through `ExternalEntityIngest`, on a
 * migrated database. The plugin is an invented tracker with tickets (a fast
 * kind with cards) and projects (a place with no card).
 *
 * - what is refused, and that a refusal writes nothing
 * - what a poll writes and announces, and that a poll that changes nothing
 *   writes one row and announces nothing
 * - what is recognized in the addresses and texts of a call, and when
 */
import { describe, expect, it } from "vitest";
import { Cause, Effect, Exit, Layer } from "effect";
import type { Signal } from "@hercule/contract";
import * as SqlClient from "effect/sql/SqlClient";
import {
  MAX_ENTITY_OBSERVATIONS,
  MAX_ENTITY_TEXT_LENGTH,
  type EntityObservation,
  type EntityRecognition,
  type PluginError,
  type QualifiedEntityKindDeclaration,
} from "@hercule/plugin-host";
import { ConnectionNotIngesting } from "../connections";
import { uuidFromString, uuidToString } from "../db";
import { buildAnnouncementRecorder, inTransaction } from "../db/testing";
import type { EntityReporter, RecognizeText } from "../plugins";
import { signalRepository } from "../signals/repository";
import { taskRepository } from "../tasks";
import { TaskTestLayer } from "../tasks/testing";
import { ExternalEntityIngest, ExternalEntityIngestLayer } from "./ingest";
import { externalEntityRepository } from "./repository";
import type { FullEntityObservation } from "./slots";

type Ingest = typeof ExternalEntityIngest.Service;

const PLUGIN = "acme-tracker";
const CONNECTION = "0190c000-0000-7000-8000-0000000000a1";
const TICKET_PREFIX = "acme-tracker:ticket:";

const TICKET_KIND: QualifiedEntityKindDeclaration = {
  word: "acme-tracker/ticket",
  noun: "Ticket",
  refPrefix: TICKET_PREFIX,
  pace: "fast",
  patience: 24,
  identifier: "{key}",
  person: null,
  owner: null,
  status: null,
  facts: [],
  reasons: {},
};

const PROJECT_KIND: QualifiedEntityKindDeclaration = {
  word: "acme-tracker/project",
  noun: "Project",
  refPrefix: "acme-tracker:project:",
  pace: "context",
  patience: 0,
  identifier: "{key}",
  person: null,
  owner: null,
  status: null,
  facts: [],
  reasons: {},
  groupable: { caption: "Tracker project" },
};

const reporter: EntityReporter = {
  connectionId: CONNECTION,
  pluginId: PLUGIN,
  kinds: [TICKET_KIND, PROJECT_KIND],
};

const ticketRef = (name: string) => `${TICKET_PREFIX}${name}`;

/** Builds a full observation of a ticket that concerns the user. */
const ticket = (
  name: string,
  overrides: Partial<FullEntityObservation> = {},
): FullEntityObservation => ({
  kind: "ticket",
  ref: ticketRef(name),
  title: `Ticket ${name}`,
  url: `https://tracker.example/${name}`,
  lifecycle: "open",
  fields: { key: name.toUpperCase() },
  concerns: ["assigned"],
  sourceUpdatedAt: "2026-03-01T10:00:00Z",
  ...overrides,
});

const complete = (observations: ReadonlyArray<EntityObservation>) => ({
  kind: "ticket",
  complete: true,
  observations,
});

/** Runs `body` on a fresh migrated database that holds one plugin and one connected Connection. */
const run = <A>(
  body: (context: {
    readonly ingest: Ingest;
    readonly sql: SqlClient.SqlClient;
    readonly announced: ReadonlyArray<unknown>;
  }) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
) => {
  const { listener, announced } = buildAnnouncementRecorder();
  return Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ingest = yield* ExternalEntityIngest;
      yield* inTransaction(
        Effect.gen(function* () {
          const at = "2026-03-01T00:00:00.000Z";
          yield* sql`INSERT INTO plugins (id, enabled, config, created_at, updated_at)
            VALUES (${PLUGIN}, 1, '{}', ${at}, ${at})`;
          yield* sql`INSERT INTO connections (id, plugin_id, type, label, display_name, account_id,
              status, labels, config, created_at, updated_at)
            VALUES (${uuidFromString(CONNECTION)}, ${PLUGIN}, ${`${PLUGIN}/account`}, 'work', 'work',
              'work', 'connected', '[]', '{}', ${at}, ${at})`;
        }),
      );
      return yield* body({ ingest, sql, announced });
    }).pipe(
      Effect.provide(ExternalEntityIngestLayer.pipe(Layer.provideMerge(TaskTestLayer))),
      Effect.provide(listener),
      Effect.orDie,
    ),
  );
};

const countRows = (sql: SqlClient.SqlClient, table: string) =>
  Effect.map(
    sql.unsafe<{ readonly n: number }>(`SELECT count(*) AS n FROM ${table}`),
    (rows) => rows[0]!.n,
  );

/** Counts what a poll could have written, to show that a refused call wrote none of it. */
const countWrittenRows = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    return {
      entities: yield* countRows(sql, "external_entities"),
      observations: yield* countRows(sql, "external_entity_observations"),
      scans: yield* countRows(sql, "external_entity_scans"),
    };
  });

/** Reads every row an unchanged poll must leave as it was. */
const snapshotRows = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    return {
      entities: yield* sql`SELECT * FROM external_entities ORDER BY ref`,
      observations: yield* sql`SELECT * FROM external_entity_observations ORDER BY ref`,
      claims: yield* sql`SELECT * FROM external_entity_relation_claims ORDER BY id`,
    };
  });

const readEntityId = (sql: SqlClient.SqlClient, ref: string) =>
  Effect.map(
    sql<{ readonly id: Uint8Array }>`SELECT id FROM external_entities WHERE ref = ${ref}`,
    (rows) => uuidToString(rows[0]!.id),
  );

const NOTHING_WRITTEN = { entities: 0, observations: 0, scans: 0 };

describe("a call that breaks a rule of the contract", () => {
  const withoutUrlAndLifecycle: FullEntityObservation = {
    kind: "ticket",
    ref: ticketRef("bare"),
    title: "Ticket bare",
    fields: { key: "BARE" },
    concerns: ["assigned"],
    sourceUpdatedAt: "2026-03-01T10:00:00Z",
  };

  it("refuses contract violations and unowned refs/kinds with nothing written", async () => {
    const cases: ReadonlyArray<{
      readonly name: string;
      readonly call: (ingest: Ingest) => Effect.Effect<void, PluginError>;
      readonly message: string;
    }> = [
      {
        name: "an undeclared kind",
        call: (ingest) =>
          ingest.reconcile(reporter, { kind: "bug", complete: true, observations: [] }),
        message: 'did not declare the entity kind "bug"',
      },
      {
        name: "a kind other than the inventory's",
        call: (ingest) =>
          ingest.reconcile(
            reporter,
            complete([
              ticket("ok"),
              {
                kind: "project",
                ref: "acme-tracker:project:harbour",
                title: "Harbour",
                fields: { key: "HARBOUR" },
                concerns: [],
                sourceUpdatedAt: "2026-03-01T10:00:00Z",
              },
            ]),
          ),
        message: 'the inventory is of "ticket"',
      },
      {
        name: "a ref that fails the refPrefix of its kind",
        call: (ingest) =>
          ingest.reconcile(
            reporter,
            complete([ticket("ok"), ticket("bad", { ref: "other:ticket:bad" })]),
          ),
        message: `must start with "${TICKET_PREFIX}"`,
      },
      {
        name: "the same ref twice",
        call: (ingest) => ingest.reconcile(reporter, complete([ticket("a"), ticket("a")])),
        message: "appears twice",
      },
      {
        name: "the concern following",
        call: (ingest) =>
          ingest.reconcile(
            reporter,
            complete([ticket("ok"), ticket("bad", { concerns: ["following"] })]),
          ),
        message: "set by the core",
      },
      {
        name: "a concern on a place",
        call: (ingest) =>
          ingest.reconcile(reporter, {
            kind: "project",
            complete: true,
            observations: [
              {
                kind: "project",
                ref: "acme-tracker:project:harbour",
                title: "Harbour",
                fields: { key: "HARBOUR" },
                concerns: ["assigned"],
                sourceUpdatedAt: "2026-03-01T10:00:00Z",
              },
            ],
          }),
        message: "a place concerns no one",
      },
      {
        name: "a full observation without url and lifecycle",
        call: (ingest) =>
          ingest.reconcile(reporter, complete([ticket("ok"), withoutUrlAndLifecycle])),
        message: "needs url and lifecycle",
      },
      {
        name: "an oversized field",
        call: (ingest) =>
          ingest.reconcile(
            reporter,
            complete([ticket("ok"), ticket("bad", { fields: { key: "x".repeat(600) } })]),
          ),
        message: "the observations are invalid",
      },
      {
        name: "more observations than one call takes",
        call: (ingest) =>
          ingest.reconcile(
            reporter,
            complete(
              Array.from({ length: MAX_ENTITY_OBSERVATIONS + 1 }, (_, index) =>
                ticket(`t${index}`),
              ),
            ),
          ),
        message: `more than the limit of ${MAX_ENTITY_OBSERVATIONS}`,
      },
      {
        name: "an identifier template that names a field the observation lacks",
        call: (ingest) =>
          ingest.reconcile(reporter, complete([ticket("ok"), ticket("bad", { fields: {} })])),
        message: 'needs the field "key"',
      },
      {
        name: "a retained ref that is also observed",
        call: (ingest) =>
          ingest.reconcile(reporter, {
            ...complete([ticket("a")]),
            retained: [{ ref: ticketRef("a"), concerns: ["assigned"] }],
          }),
        message: "both observed and retained",
      },
      {
        name: "a retained ref that fails the refPrefix of its kind",
        call: (ingest) =>
          ingest.reconcile(reporter, {
            ...complete([]),
            retained: [{ ref: "acme-tracker:project:harbour", concerns: [] }],
          }),
        message: `must start with "${TICKET_PREFIX}"`,
      },
      {
        name: "the concern following on a retained ref",
        call: (ingest) =>
          ingest.reconcile(reporter, {
            ...complete([]),
            retained: [{ ref: ticketRef("a"), concerns: ["following"] }],
          }),
        message: "set by the core",
      },
      {
        name: "more observed and retained things than one call takes",
        call: (ingest) =>
          ingest.reconcile(reporter, {
            ...complete([ticket("a")]),
            retained: Array.from({ length: MAX_ENTITY_OBSERVATIONS }, (_, index) => ({
              ref: ticketRef(`r${index}`),
              concerns: ["assigned" as const],
            })),
          }),
        message: `more than the limit of ${MAX_ENTITY_OBSERVATIONS}`,
      },
      {
        name: "a listed ref that fails the refPrefix of its kind",
        call: (ingest) =>
          ingest.reconcile(reporter, {
            ...complete([]),
            complete: false,
            listedRefs: [ticketRef("a"), "acme-tracker:project:harbour"],
          }),
        message: `must start with "${TICKET_PREFIX}"`,
      },
      {
        name: "a listed ref that is not a ref",
        call: (ingest) =>
          ingest.reconcile(reporter, {
            ...complete([]),
            complete: false,
            listedRefs: ["not a ref"],
          }),
        message: "a listed ref is not a ref",
      },
      {
        name: "a ref listed twice",
        call: (ingest) =>
          ingest.reconcile(reporter, {
            ...complete([]),
            complete: false,
            listedRefs: [ticketRef("a"), ticketRef("a")],
          }),
        message: "listed twice",
      },
      {
        name: "the concern following in a refresh",
        call: (ingest) =>
          ingest.refresh(reporter, [ticket("ok"), ticket("bad", { concerns: ["following"] })]),
        message: "set by the core",
      },
    ];

    const result = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        const failures: Array<{ readonly name: string; readonly error: PluginError }> = [];
        for (const c of cases) {
          failures.push({ name: c.name, error: yield* Effect.flip(c.call(ingest)) });
        }
        const missing = yield* Effect.flip(
          ingest.reportMissing(reporter, "other:ticket:1", "deleted"),
        );
        const wanted = yield* Effect.flip(ingest.listWanted(reporter, "bug", 10));
        return {
          failures,
          missing: missing.message,
          wanted: wanted.message,
          written: yield* countWrittenRows(sql),
        };
      }),
    );

    for (let i = 0; i < cases.length; i++) {
      const c = cases[i]!;
      const f = result.failures[i]!;
      expect(f.error._tag, c.name).toBe("PluginError");
      expect(f.error.message, c.name).toContain(c.message);
    }
    expect(result.missing).toContain("no entity kind of the plugin acme-tracker owns this ref");
    expect(result.wanted).toContain('did not declare the entity kind "bug"');
    expect(result.written).toEqual(NOTHING_WRITTEN);
  });

  it("dies and writes nothing once the Connection is no longer ingesting", async () => {
    const { exit, written } = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        yield* inTransaction(
          sql`UPDATE connections SET status = 'disabled' WHERE id = ${uuidFromString(CONNECTION)}`,
        );
        return {
          exit: yield* Effect.exit(ingest.reconcile(reporter, complete([ticket("a")]))),
          written: yield* countWrittenRows(sql),
        };
      }),
    );

    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(ConnectionNotIngesting);
    expect(written).toEqual(NOTHING_WRITTEN);
  });
});

describe("a poll that is accepted", () => {
  it("stores normalized UTC times and scan, skips unchanged repeats, announces entity/Task/Connection pushes, and warns on incomplete read", async () => {
    const result = await run(({ ingest, sql, announced }) =>
      Effect.gen(function* () {
        const inventory = complete([
          ticket("a", { sourceUpdatedAt: "2026-03-01T12:00:00+02:00" }),
          ticket("b"),
        ]);
        yield* ingest.reconcile(reporter, inventory);
        const written = yield* countWrittenRows(sql);
        const entityId = yield* readEntityId(sql, ticketRef("a"));
        const storedTime = (yield* sql<{ readonly source_updated_at: string }>`
          SELECT source_updated_at FROM external_entities WHERE ref = ${ticketRef("a")}`)[0]!
          .source_updated_at;
        const firstAnnounced = [...announced];

        const rowsBefore = yield* snapshotRows(sql);
        const announcedBeforeRepeat = announced.length;
        yield* ingest.reconcile(reporter, inventory);
        const rowsAfterRepeat = yield* snapshotRows(sql);
        const announcedAfterRepeat = announced.length;
        const scans = yield* countRows(sql, "external_entity_scans");

        const tasks = yield* taskRepository;
        const task = yield* inTransaction(
          tasks.insert({
            title: "Work on a",
            description: "",
            status: "open",
            stage: "planned",
            priority: "normal",
            labels: [],
            projectId: undefined,
            provenance: [{ ref: ticketRef("a") }],
            at: "2026-03-01T00:30:00.000Z",
            actor: "user",
          }),
        );
        const announcedBeforeChange = announced.length;
        yield* ingest.reconcile(
          reporter,
          complete([
            ticket("a", { title: "Ticket a, renamed", sourceUpdatedAt: "2026-03-02T10:00:00Z" }),
            ticket("b"),
          ]),
        );
        const announcedOnChange = announced.slice(announcedBeforeChange);

        const announcedBeforeIncomplete = announced.length;
        yield* ingest.reconcile(reporter, { ...complete([ticket("a")]), complete: false });
        const warning = (yield* sql<{ readonly warning: string | null }>`
          SELECT warning FROM connections WHERE id = ${uuidFromString(CONNECTION)}`)[0]!.warning;
        return {
          written,
          entityId,
          storedTime,
          firstAnnounced,
          rowsBefore,
          rowsAfterRepeat,
          announcedBeforeRepeat,
          announcedAfterRepeat,
          scans,
          taskId: task.id,
          announcedOnChange,
          warning,
          announcedOnIncomplete: announced.slice(announcedBeforeIncomplete),
        };
      }),
    );

    expect(result.written).toEqual({ entities: 2, observations: 2, scans: 1 });
    expect(result.storedTime).toBe("2026-03-01T10:00:00.000Z");
    expect(result.firstAnnounced).toContainEqual({
      _tag: "record",
      topic: "externalEntity",
      id: result.entityId,
      kind: "updated",
    });
    expect(result.rowsAfterRepeat).toEqual(result.rowsBefore);
    expect(result.scans).toBe(1);
    expect(result.announcedAfterRepeat).toBe(result.announcedBeforeRepeat);
    expect(result.announcedOnChange).toEqual([
      { _tag: "record", topic: "task", id: result.taskId, kind: "updated", derived: true },
      { _tag: "record", topic: "externalEntity", id: result.entityId, kind: "updated" },
      { _tag: "record", topic: "task", id: result.taskId, kind: "updated", derived: true },
    ]);
    expect(result.warning).toContain("The Inbox may be missing items");
    expect(result.announcedOnIncomplete).toContainEqual({
      _tag: "record",
      topic: "connection",
      id: CONNECTION,
      kind: "updated",
    });
  });
});

describe("an inventory that retains things", () => {
  const readObservationRow = (sql: SqlClient.SqlClient, ref: string) =>
    Effect.map(
      sql<{
        readonly concerns: string;
        readonly listed: number;
        readonly access: string;
        readonly last_refreshed_at: string | null;
      }>`SELECT concerns, listed, access, last_refreshed_at FROM external_entity_observations
         WHERE ref = ${ref}`,
      (rows) => rows[0],
    );

  const readTitle = (sql: SqlClient.SqlClient, ref: string) =>
    Effect.map(
      sql<{ readonly title: string }>`SELECT title FROM external_entities WHERE ref = ${ref}`,
      (rows) => rows[0]?.title,
    );

  it("preserves newer reads, inaccessible status, listed/unlisted state, skips unknown retained refs, and is quiet on unchanged repeats", async () => {
    const unknownOnly = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        yield* ingest.reconcile(reporter, {
          ...complete([]),
          retained: [{ ref: ticketRef("unknown"), concerns: ["assigned"] }],
        });
        return yield* countWrittenRows(sql);
      }),
    );
    expect(unknownOnly).toEqual(NOTHING_WRITTEN);

    const main = await run(({ ingest, sql, announced }) =>
      Effect.gen(function* () {
        yield* ingest.reconcile(reporter, complete([ticket("a"), ticket("b")]));
        yield* ingest.refresh(reporter, [ticket("a", { title: "Ticket a, now failing" })]);
        const beforeA = yield* readObservationRow(sql, ticketRef("a"));
        yield* ingest.reconcile(reporter, {
          ...complete([]),
          retained: [{ ref: ticketRef("a"), concerns: ["assigned", "mentioned"] }],
        });
        const afterA = yield* readObservationRow(sql, ticketRef("a"));
        const afterB = yield* readObservationRow(sql, ticketRef("b"));
        const titleA = yield* readTitle(sql, ticketRef("a"));

        const rowsBeforeRepeat = yield* snapshotRows(sql);
        const announcedBeforeRepeat = announced.length;
        yield* ingest.reconcile(reporter, {
          ...complete([]),
          retained: [{ ref: ticketRef("a"), concerns: ["assigned", "mentioned"] }],
        });
        const rowsAfterRepeat = yield* snapshotRows(sql);
        const announcedAfterRepeat = announced.length;

        yield* ingest.reportMissing(reporter, ticketRef("a"), "inaccessible");
        const beforeInaccessible = yield* readObservationRow(sql, ticketRef("a"));
        yield* ingest.reconcile(reporter, {
          ...complete([]),
          complete: false,
          retained: [{ ref: ticketRef("a"), concerns: ["assigned", "mentioned"] }],
        });
        const afterInaccessible = yield* readObservationRow(sql, ticketRef("a"));
        return {
          beforeA,
          afterA,
          afterB,
          titleA,
          rowsBeforeRepeat,
          rowsAfterRepeat,
          announcedBeforeRepeat,
          announcedAfterRepeat,
          beforeInaccessible,
          afterInaccessible,
        };
      }),
    );

    expect(main.titleA).toBe("Ticket a, now failing");
    expect(main.afterA).toEqual({
      ...main.beforeA,
      concerns: JSON.stringify(["assigned", "mentioned"]),
      listed: 1,
    });
    expect(main.afterB).toMatchObject({ listed: 0, concerns: "[]" });
    expect(main.rowsAfterRepeat).toEqual(main.rowsBeforeRepeat);
    expect(main.announcedAfterRepeat).toBe(main.announcedBeforeRepeat);
    expect(main.beforeInaccessible?.access).toBe("inaccessible");
    expect(main.afterInaccessible).toEqual(main.beforeInaccessible);
  });
});

describe("the Connection's warning", () => {
  const harbour: FullEntityObservation = {
    kind: "project",
    ref: "acme-tracker:project:harbour",
    title: "Harbour",
    fields: { key: "HARBOUR" },
    concerns: [],
    sourceUpdatedAt: "2026-03-01T10:00:00Z",
  };
  const readWarning = (sql: SqlClient.SqlClient) =>
    Effect.map(
      sql<{ readonly warning: string | null }>`
        SELECT warning FROM connections WHERE id = ${uuidFromString(CONNECTION)}`,
      (rows) => rows[0]!.warning,
    );
  const setWarning = (sql: SqlClient.SqlClient, warning: string) =>
    inTransaction(
      sql`UPDATE connections SET warning = ${warning} WHERE id = ${uuidFromString(CONNECTION)}`,
    );

  it("tracks per-kind incomplete and loop-conflict warnings, clears on complete read, and preserves setup warnings", async () => {
    const perKind = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        yield* ingest.reconcile(reporter, { ...complete([ticket("a")]), complete: false });
        const tickets = yield* readWarning(sql);
        const projects = { kind: "project", observations: [harbour] };
        yield* ingest.reconcile(reporter, { ...projects, complete: false });
        yield* ingest.reconcile(reporter, { ...projects, complete: true });
        const projectsRead = yield* readWarning(sql);
        yield* ingest.reconcile(reporter, complete([ticket("a")]));
        return { tickets, projectsRead, cleared: yield* readWarning(sql) };
      }),
    );
    expect(perKind.tickets).toContain("The Inbox may be missing items");
    expect(perKind.tickets).toContain("acme-tracker/ticket");
    expect(perKind.projectsRead).toBe(perKind.tickets);
    expect(perKind.cleared).toBeNull();

    for (const warning of [
      "The token expires soon",
      "The Inbox scope was not granted during setup.",
    ]) {
      const warnings = await run(({ ingest, sql }) =>
        Effect.gen(function* () {
          yield* setWarning(sql, warning);
          yield* ingest.reconcile(reporter, { ...complete([ticket("a")]), complete: false });
          const afterIncomplete = yield* readWarning(sql);
          yield* ingest.reconcile(reporter, complete([ticket("a")]));
          return { afterIncomplete, afterComplete: yield* readWarning(sql) };
        }),
      );
      expect(warnings, warning).toEqual({ afterIncomplete: warning, afterComplete: warning });
    }

    const loopWarning = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        const partOf = (ref: string) => ({ complete: true, partOf: [ref], linked: [] });
        yield* ingest.reconcile(
          reporter,
          complete([
            ticket("a", { relations: partOf(ticketRef("b")) }),
            ticket("b", { relations: partOf(ticketRef("a")) }),
          ]),
        );
        const twoNodeLoop = yield* readWarning(sql);
        const selfPart = { complete: true, partOf: [ticketRef("c")], linked: [] };
        yield* ingest.reconcile(
          reporter,
          complete([ticket("c", { relations: selfPart, sourceUpdatedAt: "2026-03-01T10:00:00Z" })]),
        );
        yield* ingest.reconcile(
          reporter,
          complete([ticket("c", { relations: selfPart, sourceUpdatedAt: "2026-03-01T09:00:00Z" })]),
        );
        return { twoNodeLoop, standingConflict: yield* readWarning(sql) };
      }),
    );
    expect(loopWarning.twoNodeLoop).toContain("part of itself");
    expect(loopWarning.standingConflict).toContain("part of itself");
  });
});

describe("the signals a new work record puts in front of Intake", () => {
  const AT = "2026-03-01T00:01:00.000Z";

  /** Raises a signal from an event on the thread `threadRef` and returns its id. */
  const raiseSignal = (id: string, threadRef: string, status: "open" | "resolved" = "open") =>
    Effect.gen(function* () {
      const signals = yield* signalRepository;
      const signal: Signal = {
        id,
        kind: "acme-tracker/mentioned",
        origin: { type: "event", eventId: 1, connectionId: CONNECTION, threadRef },
        title: "Marta mentioned you",
        priority: "normal",
        blocks: [],
        actions: [],
        match: {},
        status,
        ...(status === "resolved"
          ? {
              resolution: {
                kind: "decided" as const,
                actionId: "done",
                outcome: "Marked done",
                actor: "user" as const,
                origin: "web",
                at: AT,
              },
            }
          : {}),
        createdAt: AT,
      };
      yield* inTransaction(signals.insert(signal, []));
    });

  const SIGNAL_A = "0199e0e7-0005-7000-8000-000000000001";
  const SIGNAL_B = "0199e0e7-0005-7000-8000-000000000002";
  const SIGNAL_DONE = "0199e0e7-0005-7000-8000-000000000003";
  const SIGNAL_ELSEWHERE = "0199e0e7-0005-7000-8000-000000000004";

  const signalPushes = (announced: ReadonlyArray<unknown>) =>
    announced
      .filter((change) => (change as { topic?: string }).topic === "signal")
      .map((change) => (change as { id: string }).id)
      .sort();

  it("announces open signals when a full record is created or upgraded from partial, and not on repeats", async () => {
    const result = await run(({ ingest, announced }) =>
      Effect.gen(function* () {
        yield* raiseSignal(SIGNAL_A, ticketRef("a"));
        yield* raiseSignal(SIGNAL_B, ticketRef("a"));
        yield* raiseSignal(SIGNAL_DONE, ticketRef("a"), "resolved");
        yield* raiseSignal(SIGNAL_ELSEWHERE, ticketRef("other"));
        yield* ingest.reconcile(reporter, complete([ticket("a")]));
        const first = signalPushes(announced);
        yield* ingest.reconcile(reporter, complete([ticket("a")]));
        yield* ingest.reconcile(reporter, complete([ticket("a", { title: "Renamed" })]));
        const afterRepeat = signalPushes(announced);

        yield* ingest.refresh(reporter, [
          { kind: "ticket", ref: ticketRef("other"), title: "Ticket other", partial: true },
        ]);
        const whilePartial = signalPushes(announced);
        yield* ingest.refresh(reporter, [ticket("other")]);
        return { first, afterRepeat, whilePartial, whenFull: signalPushes(announced) };
      }),
    );
    expect(result.first).toEqual([SIGNAL_A, SIGNAL_B]);
    expect(result.afterRepeat).toEqual([SIGNAL_A, SIGNAL_B]);
    expect(result.whilePartial).toEqual([SIGNAL_A, SIGNAL_B]);
    expect(result.whenFull).toEqual([SIGNAL_A, SIGNAL_B, SIGNAL_ELSEWHERE]);
  });
});

describe("recognizing the addresses and texts of a call", () => {
  const AS_REF: EntityRecognition = {
    recognized: "ref",
    form: "url",
    ref: "acme-forge:change:7",
    kind: "acme-forge/change",
  };

  /** Builds a recognizer over one fake plugin, and records every text it was asked about. */
  const buildRecognizer = (answer: (text: string) => ReadonlyArray<EntityRecognition>) => {
    const asked: Array<string> = [];
    const recognize: RecognizeText = (text) => {
      asked.push(text);
      return Effect.succeed(
        answer(text).map((recognition) => ({ pluginId: "acme-forge", recognition })),
      );
    };
    return { asked, recognize };
  };

  const withRelations = (linkedUrls: ReadonlyArray<string>) => ({
    relations: { complete: true, partOf: [], linked: [], linkedUrls },
  });

  const readClaimTargets = (sql: SqlClient.SqlClient) =>
    Effect.map(
      sql<{ readonly to_ref: string; readonly evidence_key: string; readonly claim_type: string }>`
        SELECT to_ref, evidence_key, claim_type FROM external_entity_relation_claims ORDER BY id`,
      (rows) => rows.map((row) => [row.claim_type, row.evidence_key, row.to_ref]),
    );

  it("recognizes URLs/pending targets, deduplicates texts, filters invalid refs, caps at 20, and skips unchanged revisions", async () => {
    const urlClaims = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        const { recognize } = buildRecognizer((text) =>
          text.includes("forge") ? [{ ...AS_REF, form: "identifier" }, AS_REF] : [],
        );
        yield* ingest.reconcile(
          reporter,
          complete([
            ticket("a", withRelations(["https://forge.example/7", "https://nobody.example/x"])),
          ]),
          recognize,
        );
        return yield* readClaimTargets(sql);
      }),
    );
    expect(urlClaims).toEqual([
      ["source", "https://forge.example/7", "acme-forge:change:7"],
      ["source", "https://nobody.example/x", "unresolved:url:https://nobody.example/x"],
    ]);

    const dedup = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        const { asked, recognize } = buildRecognizer((text) =>
          text === "same"
            ? [AS_REF, { ...AS_REF, ref: "unresolved:sneaky" }, { ...AS_REF, ref: "has space" }]
            : [],
        );
        yield* ingest.reconcile(
          reporter,
          complete(
            ["a", "b"].map((name) =>
              ticket(name, { texts: [{ evidenceKey: "description", text: "same" }] }),
            ),
          ),
          recognize,
        );
        return { asked, claims: yield* readClaimTargets(sql) };
      }),
    );
    expect(dedup.asked).toEqual(["same"]);
    expect(dedup.claims).toEqual([
      ["text", "description", "acme-forge:change:7"],
      ["text", "description", "acme-forge:change:7"],
    ]);

    const capped = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        const many: Array<EntityRecognition> = Array.from({ length: 25 }, (_, n) => ({
          recognized: "scoped",
          form: "identifier",
          identifier: `OPS-${n}`,
        }));
        const { recognize } = buildRecognizer(() => many);
        yield* ingest.reconcile(
          reporter,
          complete([ticket("a", { texts: [{ evidenceKey: "description", text: "x" }] })]),
          recognize,
        );
        return yield* readClaimTargets(sql);
      }),
    );
    expect(capped).toHaveLength(20);

    const revisionSkip = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        const first = buildRecognizer(() => [AS_REF]);
        const texts = (notes: string) => [
          { evidenceKey: "description", text: "unchanged", revision: "r1" },
          { evidenceKey: "notes", text: notes, revision: notes },
        ];
        yield* ingest.reconcile(
          reporter,
          complete([ticket("a", { texts: texts("n1") })]),
          first.recognize,
        );
        const second = buildRecognizer(() => []);
        yield* ingest.reconcile(
          reporter,
          complete([ticket("a", { texts: texts("n2") })]),
          second.recognize,
        );
        return {
          firstAsked: first.asked,
          secondAsked: second.asked,
          claims: yield* readClaimTargets(sql),
        };
      }),
    );
    expect(revisionSkip.firstAsked).toEqual(["unchanged", "n1"]);
    expect(revisionSkip.secondAsked).toEqual(["n2"]);
    expect(revisionSkip.claims).toEqual([["text", "description", "acme-forge:change:7"]]);
  });

  it("refuses bound violations before recognizing and writes nothing if Connection stops ingesting mid-recognition", async () => {
    const bounds = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        const { asked, recognize } = buildRecognizer(() => [AS_REF]);
        const fourTexts = [1, 2, 3, 4].map((n) => ({ evidenceKey: `k${n}`, text: "x" }));
        const tooLong = [{ evidenceKey: "k", text: "x".repeat(MAX_ENTITY_TEXT_LENGTH + 1) }];
        const messages: Array<string> = [];
        for (const overrides of [
          { texts: fourTexts },
          { texts: tooLong },
          withRelations(["javascript:1"]),
        ]) {
          const error = yield* Effect.flip(
            ingest.reconcile(
              reporter,
              complete([ticket("ok"), ticket("bad", overrides)]),
              recognize,
            ),
          );
          messages.push(error._tag);
        }
        return { asked, messages, written: yield* countWrittenRows(sql) };
      }),
    );
    expect(bounds.messages).toEqual(["PluginError", "PluginError", "PluginError"]);
    expect(bounds.asked).toEqual([]);
    expect(bounds.written).toEqual(NOTHING_WRITTEN);

    const stopped = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        const recognize: RecognizeText = () =>
          Effect.orDie(
            Effect.as(
              inTransaction(
                sql`UPDATE connections SET status = 'disabled' WHERE id = ${uuidFromString(CONNECTION)}`,
              ).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
              [{ pluginId: "acme-forge", recognition: AS_REF }],
            ),
          );
        const exit = yield* Effect.exit(
          ingest.reconcile(
            reporter,
            complete([ticket("a", { texts: [{ evidenceKey: "description", text: "x" }] })]),
            recognize,
          ),
        );
        return { exit, written: yield* countWrittenRows(sql) };
      }),
    );
    expect(Exit.isFailure(stopped.exit) && Cause.squash(stopped.exit.cause)).toBeInstanceOf(
      ConnectionNotIngesting,
    );
    expect(stopped.written).toEqual(NOTHING_WRITTEN);
  });
});

describe("the typed fields of an observation", () => {
  const FIELDS_KIND: QualifiedEntityKindDeclaration = {
    ...TICKET_KIND,
    fields: [
      { key: "owner", label: "Owner", type: "person" },
      { key: "size", label: "Size", type: "number" },
      { key: "level", label: "Level", type: "enum", values: [{ value: "high" }, { value: "low" }] },
      {
        key: "project",
        label: "Project",
        type: "text",
        facet: { plural: "Projects", values: "acme-tracker/project" },
      },
    ],
  };
  const fieldReporter: EntityReporter = { ...reporter, kinds: [FIELDS_KIND, PROJECT_KIND] };
  const SIZE_ONLY: EntityReporter = {
    ...reporter,
    kinds: [
      { ...FIELDS_KIND, fields: FIELDS_KIND.fields!.filter(({ key }) => key === "size") },
      PROJECT_KIND,
    ],
  };
  const OLD = "2020-01-01T00:00:00.000Z";

  const withFields = (
    name: string,
    fields: Record<string, string | number | boolean | null>,
    overrides: Partial<FullEntityObservation> = {},
  ) => ticket(name, { fields: { key: name, ...fields }, ...overrides });

  const readFields = (sql: SqlClient.SqlClient) =>
    sql<{
      readonly ref: string;
      readonly key: string;
      readonly text_value: string | null;
      readonly number_value: number | null;
    }>`
      SELECT ref, key, text_value, number_value FROM external_entity_fields ORDER BY ref, key`;

  /** Backdates the entities, so that a later write that dates one is seen. */
  const backdate = (sql: SqlClient.SqlClient) =>
    inTransaction(sql`UPDATE external_entities SET updated_at = ${OLD}`).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );

  const readUpdatedAt = (sql: SqlClient.SqlClient) =>
    Effect.map(
      sql<{ readonly updated_at: string }>`SELECT updated_at FROM external_entities ORDER BY ref`,
      (rows) => rows.map((row) => row.updated_at),
    );

  it("stores, replaces, preserves on partial/older, backfills on new declaration, and announces field-only changes", async () => {
    const stored = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        yield* ingest.reconcile(
          fieldReporter,
          complete([withFields("a", { owner: "marta", size: 3, level: "high", ignored: "x" })]),
        );
        yield* ingest.refresh(fieldReporter, [
          withFields("b", { project: "acme-tracker:project:harbour" }),
        ]);
        const initial = yield* readFields(sql);

        // Partial observation leaves rows alone
        yield* ingest.refresh(fieldReporter, [
          {
            kind: "ticket",
            ref: ticketRef("a"),
            title: "Renamed",
            partial: true,
            sourceUpdatedAt: "2026-03-05T10:00:00Z",
          },
        ]);
        const afterPartial = yield* readFields(sql);

        // Older observation loses and changes nothing
        yield* backdate(sql);
        const beforeOlder = yield* readUpdatedAt(sql);
        yield* ingest.refresh(fieldReporter, [
          withFields("a", { size: 9, owner: "old" }, { sourceUpdatedAt: "2026-02-01T10:00:00Z" }),
        ]);
        const afterOlderUpdated = yield* readUpdatedAt(sql);

        // Null/omitted/undeclared dropped
        yield* ingest.reconcile(
          fieldReporter,
          complete([
            withFields("a", { owner: null, size: 3 }, { sourceUpdatedAt: "2026-03-02T10:00:00Z" }),
          ]),
        );
        const afterNull = (yield* readFields(sql)).filter((r) => r.ref === ticketRef("a"));
        yield* ingest.reconcile(
          SIZE_ONLY,
          complete([
            withFields(
              "a",
              { owner: "marta", size: 3 },
              { sourceUpdatedAt: "2026-03-02T10:00:00Z" },
            ),
          ]),
        );
        const afterUndeclared = (yield* readFields(sql)).filter((r) => r.ref === ticketRef("a"));
        return {
          initial,
          afterPartial,
          beforeOlder,
          afterOlderUpdated,
          afterNull,
          afterUndeclared,
        };
      }),
    );
    expect(stored.initial).toEqual([
      { ref: ticketRef("a"), key: "level", text_value: "high", number_value: null },
      { ref: ticketRef("a"), key: "owner", text_value: "marta", number_value: null },
      { ref: ticketRef("a"), key: "size", text_value: null, number_value: 3 },
      {
        ref: ticketRef("b"),
        key: "project",
        text_value: "acme-tracker:project:harbour",
        number_value: null,
      },
    ]);
    expect(stored.afterPartial).toEqual(stored.initial);
    expect(stored.afterOlderUpdated).toEqual(stored.beforeOlder);
    expect(stored.afterNull.map((row) => row.key)).toEqual(["size"]);
    expect(stored.afterUndeclared.map((row) => row.key)).toEqual(["size"]);

    const backfillAndAnnounce = await run(({ ingest, sql, announced }) =>
      Effect.gen(function* () {
        const undeclared: EntityReporter = { ...reporter, kinds: [TICKET_KIND, PROJECT_KIND] };
        const observation = withFields("a", { size: 3 }, { sourceRevision: "r1" });
        yield* ingest.reconcile(undeclared, complete([observation]));
        const beforeBackfill = yield* readFields(sql);
        yield* backdate(sql);
        yield* ingest.reconcile(SIZE_ONLY, complete([observation]));
        const afterBackfill = yield* readFields(sql);
        const backfillUpdatedAt = yield* readUpdatedAt(sql);
        const entityId = yield* readEntityId(sql, ticketRef("a"));
        const backfillAnnounced = [...announced];

        yield* backdate(sql);
        const afterFirst = announced.length;
        yield* ingest.reconcile(fieldReporter, complete([withFields("a", { size: 4 })]));
        const changed = {
          updatedAt: yield* readUpdatedAt(sql),
          announced: announced.length - afterFirst,
        };
        yield* backdate(sql);
        const afterChange = announced.length;
        yield* ingest.reconcile(fieldReporter, complete([withFields("a", { size: 4 })]));
        return {
          beforeBackfill,
          afterBackfill,
          backfillUpdatedAt,
          entityId,
          backfillAnnounced,
          changed,
          quiet: {
            updatedAt: yield* readUpdatedAt(sql),
            announced: announced.length - afterChange,
          },
        };
      }),
    );
    expect(backfillAndAnnounce.beforeBackfill).toEqual([]);
    expect(backfillAndAnnounce.afterBackfill).toEqual([
      { ref: ticketRef("a"), key: "size", text_value: null, number_value: 3 },
    ]);
    expect(backfillAndAnnounce.backfillUpdatedAt[0]).not.toBe(OLD);
    expect(backfillAndAnnounce.backfillAnnounced.slice(-5)).toContainEqual({
      _tag: "record",
      topic: "externalEntity",
      id: backfillAndAnnounce.entityId,
      kind: "updated",
    });
    expect(backfillAndAnnounce.changed.updatedAt[0]).not.toBe(OLD);
    expect(backfillAndAnnounce.changed.announced).toBeGreaterThan(0);
    expect(backfillAndAnnounce.quiet).toEqual({ updatedAt: [OLD], announced: 0 });
  });

  it("refuses wrong type, undeclared enum value, or bad context-field ref before writing", async () => {
    const cases = [
      { name: "a wrong type", fields: { size: "big" }, message: 'the field "size"' },
      {
        name: "an undeclared enum value",
        fields: { level: "mid" },
        message: 'one of "high", "low"',
      },
      {
        name: "a context field that is not a ref of its kind",
        fields: { project: "Harbour" },
        message: 'a ref that starts with "acme-tracker:project:"',
      },
    ] as const;
    const result = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        const messages: Array<readonly [string, string, string]> = [];
        for (const c of cases) {
          const reconciled = yield* Effect.flip(
            ingest.reconcile(
              fieldReporter,
              complete([withFields("ok", {}), withFields("bad", c.fields)]),
            ),
          );
          const refreshed = yield* Effect.flip(
            ingest.refresh(fieldReporter, [withFields("bad", c.fields)]),
          );
          messages.push([c.name, reconciled.message, refreshed.message]);
        }
        return {
          messages,
          written: yield* countWrittenRows(sql),
          fieldRows: yield* countRows(sql, "external_entity_fields"),
        };
      }),
    );
    for (let i = 0; i < cases.length; i++) {
      const [name, reconciled, refreshed] = result.messages[i]!;
      for (const text of [reconciled, refreshed]) {
        expect(text, name).toContain(ticketRef("bad"));
        expect(text, name).toContain(cases[i]!.message);
      }
    }
    expect(result.written).toEqual(NOTHING_WRITTEN);
    expect(result.fieldRows).toBe(0);
  });

  it("prunes field rows and unconcerned work/unlisted-context records while keeping listed context records", async () => {
    const result = await run(({ ingest, sql }) =>
      Effect.gen(function* () {
        const repository = yield* externalEntityRepository;
        const sweep = () => {
          const later = new Date(Date.now() + 40 * 24 * 60 * 60 * 1000).toISOString();
          return inTransaction(repository.pruneEntities(later)).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );
        };
        const project = {
          kind: "project",
          ref: "acme-tracker:project:harbour",
          title: "Harbour",
          fields: { key: "HARBOUR" },
          concerns: [],
          sourceUpdatedAt: "2026-03-01T10:00:00Z",
        } satisfies FullEntityObservation;

        yield* ingest.reconcile(fieldReporter, {
          kind: "project",
          complete: true,
          observations: [project],
        });
        yield* ingest.reconcile(fieldReporter, {
          kind: "ticket",
          complete: false,
          observations: [withFields("a", { size: 3 }, { concerns: [] })],
        });
        const fieldsBefore = yield* readFields(sql);
        yield* sweep();
        const afterFirstSweep = {
          entities: yield* countRows(sql, "external_entities"),
          fields: yield* readFields(sql),
        };
        yield* ingest.reconcile(fieldReporter, {
          kind: "project",
          complete: true,
          observations: [],
        });
        yield* sweep();
        return {
          fieldsBefore: fieldsBefore.length,
          afterFirstSweep,
          finalEntities: yield* countRows(sql, "external_entities"),
        };
      }),
    );
    expect(result).toEqual({
      fieldsBefore: 1,
      afterFirstSweep: { entities: 1, fields: [] },
      finalEntities: 0,
    });
  });
});

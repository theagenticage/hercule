/**
 * Tests the Inbox reads against a migrated database: who is on the Inbox,
 * the order and the pages of a list, every query key, the facets, the rail's
 * counts and the suggested values.
 *
 * The tracker plugin here is invented ("acme"): tickets with typed fields
 * (a team that is a facet of records, an enum, a number, an age, a bool and a
 * person), and a signal kind that asks (`acme/review`) beside one that does
 * not (`acme/note`). Every body runs in one transaction on a fresh database.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { CORE_INBOX_FIELDS, type InboxClause } from "@hercule/plugin-host";
import { mintUuid, uuidFromString, uuidToString } from "../db";
import { inTransaction, TestDatabase } from "../db/testing";
import { signalRepository } from "../signals/repository";
import { taskRepository } from "../tasks";
import type { ActiveEntityKind } from "./entity-records";
import { replaceFieldRows } from "./entity-fields";
import type { InboxEnvironment } from "./inbox-query";
import { inbox, narrowInboxReply, type InboxSelection } from "./inbox.testing";
import { externalEntityRepository } from "./repository";

const BASE = Date.parse("2026-03-01T00:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const at = (minutes: number): string => new Date(BASE + minutes * MINUTE).toISOString();

const ACCOUNT_A = "0190c000-0000-7000-8000-0000000000a1";
const ACCOUNT_B = "0190c000-0000-7000-8000-0000000000a2";
const REVIEW = "acme/review";
const NOTE = "acme/note";
const TEAM_KIND = "acme/team";
const TICKET_KIND = "acme/ticket";
const CHECKOUT = "acme:team:checkout";
const SEARCH = "acme:team:search";

const TICKET: ActiveEntityKind = {
  kind: TICKET_KIND,
  noun: "Ticket",
  refPrefix: "acme:ticket:",
  fields: [
    { key: "team", label: "Team", type: "text", facet: { plural: "Teams", values: TEAM_KIND } },
    {
      key: "priority",
      label: "Priority",
      type: "enum",
      values: [
        { value: "p1", label: "Urgent" },
        { value: "p2", label: "Normal" },
      ],
    },
    { key: "size", label: "Size", type: "number" },
    { key: "opened", label: "Opened", type: "age" },
    { key: "flaky", label: "Flaky", type: "bool" },
    { key: "owner", label: "Owner", type: "person", facet: { plural: "Owners" } },
  ],
};

const environment = (minutes: number, extra: Partial<InboxEnvironment> = {}): InboxEnvironment => ({
  now: at(minutes),
  activePluginIds: ["acme"],
  activeEntityKinds: [TICKET],
  kindSources: [],
  signalKinds: [
    { kind: REVIEW, noun: "review request", asks: true },
    { kind: NOTE, noun: "note", asks: false },
  ],
  savedQueries: [],
  askingKinds: [REVIEW],
  ...extra,
});

type Repository = Effect.Success<typeof externalEntityRepository>;

const run = <A>(
  body: (context: {
    readonly repository: Repository;
    readonly sql: SqlClient.SqlClient;
  }) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO plugins (id, enabled, config, created_at, updated_at)
        VALUES ('acme', 1, '{}', ${at(0)}, ${at(0)})`;
      for (const [id, label] of [
        [ACCOUNT_A, "work"],
        [ACCOUNT_B, "home"],
      ] as const) {
        yield* sql`INSERT INTO connections (id, plugin_id, type, label, display_name, account_id,
            status, labels, config, created_at, updated_at)
          VALUES (${uuidFromString(id)}, 'acme', 'acme/account', ${label}, ${label}, ${label},
            'connected', '[]', '{}', ${at(0)}, ${at(0)})`;
      }
      const repository = yield* externalEntityRepository;
      return yield* body({ repository, sql });
    }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
  );

interface ThingOptions {
  readonly key: string;
  readonly title?: string;
  readonly updated?: number;
  readonly concerns?: ReadonlyArray<string>;
  readonly accounts?: ReadonlyArray<string>;
  readonly owned?: boolean;
  readonly person?: string;
  readonly fields?: ReadonlyArray<{
    readonly key: string;
    readonly text?: string;
    readonly number?: number;
  }>;
  readonly access?: "ok" | "inaccessible";
}

/** Writes a ticket, its observations and its field rows. Returns its ref. */
const insertTicket = (options: ThingOptions) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const ref = `acme:ticket:${options.key}`;
    yield* sql`
      INSERT INTO external_entities
        (id, ref, kind, noun, card, pace, patience, completeness, identifier, title, url,
         lifecycle, person, source_updated_at, first_observed_at, updated_at)
      VALUES (${mintUuid()}, ${ref}, ${TICKET_KIND}, 'Ticket', 'compact', 'fast', 24, 'full',
        ${options.key.toUpperCase()}, ${options.title ?? `Ticket ${options.key}`},
        ${`https://acme.example/${options.key}`}, 'open',
        ${options.person === undefined ? null : JSON.stringify({ name: options.person })},
        ${at(options.updated ?? 1)}, ${at(1)}, ${at(1)})`;
    for (const account of options.accounts ?? [ACCOUNT_A]) {
      yield* sql`
        INSERT INTO external_entity_observations (ref, connection_id, concerns, owned_by_you, access)
        VALUES (${ref}, ${uuidFromString(account)},
          ${JSON.stringify(options.concerns ?? ["assigned"])}, ${options.owned === true ? 1 : 0},
          ${options.access ?? "ok"})`;
    }
    yield* replaceFieldRows([
      {
        ref,
        fields: (options.fields ?? []).map((field) => ({
          key: field.key,
          text_value: field.text ?? null,
          number_value: field.number ?? null,
        })),
      },
    ]);
    return ref;
  });

/** Writes a team record: a place that some Connection can read. */
const insertTeam = (ref: string, title: string, health?: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO external_entities
        (id, ref, kind, noun, pace, completeness, title, status, first_observed_at, updated_at)
      VALUES (${mintUuid()}, ${ref}, ${TEAM_KIND}, 'Team', 'context', 'full', ${title},
        ${health === undefined ? null : JSON.stringify({ shape: "dot", tone: "good", label: health })},
        ${at(1)}, ${at(1)})`;
    yield* sql`
      INSERT INTO external_entity_observations (ref, connection_id, access)
      VALUES (${ref}, ${uuidFromString(ACCOUNT_A)}, 'ok')`;
  });

/** Raises an open signal of `kind` on the thing, `minutes` into the test. Returns its id. */
const raise = (ref: string, kind: string, minutes: number, asker?: string) =>
  Effect.gen(function* () {
    const signals = yield* signalRepository;
    const id = uuidToString(mintUuid());
    yield* signals.insert(
      {
        id,
        kind,
        origin: { type: "event", eventId: 1, connectionId: ACCOUNT_A, threadRef: ref },
        title: `${kind} on ${ref}`,
        ...(asker === undefined ? {} : { asker }),
        place: "acme/web",
        priority: "normal",
        blocks: [],
        actions: [],
        match: {},
        status: "open",
        createdAt: at(minutes),
      },
      [],
    );
    return id;
  });

/** Writes a link between two tickets, as the user's own claim. Returns the id of the claim. */
const linkTickets = (from: string, to: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO external_entity_relation_claims
        (from_ref, relation, to_ref, claim_type, actor, evidence_key, state, observed_at)
      VALUES (${from}, 'linked', ${to}, 'person', 'user', '', 'current', ${at(1)})`;
  });

/** Removes every link between two tickets, as an unlink does. */
const unlinkTickets = (from: string, to: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM external_entity_relation_claims WHERE from_ref = ${from} AND to_ref = ${to}`;
  });

/** Closes every open signal, so no thing asks any more. */
const sqlDeleteSignals = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE signals SET status = 'resolved', resolution = '{}' WHERE status = 'open'`;
  });

const everything = { savedQuery: "everything" } as const;
const refsOf = (page: { readonly things: ReadonlyArray<{ readonly ref: string }> }) =>
  page.things.map((thing) => thing.ref.replace("acme:ticket:", ""));

/** Reads the first page of a selection (the whole Inbox, unless it names a list). */
const list = (minutes: number, selection: Partial<InboxSelection> = {}) =>
  inbox.readFirstPage(environment(minutes), { list: everything, ...selection });

const withClause = (clause: InboxClause) => ({ clauses: [clause] });

describe("who is on the Inbox", () => {
  it("lists by concern/live Task/open signal, attaches active Task, brings dismissed back only for new asks as an arrival, and takes asks off only on takeOn", async () => {
    const membership = await run(() =>
      Effect.gen(function* () {
        yield* insertTicket({ key: "concern" });
        const onTask = yield* insertTicket({ key: "task", concerns: [] });
        yield* insertTicket({ key: "signal", concerns: [] });
        yield* insertTicket({ key: "none", concerns: [] });
        const tasks = yield* taskRepository;
        yield* tasks.insert({
          title: "Checkout flaky on Safari",
          description: "",
          status: "open",
          stage: "planned",
          priority: "normal",
          labels: [],
          projectId: undefined,
          provenance: [{ ref: onTask }],
          at: at(2),
          actor: "user",
        });
        yield* raise("acme:ticket:signal", NOTE, 2);
        return { onTask, things: (yield* list(5)).things };
      }),
    );
    expect(refsOf(membership).sort()).toEqual(["concern", "signal", "task"]);
    expect(membership.things.find((t) => t.ref === membership.onTask)!.task?.title).toBe(
      "Checkout flaky on Safari",
    );
    expect(membership.things.find((t) => t.ref === "acme:ticket:concern")!.task).toBeUndefined();

    const dismissFlow = await run(({ repository, sql }) =>
      Effect.gen(function* () {
        const ref = yield* insertTicket({ key: "a" });
        yield* raise(ref, REVIEW, 2);
        const [moved] = yield* Effect.map(
          repository.dismiss([(yield* list(3)).things[0]!.id], "user", at(4)),
          (result) => ("moved" in result ? result.moved : []),
        );
        const afterDismiss = refsOf(yield* list(5));
        const arrivalBefore = (yield* inbox.countInbox(environment(5))).newestArrival;
        yield* raise(ref, NOTE, 6);
        const afterNote = refsOf(yield* list(7));
        yield* repository.recordArrivalAfter(ref, at(8), [REVIEW], raise(ref, REVIEW, 8, "Mei"));
        const arrivalAfter = (yield* inbox.countInbox(environment(9))).newestArrival;
        const storedArrival = (yield* sql<{ readonly arrival_sequence: number }>`
          SELECT arrival_sequence FROM external_entities WHERE ref = ${ref}`)[0]!.arrival_sequence;
        const back = yield* list(9);
        const again = yield* repository.dismiss([back.things[0]!.id], "user", at(10));
        const afterSecondDismiss = refsOf(yield* list(11));
        yield* raise(ref, REVIEW, 12, "Omar");
        const backAgain = yield* list(13);
        return {
          moved,
          afterDismiss,
          arrivalBefore,
          afterNote,
          arrivalAfter,
          storedArrival,
          back,
          again,
          afterSecondDismiss,
          backAgain,
        };
      }),
    );
    expect(dismissFlow.moved!.changed).toBe(true);
    expect(dismissFlow.afterDismiss).toEqual([]);
    expect(dismissFlow.arrivalBefore).toBe(0);
    expect(dismissFlow.afterNote).toEqual([]);
    expect(dismissFlow.arrivalAfter).toBeGreaterThan(0);
    expect(dismissFlow.arrivalAfter).toBe(dismissFlow.storedArrival);
    expect(refsOf(dismissFlow.back)).toEqual(["a"]);
    expect(dismissFlow.back.things[0]!.dismissedAt).toBe(at(4));
    expect(dismissFlow.back.things[0]!.askCount).toBe(2);
    expect("moved" in dismissFlow.again && dismissFlow.again.moved[0]!.changed).toBe(true);
    expect(dismissFlow.afterSecondDismiss).toEqual([]);
    expect(refsOf(dismissFlow.backAgain)).toEqual(["a"]);
    expect(dismissFlow.backAgain.things[0]!.dismissedAt).toBe(at(10));

    const takeOnSteps = await run(() =>
      Effect.gen(function* () {
        const refs = {
          taken: yield* insertTicket({ key: "taken" }),
          handed: yield* insertTicket({ key: "handed" }),
          bySession: yield* insertTicket({ key: "by-session" }),
          byHand: yield* insertTicket({ key: "by-hand" }),
          before: yield* insertTicket({ key: "before" }),
        };
        for (const ref of Object.values(refs)) yield* raise(ref, REVIEW, 2);
        const tasks = yield* taskRepository;
        const makeTask = (
          ref: string,
          how: {
            readonly takenOn?: boolean;
            readonly runId?: string;
            readonly actor?: string;
            readonly minutes?: number;
          },
        ) =>
          tasks.insert({
            title: `Work on ${ref}`,
            description: "",
            status: "open",
            stage: "planned",
            priority: "normal",
            labels: [],
            projectId: undefined,
            provenance: [{ ref, ...(how.runId === undefined ? {} : { runId: how.runId }) }],
            ...(how.takenOn === true ? { takenOn: true } : {}),
            at: at(how.minutes ?? 3),
            actor: how.actor ?? "user",
          });
        yield* makeTask(refs.taken, { takenOn: true });
        yield* makeTask(refs.handed, { runId: uuidToString(mintUuid()) });
        yield* makeTask(refs.bySession, { actor: "session:0190c000-0000-7000-8000-0000000000e1" });
        yield* makeTask(refs.byHand, {});
        yield* makeTask(refs.before, { takenOn: true, minutes: 1 });
        const waits = { savedQuery: "waits" } as const;
        const afterTake = refsOf(yield* list(4, { list: waits }));
        yield* raise(refs.taken, REVIEW, 5);
        const afterNewAsk = refsOf(yield* list(6, { list: waits }));
        return { afterTake, afterNewAsk };
      }),
    );
    expect(takeOnSteps.afterTake.sort()).toEqual(["before", "by-hand", "by-session", "handed"]);
    expect(takeOnSteps.afterNewAsk.sort()).toEqual([
      "before",
      "by-hand",
      "by-session",
      "handed",
      "taken",
    ]);
  });
});

describe("the order and the pages of a list", () => {
  it("orders waiting vs newest lists and reads held rows in list order", async () => {
    const result = await run(() =>
      Effect.gen(function* () {
        const a = yield* insertTicket({ key: "a", updated: 10 });
        const b = yield* insertTicket({ key: "b", updated: 30 });
        yield* insertTicket({ key: "c", updated: 20 });
        yield* insertTicket({ key: "d", updated: 40 });
        yield* insertTicket({ key: "gone", concerns: [] });
        yield* raise(a, REVIEW, 7);
        yield* raise(b, REVIEW, 5);
        yield* raise(b, REVIEW, 9);
        return {
          waiting: yield* list(50, {
            list: { browse: { source: "acme", key: "source", value: "acme" } },
          }),
          newest: yield* list(50),
          rows: yield* inbox.readRows(environment(50), { list: everything }, [
            a,
            b,
            "acme:ticket:gone",
            "acme:ticket:never",
          ]),
        };
      }),
    );
    expect(refsOf(result.waiting)).toEqual(["b", "a", "d", "c"]);
    expect(result.waiting.order).toBe("waiting");
    expect(result.waiting.things[0]).toMatchObject({ askCount: 2, waitingSince: at(5) });
    expect(refsOf(result.newest)).toEqual(["d", "b", "c", "a"]);
    expect(result.rows.things.map((thing) => thing.ref)).toEqual([
      "acme:ticket:b",
      "acme:ticket:a",
    ]);
    expect(result.rows.things[1]!.askCount).toBe(1);
    expect(Object.keys(result.rows).sort()).toEqual(["groups", "mode", "offerSets", "things"]);
  });

  it("pages newest and waiting orders in keysets of 200 with query-bound cursors and single-read refresh", async () => {
    const newestResult = await run(() =>
      Effect.gen(function* () {
        for (let index = 0; index < 205; index++) {
          const key = `t${String(index).padStart(3, "0")}`;
          const ref = yield* insertTicket({ key, updated: index });
          if (index % 2 === 0) yield* raise(ref, REVIEW, 300 - index);
        }
        yield* insertTicket({ key: "gone", concerns: [] });
        const waits = { list: { savedQuery: "waits" } } as const;
        const first = yield* list(400, waits);
        const newestFirst = yield* list(400);
        const newestSecond = yield* inbox.readNextPage(
          environment(400),
          { list: everything },
          newestFirst.nextCursor!,
        );
        const wrong = yield* Effect.exit(
          inbox.readNextPage(
            environment(400),
            { list: { savedQuery: "mine" } },
            newestFirst.nextCursor!,
          ),
        );
        const garbage = yield* Effect.exit(
          inbox.readNextPage(environment(400), { list: everything }, "not a cursor"),
        );
        const refresh = yield* inbox.readRefresh(environment(400), { list: everything }, [
          "acme:ticket:t204",
          "acme:ticket:t000",
          "acme:ticket:t001",
          "acme:ticket:gone",
          "acme:ticket:t000",
        ]);
        return { first, newestFirst, newestSecond, wrong, garbage, refresh };
      }),
    );
    expect(newestResult.first.total).toBe(103);
    expect(newestResult.first.things).toHaveLength(103);
    expect(newestResult.first.nextCursor).toBeUndefined();
    expect(newestResult.newestFirst.things).toHaveLength(200);
    expect(newestResult.newestFirst.total).toBe(205);
    expect(newestResult.newestSecond.things).toHaveLength(5);
    expect(newestResult.newestSecond.nextCursor).toBeUndefined();
    expect(Object.keys(newestResult.newestSecond).sort()).toEqual([
      "groups",
      "mode",
      "offerSets",
      "things",
    ]);
    const allNewest = [...newestResult.newestFirst.things, ...newestResult.newestSecond.things].map(
      (t) => t.ref,
    );
    expect(new Set(allNewest).size).toBe(205);
    for (const exit of [newestResult.wrong, newestResult.garbage]) {
      expect(exit._tag).toBe("Failure");
    }
    expect(JSON.stringify(newestResult.wrong)).toContain("does not belong");
    expect(newestResult.refresh.first.things).toHaveLength(200);
    expect(newestResult.refresh.first.total).toBe(205);
    expect(newestResult.refresh.first.nextCursor).toBeDefined();
    expect(newestResult.refresh.held.things.map((thing) => thing.ref)).toEqual([
      "acme:ticket:t001",
      "acme:ticket:t000",
    ]);

    const waitingResult = await run(() =>
      Effect.gen(function* () {
        for (let index = 0; index < 250; index++) {
          const ref = yield* insertTicket({
            key: `t${String(index).padStart(3, "0")}`,
            updated: index,
          });
          if (index < 120) yield* raise(ref, REVIEW, index + 1);
        }
        const browse = {
          list: { browse: { source: "acme", key: "source", value: "acme" } },
        } as const;
        const first = yield* list(400, browse);
        const second = yield* inbox.readNextPage(environment(400), browse, first.nextCursor!);
        return { first, second };
      }),
    );
    const allWaiting = [...waitingResult.first.things, ...waitingResult.second.things].map(
      (t) => t.ref,
    );
    expect(allWaiting).toHaveLength(250);
    expect(new Set(allWaiting).size).toBe(250);
    expect(waitingResult.first.things[0]!.ref).toBe("acme:ticket:t000");
    expect(waitingResult.first.things[119]!.ref).toBe("acme:ticket:t119");
    expect(waitingResult.first.things[120]!.ref).toBe("acme:ticket:t249");
  });

  it("sends the same number of statements for 5 things as for 60", async () => {
    const countStatements = (things: number) =>
      run(() =>
        Effect.gen(function* () {
          for (let index = 0; index < things; index++) {
            const ref = yield* insertTicket({
              key: `t${index}`,
              fields: [{ key: "team", text: CHECKOUT }],
            });
            yield* raise(ref, REVIEW, 2 + index);
          }
          const statements: Array<string> = [];
          const record = Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile()[0]);
              return statement;
            }),
          );
          const page = yield* list(100).pipe(record);
          const pageStatements = statements.splice(0);
          const held = page.things.map((thing) => thing.ref);
          yield* inbox.readRows(environment(100), { list: everything }, held).pipe(record);
          const rowsStatements = statements.splice(0);
          yield* inbox.readRefresh(environment(100), { list: everything }, held).pipe(record);
          const refreshStatements = statements.splice(0);
          yield* inbox.countInbox(environment(100)).pipe(record);
          const sidebarStatements = statements.splice(0);
          yield* inbox
            .readInboxOutline(environment(100), { pins: [], browseFolded: [] })
            .pipe(record);
          const outlineStatements = statements.splice(0);
          yield* inbox
            .suggestInboxValues(environment(100), {
              list: everything,
              key: "team",
              prefix: "",
            })
            .pipe(record);
          return {
            page: pageStatements.length,
            rows: rowsStatements.length,
            refresh: refreshStatements.length,
            sidebar: sidebarStatements.length,
            outline: outlineStatements.length,
            values: statements.length,
            things: page.things.length,
          };
        }),
      );
    const small = await countStatements(5);
    const large = await countStatements(60);
    expect(small.things).toBe(5);
    expect(large.things).toBe(60);
    expect(large).toEqual({ ...small, things: 60 });
    expect(small.page).toBeLessThanOrEqual(14);
    expect(small.rows).toBeLessThanOrEqual(12);
    expect(small.refresh).toBeLessThanOrEqual(small.page + small.rows);
    expect(small.sidebar).toBe(1);
    expect(small.outline).toBeLessThanOrEqual(6);
    expect(small.values).toBe(1);
  });
});

describe("what a thing carries", () => {
  it("carries its asks newest first with the kind's noun, the kinds, the face and its accounts", async () => {
    const thing = await run(() =>
      Effect.gen(function* () {
        const ref = yield* insertTicket({
          key: "a",
          accounts: [ACCOUNT_A, ACCOUNT_B],
          fields: [{ key: "owner", text: "Mei" }],
        });
        yield* raise(ref, REVIEW, 2, "Mei");
        yield* raise(ref, REVIEW, 4, "Omar");
        yield* raise(ref, NOTE, 5);
        return (yield* list(9)).things[0]!;
      }),
    );
    expect(thing.asks.map((ask) => [ask.noun, ask.asker, ask.createdAt])).toEqual([
      ["review request", "Omar", at(4)],
      ["review request", "Mei", at(2)],
    ]);
    expect(thing).toMatchObject({
      askCount: 2,
      askKinds: [REVIEW],
      openKinds: [NOTE, REVIEW],
      source: "acme",
      access: "ok",
      face: null,
    });
    expect(thing.accounts).toHaveLength(2);
    expect(thing.asks[0]!.say.say).toContain("review");
  });
});

describe("the clauses of a query", () => {
  const seed = Effect.gen(function* () {
    yield* insertTeam(CHECKOUT, "Checkout revamp", "On track");
    yield* insertTeam(SEARCH, "Search");
    const a = yield* insertTicket({
      key: "a",
      title: "Login is flaky",
      owned: true,
      person: "Omar",
      fields: [
        { key: "team", text: CHECKOUT },
        { key: "priority", text: "p1" },
        { key: "size", number: 5 },
        { key: "opened", number: BASE - 3 * DAY },
        { key: "flaky", number: 1 },
        { key: "owner", text: "Mei" },
      ],
    });
    const b = yield* insertTicket({
      key: "b",
      title: "Search is slow",
      accounts: [ACCOUNT_B],
      fields: [
        { key: "team", text: SEARCH },
        { key: "priority", text: "p2" },
        { key: "size", number: 20 },
        { key: "opened", number: BASE - 1 * DAY },
        { key: "flaky", number: 0 },
      ],
    });
    yield* raise(a, REVIEW, 1, "Mei");
    yield* raise(b, NOTE, 1);
    return { a, b };
  });

  it("evaluates core keys, value lists, waiting clock, declared field types, facets, source/account scoping, and literal/hostile free text", async () => {
    await run(() =>
      Effect.gen(function* () {
        yield* seed;
        const q = (clause: InboxClause | ReadonlyArray<InboxClause>, text?: string) =>
          Effect.map(
            list(2 * 24 * 60, {
              clauses: Array.isArray(clause) ? clause : [clause],
              ...(text === undefined ? {} : { text }),
            }),
            refsOf,
          );

        // Core keys
        expect(yield* q({ key: "asks", op: "is", value: true })).toEqual(["a"]);
        expect(yield* q({ key: "asks", op: "is", value: false })).toEqual(["b"]);
        expect(yield* q({ key: "held", op: "is", value: false })).toEqual(["a", "b"]);
        expect(yield* q({ key: "mine", op: "is", value: true })).toEqual(["a"]);
        expect(yield* q({ key: "signal", op: "is", value: REVIEW })).toEqual(["a"]);
        expect(yield* q({ key: "signal", op: "is", value: "NOTE" })).toEqual(["b"]);
        expect(yield* q({ key: "source", op: "is", value: "ACME" })).toHaveLength(2);
        expect(yield* q({ key: "source", op: "is", value: "other" })).toEqual([]);
        expect(yield* q({ key: "kind", op: "is", value: "ticket" })).toHaveLength(2);
        expect(yield* q({ key: "kind", op: "is", value: "acme/other" })).toEqual([]);
        expect(yield* q({ key: "account", op: "is", value: ACCOUNT_B })).toEqual(["b"]);
        expect(yield* q({ key: "account", op: "is", value: "work" })).toEqual(["a"]);
        expect(yield* q({ key: "from", op: "is", value: "mei" })).toEqual(["a"]);
        expect(yield* q({ key: "from", op: "is", value: "omar" })).toEqual([]);
        expect(yield* q({ key: "from", op: "is", value: "nobody" })).toEqual([]);

        // Value lists and conjunction
        expect(yield* q({ key: "signal", op: "is", value: [REVIEW, NOTE] })).toEqual(["a", "b"]);
        expect(yield* q({ key: "signal", op: "is", value: [REVIEW, "acme/ghost"] })).toEqual(["a"]);
        expect(yield* q({ key: "priority", op: "is", value: ["p1", "p2", "p3"] })).toEqual([
          "a",
          "b",
        ]);
        expect(
          yield* q([
            { key: "signal", op: "is", value: [REVIEW, NOTE] },
            { key: "asks", op: "is", value: true },
          ]),
        ).toEqual(["a"]);

        // Waiting clock
        expect(yield* q({ key: "waiting", op: "over", value: 86_400 })).toEqual(["a"]);
        expect(yield* q({ key: "waiting", op: "over", value: 3 * 86_400 })).toEqual([]);
        expect(yield* q({ key: "waiting", op: "under", value: 3 * 86_400 })).toEqual(["a"]);

        // Declared fields
        expect(yield* q({ key: "priority", op: "is", value: "urgent" })).toEqual(["a"]);
        expect(yield* q({ key: "priority", op: "is", value: "P2" })).toEqual(["b"]);
        expect(yield* q({ key: "priority", op: "is", value: "p3" })).toEqual([]);
        expect(yield* q({ key: "size", op: "over", value: 10 })).toEqual(["b"]);
        expect(yield* q({ key: "size", op: "under", value: 10 })).toEqual(["a"]);
        expect(yield* q({ key: "size", op: "is", value: 5 })).toEqual(["a"]);
        expect(yield* q({ key: "opened", op: "over", value: 4 * 86_400 })).toEqual(["a"]);
        expect(yield* q({ key: "opened", op: "under", value: 4 * 86_400 })).toEqual(["b"]);
        expect(yield* q({ key: "flaky", op: "is", value: true })).toEqual(["a"]);
        expect(yield* q({ key: "flaky", op: "is", value: false })).toEqual(["b"]);
        expect(yield* q({ key: "owner", op: "is", value: "MEI" })).toEqual(["a"]);
        expect(yield* q({ key: "size", op: "is", value: "big" })).toEqual([]);
        expect(yield* q({ key: "size", op: "over", value: "10" })).toEqual(["b"]);
        expect(yield* q({ key: "flaky", op: "is", value: "no" })).toEqual(["b"]);
        expect(yield* q({ key: "opened", op: "over", value: "4d" })).toEqual(["a"]);

        // Record facet by ref or title + source/account scoping
        expect(yield* q({ key: "team", op: "is", value: CHECKOUT })).toEqual(["a"]);
        expect(yield* q({ key: "team", op: "is", value: "checkout revamp" })).toEqual(["a"]);
        expect(yield* q({ key: "team", op: "is", value: "Search" })).toEqual(["b"]);
        expect(yield* q({ key: "team", op: "is", value: CHECKOUT, source: "acme" })).toEqual(["a"]);
        expect(
          (yield* Effect.exit(q({ key: "team", op: "is", value: CHECKOUT, source: "other" })))._tag,
        ).toBe("Failure");
        expect(yield* q({ key: "asks", op: "is", value: true, source: "other" })).toEqual([]);
        expect(
          yield* q({ key: "priority", op: "is", value: "p2", connectionId: ACCOUNT_B }),
        ).toEqual(["b"]);
        expect(
          yield* q({ key: "priority", op: "is", value: "p2", connectionId: ACCOUNT_A }),
        ).toEqual([]);

        // Free text, literal patterns, and hostile SQL injection strings
        expect(yield* q([], "login FLAKY")).toEqual(["a"]);
        expect(yield* q([], "login slow")).toEqual([]);
        expect(yield* q([], "b")).toEqual(["b"]);
        expect(yield* q([], "mei")).toEqual(["a"]);
        expect(yield* q([], "revamp")).toEqual(["a"]);
        expect(yield* q([], "100%")).toEqual([]);
        expect(yield* q([], "_")).toEqual([]);
        expect(yield* q([], "%")).toEqual([]);
        expect(yield* q([], "Login_is")).toEqual([]);
        const hostile = "x'; DROP TABLE external_entities; --";
        expect(yield* q({ key: "from", op: "is", value: hostile })).toEqual([]);
        expect(yield* q({ key: "team", op: "is", value: hostile })).toEqual([]);
        expect(yield* q([], hostile)).toEqual([]);
        expect(yield* q([])).toEqual(["a", "b"]);

        // Facets on the first page
        const page = yield* list(9);
        const teams = page.facets.filter((facet) => facet.key === "team");
        expect(teams.map((facet) => facet.connectionId).sort()).toEqual([ACCOUNT_A, ACCOUNT_B]);
        const work = teams.find((facet) => facet.connectionId === ACCOUNT_A)!;
        expect(work).toMatchObject({ source: "acme", label: "Team", plural: "Teams", more: 0 });
        expect(work.values.map((v) => [v.value, v.label, v.count])).toEqual([
          [CHECKOUT, "Checkout revamp", 1],
        ]);
        expect(work.values[0]!.health).toMatchObject({ label: "On track" });
        expect(teams.find((f) => f.connectionId === ACCOUNT_B)!.values.map((v) => v.label)).toEqual(
          ["Search"],
        );
        expect(
          page.facets.find((f) => f.key === "owner" && f.connectionId === ACCOUNT_A)!.values,
        ).toEqual([{ value: "Mei", label: "Mei", count: 1 }]);
      }),
    );
  });

  it("hides unreadable facet titles, combines clauses with saved lists, and refuses unknown keys/lists/bad operators", async () => {
    const result = await run(({ sql }) =>
      Effect.gen(function* () {
        yield* seed;
        const narrowed = yield* list(2 * 24 * 60, {
          list: { savedQuery: "waits" },
          clauses: [{ key: "size", op: "under", value: 10 }],
        });
        const empty = yield* list(2 * 24 * 60, {
          list: { savedQuery: "waits" },
          clauses: [{ key: "size", op: "over", value: 10 }],
        });
        const unknown = yield* Effect.exit(
          list(9, withClause({ key: "colour", op: "is", value: "red" })),
        );
        const badList = yield* Effect.exit(list(9, { list: { savedQuery: "nope" } }));
        const tooMany = yield* Effect.exit(list(9, { text: "a b c d e f g h i j k l m" }));
        const refuse = (clause: InboxClause) =>
          Effect.map(Effect.exit(list(9, withClause(clause))), (exit) => JSON.stringify(exit));
        const badOps = [
          yield* refuse({ key: "asks", op: "over", value: 1 }),
          yield* refuse({ key: "waiting", op: "is", value: 5 }),
          yield* refuse({ key: "team", op: "over", value: 3 }),
        ];

        yield* sql`UPDATE external_entity_observations SET access = 'inaccessible'
          WHERE ref = ${SEARCH}`;
        const byTitle = yield* list(9, withClause({ key: "team", op: "is", value: "Search" }));
        const byRef = yield* list(9, withClause({ key: "team", op: "is", value: SEARCH }));
        const byText = yield* list(9, { text: "Search" });
        return {
          narrowed: refsOf(narrowed),
          empty: refsOf(empty),
          unknown,
          badList,
          tooMany,
          badOps,
          byTitle: refsOf(byTitle),
          byRef: refsOf(byRef),
          byText: refsOf(byText),
        };
      }),
    );
    expect(result.narrowed).toEqual(["a"]);
    expect(result.empty).toEqual([]);
    expect(JSON.stringify(result.unknown)).toContain('no source declares a field \\"colour\\"');
    expect(JSON.stringify(result.badList)).toContain("there is no saved query");
    expect(result.tooMany._tag).toBe("Failure");
    expect(result.badOps[0]).toContain('asks takes \\"is\\", not \\"over\\"');
    expect(result.badOps[1]).toContain('waiting takes \\"over\\" or \\"under\\"');
    expect(result.badOps[2]).toContain('team takes \\"is\\", not \\"over\\"');
    expect(result.byTitle).toEqual([]);
    expect(result.byRef).toEqual(["b"]);
    expect(result.byText).toEqual(["b"]);
  });
});

describe("the outline of the rail", () => {
  it("counts saved queries, sources/accounts, folded/per-account facets, pins, and failing Connections", async () => {
    const base = await run(({ sql }) =>
      Effect.gen(function* () {
        yield* insertTeam(CHECKOUT, "Checkout", "Late");
        yield* insertTeam(SEARCH, "Search");
        const a = yield* insertTicket({
          key: "a",
          owned: true,
          fields: [{ key: "team", text: CHECKOUT }],
        });
        yield* insertTicket({ key: "b", accounts: [ACCOUNT_A, ACCOUNT_B] });
        yield* raise(a, REVIEW, 2);
        const counts = yield* inbox.readInboxOutline(environment(9), {
          pins: [
            { source: "acme", key: "team", value: CHECKOUT },
            { source: "acme", key: "team", value: "acme:team:gone" },
            { source: "acme", key: "owner", value: "Nobody", connectionId: ACCOUNT_B },
            { source: "acme", key: "undeclared", value: "x" },
          ],
          browseFolded: [],
        });
        const sidebar = yield* inbox.countInbox(environment(9));
        const folded = yield* inbox.readInboxOutline(environment(9), {
          pins: [],
          browseFolded: [{ source: "acme" }],
        });
        yield* sql`UPDATE connections SET status = 'needs-reauth', updated_at = ${at(5)}
          WHERE id = ${uuidFromString(ACCOUNT_B)}`;
        const failing = (yield* inbox.readInboxOutline(environment(9), {
          pins: [],
          browseFolded: [],
        })).failing;
        return { counts, sidebar, folded, failing };
      }),
    );

    expect(base.sidebar.waiting).toBe(1);
    expect(base.counts.savedQueries.map((q) => [q.id, q.count])).toEqual([
      ["waits", 1],
      ["mine", 1],
      ["updates", 1],
      ["with-hercule", 0],
      ["everything", 2],
    ]);
    expect(base.counts.sources).toMatchObject([{ source: "acme", count: 2, folded: false }]);
    expect(base.counts.sources[0]!.accounts.map((a) => [a.label, a.count])).toEqual([
      ["home", 1],
      ["work", 2],
    ]);
    expect(base.counts.fields.filter((f) => f.source === undefined)).toHaveLength(
      CORE_INBOX_FIELDS.length,
    );
    expect(base.counts.fields.find((f) => f.key === "priority")).toMatchObject({
      type: "enum",
      source: "acme",
      values: [
        { value: "p1", label: "Urgent" },
        { value: "p2", label: "Normal" },
      ],
    });
    expect(base.counts.failing).toEqual([]);
    expect(base.counts.pins.map((p) => [p.label, p.count])).toEqual([
      ["Checkout", 1],
      ["acme:team:gone", 0],
      ["Nobody", 0],
      ["x", 0],
    ]);
    expect(base.folded.sources[0]).toMatchObject({ folded: true });
    expect(base.folded.sources[0]!.facets).toBeUndefined();
    expect(base.failing).toEqual([{ source: "acme", updatedAt: at(5) }]);

    const perAccount = await run(() =>
      Effect.gen(function* () {
        yield* insertTeam(CHECKOUT, "Checkout", "Late");
        yield* insertTeam(SEARCH, "Search");
        yield* insertTicket({ key: "a", fields: [{ key: "team", text: CHECKOUT }] });
        const single = yield* inbox.readInboxOutline(environment(9), {
          pins: [],
          browseFolded: [],
        });
        yield* insertTicket({
          key: "b",
          accounts: [ACCOUNT_B],
          fields: [{ key: "team", text: SEARCH }],
        });
        const several = yield* inbox.readInboxOutline(environment(9), {
          pins: [],
          browseFolded: [],
        });
        return { single, several };
      }),
    );
    const singleTeam = perAccount.single.sources[0]!.facets!.find((f) => f.key === "team")!;
    expect(singleTeam.values.map((v) => [v.label, v.count])).toEqual([
      ["Checkout", 1],
      ["Search", 0],
    ]);
    expect(singleTeam.values[0]!.health).toMatchObject({ label: "Late" });
    const multiTeams = perAccount.several.sources[0]!.facets!.filter((f) => f.key === "team");
    expect(multiTeams.map((f) => f.connectionId).sort()).toEqual([ACCOUNT_A, ACCOUNT_B]);
    expect(
      multiTeams.find((f) => f.connectionId === ACCOUNT_B)!.values.map((v) => [v.label, v.count]),
    ).toEqual([["Search", 1]]);
    expect(
      multiTeams.find((f) => f.connectionId === ACCOUNT_A)!.values.map((v) => [v.label, v.count]),
    ).toEqual([
      ["Checkout", 1],
      ["Search", 0],
    ]);
  });

  it("cuts a facet at 100 values and says how many more there are", async () => {
    const team = await run(() =>
      Effect.gen(function* () {
        for (let index = 0; index < 105; index++) {
          const ref = `acme:team:t${String(index).padStart(3, "0")}`;
          yield* insertTeam(ref, `Team ${String(index).padStart(3, "0")}`);
        }
        yield* insertTicket({ key: "a", fields: [{ key: "team", text: "acme:team:t104" }] });
        const counts = yield* inbox.readInboxOutline(environment(9), {
          pins: [],
          browseFolded: [],
        });
        return counts.sources[0]!.facets!.find((facet) => facet.key === "team")!;
      }),
    );
    expect(team.values).toHaveLength(100);
    expect(team.values[0]).toMatchObject({ value: "acme:team:t104", count: 1 });
    expect(team.more).toBe(5);
  });
});

describe("suggested values", () => {
  const seed = Effect.gen(function* () {
    yield* insertTeam(CHECKOUT, "Checkout revamp");
    yield* insertTeam(SEARCH, "Search");
    yield* insertTicket({
      key: "a",
      person: "Omar",
      fields: [
        { key: "team", text: CHECKOUT },
        { key: "priority", text: "p1" },
        { key: "owner", text: "Mei" },
      ],
    });
    yield* insertTicket({
      key: "b",
      person: "Omar",
      fields: [
        { key: "team", text: CHECKOUT },
        { key: "priority", text: "p2" },
        { key: "owner", text: "Marie" },
      ],
    });
    const c = yield* insertTicket({ key: "c", fields: [{ key: "team", text: SEARCH }] });
    yield* raise(c, REVIEW, 2, "Mei");
  });

  it("suggests field, zero-count facet, enum, and core key values scoped to list/account and capped at 8", async () => {
    await run(() =>
      Effect.gen(function* () {
        yield* seed;
        const s = (key: string, prefix: string, extra: object = {}) =>
          Effect.map(
            inbox.suggestInboxValues(environment(9), {
              list: everything,
              key,
              prefix,
              ...extra,
            }),
            (r) => r.values,
          );

        expect((yield* s("team", "")).map((v) => [v.label, v.count])).toEqual([
          ["Checkout revamp", 2],
          ["Search", 1],
        ]);
        expect((yield* s("team", "chec")).map((v) => v.value)).toEqual([CHECKOUT]);
        expect((yield* s("owner", "ma")).map((v) => v.label).sort()).toEqual(["Marie"]);
        expect((yield* s("owner", "m")).map((v) => v.label).sort()).toEqual(["Marie", "Mei"]);
        expect((yield* s("priority", "urg")).map((v) => [v.value, v.label])).toEqual([
          ["p1", "Urgent"],
        ]);
        expect((yield* s("from", "")).map((v) => [v.label, v.count])).toEqual([
          ["Omar", 2],
          ["Mei", 1],
        ]);
        expect((yield* s("signal", "")).map((v) => v.label)).toEqual(["review request"]);
        expect((yield* s("source", "")).map((v) => v.value)).toEqual(["acme"]);
        expect((yield* s("account", "")).map((v) => v.value)).toEqual(["work"]);
        expect(yield* s("size", "")).toEqual([]);

        yield* insertTeam("acme:team:pay", "Payments");
        expect((yield* s("team", "pay")).map((v) => [v.label, v.count])).toEqual([["Payments", 0]]);
        expect((yield* s("team", "pay", { connectionId: ACCOUNT_A })).map((v) => v.label)).toEqual([
          "Payments",
        ]);
        expect(yield* s("team", "pay", { connectionId: ACCOUNT_B })).toEqual([]);

        for (let index = 0; index < 12; index++) {
          yield* insertTicket({
            key: `x${index}`,
            fields: [{ key: "owner", text: `Zed ${index}` }],
          });
        }
        expect(
          (yield* s("team", "", { list: { savedQuery: "waits" } })).map((v) => [v.value, v.count]),
        ).toEqual([
          [SEARCH, 1],
          [CHECKOUT, 0],
          ["acme:team:pay", 0],
        ]);
        expect(yield* s("owner", "zed")).toHaveLength(8);
        expect(yield* s("team", "", { source: "other" })).toEqual([]);
      }),
    );
  });
});

describe("signals by noun, readable records and plugin saved queries", () => {
  /** Writes a thing of another source, `beta`, that concerns the user. Returns its ref. */
  const insertBetaIssue = (key: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const ref = `beta:issue:${key}`;
      yield* sql`
        INSERT INTO external_entities
          (id, ref, kind, noun, card, pace, patience, completeness, identifier, title, url,
           lifecycle, source_updated_at, first_observed_at, updated_at)
        VALUES (${mintUuid()}, ${ref}, 'beta/issue', 'Issue', 'compact', 'fast', 24, 'full',
          ${key}, ${`Issue ${key}`}, ${`https://beta.example/${key}`}, 'open',
          ${at(1)}, ${at(1)}, ${at(1)})`;
      yield* sql`
        INSERT INTO external_entity_observations (ref, connection_id, concerns, access)
        VALUES (${ref}, ${uuidFromString(ACCOUNT_A)}, '["assigned"]', 'ok')`;
      return ref;
    });

  it("matches signals by noun, excludes refused accounts, redacts unreadable records, scopes plugin saved queries, and labels enum pins", async () => {
    const nounAndRefused = await run(() =>
      Effect.gen(function* () {
        const a = yield* insertTicket({
          key: "a",
          accounts: [ACCOUNT_A, ACCOUNT_B],
          concerns: [],
          fields: [{ key: "priority", text: "p1" }],
        });
        yield* insertTicket({ key: "b" });
        yield* raise(a, REVIEW, 2);
        const sql = yield* SqlClient.SqlClient;
        yield* sql`UPDATE external_entity_observations SET access = 'inaccessible'
          WHERE ref = ${a} AND connection_id = ${uuidFromString(ACCOUNT_B)}`;
        return {
          byNoun: refsOf(
            yield* list(9, withClause({ key: "signal", op: "is", value: "Review Request" })),
          ),
          suggested: (yield* inbox.suggestInboxValues(environment(9), {
            list: everything,
            key: "signal",
            prefix: "review r",
          })).values,
          byWord: (yield* inbox.suggestInboxValues(environment(9), {
            list: everything,
            key: "signal",
            prefix: "rev",
          })).values,
          refused: refsOf(yield* list(9, withClause({ key: "account", op: "is", value: "home" }))),
          reading: refsOf(yield* list(9, withClause({ key: "account", op: "is", value: "work" }))),
          enumPins: (yield* inbox.readInboxOutline(environment(9), {
            pins: [{ source: "acme", key: "priority", value: "p1" }],
            browseFolded: [],
          })).pins,
        };
      }),
    );
    expect(nounAndRefused.byNoun).toEqual(["a"]);
    expect(nounAndRefused.suggested.map((v) => [v.value, v.label])).toEqual([
      [REVIEW, "review request"],
    ]);
    expect(nounAndRefused.byWord.map((v) => v.value)).toEqual([REVIEW]);
    expect(nounAndRefused.refused).toEqual([]);
    expect(nounAndRefused.reading.sort()).toEqual(["a", "b"]);
    expect(nounAndRefused.enumPins).toMatchObject([{ label: "Urgent", count: 1 }]);

    const outline = await run(({ sql }) =>
      Effect.gen(function* () {
        yield* insertTeam(CHECKOUT, "Checkout revamp");
        yield* insertTeam(SEARCH, "Search");
        yield* insertTicket({ key: "a", fields: [{ key: "team", text: CHECKOUT }] });
        yield* sql`UPDATE external_entity_observations SET access = 'inaccessible'
          WHERE ref = ${SEARCH}`;
        yield* insertTicket({
          key: "b",
          accounts: [ACCOUNT_B],
          fields: [{ key: "team", text: "acme:team:hidden" }],
        });
        yield* sql`
          INSERT INTO external_entities
            (id, ref, kind, noun, pace, completeness, title, first_observed_at, updated_at)
          VALUES (${mintUuid()}, 'acme:team:hidden', ${TEAM_KIND}, 'Team', 'context', 'full',
            'Secret team', ${at(1)}, ${at(1)})`;
        return yield* inbox.readInboxOutline(environment(9), {
          pins: [{ source: "acme", key: "team", value: "acme:team:hidden" }],
          browseFolded: [],
        });
      }),
    );
    const labels = outline.sources[0]!.facets!.filter((f) => f.key === "team").flatMap((f) =>
      f.values.map((v) => v.label),
    );
    expect(labels).toContain("Checkout revamp");
    expect(labels).toContain("A team you cannot open");
    expect(labels).not.toContain("Secret team");
    expect(labels).not.toContain("Search");
    expect(labels.filter((label) => label.startsWith("acme:"))).toEqual([]);
    expect(outline.pins[0]!.label).toBe("A team you cannot open");

    const saved = await run(() =>
      Effect.gen(function* () {
        const a = yield* insertTicket({ key: "a" });
        const b = yield* insertTicket({ key: "b" });
        yield* insertTicket({ key: "c" });
        yield* insertBetaIssue("1");
        yield* raise(a, REVIEW, 2);
        yield* raise(b, NOTE, 2);
        const quietQuery = {
          id: "acme/quiet",
          source: "acme",
          name: "Quiet",
          order: "newest" as const,
          clauses: [{ key: "asks", op: "is", value: false } satisfies InboxClause],
        };
        const eitherQuery = {
          id: "acme/either",
          source: "acme",
          name: "Either",
          order: "newest" as const,
          clauses: [{ key: "signal", op: "is", value: [REVIEW, NOTE] } satisfies InboxClause],
        };
        const env = environment(9, { savedQueries: [quietQuery, eitherQuery] });
        const outlineResult = yield* inbox.readInboxOutline(env, { pins: [], browseFolded: [] });
        return {
          quietPage: refsOf(
            yield* inbox.readFirstPage(env, { list: { savedQuery: "acme/quiet" } }),
          ),
          eitherPage: refsOf(
            yield* inbox.readFirstPage(env, { list: { savedQuery: "acme/either" } }),
          ),
          quietCount: outlineResult.savedQueries.find((q) => q.id === "acme/quiet")!.count,
          eitherCount: outlineResult.savedQueries.find((q) => q.id === "acme/either")!.count,
          everything: outlineResult.savedQueries.find((q) => q.id === "everything")!.count,
        };
      }),
    );
    expect([...saved.quietPage].sort()).toEqual(["b", "c"]);
    expect(saved.quietCount).toBe(2);
    expect([...saved.eitherPage].sort()).toEqual(["a", "b"]);
    expect(saved.eitherCount).toBe(2);
    expect(saved.everything).toBe(4);
  });

  it("answers an empty first page with a total of zero and no second count", async () => {
    const found = await run(() =>
      Effect.gen(function* () {
        const statements: Array<string> = [];
        const record = Effect.provideService(Statement.CurrentTransformer, (statement) =>
          Effect.sync(() => {
            statements.push(statement.compile()[0]);
            return statement;
          }),
        );
        const page = yield* list(9).pipe(record);
        return {
          page,
          counts: statements.filter((text) => text.includes("COUNT(*) AS n FROM matched")),
        };
      }),
    );
    expect(found.page.total).toBe(0);
    expect(found.counts).toEqual([]);
  });
});

describe("groups of linked things", () => {
  const key = (ref: string) => ref.replace("acme:ticket:", "");
  const waits = { list: { savedQuery: "waits" } } as const;

  it("places groups, ignores non-Inbox bridges, splits on unlink, picks most-lasting label, and enforces limit", async () => {
    const placement = await run(() =>
      Effect.gen(function* () {
        const a = yield* insertTicket({ key: "a", updated: 10 });
        const b = yield* insertTicket({ key: "b", updated: 50 });
        const c = yield* insertTicket({ key: "c", updated: 30 });
        const d = yield* insertTicket({ key: "d", updated: 40 });
        yield* insertTicket({ key: "lone", updated: 20 });
        yield* raise(a, REVIEW, 2);
        yield* raise(b, REVIEW, 3);
        yield* linkTickets(a, b);
        yield* linkTickets(c, b);
        yield* linkTickets(d, c);
        const waiting = yield* list(100, waits);
        const everyone = yield* list(100);
        const source = yield* list(100, {
          list: everything,
          clauses: [{ key: "asks", op: "is", value: true }],
        });
        yield* unlinkTickets(d, c);
        const afterUnlink = yield* list(100);
        return { waiting, everyone, source, afterUnlink };
      }),
    );
    expect(refsOf(placement.waiting)).toEqual(["a", "b", "d", "c"]);
    expect(placement.waiting.groups).toHaveLength(1);
    const group = placement.waiting.groups[0]!;
    expect(group.size).toBe(4);
    expect(group.members.map((m) => [key(m.ref), m.matches])).toEqual([
      ["a", true],
      ["b", true],
      ["d", false],
      ["c", false],
    ]);
    expect(group.members.every((m) => m.id.length > 0)).toBe(true);
    expect(group.label).toBe("Ticket a");
    expect(refsOf(placement.everyone)).toEqual(["b", "d", "c", "a", "lone"]);
    expect(placement.everyone.groups[0]!.members.every((m) => m.matches)).toBe(true);
    expect(refsOf(placement.source)).toEqual(["b", "a", "d", "c"]);
    expect(placement.source.total).toBe(2);
    expect(placement.source.groups[0]!.members.map((m) => m.matches)).toEqual([
      true,
      true,
      false,
      false,
    ]);
    expect(placement.afterUnlink.groups.map((g) => g.members.map((m) => key(m.ref)))).toEqual([
      ["b", "c", "a"],
    ]);

    const bridge = await run(() =>
      Effect.gen(function* () {
        const a = yield* insertTicket({ key: "a" });
        const c = yield* insertTicket({ key: "c" });
        const b = yield* insertTicket({ key: "bridge", concerns: [] });
        yield* linkTickets(a, b);
        yield* linkTickets(b, c);
        return yield* list(100);
      }),
    );
    expect(bridge.groups).toEqual([]);
    expect(refsOf(bridge).sort()).toEqual(["a", "c"]);

    const STORY_KIND = "acme/story";
    const story: ActiveEntityKind = { ...TICKET, kind: STORY_KIND, lasting: 3 };
    const lasting = await run(() =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const ticket = yield* insertTicket({ key: "ticket", title: "The ticket", updated: 10 });
        const tale = yield* insertTicket({ key: "tale", title: "The story", updated: 20 });
        yield* sql`UPDATE external_entities SET kind = ${STORY_KIND} WHERE ref = ${tale}`;
        yield* linkTickets(ticket, tale);
        const labelWith = (kinds: ReadonlyArray<ActiveEntityKind>) =>
          Effect.map(
            inbox.readFirstPage(environment(100, { activeEntityKinds: [...kinds] }), {
              list: everything,
            }),
            (page) => page.groups[0]!.label,
          );
        return {
          storyLasts: yield* labelWith([{ ...TICKET, lasting: 1 }, story]),
          ticketLasts: yield* labelWith([
            { ...TICKET, lasting: 3 },
            { ...story, lasting: 1 },
          ]),
        };
      }),
    );
    expect(lasting.storyLasts).toBe("The story");
    expect(lasting.ticketLasts).toBe("The ticket");

    const limited = await run(() =>
      Effect.gen(function* () {
        const a = yield* insertTicket({ key: "a", updated: 60 });
        const b = yield* insertTicket({ key: "b", updated: 59 });
        const c = yield* insertTicket({ key: "c", updated: 58 });
        yield* linkTickets(a, b);
        yield* linkTickets(b, c);
        for (const [k, updated] of [
          ["x", 30],
          ["y", 20],
          ["z", 10],
        ] as const) {
          yield* insertTicket({ key: k, updated });
        }
        const read = (limit: number) =>
          Effect.map(
            inbox.queryInbox(environment(100), { mode: "first", list: everything, limit }),
            (reply) => narrowInboxReply("first", reply),
          );
        return { two: yield* read(2), four: yield* read(4), all: yield* read(200) };
      }),
    );
    expect(refsOf(limited.two)).toEqual(["a", "b"]);
    expect(limited.two.groups[0]!.size).toBe(3);
    expect(limited.two.total).toBe(6);
    expect(limited.two.nextCursor).toBeDefined();
    expect(refsOf(limited.four)).toEqual(["a", "b", "c", "x"]);
    expect(limited.four.nextCursor).toBeDefined();
    expect(refsOf(limited.all)).toEqual(["a", "b", "c", "x", "y", "z"]);
    expect(limited.all.nextCursor).toBeUndefined();
  });

  it("paginates groups without repeats, defers unfit groups, and cuts oversized first groups", async () => {
    const straddle = await run(() =>
      Effect.gen(function* () {
        const refs: Array<string> = [];
        for (let index = 0; index < 230; index++) {
          refs.push(
            yield* insertTicket({ key: `t${String(index).padStart(3, "0")}`, updated: index }),
          );
        }
        yield* linkTickets(refs[229]!, refs[20]!);
        yield* linkTickets(refs[199]!, refs[10]!);
        yield* linkTickets(refs[10]!, refs[0]!);
        const first = yield* list(400);
        const second = yield* inbox.readNextPage(
          environment(400),
          { list: everything },
          first.nextCursor!,
        );
        return { first, second };
      }),
    );
    const all = [...straddle.first.things, ...straddle.second.things].map((thing) => thing.ref);
    expect(new Set(all).size).toBe(230);
    expect(straddle.first.total).toBe(230);
    expect(refsOf(straddle.first).slice(0, 2)).toEqual(["t229", "t020"]);
    const staying = straddle.first.groups.find((g) =>
      g.members.some((m) => key(m.ref) === "t199"),
    )!;
    expect(staying.members.map((m) => key(m.ref))).toEqual(["t199", "t010", "t000"]);
    const secondGroups = straddle.second.groups.flatMap((g) => g.members.map((m) => m.ref));
    expect(
      secondGroups.every(
        (ref) => !straddle.first.groups.some((g) => g.members.some((m) => m.ref === ref)),
      ),
    ).toBe(true);
    for (const page of [straddle.first, straddle.second]) {
      const order = page.things.map((thing) => thing.ref);
      for (const g of page.groups) {
        const at0 = order.indexOf(g.members[0]!.ref);
        expect(order.slice(at0, at0 + g.members.length)).toEqual(g.members.map((m) => m.ref));
      }
    }

    const deferred = await run(() =>
      Effect.gen(function* () {
        for (let index = 0; index < 198; index++) {
          yield* insertTicket({ key: `l${String(index).padStart(3, "0")}`, updated: 1000 - index });
        }
        const members: Array<string> = [];
        for (let index = 0; index < 5; index++) {
          members.push(yield* insertTicket({ key: `g${index}`, updated: 500 - index }));
          if (index > 0) yield* linkTickets(members[index - 1]!, members[index]!);
        }
        yield* insertTicket({ key: "z", updated: 100 });
        const first = yield* list(2000);
        const second = yield* inbox.readNextPage(
          environment(2000),
          { list: everything },
          first.nextCursor!,
        );
        return { first, second };
      }),
    );
    expect(deferred.first.things).toHaveLength(198);
    expect(deferred.first.groups).toEqual([]);
    expect(deferred.second.groups).toHaveLength(1);
    expect(refsOf(deferred.second)).toEqual(["g0", "g1", "g2", "g3", "g4", "z"]);

    const oversized = await run(() =>
      Effect.gen(function* () {
        const refs: Array<string> = [];
        for (let index = 0; index < 205; index++) {
          refs.push(
            yield* insertTicket({
              key: `g${String(index).padStart(3, "0")}`,
              updated: 1000 - index,
            }),
          );
          if (index > 0) yield* linkTickets(refs[index - 1]!, refs[index]!);
        }
        yield* insertTicket({ key: "after", updated: 1 });
        const first = yield* list(2000);
        const second = yield* inbox.readNextPage(
          environment(2000),
          { list: everything },
          first.nextCursor!,
        );
        return { first, second };
      }),
    );
    expect(oversized.first.things).toHaveLength(200);
    expect(oversized.first.groups).toHaveLength(1);
    expect(oversized.first.groups[0]!.size).toBe(205);
    expect(oversized.first.groups[0]!.members).toHaveLength(205);
    expect(refsOf(oversized.second)).toEqual(["after"]);
    expect(oversized.second.groups).toEqual([]);
  });

  it("handles held rows/refreshes for groups (matching, non-matching, off-first-page, and beyond the 1000-member cap)", async () => {
    const heldGroup = await run(() =>
      Effect.gen(function* () {
        const a = yield* insertTicket({ key: "a", updated: 10 });
        const b = yield* insertTicket({ key: "b", updated: 20 });
        const c = yield* insertTicket({ key: "c", updated: 30 });
        const lone = yield* insertTicket({ key: "lone", updated: 5 });
        yield* linkTickets(a, b);
        yield* linkTickets(b, c);
        yield* raise(a, REVIEW, 2);
        const askSelection = {
          list: everything,
          clauses: [{ key: "asks", op: "is", value: true }],
        } as InboxSelection;
        const rows = yield* inbox.readRows(
          environment(100),
          { list: waits.list, clauses: [{ key: "asks", op: "is", value: true }] },
          [a, lone, a],
        );
        const everyone = yield* inbox.readRows(environment(100), { list: everything }, [b, lone]);
        const refresh = yield* inbox.readRefresh(environment(100), { list: everything }, [
          a,
          c,
          lone,
        ]);
        const whileMatching = yield* inbox.readRows(environment(100), askSelection, [b, c, lone]);
        const withRefresh = yield* inbox.readRefresh(environment(100), askSelection, [b, c, lone]);
        yield* sqlDeleteSignals();
        const afterLastMatch = yield* inbox.readRows(environment(100), askSelection, [b, c, lone]);
        return { rows, everyone, refresh, whileMatching, withRefresh, afterLastMatch };
      }),
    );
    expect(refsOf(heldGroup.rows)).toEqual(["a"]);
    expect(heldGroup.rows.groups).toHaveLength(1);
    expect(heldGroup.rows.groups[0]!.members.map((m) => key(m.ref))).toEqual(["a", "c", "b"]);
    expect(refsOf(heldGroup.everyone)).toEqual(["b", "lone"]);
    expect(heldGroup.everyone.groups[0]!.size).toBe(3);
    expect(refsOf(heldGroup.refresh.first)).toEqual(["c", "b", "a", "lone"]);
    expect(heldGroup.refresh.held.things).toEqual([]);
    expect(heldGroup.refresh.held.groups).toEqual([]);
    expect(refsOf(heldGroup.whileMatching)).toEqual(["c", "b"]);
    expect(heldGroup.whileMatching.groups.map((g) => g.size)).toEqual([3]);
    expect(heldGroup.whileMatching.groups[0]!.members.map((m) => [key(m.ref), m.matches])).toEqual([
      ["a", true],
      ["c", false],
      ["b", false],
    ]);
    expect(refsOf(heldGroup.withRefresh.first)).toEqual(["a", "c", "b"]);
    expect(heldGroup.withRefresh.held.things).toEqual([]);
    expect(heldGroup.afterLastMatch.things).toEqual([]);
    expect(heldGroup.afterLastMatch.groups).toEqual([]);

    const offPage = await run(() =>
      Effect.gen(function* () {
        for (let index = 0; index < 200; index++) {
          yield* insertTicket({ key: `n${String(index).padStart(3, "0")}`, updated: 1000 - index });
        }
        const a = yield* insertTicket({ key: "a", updated: 20 });
        const b = yield* insertTicket({ key: "b", updated: 10 });
        yield* linkTickets(a, b);
        return yield* inbox.readRefresh(environment(2000), { list: everything }, [
          b,
          "acme:ticket:n000",
        ]);
      }),
    );
    expect(refsOf(offPage.held)).toEqual(["b"]);
    expect(offPage.held.groups).toHaveLength(1);
    expect(offPage.held.groups[0]!.members.map((m) => key(m.ref))).toEqual(["a", "b"]);

    const capped = await run(() =>
      Effect.gen(function* () {
        const refs: Array<string> = [];
        for (let index = 0; index < 1005; index++) {
          refs.push(
            yield* insertTicket({
              key: `m${String(index).padStart(4, "0")}`,
              title: index === 0 ? "needle" : "quiet",
              updated: 2000 - index,
            }),
          );
          if (index > 0) yield* linkTickets(refs[index - 1]!, refs[index]!);
        }
        yield* raise(refs[1004]!, REVIEW, 5);
        return {
          first: yield* list(3000, { list: everything }),
          matching: yield* list(3000, {
            list: everything,
            clauses: [{ key: "asks", op: "is", value: true }],
          }),
          rows: yield* inbox.readRows(environment(3000), { list: everything }, [refs[2]!]),
          beyondCapFiltered: yield* inbox.readRows(
            environment(3000),
            { list: everything, text: "needle" },
            [refs[1004]!],
          ),
          beyondCapAll: yield* inbox.readRows(environment(3000), { list: everything }, [
            refs[1004]!,
          ]),
        };
      }),
    );
    for (const g of [capped.first.groups[0]!, capped.rows.groups[0]!]) {
      expect(g.size).toBe(1005);
      expect(g.members).toHaveLength(1000);
    }
    expect(capped.matching.groups[0]!.members[0]).toMatchObject({
      ref: "acme:ticket:m1004",
      matches: true,
    });
    expect(capped.matching.groups[0]!.members).toHaveLength(1000);
    expect(refsOf(capped.matching)[0]).toBe("m1004");
    expect(capped.beyondCapFiltered.things.map((t) => t.ref)).toEqual(["acme:ticket:m1004"]);
    expect(capped.beyondCapAll.things.map((t) => t.ref)).toEqual(["acme:ticket:m1004"]);
    expect(capped.beyondCapAll.groups[0]!.size).toBe(1005);
    expect(capped.beyondCapAll.groups[0]!.members.map((m) => m.ref)).toContain("acme:ticket:m1004");
  });

  it("sends the same number of statements for a list with no links as with many", async () => {
    const countStatements = (things: number, linked: boolean) =>
      run(() =>
        Effect.gen(function* () {
          const refs: Array<string> = [];
          for (let index = 0; index < things; index++) {
            refs.push(yield* insertTicket({ key: `t${index}`, updated: index }));
          }
          // Groups of three.
          if (linked) {
            for (let index = 0; index + 1 < things; index++) {
              if (index % 3 !== 2) yield* linkTickets(refs[index]!, refs[index + 1]!);
            }
          }
          const statements: Array<string> = [];
          const record = Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile()[0]);
              return statement;
            }),
          );
          const first = yield* list(1000).pipe(record);
          const firstCount = statements.splice(0).length;
          const held = first.things.slice(0, 10).map((thing) => thing.ref);
          yield* inbox.readRows(environment(1000), { list: everything }, held).pipe(record);
          const rowsCount = statements.splice(0).length;
          yield* inbox.readRefresh(environment(1000), { list: everything }, held).pipe(record);
          return {
            first: firstCount,
            rows: rowsCount,
            refresh: statements.length,
            groups: first.groups.length,
          };
        }),
      );
    const none = await countStatements(30, false);
    const few = await countStatements(9, true);
    const many = await countStatements(90, true);
    expect(none.groups).toBe(0);
    expect(few.groups).toBe(3);
    expect(many.groups).toBe(30);
    expect({ ...many, groups: 0 }).toEqual({ ...few, groups: 0 });
    // The links statement runs for every read. With links there is one more
    // statement for their ends, and one for the members of the groups read.
    expect(few.first).toBe(none.first + 2);
    expect(few.rows).toBe(none.rows + 2);
    expect(few.refresh).toBe(none.refresh + 2);
  });
});

describe("finding things", () => {
  const find = (minutes: number, selection: Partial<InboxSelection>, limit?: number) =>
    inbox.readFound(environment(minutes), { list: everything, ...selection }, limit);

  it("returns flat matching things in list order (no groups) and enforces limit", async () => {
    const result = await run(() =>
      Effect.gen(function* () {
        const a = yield* insertTicket({ key: "a", title: "Login is flaky", updated: 10 });
        const b = yield* insertTicket({ key: "b", title: "Search is slow", updated: 20 });
        yield* insertTicket({ key: "c", title: "Login page", updated: 30 });
        yield* insertTicket({ key: "d", title: "Other 1", updated: 40 });
        yield* insertTicket({ key: "e", title: "Other 2", updated: 50 });
        yield* linkTickets(a, b);
        const selection = { text: "login" };
        return {
          found: yield* find(100, selection),
          first: yield* list(100, selection),
          three: yield* find(100, {}, 3),
          all: yield* find(100, {}),
        };
      }),
    );
    expect(refsOf(result.found)).toEqual(["c", "a"]);
    expect(refsOf(result.first)).toEqual(["c", "a", "b"]);
    expect(Object.keys(result.found).sort()).toEqual(["mode", "offerSets", "things"]);
    expect(Object.keys(result.found.offerSets)).toContain(result.found.things[0]!.offerSetId);
    expect(refsOf(result.three)).toEqual(["e", "d", "c"]);
    expect(refsOf(result.all)).toEqual(["e", "d", "c", "b", "a"]);
  });
});

/** Writes a link between two tickets that the plugin `acme` reports, through the account `ACCOUNT_A`. */
const linkTicketsBySource = (from: string, to: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO external_entity_relation_claims
        (from_ref, relation, to_ref, claim_type, connection_id, evidence_key, state, observed_at)
      VALUES (${from}, 'linked', ${to}, 'source', ${uuidFromString(ACCOUNT_A)}, '', 'current', ${at(1)})`;
  });

describe("the group of one thing", () => {
  const key = (ref: string) => ref.replace("acme:ticket:", "");
  const readGroup = (ref: string) =>
    Effect.flatMap(inbox.readInboxGroup(environment(100), ref), (found) =>
      found._tag === "Some" ? Effect.succeed(found.value) : Effect.die("not on the Inbox"),
    );

  it("returns label/members/firmest links (source over person), singleton groups, and None for off-Inbox or unknown refs", async () => {
    const result = await run(() =>
      Effect.gen(function* () {
        const a = yield* insertTicket({ key: "a", title: "Ticket a" });
        const b = yield* insertTicket({ key: "b" });
        const c = yield* insertTicket({ key: "c" });
        const lone = yield* insertTicket({ key: "lone", title: "Alone" });
        const outside = yield* insertTicket({ key: "outside", concerns: [] });
        yield* linkTickets(b, a);
        yield* linkTickets(c, b);
        yield* linkTicketsBySource(a, b);
        yield* linkTickets(c, outside);
        yield* linkTickets(lone, outside);
        return {
          group: yield* readGroup(c),
          singleton: yield* readGroup(lone),
          outside: yield* inbox.readInboxGroup(environment(100), outside),
          nobody: yield* inbox.readInboxGroup(environment(100), "acme:ticket:nobody"),
        };
      }),
    );

    expect(result.group.labelRef).toBe("acme:ticket:a");
    expect(result.group.label).toBe("Ticket a");
    expect(result.group.members.map((m) => key(m.ref))).toEqual(["a", "b", "c"]);
    expect(result.group.complete).toBe(true);
    expect(
      result.group.links.map((l) => [key(l.fromRef), key(l.toRef), l.claim.type, l.hasPersonClaim]),
    ).toEqual([
      ["c", "b", "person", true],
      ["a", "b", "source", true],
    ]);
    expect(result.group.links[1]).toMatchObject({
      claim: { type: "source", plugin: "acme" },
      hasPersonClaim: true,
    });
    expect(result.singleton).toMatchObject({
      labelRef: "acme:ticket:lone",
      label: "Alone",
      links: [],
      complete: true,
    });
    expect(result.singleton.members.map((m) => key(m.ref))).toEqual(["lone"]);
    expect([result.outside._tag, result.nobody._tag]).toEqual(["None", "None"]);
  });

  it("sends the same number of statements for a group of three as for a group of thirty", async () => {
    const countStatements = (size: number) =>
      run(() =>
        Effect.gen(function* () {
          const refs: Array<string> = [];
          for (let index = 0; index < size; index++) {
            refs.push(yield* insertTicket({ key: `t${String(index).padStart(2, "0")}` }));
          }
          for (let index = 0; index + 1 < size; index++) {
            yield* linkTickets(refs[index]!, refs[index + 1]!);
          }
          const statements: Array<string> = [];
          const record = Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile()[0]);
              return statement;
            }),
          );
          const group = yield* readGroup(refs[0]!).pipe(record);
          return { statements: statements.length, members: group.members.length };
        }),
      );
    const small = await countStatements(3);
    const large = await countStatements(30);
    expect([small.members, large.members]).toEqual([3, 30]);
    expect(large.statements).toBe(small.statements);
  });
});

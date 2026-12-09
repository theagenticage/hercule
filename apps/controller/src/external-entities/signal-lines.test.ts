/**
 * Tests how signals live inside their External Entity, through the External
 * Entities repository on a migrated database with an invented tracker plugin
 * (tickets are compact and fast, epics rich and slow, projects a place):
 *
 * - the join of a signal to its entity by exact ref, in every order it can
 *   happen, and what never joins
 * - Inbox membership, the counts and the arrival number a signal brings
 * - a dismissal that holds
 * - the sentence a card and its lines say
 * - what the detail selects when a thing has many signals
 * - what a signal keeps wanted and kept, and what `listWanted` adds for it
 *
 * Every body runs in one transaction on a fresh database. Each step passes its
 * own minute, so the time is exact.
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { MAX_ENTITY_SIGNALS, type Signal } from "@hercule/contract";
import { uuidFromString, uuidToString } from "../db";
import { inTransaction, TestDatabase } from "../db/testing";
import { signalRepository } from "../signals/repository";
import { inbox } from "./inbox.testing";
import { externalEntityRepository, type ObservedEntity } from "./repository";
import type { EntitySlots, FullEntityObservation } from "./slots";

type Repository = Effect.Success<typeof externalEntityRepository>;

const BASE = Date.parse("2026-03-01T00:00:00.000Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const at = (minutes: number): string => new Date(BASE + minutes * MINUTE).toISOString();

const PLUGIN = "acme-tracker";
const ACCOUNT_A = "0190c000-0000-7000-8000-0000000000a1";
const ACCOUNT_B = "0190c000-0000-7000-8000-0000000000a2";
const TICKET_KIND = "acme-tracker/ticket";
const EPIC_KIND = "acme-tracker/epic";
const PROJECT_KIND = "acme-tracker/project";
const TICKET_PREFIX = "acme-tracker:ticket:";
const ticketRef = (name: string) => `${TICKET_PREFIX}${name}`;
const epicRef = (name: string) => `acme-tracker:epic:${name}`;
const PROJECT = "acme-tracker:project:harbour";

const MENTIONED_TEMPLATES = {
  mentioned: { say: "{person} mentioned you", tone: "attention" },
  "needs-nobody": { say: "Waiting on review", tone: "plain" },
} as const;

const TICKET_SLOTS: EntitySlots = {
  noun: "Ticket",
  card: "compact",
  pace: "fast",
  patience: 24,
  identifier: "T",
  facts: [],
  reasonTemplates: MENTIONED_TEMPLATES,
};
const EPIC_SLOTS: EntitySlots = {
  noun: "Epic",
  card: "rich",
  pace: "slow",
  patience: 336,
  identifier: "E",
  facts: [],
};
const PROJECT_SLOTS: EntitySlots = { noun: "Project", pace: "context", caption: "Tracker project" };

const baseObservation = {
  url: "https://tracker.example/x",
  lifecycle: "open",
  fields: {},
  concerns: [],
  sourceUpdatedAt: at(1),
} as const;

/** Builds a ticket nobody has a concern for, unless `concerns` says so. */
const ticket = (
  name: string,
  options: Partial<FullEntityObservation> & { readonly slots?: EntitySlots } = {},
): ObservedEntity => {
  const { slots, ...rest } = options;
  return {
    kind: TICKET_KIND,
    slots: slots ?? TICKET_SLOTS,
    observation: {
      ...baseObservation,
      kind: "ticket",
      ref: ticketRef(name),
      title: `Ticket ${name}`,
      ...rest,
    },
    fieldRows: [],
  };
};

const epic = (name: string): ObservedEntity => ({
  kind: EPIC_KIND,
  slots: EPIC_SLOTS,
  observation: { ...baseObservation, kind: "epic", ref: epicRef(name), title: `Epic ${name}` },
  fieldRows: [],
});

const project: ObservedEntity = {
  kind: PROJECT_KIND,
  slots: PROJECT_SLOTS,
  observation: {
    kind: "project",
    ref: PROJECT,
    title: "Harbour",
    fields: {},
    concerns: [],
    sourceUpdatedAt: at(1),
  },
  fieldRows: [],
};

const environment = (minutes: number) => ({
  now: at(minutes),
  activePluginIds: [PLUGIN],
  askingKinds: [],
});

let signalCounter = 0;
const signalId = () => `0199e0e7-0005-7000-8000-${String(++signalCounter).padStart(12, "0")}`;

interface SignalOptions {
  readonly kind?: string;
  readonly title?: string;
  readonly asker?: string;
  readonly connectionId?: string;
  readonly createdAt?: string;
  readonly resolved?: boolean;
}

/** Writes a signal raised from an event on the thread `threadRef`, and returns its id. */
const raiseSignal = (threadRef: string, options: SignalOptions = {}) =>
  Effect.gen(function* () {
    const signals = yield* signalRepository;
    const id = signalId();
    const signal: Signal = {
      id,
      kind: options.kind ?? "acme-tracker/mentioned",
      origin: {
        type: "event",
        eventId: 1,
        connectionId: options.connectionId ?? ACCOUNT_A,
        threadRef,
      },
      title: options.title ?? "Marta mentioned you",
      ...(options.asker === undefined ? {} : { asker: options.asker }),
      priority: "normal",
      blocks: [],
      actions: [],
      match: {},
      status: options.resolved === true ? "resolved" : "open",
      ...(options.resolved === true
        ? {
            resolution: {
              kind: "decided" as const,
              actionId: "done",
              outcome: "Marked done",
              actor: "user" as const,
              origin: "web",
              at: at(2),
            },
          }
        : {}),
      createdAt: options.createdAt ?? at(2),
    };
    yield* signals.insert(signal, []);
    return id;
  });

/** Runs `body` on a fresh migrated database with two Connections of the plugin, in one transaction. */
const run = <A>(
  body: (context: {
    readonly repository: Repository;
    readonly sql: SqlClient.SqlClient;
    readonly reconcile: (
      connectionId: string,
      observed: ReadonlyArray<ObservedEntity>,
      minutes: number,
    ) => Effect.Effect<unknown, unknown>;
    readonly refresh: (
      connectionId: string,
      observed: ReadonlyArray<ObservedEntity>,
      minutes: number,
    ) => Effect.Effect<unknown, unknown>;
  }) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO plugins (id, enabled, config, created_at, updated_at)
        VALUES (${PLUGIN}, 1, '{}', ${at(0)}, ${at(0)})`;
      for (const [id, name] of [
        [ACCOUNT_A, "a"],
        [ACCOUNT_B, "b"],
      ] as const) {
        yield* sql`INSERT INTO connections (id, plugin_id, type, label, display_name, account_id,
            status, labels, config, created_at, updated_at)
          VALUES (${uuidFromString(id)}, ${PLUGIN}, ${`${PLUGIN}/account`}, ${name}, ${name},
            ${name}, 'connected', '[]', '{}', ${at(0)}, ${at(0)})`;
      }
      const repository = yield* externalEntityRepository;
      return yield* body({
        repository,
        sql,
        reconcile: (connectionId, observed, minutes) =>
          repository.reconcile({
            connectionId,
            kind: TICKET_KIND,
            complete: false,
            observed,
            actor: `plugin:${PLUGIN}`,
            environment: environment(minutes),
          }),
        refresh: (connectionId, observed, minutes) =>
          repository.refresh({ connectionId, observed, environment: environment(minutes) }),
      });
    }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
  );

/** The signal kinds the tests raise: the mention and the unlisted kind ask, the assignment does not. */
const ASKING_KINDS = ["acme-tracker/mentioned", "acme-tracker/unlisted"];

const inboxEnvironment = (minutes: number) => ({
  ...environment(minutes),
  signalKinds: [
    { kind: "acme-tracker/mentioned", noun: "mention", asks: true },
    { kind: "acme-tracker/unlisted", noun: "unlisted thing", asks: true },
    { kind: "acme-tracker/assigned", noun: "assignment", asks: false },
  ],
  savedQueries: [],
  askingKinds: ASKING_KINDS,
});

const readInbox = (minutes: number) =>
  inbox.readFirstPage(inboxEnvironment(minutes), { list: { savedQuery: "everything" } });

const readSidebarCounts = (minutes: number) => inbox.countInbox(inboxEnvironment(minutes));

const readCounts = (minutes: number) =>
  inbox.readInboxOutline(inboxEnvironment(minutes), { pins: [], browseFolded: [] });

const cardRefs = (inbox: { readonly things: ReadonlyArray<{ readonly ref: string }> }) =>
  inbox.things.map((card) => card.ref);

const readDetail = (
  repository: Repository,
  sql: SqlClient.SqlClient,
  ref: string,
  minutes: number,
) =>
  Effect.gen(function* () {
    const rows = yield* sql<{ readonly id: Uint8Array }>`
      SELECT id FROM external_entities WHERE ref = ${ref}`;
    const found = yield* repository.readEntity(uuidToString(rows[0]!.id), {
      ...environment(minutes),
      activeKinds: new Set([TICKET_KIND, EPIC_KIND]),
    });
    if (found._tag === "None") throw new Error(`no detail for ${ref}`);
    return found.value;
  });

describe("the join of a signal to its entity", () => {
  interface JoinCase {
    readonly name: string;
    /** Arranges the rows and returns the refs on the Inbox at minute 10, and each one's live signal count. */
    readonly arrange: (
      context: Parameters<Parameters<typeof run>[0]>[0],
    ) => Effect.Effect<ReadonlyArray<readonly [string, number]>, unknown, SqlClient.SqlClient>;
    readonly expected: ReadonlyArray<readonly [string, number]>;
  }

  const summarize = () =>
    Effect.map(readInbox(10), (inbox) =>
      inbox.things.map((card): readonly [string, number] => [card.ref, card.askCount]),
    );

  const cases: ReadonlyArray<JoinCase> = [
    {
      name: "a signal before its entity stays alone, then attaches when the entity appears",
      arrange: ({ refresh }) =>
        Effect.gen(function* () {
          yield* raiseSignal(ticketRef("early"));
          expect(cardRefs(yield* readInbox(5))).toEqual([]);
          yield* refresh(ACCOUNT_A, [ticket("early")], 6);
          return yield* summarize();
        }),
      expected: [[ticketRef("early"), 1]],
    },
    {
      name: "an entity before its signal gets the signal on its card",
      arrange: ({ reconcile }) =>
        Effect.gen(function* () {
          yield* reconcile(ACCOUNT_A, [ticket("late", { concerns: ["assigned"] })], 1);
          yield* raiseSignal(ticketRef("late"));
          yield* raiseSignal(ticketRef("late"), { createdAt: at(3) });
          return yield* summarize();
        }),
      expected: [[ticketRef("late"), 2]],
    },
    {
      name: "a core signal raised from an event joins like any other, and asks nothing",
      arrange: ({ refresh }) =>
        Effect.gen(function* () {
          yield* refresh(ACCOUNT_A, [ticket("core")], 1);
          yield* raiseSignal(ticketRef("core"), { kind: "fyi", title: "Heads up" });
          return yield* summarize();
        }),
      expected: [[ticketRef("core"), 0]],
    },
    {
      name: "a thread on a place stays alone before and after its record exists",
      arrange: ({ repository, reconcile }) =>
        Effect.gen(function* () {
          yield* raiseSignal(PROJECT);
          const before = yield* summarize();
          yield* reconcile(ACCOUNT_A, [project], 2);
          const after = yield* summarize();
          const entities = yield* repository.readSignalEntities([PROJECT]);
          expect([before, after, entities.size]).toEqual([[], [], 0]);
          return after;
        }),
      expected: [],
    },
    {
      name: "a ticket and an epic of the same name are different things",
      arrange: ({ refresh }) =>
        Effect.gen(function* () {
          yield* refresh(ACCOUNT_A, [ticket("7")], 1);
          yield* refresh(ACCOUNT_A, [epic("7")], 1);
          yield* raiseSignal(ticketRef("7"));
          return yield* summarize();
        }),
      expected: [[ticketRef("7"), 1]],
    },
    {
      name: "a resolved signal holds nothing",
      arrange: ({ refresh }) =>
        Effect.gen(function* () {
          yield* refresh(ACCOUNT_A, [ticket("done")], 1);
          yield* raiseSignal(ticketRef("done"), { resolved: true });
          return yield* summarize();
        }),
      expected: [],
    },
    {
      name: "an API signal has no thread and joins nothing",
      arrange: ({ refresh, sql }) =>
        Effect.gen(function* () {
          yield* refresh(ACCOUNT_A, [ticket("api")], 1);
          const id = yield* raiseSignal(ticketRef("api"));
          // An API signal stores a null thread ref.
          yield* sql`UPDATE signals SET thread_ref = NULL WHERE id = ${uuidFromString(id)}`;
          return yield* summarize();
        }),
      expected: [],
    },
  ];

  it("joins open work-kind signals to their entities, keeps entities while open, and reads only full work records for Intake", async () => {
    for (const joinCase of cases) {
      const found = await run((context) => joinCase.arrange(context));
      expect(found, joinCase.name).toEqual(joinCase.expected);
    }

    const pruneSteps = await run(({ repository, refresh, sql }) =>
      Effect.gen(function* () {
        yield* refresh(ACCOUNT_A, [ticket("old")], 1);
        const id = yield* raiseSignal(ticketRef("old"));
        const withSignal = yield* repository.pruneEntities(new Date(BASE + 60 * DAY).toISOString());
        yield* sql`UPDATE signals SET status = 'resolved',
          resolution = '{"kind":"decided","outcome":"x","actor":"user","origin":"web","at":"2026-03-02T00:00:00.000Z"}'
          WHERE id = ${uuidFromString(id)}`;
        const withoutSignal = yield* repository.pruneEntities(
          new Date(BASE + 60 * DAY).toISOString(),
        );
        return { withSignal, withoutSignal };
      }),
    );
    expect(pruneSteps.withSignal.entities).toBe(0);
    expect(pruneSteps.withoutSignal.entities).toBe(1);

    const intakeRecords = await run(({ repository, refresh, reconcile }) =>
      Effect.gen(function* () {
        yield* refresh(ACCOUNT_A, [ticket("a")], 1);
        yield* reconcile(ACCOUNT_A, [project], 1);
        yield* refresh(
          ACCOUNT_A,
          [
            {
              kind: TICKET_KIND,
              slots: { noun: "Ticket", pace: "context" },
              observation: { kind: "ticket", ref: ticketRef("partial"), title: "P", partial: true },
            },
          ],
          1,
        );
        return yield* repository.readSignalEntities([
          ticketRef("a"),
          PROJECT,
          ticketRef("partial"),
          ticketRef("unknown"),
        ]);
      }),
    );
    expect([...intakeRecords.keys()]).toEqual([ticketRef("a")]);
    expect(intakeRecords.get(ticketRef("a"))).toMatchObject({
      kind: TICKET_KIND,
      identifier: "T",
      title: "Ticket a",
    });
  });
});

describe("Inbox membership and arrivals", () => {
  it("tracks signal-driven membership, arrivals across concern/signal/dismiss transitions, distinct openKinds cap, and latest ask tie-break", async () => {
    const membership = await run(({ refresh, sql }) =>
      Effect.gen(function* () {
        yield* refresh(ACCOUNT_A, [ticket("quiet")], 1);
        const before = yield* readInbox(3);
        const id = yield* raiseSignal(ticketRef("quiet"));
        const during = yield* readInbox(3);
        const counts = yield* readCounts(3);
        yield* sql`UPDATE signals SET status = 'resolved',
          resolution = '{"kind":"decided","outcome":"x","actor":"user","origin":"web","at":"2026-03-01T00:04:00.000Z"}'
          WHERE id = ${uuidFromString(id)}`;
        const after = yield* readInbox(5);
        return { before, during, counts, after };
      }),
    );
    expect(cardRefs(membership.before)).toEqual([]);
    expect(cardRefs(membership.during)).toEqual([ticketRef("quiet")]);
    expect(membership.during.total).toBe(1);
    expect(membership.counts.savedQueries.find((q) => q.id === "everything")!.count).toBe(1);
    expect(membership.counts.savedQueries.find((q) => q.id === "waits")!.count).toBe(1);
    expect(cardRefs(membership.after)).toEqual([]);

    const arrivals = await run(({ repository, refresh, reconcile }) =>
      Effect.gen(function* () {
        yield* raiseSignal(ticketRef("new"));
        yield* refresh(ACCOUNT_A, [ticket("new")], 3);
        const created = (yield* readSidebarCounts(3)).newestArrival;

        yield* refresh(ACCOUNT_A, [ticket("known")], 4);
        yield* repository.recordArrivalAfter(
          ticketRef("known"),
          at(5),
          ASKING_KINDS,
          raiseSignal(ticketRef("known")),
        );
        const raised = (yield* readSidebarCounts(5)).newestArrival;

        yield* repository.recordArrivalAfter(
          ticketRef("known"),
          at(6),
          ASKING_KINDS,
          raiseSignal(ticketRef("known"), { connectionId: ACCOUNT_B }),
        );
        const afterSecond = (yield* readSidebarCounts(6)).newestArrival;

        yield* reconcile(ACCOUNT_A, [ticket("known", { concerns: ["assigned"] })], 6);
        const afterConcernOnKnown = (yield* readSidebarCounts(6)).newestArrival;

        yield* reconcile(ACCOUNT_A, [ticket("mine", { concerns: ["assigned"] })], 7);
        const mineArrival = (yield* readSidebarCounts(7)).newestArrival;
        yield* repository.recordArrivalAfter(
          ticketRef("mine"),
          at(8),
          ASKING_KINDS,
          raiseSignal(ticketRef("mine")),
        );
        const afterMine = (yield* readSidebarCounts(8)).newestArrival;

        yield* repository.recordArrivalAfter(ticketRef("nobody"), at(9), ASKING_KINDS, Effect.void);
        return { created, raised, afterSecond, afterConcernOnKnown, mineArrival, afterMine };
      }),
    );
    expect(arrivals.created).toBe(1);
    expect(arrivals.raised).toBe(2);
    expect(arrivals.afterSecond).toBe(2);
    expect(arrivals.afterConcernOnKnown).toBe(2);
    expect(arrivals.mineArrival).toBe(2);
    expect(arrivals.afterMine).toBeGreaterThan(arrivals.mineArrival);

    const dismissed = await run(({ repository, refresh, sql }) =>
      Effect.gen(function* () {
        yield* refresh(ACCOUNT_A, [ticket("hidden")], 1);
        const rows = yield* sql<{ readonly id: Uint8Array }>`
          SELECT id FROM external_entities WHERE ref = ${ticketRef("hidden")}`;
        yield* repository.dismiss([uuidToString(rows[0]!.id)], "user", at(2));
        yield* repository.recordArrivalAfter(
          ticketRef("hidden"),
          at(3),
          ASKING_KINDS,
          raiseSignal(ticketRef("hidden"), { kind: "acme-tracker/assigned", createdAt: at(3) }),
        );
        const quiet = yield* readInbox(4);
        const quietArrival = (yield* readSidebarCounts(4)).newestArrival;
        const open = yield* sql<{ readonly n: number }>`
          SELECT count(*) AS n FROM signals WHERE status = 'open'`;
        const suggestions = yield* repository.listSuggestions({
          contextRef: undefined,
          limit: 10,
          now: at(4),
          askingKinds: ASKING_KINDS,
        });
        yield* repository.recordArrivalAfter(
          ticketRef("hidden"),
          at(5),
          ASKING_KINDS,
          raiseSignal(ticketRef("hidden"), { createdAt: at(5) }),
        );
        const back = yield* readInbox(6);
        const backArrival = (yield* readSidebarCounts(6)).newestArrival;
        return { quiet, quietArrival, open: open[0]!.n, suggestions, back, backArrival };
      }),
    );
    expect(cardRefs(dismissed.quiet)).toEqual([]);
    expect(dismissed.quietArrival).toBe(0);
    expect(dismissed.open).toBe(1);
    expect(dismissed.suggestions).toEqual([]);
    expect(cardRefs(dismissed.back)).toEqual([ticketRef("hidden")]);
    expect(dismissed.back.things[0]!.dismissedAt).toBe(at(2));
    expect(dismissed.backArrival).toBeGreaterThan(0);

    const kindsAndOrder = await run(({ refresh, reconcile }) =>
      Effect.gen(function* () {
        yield* refresh(ACCOUNT_A, [ticket("two"), ticket("many"), ticket("order")], 1);
        yield* reconcile(ACCOUNT_A, [ticket("three", { concerns: ["assigned"] })], 1);
        yield* raiseSignal(ticketRef("two"), { kind: "acme-tracker/mentioned" });
        yield* raiseSignal(ticketRef("two"), { kind: "acme-tracker/mentioned", createdAt: at(3) });
        yield* raiseSignal(ticketRef("two"), { kind: "acme-tracker/assigned" });
        yield* raiseSignal(ticketRef("two"), { kind: "acme-tracker/closed", resolved: true });
        for (let index = MAX_ENTITY_SIGNALS + 5; index > 0; index--) {
          yield* raiseSignal(ticketRef("many"), {
            kind: `acme-tracker/kind-${String(index).padStart(3, "0")}`,
          });
        }
        yield* raiseSignal(ticketRef("order"), { createdAt: at(5), title: "Older id, same time" });
        const newer = yield* raiseSignal(ticketRef("order"), {
          createdAt: at(5),
          title: "Newer id, same time",
        });
        yield* raiseSignal(ticketRef("order"), { createdAt: at(4), title: "Earlier" });
        return { inbox: yield* readInbox(6), newer };
      }),
    );
    const cardOf = (name: string) =>
      kindsAndOrder.inbox.things.find((card) => card.ref === ticketRef(name))!;
    expect(cardOf("two").openKinds).toEqual(["acme-tracker/assigned", "acme-tracker/mentioned"]);
    expect(cardOf("three").openKinds).toEqual([]);
    expect(cardOf("many").openKinds).toHaveLength(MAX_ENTITY_SIGNALS);
    expect(cardOf("many").openKinds[0]).toBe("acme-tracker/kind-001");
    expect(cardOf("many").openKinds.at(-1)).toBe(
      `acme-tracker/kind-0${String(MAX_ENTITY_SIGNALS)}`,
    );
    expect(cardOf("order").asks[0]?.id).toBe(kindsAndOrder.newer);
  });

  it("sends the same number of statements for 3 cards with signals as for 40", async () => {
    const countStatements = (cards: number) =>
      run(({ refresh }) =>
        Effect.gen(function* () {
          for (let index = 0; index < cards; index++) {
            yield* refresh(ACCOUNT_A, [ticket(`c${index}`)], 1);
            yield* raiseSignal(ticketRef(`c${index}`));
            yield* raiseSignal(ticketRef(`c${index}`));
          }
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
    const small = await countStatements(3);
    const large = await countStatements(40);
    expect(large.inbox.things.every((card) => card.askCount === 2)).toBe(true);
    expect(large.statements).toHaveLength(small.statements.length);
  });
});

describe("how the signal reads use the database", () => {
  it("reads signals through an index for the Inbox, the detail, its counts and an arrival, never scanning the table", async () => {
    const plans = await run(({ repository, refresh, sql }) =>
      Effect.gen(function* () {
        yield* refresh(ACCOUNT_A, [ticket("indexed")], 1);
        yield* raiseSignal(ticketRef("indexed"));
        yield* raiseSignal(ticketRef("indexed"), { resolved: true });
        const captured: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* Effect.all([
          readInbox(3),
          readCounts(3),
          readDetail(repository, sql, ticketRef("indexed"), 3),
          repository.recordArrivalAfter(ticketRef("indexed"), at(3), ASKING_KINDS, Effect.void),
        ]).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              const [text, params] = statement.compile();
              if (/FROM signals s/.test(text)) captured.push([text, params]);
              return statement;
            }),
          ),
        );
        const plans: Array<string> = [];
        for (const [text, params] of captured) {
          const rows = yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${text}`,
            params,
          );
          plans.push(rows.map((row) => row.detail).join("\n"));
        }
        return plans;
      }),
    );
    // The detail seeks by thread ref. The Inbox membership (read by the page, the counts and the
    // arrival) reads each open signal once through the index of open signals.
    expect(plans.length).toBeGreaterThanOrEqual(3);
    for (const plan of plans) {
      expect(plan).toMatch(/(SEARCH|SCAN) s USING (COVERING )?INDEX signals_(thread_ref|open)/);
      expect(plan).not.toMatch(/SCAN s(\n|$)/);
    }
  });
});

describe("the sentence of an ask and the lines of a detail", () => {
  const sentences = (repository: Repository, sql: SqlClient.SqlClient, ref: string) =>
    Effect.gen(function* () {
      const inbox = yield* readInbox(10);
      const detail = yield* readDetail(repository, sql, ref, 10);
      const thing = inbox.things.find((candidate) => candidate.ref === ref)!;
      return {
        asks: thing.asks.map((ask) => ask.say),
        lines: detail.signals.map((line) => line.say),
      };
    });

  it("formats kind words with asker, falls back to title on missing words/person/core kind, and truncates long titles", async () => {
    const found = await run(({ repository, refresh, sql }) =>
      Effect.gen(function* () {
        yield* refresh(ACCOUNT_A, [ticket("words"), ticket("fallback"), ticket("long")], 1);
        yield* raiseSignal(ticketRef("words"), { asker: "Marta", createdAt: at(2) });
        yield* raiseSignal(ticketRef("fallback"), { createdAt: at(2), title: "No person" });
        yield* raiseSignal(ticketRef("fallback"), {
          createdAt: at(3),
          kind: "acme-tracker/unlisted",
          title: "No words",
          asker: "Marta",
        });
        yield* raiseSignal(ticketRef("fallback"), {
          createdAt: at(4),
          kind: "fyi",
          title: "A core note",
        });
        yield* raiseSignal(ticketRef("long"), {
          kind: "acme-tracker/unlisted",
          title: `${"word ".repeat(100)}end`,
        });
        return {
          words: yield* sentences(repository, sql, ticketRef("words")),
          fallback: yield* sentences(repository, sql, ticketRef("fallback")),
          long: yield* sentences(repository, sql, ticketRef("long")),
        };
      }),
    );
    const expected = { say: "Marta mentioned you", tone: "attention" };
    expect(found.words.asks).toEqual([expected]);
    expect(found.words.lines).toEqual([expected]);
    expect(found.fallback.lines).toEqual([
      { say: "No person", tone: "plain" },
      { say: "No words", tone: "plain" },
      { say: "A core note", tone: "plain" },
    ]);
    expect(found.fallback.asks).toEqual([
      { say: "No words", tone: "plain" },
      { say: "No person", tone: "plain" },
    ]);
    expect(found.long.asks[0]!.say.length).toBeLessThanOrEqual(200);
    expect(found.long.asks[0]!.say.endsWith("word…")).toBe(true);
  });
});

describe("what the detail selects", () => {
  const raiseMany = (ref: string, count: number, options: (index: number) => SignalOptions) =>
    Effect.forEach(
      Array.from({ length: count }, (_, index) => index),
      (index) => raiseSignal(ref, options(index)),
    );

  it("caps at newest 50 signals (open before resolved, oldest first) and returns empty counts when none", async () => {
    const result = await run(({ repository, refresh, sql }) =>
      Effect.gen(function* () {
        yield* refresh(
          ACCOUNT_A,
          [ticket("busy"), ticket("mixed"), ticket("empty", { concerns: ["assigned"] })],
          1,
        );
        yield* raiseMany(ticketRef("busy"), 60, (index) => ({
          createdAt: at(10 + index),
          connectionId: index % 2 === 0 ? ACCOUNT_A : ACCOUNT_B,
          title: `Signal ${index}`,
        }));
        yield* raiseMany(ticketRef("mixed"), 60, (index) => ({
          createdAt: at(10 + index),
          resolved: true,
          title: `Resolved ${index}`,
        }));
        yield* raiseMany(ticketRef("mixed"), 3, (index) => ({
          createdAt: at(20 + index * 10),
          title: `Open ${index}`,
        }));
        return {
          busy: yield* readDetail(repository, sql, ticketRef("busy"), 100),
          mixed: yield* readDetail(repository, sql, ticketRef("mixed"), 100),
          empty: yield* readDetail(repository, sql, ticketRef("empty"), 100),
        };
      }),
    );

    expect(result.busy.signals).toHaveLength(50);
    expect(result.busy.openCount).toBe(60);
    expect(result.busy.signalCount).toBe(60);
    expect(result.busy.signals[0]!.title).toBe("Signal 10");
    expect(result.busy.signals[49]!.title).toBe("Signal 59");

    expect(result.mixed.signals).toHaveLength(50);
    expect(result.mixed.openCount).toBe(3);
    expect(result.mixed.signalCount).toBe(63);
    const titles = result.mixed.signals.map((line) => line.title);
    expect(titles.filter((t) => t.startsWith("Open"))).toEqual(["Open 0", "Open 1", "Open 2"]);
    expect(titles.filter((t) => t.startsWith("Resolved"))).toHaveLength(47);
    expect(titles).toContain("Resolved 59");
    expect(titles).not.toContain("Resolved 12");
    const times = result.mixed.signals.map((line) => line.createdAt);
    expect(times).toEqual([...times].sort());
    expect(result.mixed.signals.find((line) => line.title === "Resolved 59")).toMatchObject({
      status: "resolved",
      outcome: "Marked done",
    });
    expect(result.empty).toMatchObject({ signals: [], openCount: 0, signalCount: 0 });
  });
});

describe("what a signal keeps wanted", () => {
  const wanted = (
    repository: Repository,
    connectionId: string,
    minutes: number,
    prefix: string,
    includesSignalRefs: boolean,
  ) =>
    repository.listWanted({
      connectionId,
      refPrefix: prefix,
      includesSignalRefs,
      limit: 50,
      now: at(minutes),
    });

  it("lists open work-kind signal refs per Connection with backoff, protects observations from prune, refreshes without concerns, and wants ancestors", async () => {
    const basic = await run(({ repository, sql }) =>
      Effect.gen(function* () {
        yield* raiseSignal(ticketRef("mention"));
        yield* raiseSignal(ticketRef("second"));
        yield* raiseSignal(ticketRef("resolved"), { resolved: true });
        yield* raiseSignal(ticketRef("theirs"), { connectionId: ACCOUNT_B });
        yield* raiseSignal(epicRef("elsewhere"));
        yield* raiseSignal(PROJECT);
        const a = yield* wanted(repository, ACCOUNT_A, 5, TICKET_PREFIX, true);
        const b = yield* wanted(repository, ACCOUNT_B, 5, TICKET_PREFIX, true);
        const withoutSignals = yield* wanted(repository, ACCOUNT_A, 5, TICKET_PREFIX, false);
        const place = yield* wanted(repository, ACCOUNT_A, 5, "acme-tracker:project:", false);

        yield* repository.reportMissing({
          connectionId: ACCOUNT_A,
          ref: ticketRef("mention"),
          reason: "inaccessible",
          environment: environment(5),
        });
        const backingOff = yield* wanted(repository, ACCOUNT_A, 6, TICKET_PREFIX, true);
        const later = yield* wanted(repository, ACCOUNT_A, 8, TICKET_PREFIX, true);
        const pruned = yield* repository.pruneEntities(new Date(BASE + 60 * DAY).toISOString());
        const attempts = yield* sql<{ readonly attempt_count: number }>`
          SELECT attempt_count FROM external_entity_observations WHERE ref = ${ticketRef("mention")}`;
        return {
          a,
          b,
          withoutSignals,
          place,
          backingOff,
          later,
          pruned,
          attempts: attempts.map((r) => r.attempt_count),
        };
      }),
    );
    expect(basic.a).toEqual([ticketRef("mention"), ticketRef("second")]);
    expect(basic.b).toEqual([ticketRef("theirs")]);
    expect(basic.withoutSignals).toEqual([]);
    expect(basic.place).toEqual([]);
    expect(basic.backingOff).toEqual([ticketRef("second")]);
    expect(basic.later).toEqual([ticketRef("mention"), ticketRef("second")]);
    expect(basic.pruned.observations).toBe(0);
    expect(basic.attempts).toEqual([1]);

    const refreshAndAncestors = await run(({ repository, reconcile, refresh, sql }) =>
      Effect.gen(function* () {
        yield* reconcile(
          ACCOUNT_B,
          [
            ticket("shared", {
              concerns: ["assigned"],
              relations: { complete: true, partOf: [PROJECT], linked: [] },
            }),
          ],
          1,
        );
        yield* raiseSignal(ticketRef("shared"), { connectionId: ACCOUNT_A });
        yield* refresh(ACCOUNT_A, [ticket("shared")], 3);
        const concerns = yield* sql<{ readonly concerns: string }>`
          SELECT concerns FROM external_entity_observations
          WHERE ref = ${ticketRef("shared")} ORDER BY concerns`;

        const ancestorWanted = yield* wanted(
          repository,
          ACCOUNT_A,
          5,
          "acme-tracker:project:",
          false,
        );

        const mention = yield* raiseSignal(ticketRef("mention"));
        yield* refresh(ACCOUNT_A, [ticket("mention")], 4);
        const withSignal = cardRefs(yield* readInbox(5));
        yield* sql`UPDATE signals SET status = 'resolved',
          resolution = '{"kind":"decided","outcome":"x","actor":"user","origin":"web","at":"2026-03-01T00:06:00.000Z"}'
          WHERE id = ${uuidFromString(mention)}`;
        const withoutSignal = cardRefs(yield* readInbox(7));
        return {
          concerns: concerns.map((r) => r.concerns),
          ancestorWanted,
          withSignal,
          withoutSignal,
        };
      }),
    );
    expect(refreshAndAncestors.concerns).toEqual(['["assigned"]', "[]"]);
    expect(refreshAndAncestors.ancestorWanted).toEqual([PROJECT]);
    expect([...refreshAndAncestors.withSignal].sort()).toEqual([
      ticketRef("mention"),
      ticketRef("shared"),
    ]);
    expect(refreshAndAncestors.withoutSignal).toEqual([ticketRef("shared")]);
  });
});

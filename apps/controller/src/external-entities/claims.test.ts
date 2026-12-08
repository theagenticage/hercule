/**
 * Tests the claims module against a migrated database, with an invented
 * graph: a purchase order delivered in two rounds, both rounds under one site.
 *
 * - writing source claims: repeats, complete and partial reads, two reporters
 * - loops: one reporter and two reporters
 * - the walk up: each ancestor once, the edges, the limits, the statement count
 * - the walk down and the detail read
 * - the query plans of the walks
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import { MAX_CONTEXT_DEPTH, MAX_GRAPH_EDGES } from "@hercule/contract";
import { uuidFromString } from "../db";
import { inTransaction, TestDatabase } from "../db/testing";
import { claimRepository, type ObservedClaims } from "./claims";

const AT = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";

const ORDER = "acme-erp:purchase-order:PO-1";
const ROUND_ONE = "acme-erp:delivery-round:R1";
const ROUND_TWO = "acme-erp:delivery-round:R2";
const SITE = "acme-erp:site:north";

/** More links than any test here writes, so a read is never cut. */
const NO_CUT = 100;

const ERP_ACCOUNT = "0190c000-0000-7000-8000-0000000000c1";
const OTHER_ERP_ACCOUNT = "0190c000-0000-7000-8000-0000000000c2";

/** Runs `body` on a fresh migrated database with two Connections of one plugin. */
const run = <A>(
  body: (
    claims: Effect.Success<typeof claimRepository>,
    sql: SqlClient.SqlClient,
  ) => Effect.Effect<A, unknown, SqlClient.SqlClient>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO plugins (id, enabled, config, created_at, updated_at)
        VALUES ('acme-erp', 1, '{}', ${AT}, ${AT})`;
      for (const [id, account] of [
        [ERP_ACCOUNT, "a-1"],
        [OTHER_ERP_ACCOUNT, "a-2"],
      ] as const) {
        yield* sql`INSERT INTO connections (id, plugin_id, type, label, display_name, account_id,
            status, labels, config, created_at, updated_at)
          VALUES (${uuidFromString(id)}, 'acme-erp', 'acme-erp/erp', ${account}, ${account},
            ${account}, 'connected', '[]', '{}', ${AT}, ${AT})`;
      }
      const claims = yield* claimRepository;
      return yield* body(claims, sql);
    }).pipe(inTransaction, Effect.provide(TestDatabase), Effect.orDie),
  );

type Claims = Effect.Success<typeof claimRepository>;

/** Applies a batch of observations that report parents and peers only. */
const applyBatch = (
  claims: Claims,
  connectionId: string,
  entries: ReadonlyArray<
    Pick<ObservedClaims, "fromRef" | "relations" | "observedRevision" | "inBaseline">
  >,
  now: string,
) =>
  claims.applyObservedClaims({
    connectionId,
    entries: entries.map((entry) => ({ ...entry, texts: undefined, recognized: undefined })),
    now,
  });

/** Reports `partOf` and `linked` from `fromRef` as a complete (default) or partial read. */
const report = (
  claims: Claims,
  connectionId: string,
  fromRef: string,
  partOf: ReadonlyArray<string>,
  options: {
    complete?: boolean;
    linked?: ReadonlyArray<string>;
    inBaseline?: boolean;
    now?: string;
  } = {},
) =>
  Effect.map(
    applyBatch(
      claims,
      connectionId,
      [
        {
          fromRef,
          relations: { complete: options.complete ?? true, partOf, linked: options.linked ?? [] },
          observedRevision: undefined,
          inBaseline: options.inBaseline ?? false,
        },
      ],
      options.now ?? AT,
    ),
    (changes) => ({
      // The ref's own claims changed: it is among the changed refs.
      changed: changes.changedRefs.includes(fromRef),
      conflicts: changes.conflicts,
    }),
  );

/** Reads the stored claims from `fromRef`, the way a test can see what was kept. */
const readStored = (sql: SqlClient.SqlClient, fromRef: string) =>
  sql<{
    readonly id: number;
    readonly to_ref: string;
    readonly state: string;
    readonly observed_at: string;
    readonly claim_type: string;
  }>`SELECT id, to_ref, state, observed_at, claim_type FROM external_entity_relation_claims
    WHERE from_ref = ${fromRef} ORDER BY to_ref, id`;

describe("writing source claims", () => {
  it("deduplicates repeats/partial reads, scopes replacement per Connection, reports refsBelowBefore, and skips baseline pairs", async () => {
    const dedup = await run((claims, sql) =>
      Effect.gen(function* () {
        const first = yield* report(claims, ERP_ACCOUNT, ORDER, [ROUND_ONE, ROUND_TWO]);
        const before = yield* readStored(sql, ORDER);
        const second = yield* report(claims, ERP_ACCOUNT, ORDER, [ROUND_ONE, ROUND_TWO], {
          now: LATER,
        });
        const third = yield* report(claims, ERP_ACCOUNT, ORDER, [ROUND_ONE], {
          complete: false,
          now: LATER,
        });
        const partialEmpty = yield* report(claims, ERP_ACCOUNT, ORDER, [], { complete: false });
        yield* applyBatch(
          claims,
          ERP_ACCOUNT,
          [
            {
              fromRef: ORDER,
              relations: { complete: false, partOf: [], linked: [] },
              observedRevision: "7",
              inBaseline: false,
            },
          ],
          LATER,
        );
        return { first, second, third, partialEmpty, before, after: yield* readStored(sql, ORDER) };
      }),
    );
    expect(dedup.first.changed).toBe(true);
    expect(dedup.second.changed).toBe(false);
    expect(dedup.third.changed).toBe(false);
    expect(dedup.partialEmpty.changed).toBe(false);
    expect(dedup.after).toEqual(dedup.before);
    expect(dedup.after.map((c) => [c.to_ref, c.observed_at])).toEqual([
      [ROUND_ONE, AT],
      [ROUND_TWO, AT],
    ]);

    const scoped = await run((claims, sql) =>
      Effect.gen(function* () {
        yield* report(claims, ERP_ACCOUNT, ORDER, [ROUND_ONE, ROUND_TWO]);
        yield* report(claims, OTHER_ERP_ACCOUNT, ORDER, [ROUND_ONE]);
        yield* sql`INSERT INTO external_entity_relation_claims
          (from_ref, relation, to_ref, claim_type, actor, evidence_key, state, observed_at)
          VALUES (${ORDER}, 'part-of', ${SITE}, 'person', 'user', '', 'current', ${AT})`;
        const write = yield* report(claims, ERP_ACCOUNT, ORDER, [ROUND_TWO]);
        const rows = yield* sql<{ readonly to_ref: string; readonly claim_type: string }>`
          SELECT to_ref, claim_type FROM external_entity_relation_claims
          WHERE from_ref = ${ORDER} ORDER BY to_ref, claim_type`;
        return { write, rows };
      }),
    );
    expect(scoped.write.changed).toBe(true);
    expect(scoped.rows).toEqual([
      { to_ref: ROUND_ONE, claim_type: "source" },
      { to_ref: ROUND_TWO, claim_type: "source" },
      { to_ref: SITE, claim_type: "person" },
    ]);

    const belowAndBaseline = await run((claims) =>
      Effect.gen(function* () {
        yield* report(claims, ERP_ACCOUNT, ROUND_ONE, [ORDER]);
        yield* report(claims, ERP_ACCOUNT, SITE, [ROUND_ONE]);
        const apply = (partOf: ReadonlyArray<string>) =>
          applyBatch(
            claims,
            ERP_ACCOUNT,
            [
              {
                fromRef: ROUND_ONE,
                relations: { complete: true, partOf, linked: [] },
                observedRevision: undefined,
                inBaseline: false,
              },
            ],
            LATER,
          );
        const repeated = (yield* apply([ORDER])).refsBelowBefore;
        const changed = (yield* apply([])).refsBelowBefore;
        const arriving = yield* applyBatch(
          claims,
          ERP_ACCOUNT,
          [
            {
              fromRef: ORDER,
              relations: { complete: true, partOf: [], linked: [SITE] },
              observedRevision: undefined,
              inBaseline: true,
            },
          ],
          AT,
        );
        const later = yield* report(claims, OTHER_ERP_ACCOUNT, ROUND_ONE, [], { linked: [ORDER] });
        return { repeated, changed, arriving: arriving.newLinks, later };
      }),
    );
    expect(belowAndBaseline.repeated).toEqual([]);
    expect(belowAndBaseline.changed).toEqual([ROUND_ONE, SITE]);
    expect(belowAndBaseline.arriving).toEqual([]);
    expect(belowAndBaseline.later.changed).toBe(true);
  });

  it("ranks firmest claims (source > person > text hint), deduplicates links, and cuts links and hints separately", async () => {
    const twoConns = await run((claims, sql) =>
      Effect.gen(function* () {
        yield* report(claims, ERP_ACCOUNT, ORDER, [], { linked: [SITE] });
        yield* report(claims, OTHER_ERP_ACCOUNT, ORDER, [], { linked: [SITE] });
        return {
          rows: yield* readStored(sql, ORDER),
          detail: yield* claims.readClaimsFor(ORDER, NO_CUT),
        };
      }),
    );
    expect(twoConns.rows).toHaveLength(2);
    expect(twoConns.detail.links).toEqual([
      {
        fromRef: ORDER,
        toRef: SITE,
        claim: { type: "source", plugin: "acme-erp" },
        hasPersonClaim: false,
      },
    ]);

    const ranking = await run((claims, sql) =>
      Effect.gen(function* () {
        yield* sql`INSERT INTO external_entity_relation_claims
          (from_ref, relation, to_ref, claim_type, connection_id, evidence_key, state, observed_at)
          VALUES (${SITE}, 'linked', ${ORDER}, 'text', ${uuidFromString(ERP_ACCOUNT)}, 'note-1',
                  'current', ${AT})`;
        const hinted = yield* claims.readClaimsFor(ORDER, NO_CUT);
        yield* sql`INSERT INTO external_entity_relation_claims
          (from_ref, relation, to_ref, claim_type, actor, evidence_key, state, observed_at)
          VALUES (${ORDER}, 'linked', ${SITE}, 'person', 'user', '', 'current', ${AT})`;
        const withPerson = yield* claims.readClaimsFor(ORDER, NO_CUT);
        yield* report(claims, OTHER_ERP_ACCOUNT, SITE, [], { linked: [ORDER] });
        return { hinted, withPerson, withSource: yield* claims.readClaimsFor(ORDER, NO_CUT) };
      }),
    );
    expect(ranking.hinted.links).toEqual([]);
    expect(ranking.hinted.hints).toEqual([{ fromRef: SITE, toRef: ORDER, evidenceKey: "note-1" }]);
    expect(ranking.withPerson.links).toEqual([
      {
        fromRef: ORDER,
        toRef: SITE,
        claim: { type: "person", actor: "user" },
        hasPersonClaim: true,
      },
    ]);
    expect(ranking.withSource.hints).toEqual([]);
    expect(ranking.withSource.links).toEqual([
      {
        fromRef: SITE,
        toRef: ORDER,
        claim: { type: "source", plugin: "acme-erp" },
        hasPersonClaim: true,
      },
    ]);

    const cuts = await run((claims, sql) =>
      Effect.gen(function* () {
        for (const name of ["h1", "h2", "h3"]) {
          yield* sql`INSERT INTO external_entity_relation_claims
            (from_ref, relation, to_ref, claim_type, connection_id, evidence_key, state, observed_at)
            VALUES (${ORDER}, 'linked', ${`acme-erp:site:${name}`}, 'text',
                    ${uuidFromString(ERP_ACCOUNT)}, 'note', 'current', ${AT})`;
        }
        yield* report(claims, ERP_ACCOUNT, ORDER, [], {
          linked: ["acme-erp:site:a", "acme-erp:site:b", "acme-erp:site:c"],
        });
        return {
          cut1: yield* claims.readClaimsFor(ORDER, 1),
          cut2: yield* claims.readClaimsFor(ORDER, 2),
          all: yield* claims.readClaimsFor(ORDER, NO_CUT),
        };
      }),
    );
    expect(cuts.cut1.links).toHaveLength(2);
    expect(cuts.cut1.hints).toHaveLength(2);
    expect(cuts.cut2.links).toHaveLength(3);
    expect(cuts.all.links.map((l) => [l.toRef, l.claim.type])).toEqual([
      ["acme-erp:site:a", "source"],
      ["acme-erp:site:b", "source"],
      ["acme-erp:site:c", "source"],
    ]);
  });

  it("reads a batch of new links with one question about joined pairs, however many there are", async () => {
    const counts = await run((claims) =>
      Effect.gen(function* () {
        const count = (peers: number) =>
          Effect.gen(function* () {
            const statements: Array<string> = [];
            yield* applyBatch(
              claims,
              ERP_ACCOUNT,
              [
                {
                  fromRef: `acme-erp:purchase-order:batch-${peers}`,
                  relations: {
                    complete: true,
                    partOf: [],
                    linked: Array.from({ length: peers }, (_, n) => `acme-erp:site:${peers}-${n}`),
                  },
                  observedRevision: undefined,
                  inBaseline: false,
                },
              ],
              AT,
            ).pipe(
              Effect.provideService(Statement.CurrentTransformer, (statement) =>
                Effect.sync(() => {
                  statements.push(statement.compile()[0]);
                  return statement;
                }),
              ),
            );
            return statements.filter((statement) => statement.includes("EXISTS")).length;
          });
        return { few: yield* count(2), many: yield* count(20) };
      }),
    );

    expect(counts.few).toBe(1);
    expect(counts.many).toBe(1);
  });
});

describe("loops in part-of", () => {
  it("handles reversed edges, single/multi-reporter/self loops as conflicted, and drops cleared conflicts", async () => {
    const reversed = await run((claims, sql) =>
      Effect.gen(function* () {
        yield* report(claims, ERP_ACCOUNT, ROUND_TWO, [ROUND_ONE]);
        const write = yield* applyBatch(
          claims,
          ERP_ACCOUNT,
          [
            {
              fromRef: ROUND_ONE,
              relations: { complete: true, partOf: [ROUND_TWO], linked: [] },
              observedRevision: undefined,
              inBaseline: false,
            },
            {
              fromRef: ROUND_TWO,
              relations: { complete: true, partOf: [], linked: [] },
              observedRevision: undefined,
              inBaseline: false,
            },
          ],
          LATER,
        );
        const rows = yield* sql<{ readonly from_ref: string; readonly state: string }>`
          SELECT from_ref, state FROM external_entity_relation_claims`;
        return { write, rows };
      }),
    );
    expect(reversed.rows).toEqual([{ from_ref: ROUND_ONE, state: "current" }]);
    expect(reversed.write.changedRefs).toEqual([ROUND_ONE, ROUND_TWO]);
    expect(reversed.write.conflicts).toEqual([]);

    const conflictLifecycle = await run((claims, sql) =>
      Effect.gen(function* () {
        yield* report(claims, ERP_ACCOUNT, ROUND_ONE, [SITE]);
        const write = yield* report(claims, ERP_ACCOUNT, SITE, [ROUND_ONE, ORDER]);
        const again = yield* report(claims, ERP_ACCOUNT, SITE, [ROUND_ONE, ORDER]);
        const rows = yield* readStored(sql, SITE);
        const detail = yield* claims.readClaimsFor(ROUND_ONE, NO_CUT);
        const cleared = yield* report(claims, ERP_ACCOUNT, SITE, []);
        const rowsAfterClear = yield* readStored(sql, SITE);
        return { write, again, rows, detail, cleared, rowsAfterClear };
      }),
    );
    expect(conflictLifecycle.write.conflicts.map((c) => [c.fromRef, c.relation, c.toRef])).toEqual([
      [SITE, "part-of", ROUND_ONE],
    ]);
    expect(conflictLifecycle.write.conflicts[0]!.reason).not.toBe("");
    expect(conflictLifecycle.write.changed).toBe(true);
    expect(conflictLifecycle.again.changed).toBe(false);
    expect(conflictLifecycle.again.conflicts).toEqual(conflictLifecycle.write.conflicts);
    expect(conflictLifecycle.rows.map((c) => [c.to_ref, c.state])).toEqual([
      [ROUND_ONE, "conflicted"],
      [ORDER, "current"],
    ]);
    expect(conflictLifecycle.detail.conflicts).toEqual(conflictLifecycle.write.conflicts);
    expect(conflictLifecycle.cleared).toEqual({ changed: true, conflicts: [] });
    expect(conflictLifecycle.rowsAfterClear).toEqual([]);

    const crossAndSelf = await run((claims) =>
      Effect.gen(function* () {
        yield* report(claims, ERP_ACCOUNT, ORDER, [ROUND_ONE]);
        yield* report(claims, ERP_ACCOUNT, ROUND_ONE, [SITE]);
        const loop = yield* report(claims, OTHER_ERP_ACCOUNT, SITE, [ORDER]);
        const self = yield* report(claims, OTHER_ERP_ACCOUNT, ROUND_TWO, [ROUND_TWO]);
        return { loop, self };
      }),
    );
    expect(crossAndSelf.loop.conflicts.map((c) => c.toRef)).toEqual([ORDER]);
    expect(crossAndSelf.self.conflicts.map((c) => c.toRef)).toEqual([ROUND_TWO]);
  });
});

describe("readAncestors", () => {
  const writeChain = (claims: Claims, length: number) =>
    Effect.gen(function* () {
      const chain = Array.from({ length: length + 1 }, (_, index) => `acme-erp:node:n${index}`);
      for (let index = 0; index < length; index++) {
        yield* report(claims, ERP_ACCOUNT, chain[index]!, [chain[index + 1]!]);
      }
      return chain;
    });

  it("walks multi-parent/shortest-path/empty graphs, enforces depth limit and MAX_GRAPH_EDGES", async () => {
    const multi = await run((claims) =>
      Effect.gen(function* () {
        yield* report(claims, ERP_ACCOUNT, ORDER, [ROUND_TWO, ROUND_ONE]);
        yield* report(claims, ERP_ACCOUNT, ROUND_ONE, [SITE]);
        yield* report(claims, ERP_ACCOUNT, ROUND_TWO, [SITE]);
        yield* report(claims, OTHER_ERP_ACCOUNT, ROUND_TWO, [SITE]);
        const [a, y, c] = ["acme-erp:node:a", "acme-erp:node:y", "acme-erp:node:c"] as const;
        yield* report(claims, ERP_ACCOUNT, a, [y, c]);
        yield* report(claims, ERP_ACCOUNT, y, [c]);
        return {
          walk: yield* claims.readAncestors([ORDER, ROUND_ONE, ORDER]),
          minDepth: yield* claims.readAncestors([a]),
          lonely: yield* claims.readAncestors([SITE]),
          none: yield* claims.readAncestors([]),
        };
      }),
    );
    expect(multi.walk.ancestors.get(ORDER)).toEqual([ROUND_ONE, ROUND_TWO, SITE]);
    expect(multi.walk.ancestors.get(ROUND_ONE)).toEqual([SITE]);
    expect(multi.walk.edges).toEqual(
      [
        { fromRef: ROUND_ONE, toRef: SITE },
        { fromRef: ROUND_TWO, toRef: SITE },
        { fromRef: ORDER, toRef: ROUND_ONE },
        { fromRef: ORDER, toRef: ROUND_TWO },
      ].sort((a, b) => a.fromRef.localeCompare(b.fromRef) || a.toRef.localeCompare(b.toRef)),
    );
    expect(multi.walk.cutRefs.size).toBe(0);
    expect(multi.walk.cutAll).toBe(false);
    expect(multi.minDepth.ancestors.get("acme-erp:node:a")).toEqual([
      "acme-erp:node:c",
      "acme-erp:node:y",
    ]);
    expect(multi.minDepth.edges).toEqual([
      { fromRef: "acme-erp:node:a", toRef: "acme-erp:node:c" },
      { fromRef: "acme-erp:node:a", toRef: "acme-erp:node:y" },
      { fromRef: "acme-erp:node:y", toRef: "acme-erp:node:c" },
    ]);
    expect(multi.lonely.ancestors.get(SITE)).toEqual([]);
    expect(multi.none.ancestors.size).toBe(0);

    const depthAndEdges = await run((claims, sql) =>
      Effect.gen(function* () {
        const exactChain = yield* writeChain(claims, MAX_CONTEXT_DEPTH);
        const exact = yield* claims.readAncestors([exactChain[0]!]);
        yield* report(claims, ERP_ACCOUNT, exactChain[MAX_CONTEXT_DEPTH]!, ["acme-erp:node:top"]);
        const beyond = yield* claims.readAncestors([exactChain[0]!]);
        yield* sql`
          WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${MAX_GRAPH_EDGES + 1})
          INSERT INTO external_entity_relation_claims
            (from_ref, relation, to_ref, claim_type, connection_id, evidence_key, state, observed_at)
          SELECT ${ORDER}, 'part-of', 'acme-erp:site:s' || i, 'source', ${uuidFromString(ERP_ACCOUNT)},
                 '', 'current', ${AT} FROM n`;
        const cutAll = yield* claims.readAncestors([ORDER]);
        return { exact, beyond, chain: exactChain, cutAll };
      }),
    );
    expect(depthAndEdges.exact.ancestors.get(depthAndEdges.chain[0]!)).toEqual(
      depthAndEdges.chain.slice(1),
    );
    expect(depthAndEdges.exact.cutRefs.size).toBe(0);
    expect(depthAndEdges.beyond.ancestors.get(depthAndEdges.chain[0]!)).toEqual(
      depthAndEdges.chain.slice(1),
    );
    expect([...depthAndEdges.beyond.cutRefs]).toEqual([depthAndEdges.chain[0]]);
    expect(depthAndEdges.beyond.edges).toHaveLength(MAX_CONTEXT_DEPTH);
    expect(depthAndEdges.beyond.cutAll).toBe(false);
    expect(depthAndEdges.cutAll.cutAll).toBe(true);
    expect(depthAndEdges.cutAll.edges).toHaveLength(MAX_GRAPH_EDGES);
  });

  it("runs one statement however many refs it reads", async () => {
    const refs = Array.from({ length: 300 }, (_, index) => `acme-erp:purchase-order:PO-${index}`);
    const { statements, walk } = await run((claims) =>
      Effect.gen(function* () {
        for (const ref of refs.slice(0, 5)) {
          yield* report(claims, ERP_ACCOUNT, ref, [ROUND_ONE]);
        }
        yield* report(claims, ERP_ACCOUNT, ROUND_ONE, [SITE]);
        const statements: Array<string> = [];
        const walk = yield* claims.readAncestors(refs).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile()[0]);
              return statement;
            }),
          ),
        );
        return { statements, walk };
      }),
    );

    expect(statements).toHaveLength(1);
    expect(walk.ancestors.size).toBe(300);
    expect(walk.ancestors.get(refs[0]!)).toEqual([ROUND_ONE, SITE]);
  });
});

describe("listRefsBelow", () => {
  it("finds every descendant several levels down, and the refs it started from", async () => {
    const below = await run((claims) =>
      Effect.gen(function* () {
        yield* report(claims, ERP_ACCOUNT, ORDER, [ROUND_ONE, ROUND_TWO]);
        yield* report(claims, ERP_ACCOUNT, ROUND_ONE, [SITE]);
        yield* report(claims, ERP_ACCOUNT, ROUND_TWO, [SITE]);
        const noise = "acme-erp:site:south";
        yield* report(claims, ERP_ACCOUNT, "acme-erp:purchase-order:PO-2", [noise]);
        return {
          fromSite: yield* claims.listRefsBelow([SITE]),
          fromRound: yield* claims.listRefsBelow([ROUND_TWO]),
          none: yield* claims.listRefsBelow([]),
        };
      }),
    );

    expect(below.fromSite).toEqual([ROUND_ONE, ROUND_TWO, ORDER, SITE]);
    expect(below.fromRound).toEqual([ROUND_TWO, ORDER]);
    expect(below.none).toEqual([]);
  });
});

describe("the query plans of the walks", () => {
  /** Returns the plan SQLite chooses for each recursive statement `read` sends. */
  const planOf = (read: (claims: Claims) => Effect.Effect<unknown, unknown, SqlClient.SqlClient>) =>
    run((claims, sql) =>
      Effect.gen(function* () {
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* read(claims).pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) =>
            Effect.sync(() => {
              statements.push(statement.compile());
              return statement;
            }),
          ),
        );
        const plans: Array<string> = [];
        for (const [text, params] of statements.filter(([text]) => text.includes("RECURSIVE"))) {
          const rows = yield* sql.unsafe<{ readonly detail: string }>(
            `EXPLAIN QUERY PLAN ${text}`,
            params,
          );
          plans.push(...rows.map((row) => row.detail));
        }
        return plans;
      }),
    );

  it("walks up on the partial index of current claims by from_ref, and down on the one by to_ref", async () => {
    const up = await planOf((claims) => claims.readAncestors([ORDER]));
    const down = await planOf((claims) => claims.listRefsBelow([SITE]));
    const loop = await planOf((claims) => report(claims, ERP_ACCOUNT, ORDER, [SITE]));

    expect(
      up.some((step) => step.includes("external_entity_claims_from (from_ref=? AND relation=?)")),
    ).toBe(true);
    expect(up.some((step) => /^SCAN c( |$)/.test(step))).toBe(false);
    expect(
      down.some((step) => step.includes("external_entity_claims_to (to_ref=? AND relation=?)")),
    ).toBe(true);
    expect(
      loop.some((step) => step.includes("external_entity_claims_from (from_ref=? AND relation=?)")),
    ).toBe(true);
  });
});

/**
 * Tests the agent claims migration: the rows it carries over keep their ids
 * and the counter, and the new rules on an `agent` claim and on `refused`.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../migrate";
import { TestDatabaseWriter } from "../testing";
import { migrations } from "./index";

const AT = "2026-12-12T09:00:00.000Z";

const insertPersonClaim = (sql: SqlClient.SqlClient, toRef: string) =>
  sql`INSERT INTO external_entity_relation_claims
    (from_ref, relation, to_ref, claim_type, actor, evidence_key, state, observed_at)
    VALUES ('a:x:1', 'linked', ${toRef}, 'person', 'user', '', 'current', ${AT})`;

describe("the agent claims migration", () => {
  it("keeps every claim, its id and the counter, so a deleted id is never handed out again", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations(migrations.filter(([id]) => id < 153));
        const sql = yield* SqlClient.SqlClient;
        yield* insertPersonClaim(sql, "a:x:2");
        yield* insertPersonClaim(sql, "a:x:3");
        yield* sql`DELETE FROM external_entity_relation_claims WHERE to_ref = 'a:x:3'`;
        yield* runMigrations(migrations);
        const kept = yield* sql<{ readonly id: number; readonly to_ref: string }>`
          SELECT id, to_ref FROM external_entity_relation_claims`;
        yield* insertPersonClaim(sql, "a:x:4");
        const next = yield* sql<{ readonly id: number }>`
          SELECT id FROM external_entity_relation_claims WHERE to_ref = 'a:x:4'`;
        return { kept, next: next[0]?.id };
      }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
    );
    expect(result.kept).toEqual([{ id: 1, to_ref: "a:x:2" }]);
    expect(result.next).toBe(3);
  });

  it("takes an agent claim with an actor and no Connection, and refuses only an agent's", async () => {
    const results = await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations(migrations);
        const sql = yield* SqlClient.SqlClient;
        const insert = (
          toRef: string,
          type: string,
          actor: string | null,
          state: string,
          agentId: Uint8Array | null,
        ) =>
          Effect.map(
            Effect.exit(sql`INSERT INTO external_entity_relation_claims
              (from_ref, relation, to_ref, claim_type, actor, evidence_key, state, observed_at,
               agent_id)
              VALUES ('a:x:1', 'linked', ${toRef}, ${type}, ${actor}, '', ${state}, ${AT},
                      ${agentId})`),
            (exit) => exit._tag,
          );
        const agentId = new Uint8Array(16);
        return {
          agent: yield* insert("a:x:2", "agent", "session:s", "current", agentId),
          thread: yield* insert("a:x:3", "agent", "session:s", "refused", null),
          secondAgent: yield* insert("a:x:2", "agent", "session:t", "current", null),
          noActor: yield* insert("a:x:4", "agent", null, "current", null),
          refusedPerson: yield* insert("a:x:5", "person", "user", "refused", null),
          personWithAgent: yield* insert("a:x:6", "person", "user", "current", agentId),
        };
      }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
    );
    expect(results).toEqual({
      agent: "Success",
      thread: "Success",
      secondAgent: "Failure",
      noActor: "Failure",
      refusedPerson: "Failure",
      personWithAgent: "Failure",
    });
  });
});

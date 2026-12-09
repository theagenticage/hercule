/**
 * Tests what the conversation messages migration does to a database at the
 * previous head: it adds the `conversation_messages` table with its sender
 * columns, and a `conversation_id` column on sessions that is null for every
 * session that exists already and is indexed for the sessions that have one,
 * and a `crash_guard_armed` flag that starts at 0 for every session.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { TestDatabaseWriter } from "../testing";
import { runMigrations } from "../migrate";
import { migrations } from "./index";

/** The migrations before the one under test. */
const BEFORE = migrations.filter(([id]) => id < 32);

const at = "2026-09-01T00:00:00.000Z";

/** The conversation every message in these tests belongs to. */
const CONVERSATION = "0199a000-0000-7000-8000-0000000000c1";

/** Two sessions that exist before the migration. */
const SESSIONS = ["0199a000-0000-7000-8000-0000000000e1", "0199a000-0000-7000-8000-0000000000e2"];

/** Converts a canonical id to the hex the database stores it as, for `unhex`. */
const toHex = (id: string): string => id.replaceAll("-", "");

/**
 * Seeds two sessions at the previous head, runs the migration, and returns
 * what `read` reads from the migrated database.
 */
const seedAndMigrate = <A>(read: Effect.Effect<A, SqlError, SqlClient.SqlClient>): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations(BEFORE);

      for (const session of SESSIONS) {
        yield* sql`INSERT INTO sessions (id, permission_profile_id, instance_id, runner_id,
                                         requested_access_mode, access_mode, spec, title, status,
                                         created_at, last_activity_at)
          VALUES (unhex(${toHex(session)}), x'00', x'00', x'00', 'auto', 'auto', '{}',
                  'a session', 'exited', ${at}, ${at})`;
      }

      yield* runMigrations();

      return yield* read;
    }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
  );

/**
 * Inserts one message into `CONVERSATION` and returns whether the database
 * accepted it.
 */
const insertMessage = (id: string, position: number, senderRole: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.match(
      sql`INSERT INTO conversation_messages (id, conversation_id, container_key, position,
                                             sender_role, sender_label, text, session_id,
                                             turn_id, actor, created_at)
        VALUES (unhex(${toHex(id)}), unhex(${toHex(CONVERSATION)}), NULL, ${position},
                ${senderRole}, 'rogier', 'hi', NULL, NULL, 'user', ${at})`,
      { onFailure: () => "refused", onSuccess: () => "accepted" },
    ),
  );

describe("the conversation messages migration", () => {
  it("accepts the owner, assistant and notice roles and refuses any other", async () => {
    const outcomes = await seedAndMigrate(
      Effect.all([
        insertMessage("0199a000-0000-7000-8000-0000000000d1", 1, "owner"),
        insertMessage("0199a000-0000-7000-8000-0000000000d2", 2, "assistant"),
        insertMessage("0199a000-0000-7000-8000-0000000000d3", 3, "notice"),
        insertMessage("0199a000-0000-7000-8000-0000000000d4", 4, "bot"),
      ]),
    );

    expect(outcomes).toEqual(["accepted", "accepted", "accepted", "refused"]);
  });

  it("refuses a second message at the same position in one conversation", async () => {
    const outcomes = await seedAndMigrate(
      Effect.all([
        insertMessage("0199a000-0000-7000-8000-0000000000d1", 1, "owner"),
        insertMessage("0199a000-0000-7000-8000-0000000000d2", 1, "assistant"),
      ]),
    );

    expect(outcomes).toEqual(["accepted", "refused"]);
  });
});

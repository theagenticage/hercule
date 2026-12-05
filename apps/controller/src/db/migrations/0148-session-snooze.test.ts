/**
 * Tests the session snooze migration on a database at the previous head: an
 * existing session keeps every column and starts as not snoozed, so the
 * migration snoozes no session.
 *
 * The tests stop at this migration, so a later migration cannot change what
 * they check.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../migrate";
import { TestDatabaseWriter } from "../testing";
import { migrations } from "./index";

const BEFORE = migrations.filter(([id]) => id < 148);
const UP_TO_SESSION_SNOOZE = migrations.filter(([id]) => id <= 148);

describe("the session snooze migration", () => {
  it("keeps an existing session as it was and starts it as not snoozed", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(BEFORE);
        yield* sql`INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels, credential_hash, created_at, updated_at)
                   VALUES ('runner', 'laptop', 'online', 'active', 0, '{}', 'hash', 'old', 'old')`;
        yield* sql`INSERT INTO workspaces (id, runner_id, kind, status, created_at, ownership, warnings)
                   VALUES ('workspace', 'runner', 'ephemeral', 'ready', 'old', 'managed', '[]')`;
        yield* sql`INSERT INTO sessions (id, permission_profile_id, provider_account_id, runner_id, workspace_id, requested_access_mode, access_mode, spec, title, status, created_at, last_activity_at, last_turn_ended_at)
                   VALUES ('thread', 'profile', 'provider', 'runner', 'workspace', 'default', 'default', '{}', 'a thread', 'exited', 'old', 'old', 'older')`;
        const before = yield* sql`SELECT * FROM sessions`;
        yield* runMigrations(UP_TO_SESSION_SNOOZE);
        const after = yield* sql`SELECT * FROM sessions`;
        return { before, after };
      }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
    );

    expect(result.after).toEqual(
      result.before.map((row) => ({
        ...row,
        snoozed_at: null,
        snoozed_until: null,
        snooze_id: null,
      })),
    );
  });

  it("indexes snooze_id, and the wake's UPDATE by it uses the index", async () => {
    const plan = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(UP_TO_SESSION_SNOOZE);
        return yield* sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN
          UPDATE sessions SET snoozed_at = NULL, snoozed_until = NULL, snooze_id = NULL
          WHERE snooze_id = (SELECT snooze_id FROM sessions WHERE id = ${"session"})
          RETURNING id, conversation_id`;
      }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
    );

    expect(plan.map((row) => row.detail).join(" ")).toContain("sessions_snooze_id");
  });
});

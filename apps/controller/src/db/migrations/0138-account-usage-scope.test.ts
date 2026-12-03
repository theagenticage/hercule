/**
 * Tests what the account usage scope migration does to a database at the
 * previous head: every reading is kept as a reading of the whole account, and
 * a scoped window of the same name can then sit beside it.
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

const BEFORE = migrations.filter(([id]) => id < 138);
const UP_TO_SCOPE = migrations.filter(([id]) => id <= 138);

const NOW = "2026-11-01T00:00:00.000Z";
const ACCOUNT = "0199e0e77b2170008000000000000001";

const WEEKLY = JSON.stringify({
  kind: "window",
  window: "weekly",
  usedPercent: 40,
  resetsAt: null,
  hit: false,
  takenAt: NOW,
});
const CREDIT = JSON.stringify({ kind: "credit", remaining: 5, limit: null, takenAt: NOW });

describe("the account usage scope migration", () => {
  it("keeps every reading, unscoped, and lets a scoped window of the same name sit beside it", async () => {
    const readings = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(BEFORE);
        yield* sql`INSERT INTO provider_accounts (id, provider_id, kind, default_harness_id, created_at, updated_at)
                   VALUES (unhex(${ACCOUNT}), 'anthropic/anthropic', 'subscription-per-machine',
                           'claude-code/claude-code', ${NOW}, ${NOW})`;
        yield* sql`INSERT INTO account_usage_readings (provider_account_id, reading, source, taken_at, value)
                   VALUES (unhex(${ACCOUNT}), 'weekly', 'session', ${NOW}, ${WEEKLY}),
                          (unhex(${ACCOUNT}), 'credit', 'read', ${NOW}, ${CREDIT})`;
        yield* runMigrations(UP_TO_SCOPE);
        yield* sql`INSERT INTO account_usage_readings (provider_account_id, reading, scope, source, taken_at, value)
                   VALUES (unhex(${ACCOUNT}), 'weekly', 'gemini', 'session', ${NOW}, ${WEEKLY})`;
        return yield* sql`
          SELECT reading, scope, source, taken_at, value FROM account_usage_readings
          ORDER BY reading, scope`;
      }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
    );

    expect(readings).toEqual([
      { reading: "credit", scope: "", source: "read", taken_at: NOW, value: CREDIT },
      { reading: "weekly", scope: "", source: "session", taken_at: NOW, value: WEEKLY },
      { reading: "weekly", scope: "gemini", source: "session", taken_at: NOW, value: WEEKLY },
    ]);
  });
});

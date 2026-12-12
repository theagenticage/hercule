/**
 * Tests what the retired-absolute-timeout-setting migration does to the
 * controller settings: `session.absoluteTimeoutMinutes` is deleted, and every
 * other key stays as it was.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestDatabaseWriter } from "../testing";
import { runMigrations } from "../migrate";
import { migrations } from "./index";

/** The migrations before the one under test. */
const BEFORE = migrations.filter(([id]) => id < 156);

const at = "2026-12-01T00:00:00.000Z";

/** Stores the controller settings, runs the migration, and returns the keys left, sorted. */
const seedAndMigrate = (
  settings: Readonly<Record<string, string>>,
): Promise<ReadonlyArray<string>> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations(BEFORE);
      for (const [key, value] of Object.entries(settings)) {
        yield* sql`INSERT INTO settings (scope, key, value, updated_at)
          VALUES ('controller', ${key}, ${value}, ${at})`;
      }
      yield* runMigrations();
      const rows = yield* sql<{ readonly key: string }>`
        SELECT key FROM settings WHERE scope = 'controller' ORDER BY key`;
      return rows.map((row) => row.key);
    }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
  );

describe("the retired absolute timeout setting", () => {
  it("is deleted, and every other controller setting stays", async () => {
    const keys = await seedAndMigrate({
      "session.absoluteTimeoutMinutes": "600",
      "session.inactivityTimeoutMinutes": "45",
      "session.idleUnloadMinutes": "20",
    });

    expect(keys).toEqual(["session.idleUnloadMinutes", "session.inactivityTimeoutMinutes"]);
  });
});

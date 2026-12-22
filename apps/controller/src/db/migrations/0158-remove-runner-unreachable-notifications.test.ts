/**
 * Tests which notifications the remove-runner-unreachable-notifications
 * migration deletes: those of kind `core.runner-unreachable`, and no other.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestDatabaseWriter } from "../testing";
import { runMigrations } from "../migrate";
import { migrations } from "./index";

/** The migrations before the one under test. */
const BEFORE = migrations.filter(([id]) => id < 158);

const at = "2026-12-01T00:00:00.000Z";

/** Stores one notification of each kind, runs the migration, and returns the kinds left, sorted. */
const seedAndMigrate = (kinds: ReadonlyArray<string>): Promise<ReadonlyArray<string>> =>
  Effect.runPromise(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations(BEFORE);
      for (const [index, kind] of kinds.entries()) {
        yield* sql`INSERT INTO notifications (id, kind, title, producer, subject, actions, status, created_at)
          VALUES (${new Uint8Array(16).fill(index + 1)}, ${kind}, 'A title', '{"type":"core"}', '[]', '[]', 'resolved', ${at})`;
      }
      yield* runMigrations();
      const rows = yield* sql<{ readonly kind: string }>`
        SELECT kind FROM notifications ORDER BY kind`;
      return rows.map((row) => row.kind);
    }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
  );

describe("the runner-unreachable notifications", () => {
  it("are deleted, and every other notification stays", async () => {
    const kinds = await seedAndMigrate([
      "core.runner-unreachable",
      "core.run-failed",
      "core.runner-unreachable",
      "core.mcp-server-failed",
    ]);

    expect(kinds).toEqual(["core.mcp-server-failed", "core.run-failed"]);
  });
});

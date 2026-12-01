/**
 * Tests what the runner problems migration does to a database at the previous
 * head: a runner that exists keeps its values and reads no problem.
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

const BEFORE = migrations.filter(([id]) => id < 137);
const UP_TO_RUNNER_PROBLEMS = migrations.filter(([id]) => id <= 137);

const NOW = "2026-11-01T00:00:00.000Z";

describe("the runner problems migration", () => {
  it("leaves an existing runner with no exit problem and no folder problems", async () => {
    const runners = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(BEFORE);
        yield* sql`INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels, credential_hash, created_at, updated_at)
                   VALUES (unhex('0199e0e77b2170008000000000000001'), 'one', 'online', 'active', 0, '[]', 'hash-1', ${NOW}, ${NOW})`;
        yield* runMigrations(UP_TO_RUNNER_PROBLEMS);
        return yield* sql`SELECT name, exit_problem, folder_problems FROM runners`;
      }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
    );

    expect(runners).toEqual([{ name: "one", exit_problem: null, folder_problems: "[]" }]);
  });
});

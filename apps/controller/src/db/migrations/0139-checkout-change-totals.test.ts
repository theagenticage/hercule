/**
 * Tests the Change Totals migration on a database at the previous head: an
 * existing checkout keeps every column and starts with no totals, and the new
 * columns refuse a negative count.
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

const BEFORE = migrations.filter(([id]) => id < 139);
const UP_TO_TOTALS = migrations.filter(([id]) => id <= 139);

describe("the checkout change totals migration", () => {
  it("keeps an existing checkout as it was, with no totals, and refuses a negative count", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(BEFORE);
        yield* sql`INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels, credential_hash, created_at, updated_at)
        VALUES ('runner', 'laptop', 'online', 'active', 0, '{}', 'hash', 'old', 'old')`;
        yield* sql`INSERT INTO resources (id, kind, remote, canonical_remote, workspace_include, created_at, updated_at)
        VALUES ('repo', 'repo', 'https://github.com/acme/main', 'github.com/acme/main', 1, 'old', 'old')`;
        yield* sql`INSERT INTO workspaces (id, runner_id, kind, status, created_at, provisioned_at)
        VALUES ('main', 'runner', 'primary', 'ready', 'old', 'old')`;
        yield* sql`INSERT INTO checkouts (id, workspace_id, resource_id, form, branch, branches, position, created_at, head_commit)
        VALUES ('checkout', 'main', 'repo', 'clone', 'main', '["main"]', 0, 'old', 'abc')`;
        const before = yield* sql`SELECT * FROM checkouts`;
        yield* runMigrations(UP_TO_TOTALS);
        const after = yield* sql`SELECT * FROM checkouts`;
        const negative = yield* sql`UPDATE checkouts SET changed_files = -1`.pipe(
          Effect.as("accepted"),
          Effect.catch(() => Effect.succeed("refused")),
        );
        return { before, after, negative };
      }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
    );

    expect(result.after).toEqual(
      result.before.map((row) => ({
        ...row,
        changed_files: null,
        changed_additions: null,
        changed_deletions: null,
        changed_unpushed: null,
      })),
    );
    expect(result.negative).toBe("refused");
  });
});

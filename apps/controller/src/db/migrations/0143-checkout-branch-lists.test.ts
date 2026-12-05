/**
 * Tests the migration that drops the stored branch lists on a database at the
 * previous head: each checkout keeps every other value, and
 * `branch_on_remote` says whether its branch was among its remote branches.
 *
 * The tests stop at this migration, so a later migration cannot change what
 * they check.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as Struct from "effect/Struct";
import { runMigrations } from "../migrate";
import { TestDatabaseWriter } from "../testing";
import { migrations } from "./index";

const BEFORE = migrations.filter(([id]) => id < 143);
const UP_TO_THIS = migrations.filter(([id]) => id <= 143);

describe("the checkout branch lists migration", () => {
  it("keeps whether each checkout's branch is on its remote and drops the lists", async () => {
    const { before, after } = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(BEFORE);
        yield* sql`INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels, credential_hash, created_at, updated_at)
        VALUES ('runner', 'laptop', 'online', 'active', 0, '{}', 'hash', 'old', 'old')`;
        yield* sql`INSERT INTO resources (id, kind, remote, canonical_remote, workspace_include, created_at, updated_at)
        VALUES ('repo', 'repo', 'https://github.com/acme/main', 'github.com/acme/main', 1, 'old', 'old')`;
        yield* sql`INSERT INTO workspaces (id, runner_id, kind, status, created_at, provisioned_at)
        VALUES ('main', 'runner', 'primary', 'ready', 'old', 'old')`;
        // Pushed, not pushed, and on no branch at all.
        for (const [id, branch, remoteBranches] of [
          ["pushed", "fix-login", '["main","fix-login"]'],
          ["local", "spike", '["main","spike-old"]'],
          ["detached", null, '["main"]'],
        ] as const)
          yield* sql`INSERT INTO checkouts (id, workspace_id, resource_id, form, branch, branches, position, created_at, head_commit, remote_branches)
          VALUES (${id}, 'main', 'repo', 'worktree', ${branch}, '["main","fix-login","spike"]', 0, 'old', 'abc', ${remoteBranches})`;
        const before = yield* sql<Record<string, unknown>>`SELECT * FROM checkouts ORDER BY id`;
        yield* runMigrations(UP_TO_THIS);
        const after = yield* sql<Record<string, unknown>>`SELECT * FROM checkouts ORDER BY id`;
        return { before, after };
      }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
    );

    expect(after).toEqual(
      before.map((row) => ({
        ...Struct.omit(row, ["branches", "remote_branches"]),
        branch_on_remote: row["id"] === "pushed" ? 1 : 0,
      })),
    );
  });
});

/**
 * Tests what the session search migration does to a database at the previous
 * head:
 *
 * - a session written before the migration is found by its title and its role,
 *   and is no longer found once its title changes or it is deleted;
 * - a session written after it is found, and follows the same changes;
 * - the index stays consistent with its content;
 * - after a `VACUUM`, which may renumber the rowids of `sessions`, a search
 *   still finds the right session.
 *
 * The tests stop at this migration, so a later migration cannot change what
 * they check.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestDatabaseWriter } from "../testing";
import { runMigrations } from "../migrate";
import { migrations } from "./index";

const BEFORE = migrations.filter(([id]) => id < 142);
const UP_TO_SESSION_SEARCH = migrations.filter(([id]) => id <= 142);

/** Writes one session with that title and role, as the previous head stores it. */
const insertSession = (id: string, title: string, role: string | null) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO sessions (id, permission_profile_id, provider_account_id, runner_id, workspace_id, requested_access_mode, access_mode, spec, title, role, status, created_at, last_activity_at)
      VALUES (${id}, 'profile', 'provider', 'runner', NULL, 'default', 'default', '{}', ${title}, ${role}, 'exited', 'old', 'old')`,
  );

/** Returns the ids of the sessions whose title or role match `query`, in id order. */
const searchSessions = (query: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<{ readonly id: string }>`
        SELECT sessions.id AS id FROM sessions_fts JOIN sessions ON sessions.id = sessions_fts.session_id
        WHERE sessions_fts MATCH ${query} ORDER BY sessions.id`,
      (rows) => rows.map((row) => row.id),
    ),
  );

describe("the session search migration", () => {
  it("indexes earlier sessions, keeps new, retitled and deleted sessions in step, and stays consistent", async () => {
    const checked = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(BEFORE);
        yield* insertSession("a", "Fix the hydrology report", "review");
        yield* insertSession("b", "No role here", null);
        yield* runMigrations(UP_TO_SESSION_SEARCH);

        const earlierByTitle = yield* searchSessions('"hydrology"');
        const earlierByRole = yield* searchSessions('"review"');
        yield* insertSession("c", "Café opens", null);
        const accentFolded = yield* searchSessions('"cafe"');
        yield* sql`UPDATE sessions SET title = 'Fix the limnology report' WHERE id = 'a'`;
        const oldWord = yield* searchSessions('"hydrology"');
        const newWord = yield* searchSessions('"limnology"');
        yield* sql`UPDATE sessions SET role = 'billing' WHERE id = 'a'`;
        const oldRole = yield* searchSessions('"review"');
        const newRole = yield* searchSessions('"billing"');
        // A change to a column the index does not hold leaves its terms alone.
        yield* sql`UPDATE sessions SET status = 'queued' WHERE id = 'a'`;
        const afterStatusChange = yield* searchSessions('"limnology"');
        yield* sql`DELETE FROM sessions WHERE id = 'c'`;
        const afterDelete = yield* searchSessions('"cafe"');
        // Fails when the index is out of step with its own content.
        yield* sql`INSERT INTO sessions_fts (sessions_fts, rank) VALUES ('integrity-check', 1)`;
        return {
          earlierByTitle,
          earlierByRole,
          accentFolded,
          oldWord,
          newWord,
          oldRole,
          newRole,
          afterStatusChange,
          afterDelete,
        };
      }).pipe(Effect.provide(TestDatabaseWriter)),
    );

    expect(checked).toEqual({
      earlierByTitle: ["a"],
      earlierByRole: ["a"],
      accentFolded: ["c"],
      oldWord: [],
      newWord: ["a"],
      oldRole: [],
      newRole: ["a"],
      afterStatusChange: ["a"],
      afterDelete: [],
    });
  });

  it("still finds the right session after a VACUUM renumbers the table's rowids", async () => {
    const found = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(BEFORE);
        yield* insertSession("a", "Fix the hydrology report", null);
        yield* insertSession("b", "Plan the limnology survey", null);
        yield* insertSession("c", "Review checkout copy", null);
        yield* runMigrations(UP_TO_SESSION_SEARCH);
        // Deleting the first row leaves a gap that a VACUUM may close, which
        // gives the survivors new rowids.
        yield* sql`DELETE FROM sessions WHERE id = 'a'`;
        yield* sql`VACUUM`;
        return {
          limnology: yield* searchSessions('"limnology"'),
          checkout: yield* searchSessions('"checkout"'),
          deleted: yield* searchSessions('"hydrology"'),
        };
      }).pipe(Effect.provide(TestDatabaseWriter)),
    );

    expect(found).toEqual({ limnology: ["b"], checkout: ["c"], deleted: [] });
  });
});

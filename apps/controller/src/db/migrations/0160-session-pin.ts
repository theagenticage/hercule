/**
 * Adds `sessions.pinned_at`: when the user pinned the Thread, `NULL` while it
 * is not pinned.
 *
 * No existing session is pinned by this migration. It only adds a nullable
 * column and rewrites no row, so the upgrade test (`e2e/upgrade.test.ts`)
 * needs no new fixture.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE sessions ADD COLUMN pinned_at TEXT`;
});

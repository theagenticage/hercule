/**
 * Adds `sessions.snoozed_at` and `sessions.snoozed_until`: when the user
 * snoozed the session, and when the snooze ends (`NULL`: when the session has
 * news). Both are `NULL` while the session is not snoozed.
 *
 * Every existing session gets `NULL` for both, so no session is snoozed by
 * this migration. The migration only adds nullable columns and rewrites no
 * row, so the upgrade test (`e2e/upgrade.test.ts`) needs no new fixture.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE sessions ADD COLUMN snoozed_at TEXT`;
  yield* sql`ALTER TABLE sessions ADD COLUMN snoozed_until TEXT`;
});

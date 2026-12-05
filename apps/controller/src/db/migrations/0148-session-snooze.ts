/**
 * Adds `sessions.snoozed_at`, `sessions.snoozed_until` and
 * `sessions.snooze_id`: when the user snoozed the session, when the snooze
 * ends (`NULL`: when the session has news), and the id one `session.snooze`
 * call stamps on every session it snoozes, so news on one of them can wake
 * them all, with a partial index to find them by. The id never leaves the controller. All three are `NULL` while
 * the session is not snoozed.
 *
 * Every existing session gets `NULL` for all three, so no session is snoozed
 * by this migration. The migration only adds nullable columns and rewrites no
 * row, so the upgrade test (`e2e/upgrade.test.ts`) needs no new fixture.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE sessions ADD COLUMN snoozed_at TEXT`;
  yield* sql`ALTER TABLE sessions ADD COLUMN snoozed_until TEXT`;
  yield* sql`ALTER TABLE sessions ADD COLUMN snooze_id TEXT`;
  // Waking the sessions of one call finds them by this id on every turn end.
  yield* sql`CREATE INDEX sessions_snooze_id ON sessions (snooze_id) WHERE snooze_id IS NOT NULL`;
});

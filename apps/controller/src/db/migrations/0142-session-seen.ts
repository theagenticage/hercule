/**
 * Adds `sessions.seen_through_at`: how far the user has seen the session, as
 * the end of the latest turn they saw, or the session's creation (spec 02,
 * Unread).
 *
 * Every existing session gets `NULL`, which means the user has never seen it,
 * so a session is never unread because of this migration. The migration only
 * adds a nullable column and rewrites no row, so the upgrade test
 * (`e2e/upgrade.test.ts`) needs no new fixture.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE sessions ADD COLUMN seen_through_at TEXT`;
});

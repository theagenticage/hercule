/**
 * Adds `last_turn_state` to `sessions`: how the turn that ended at
 * `last_turn_ended_at` ended, `completed`, `failed` or `interrupted` (#1566).
 * The desktop app notifies a Thread's turn that completed or failed, and not
 * one the user stopped, so the session record has to say which.
 *
 * Every existing session gets `NULL`: its next turn end fills it. The
 * migration only adds a nullable column and rewrites no row, so the upgrade
 * test (`e2e/upgrade.test.ts`) needs no new fixture.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE sessions ADD COLUMN last_turn_state TEXT`;
});

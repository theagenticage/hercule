/**
 * Adds `latest_message` to `sessions`: the first line of the latest message
 * the session's own agent finished, at most 200 characters (spec 09, What a
 * card shows). A Work card shows it while the session works.
 *
 * Every existing session gets `NULL`: its next finished message fills it. The
 * migration only adds a nullable column and rewrites no row, so the upgrade
 * test (`e2e/upgrade.test.ts`) needs no new fixture.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE sessions ADD COLUMN latest_message TEXT`;
});

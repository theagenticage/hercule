/**
 * Adds `connection_unstable_since` to `runners` (#1178): when the runner's
 * current spell of lost connections began. The controller sets it when the
 * runner becomes `unreachable` and none is open, and clears it once a
 * connection has lasted long enough to count as a recovery. The unreachable
 * notification is raised once per spell, not once per drop.
 *
 * The migration only adds the column, so every existing runner has no open
 * spell, and is told about as it was before: once per outage, since it was
 * last seen.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE runners ADD COLUMN connection_unstable_since TEXT`;
});

/**
 * Removes what is left of the unreachable-runner notification, which Hercule
 * no longer raises: the Fleet page shows which runners are away, and each
 * runner's activity there keeps every change of its connection.
 *
 * - Deletes the stored `core.runner-unreachable` notifications. They only
 *   informed the user, so no open decision is lost. The audit entries of
 *   their creation stay.
 * - Drops `connection_unstable_since` from `runners`, which migration 157
 *   added and only that notification read.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM notifications WHERE kind = 'core.runner-unreachable'`;
  yield* sql`ALTER TABLE runners DROP COLUMN connection_unstable_since`;
});

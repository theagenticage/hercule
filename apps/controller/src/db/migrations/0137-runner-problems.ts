/**
 * Adds the Runner Problems a runner's row holds (spec 03, section "Runner
 * Problems"), in two columns because two writers own them and neither rewrites
 * the other's:
 *
 * - `exit_problem` is a JSON document `{ since, error }` the controller writes
 *   when its own local runner stops without being asked, and clears when the
 *   runner says hello again. `NULL` when there is none;
 * - `folder_problems` is a JSON array of the folders the runner reported it
 *   could not remove, which the runner owns and replaces whole. `'[]'` when
 *   there are none.
 *
 * The migration only adds the columns, so every existing runner reads as having
 * no problem.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE runners ADD COLUMN exit_problem TEXT`;
  yield* sql`ALTER TABLE runners ADD COLUMN folder_problems TEXT NOT NULL DEFAULT '[]'`;
});

/**
 * Adds a checkout's Change Totals (spec 04): how many files changed, the lines
 * added and removed, and the commits its upstream does not have, as the runner
 * last reported them with the workspace's observation.
 *
 * The four columns are written together. `changed_files` NULL means no totals
 * are known; `changed_unpushed` is also NULL alone when the branch has no
 * upstream. There is no time column: the workspace's `observed_at` is the time
 * of the report. Every existing checkout starts with no totals.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE checkouts ADD COLUMN changed_files INTEGER CHECK (changed_files >= 0)`;
  yield* sql`ALTER TABLE checkouts ADD COLUMN changed_additions INTEGER CHECK (changed_additions >= 0)`;
  yield* sql`ALTER TABLE checkouts ADD COLUMN changed_deletions INTEGER CHECK (changed_deletions >= 0)`;
  yield* sql`ALTER TABLE checkouts ADD COLUMN changed_unpushed INTEGER CHECK (changed_unpushed >= 0)`;
});

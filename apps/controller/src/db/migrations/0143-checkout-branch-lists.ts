/**
 * Replaces the branch lists each checkout stored with the one fact the
 * controller reads from them: whether the checkout's branch is on its remote.
 *
 * Every runner report carried a checkout's local and remote branches, up to
 * 1024 of each, so in a large repository every workspace record held about
 * 90 KB of names and the workspace list grew too large to load. Clients now
 * read branches live from the runner with `resource.listBranches`. The only
 * other reader, the tracked branches of spec 20 section 14.5, asks only
 * whether the checkout's own branch is among its remote branches, so that
 * answer is kept as `branch_on_remote`, computed here from the stored list,
 * and the two lists are dropped.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE checkouts ADD COLUMN branch_on_remote INTEGER NOT NULL DEFAULT 0 CHECK (branch_on_remote IN (0, 1))`;
  yield* sql`
    UPDATE checkouts SET branch_on_remote = 1
    WHERE branch IS NOT NULL
      AND EXISTS (SELECT 1 FROM json_each(checkouts.remote_branches) WHERE value = checkouts.branch)`;
  yield* sql`ALTER TABLE checkouts DROP COLUMN branches`;
  yield* sql`ALTER TABLE checkouts DROP COLUMN remote_branches`;
});

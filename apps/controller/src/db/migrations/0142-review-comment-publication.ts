/**
 * Adds what posting a Review Comment at its entity's source needs and leaves
 * behind (spec 11, `reviewComment.publish`; ADR 0060).
 *
 * `review_comments` gains three nullable columns:
 *
 * - `commit_sha`: the head commit of the pull request page that supplied the
 *   file's patch when the comment was written. Only an `entityDiff` anchor
 *   has one, and only a comment written after this migration. GitHub numbers
 *   lines against a commit, so a comment without one cannot be posted;
 * - `published_url` and `published_at`: the receipt of a comment posted at
 *   the source. Both are set, or neither.
 *
 * The migration only adds columns, so it needs no upgrade-test fixture.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE review_comments ADD COLUMN commit_sha TEXT`;
  yield* sql`ALTER TABLE review_comments ADD COLUMN published_url TEXT`;
  yield* sql`
    ALTER TABLE review_comments ADD COLUMN published_at TEXT
    CHECK ((published_url IS NULL) = (published_at IS NULL))
  `;
});

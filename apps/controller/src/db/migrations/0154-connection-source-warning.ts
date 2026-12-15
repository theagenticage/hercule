/**
 * Adds `connections.source_warning`: the sentence the Connection's event
 * source last returned from a poll about what it may have missed, such as a
 * time it was not connected (#1273). Null when the source has nothing to say.
 * It is apart from `connections.warning`, which `validate` writes about the
 * credentials.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE connections ADD COLUMN source_warning TEXT`;
});

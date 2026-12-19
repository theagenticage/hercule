/**
 * Adds `paused` to `session_inputs`: whether delivery of a Queued Input is
 * held while someone edits it. A paused head of the queue is never claimed by
 * a turn's end, a delivery pass, a session start or a resume, and the inputs
 * queued behind it wait for it.
 *
 * The migration only adds the column, defaulting existing rows to 0 (not
 * paused).
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE session_inputs ADD COLUMN paused INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE session_inputs ADD COLUMN paused_by TEXT`;
});

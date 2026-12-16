/**
 * Deletes the stored `session.absoluteTimeoutMinutes` controller setting.
 *
 * A runner no longer stops a session for its age (#621), so the contract no
 * longer declares the key. The settings store skips a stored key it does not
 * declare, but it logs a warning each time it reads one, and the controller
 * settings are read at every session start. Deleting the row ends the
 * warnings; nothing reads the value any more, so nothing is lost.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DELETE FROM settings WHERE scope = 'controller' AND key = 'session.absoluteTimeoutMinutes'`;
});

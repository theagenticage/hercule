/**
 * Lets an account hold a usage window per scope (spec 06 section 18): a
 * window may limit only part of the account, such as one model family, and
 * `UsageWindow.scope` names that part. Two windows of the same name in two
 * scopes are two readings, so the scope becomes part of a reading's identity.
 *
 * `account_usage_readings` gets `scope`: the window's scope, or `''` for a
 * window of the whole account and for the credit. It is never NULL, because
 * SQLite counts two NULLs in a key as distinct, so `ON CONFLICT` would never
 * match an account-wide reading and every report would add a row. The
 * repository maps `''` to a reading with no `scope` and back.
 *
 * SQLite cannot change a primary key, so the table is rebuilt with
 * `PRIMARY KEY (provider_account_id, reading, scope)`, and every existing row
 * is copied with `scope = ''`: no reading before this had a scope. No table
 * references `account_usage_readings`, so it is dropped and replaced as it
 * is.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE account_usage_readings_next (
      provider_account_id BLOB NOT NULL REFERENCES provider_accounts (id) ON DELETE CASCADE,
      reading TEXT NOT NULL CHECK (reading IN ('five-hour', 'weekly', 'monthly', 'credit')),
      scope TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL CHECK (source IN ('session', 'read')),
      taken_at TEXT NOT NULL,
      value TEXT NOT NULL CHECK (json_valid(value)),
      PRIMARY KEY (provider_account_id, reading, scope)
    )
  `;
  yield* sql`
    INSERT INTO account_usage_readings_next
      (provider_account_id, reading, scope, source, taken_at, value)
    SELECT provider_account_id, reading, '', source, taken_at, value
    FROM account_usage_readings
  `;
  yield* sql`DROP TABLE account_usage_readings`;
  yield* sql`ALTER TABLE account_usage_readings_next RENAME TO account_usage_readings`;
});

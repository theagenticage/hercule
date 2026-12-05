/**
 * Adds `sessions_fts`, the full-text index over each session's `title` and
 * `role`, which `session.query`'s `text` searches (spec 11, `session.query`).
 *
 * It is a regular FTS5 table that keeps its own copy of the text and names
 * each row by the session's id, not by `sessions.rowid`. A session's id is a
 * BLOB, so `sessions` has no integer primary key and SQLite may renumber its
 * rowids when it vacuums (the daily backup is `VACUUM INTO`); an index keyed
 * by rowid would then point at the wrong sessions in a restored database.
 *
 * Three triggers keep it in step, because a title changes after the row is
 * written (a generated title replaces the prompt's first line) and so may the
 * role. The migration indexes the sessions already in the table.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // `remove_diacritics 2` folds the whole Unicode range, as `tasks_fts` does,
  // so `cafe` finds `Café`. `session_id` is stored but not tokenized.
  yield* sql`
    CREATE VIRTUAL TABLE sessions_fts USING fts5(
      session_id UNINDEXED,
      title,
      role,
      tokenize = 'unicode61 remove_diacritics 2'
    )
  `;
  // Finding a row by `session_id` scans the index, because that column has
  // no index. Sessions are deleted rarely and renamed a few times each, so a
  // scan per such write is cheaper than a second table to map ids to rows.
  yield* sql`
    CREATE TRIGGER sessions_fts_insert AFTER INSERT ON sessions BEGIN
      INSERT INTO sessions_fts (session_id, title, role) VALUES (new.id, new.title, new.role);
    END
  `;
  yield* sql`
    CREATE TRIGGER sessions_fts_delete AFTER DELETE ON sessions BEGIN
      DELETE FROM sessions_fts WHERE session_id = old.id;
    END
  `;
  // Only a change to one of the two indexed columns fires this trigger, so
  // the many status and usage updates of a running session cost nothing here.
  yield* sql`
    CREATE TRIGGER sessions_fts_update AFTER UPDATE OF title, role ON sessions BEGIN
      DELETE FROM sessions_fts WHERE session_id = old.id;
      INSERT INTO sessions_fts (session_id, title, role) VALUES (new.id, new.title, new.role);
    END
  `;
  yield* sql`INSERT INTO sessions_fts (session_id, title, role) SELECT id, title, role FROM sessions`;
});

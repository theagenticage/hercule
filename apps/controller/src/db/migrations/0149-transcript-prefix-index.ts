/**
 * Rebuilds `transcript_fts`, the full-text index over transcript messages,
 * with prefix indexes for 2 and 3 characters.
 *
 * `transcript.query` matches every word as a prefix, and a word of two or
 * three letters (`fi`, `the`) is the common case of a search box that is
 * searched as the user types. Without a prefix index, FTS5 finds such a
 * prefix by reading every term that starts with it, which on a transcript of a
 * million messages is the largest cost of the query. With one, it reads one
 * entry per prefix. Longer prefixes expand over few enough terms not to need
 * their own.
 *
 * Only the index changes: its columns, tokenizer and content table are those
 * of migration 63, the trigger is the same, and the index is repopulated from
 * the `transcript_messages` view, so no row of any other table is touched.
 *
 * The repopulation reads every stream row once, which takes about a minute per
 * million rows, and the controller does not listen until it is done. So this
 * migration says when it starts and how long it took; spec 04 gives the cost.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = (yield* sql<{ readonly n: number }>`SELECT count(*) AS n FROM session_stream`)[0]?.n;
  const startedAt = yield* Clock.currentTimeMillis;
  yield* Effect.logInfo(
    `Rebuilding the transcript search index over ${String(rows)} stream rows. ` +
      `This takes about a minute per million rows, and the controller listens once it is done.`,
  );

  yield* sql`DROP TRIGGER transcript_fts_insert`;
  yield* sql`DROP TABLE transcript_fts`;
  yield* sql`
    CREATE VIRTUAL TABLE transcript_fts USING fts5(
      text,
      content = 'transcript_messages',
      content_rowid = 'stream_rowid',
      tokenize = 'unicode61 remove_diacritics 2',
      prefix = '2 3'
    )
  `;
  // Every stream row is looked up in the view by its rowid, and the view
  // returns nothing for a row that holds no message, so this trigger needs no
  // condition of its own that could disagree with the view.
  yield* sql`
    CREATE TRIGGER transcript_fts_insert AFTER INSERT ON session_stream BEGIN
      INSERT INTO transcript_fts (rowid, text)
      SELECT stream_rowid, text FROM transcript_messages WHERE stream_rowid = new.rowid;
    END
  `;
  yield* sql`INSERT INTO transcript_fts (transcript_fts) VALUES ('rebuild')`;
  const seconds = ((yield* Clock.currentTimeMillis) - startedAt) / 1000;
  yield* Effect.logInfo(
    `Rebuilt the transcript search index over ${String(rows)} stream rows in ${seconds.toFixed(1)} seconds.`,
  );
});

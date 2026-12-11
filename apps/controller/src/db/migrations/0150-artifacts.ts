/**
 * Adds Artifacts (spec 04, "Artifacts live in the database"; spec 02,
 * Artifact).
 *
 * `artifacts` holds one row per artifact, keyed by its UUIDv7 `id`: the
 * session that put it, its kind (only `html`), and when and by whom it was
 * created. `artifact_revisions` holds every revision whole, as
 * `wiki_revisions` keeps page bodies: its title, its HTML, its data as JSON
 * text or `NULL`, whether its page may send input, and an optional note.
 * Revisions are numbered from 1 per artifact and never changed or deleted.
 *
 * `artifacts_session` serves the session listing and, through
 * `sessions.workspace_id`, the workspace listing. The migration only adds
 * tables and an index, so the upgrade test needs no new fixture.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE artifacts (
      id BLOB PRIMARY KEY NOT NULL,
      session_id BLOB NOT NULL REFERENCES sessions (id),
      kind TEXT NOT NULL CHECK (kind IN ('html')),
      created_at TEXT NOT NULL,
      actor TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX artifacts_session ON artifacts (session_id)`;
  yield* sql`
    CREATE TABLE artifact_revisions (
      artifact_id BLOB NOT NULL REFERENCES artifacts (id),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      title TEXT NOT NULL,
      html TEXT NOT NULL,
      data TEXT CHECK (data IS NULL OR json_valid(data)),
      takes_input INTEGER NOT NULL CHECK (takes_input IN (0, 1)),
      note TEXT,
      created_at TEXT NOT NULL,
      actor TEXT NOT NULL,
      PRIMARY KEY (artifact_id, revision)
    )
  `;
});

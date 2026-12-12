/**
 * Moves each Artifact revision's HTML and data out of the database, into
 * files named by their content's hash (spec 04, "Artifact files"; #1520).
 *
 * `artifact_revisions` is created again with `html_hash` and `data_hash` in
 * place of `html` and `data`: the SHA-256 of the text's UTF-8 bytes, in hex,
 * which names the file `<Data Root>/artifacts/<hash>`. The check on each
 * hash keeps a corrupt row from naming a path outside `artifacts/`.
 *
 * The revisions an edge build stored are dropped, with their artifacts, so
 * no artifact without a revision remains. Rogier allowed dropping existing
 * artifact revisions on 2026-12-11 (#1520): no controller held artifacts
 * worth keeping. The upgrade test therefore needs no fixture for them.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`DROP TABLE artifact_revisions`;
  yield* sql`DELETE FROM artifacts`;
  yield* sql`
    CREATE TABLE artifact_revisions (
      artifact_id BLOB NOT NULL REFERENCES artifacts (id),
      revision INTEGER NOT NULL CHECK (revision >= 1),
      title TEXT NOT NULL,
      html_hash TEXT NOT NULL
        CHECK (length(html_hash) = 64 AND html_hash NOT GLOB '*[^0-9a-f]*'),
      data_hash TEXT
        CHECK (data_hash IS NULL OR (length(data_hash) = 64 AND data_hash NOT GLOB '*[^0-9a-f]*')),
      takes_input INTEGER NOT NULL CHECK (takes_input IN (0, 1)),
      note TEXT,
      created_at TEXT NOT NULL,
      actor TEXT NOT NULL,
      PRIMARY KEY (artifact_id, revision)
    )
  `;
});

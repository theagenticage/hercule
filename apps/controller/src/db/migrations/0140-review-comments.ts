/**
 * Adds Review Comments (spec 04, "Review Comments"; ADR 0060) and the review
 * context of a queued input.
 *
 * `review_comments` holds one row per comment, keyed by its UUIDv7 `id`.
 * `session_id` names the session the comment is for, with no foreign key,
 * because a session is history. The anchor is flattened into columns:
 * `anchor_kind` says which of `checkout_id` (a `workspaceDiff` anchor) and
 * `entity_id` (an `entityDiff` anchor) is set. `origin` is the JSON of the
 * outside review thread a comment quotes, and `external_thread_id` is copied
 * out of it for the unique index below. The checks keep each row whole:
 *
 * - exactly one of `checkout_id` and `entity_id` is set, matching
 *   `anchor_kind`;
 * - `external_thread_id` is set only on an `entityDiff` row with an origin;
 * - `sent_input_id` and `sent_by` are set exactly when `state` is `sent`;
 * - `origin` is JSON when it is set;
 * - the side, the state and the line numbers hold only what the API allows.
 *
 * `review_comments_active_external` keeps one active (`open` or `included`)
 * comment per outside review thread and session. `entity_id` is never `NULL`
 * there, because of the checks. `review_comments_session` serves
 * `reviewComment.query`, oldest first, and `review_comments_sent_input` finds
 * the comments an input carried when it is cancelled.
 *
 * `session_inputs` gains `context`, the JSON list of references an input was
 * sent with (checked to be JSON), and `rendered_context`, the review block the controller wrote
 * from them. Existing rows keep both `NULL`: nothing is backfilled. The
 * migration only adds a table, columns and indexes, so it needs no
 * upgrade-test fixture.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE review_comments (
      id BLOB PRIMARY KEY NOT NULL,
      session_id BLOB NOT NULL,
      anchor_kind TEXT NOT NULL CHECK (anchor_kind IN ('workspaceDiff', 'entityDiff')),
      checkout_id BLOB,
      entity_id BLOB,
      path TEXT NOT NULL,
      side TEXT NOT NULL CHECK (side IN ('old', 'new')),
      start_line INTEGER NOT NULL CHECK (start_line >= 1),
      end_line INTEGER NOT NULL CHECK (end_line >= start_line),
      excerpt TEXT NOT NULL,
      body TEXT NOT NULL,
      origin TEXT CHECK (origin IS NULL OR json_valid(origin)),
      external_thread_id TEXT,
      state TEXT NOT NULL CHECK (state IN ('open', 'included', 'sent', 'dismissed')),
      sent_input_id BLOB,
      sent_by TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      CHECK ((anchor_kind = 'workspaceDiff') = (checkout_id IS NOT NULL AND entity_id IS NULL)),
      CHECK ((anchor_kind = 'entityDiff') = (entity_id IS NOT NULL AND checkout_id IS NULL)),
      CHECK (external_thread_id IS NULL OR (anchor_kind = 'entityDiff' AND origin IS NOT NULL)),
      CHECK ((state = 'sent') = (sent_input_id IS NOT NULL)),
      CHECK ((sent_input_id IS NULL) = (sent_by IS NULL))
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX review_comments_active_external
    ON review_comments (session_id, entity_id, external_thread_id)
    WHERE external_thread_id IS NOT NULL AND state IN ('open', 'included')
  `;
  yield* sql`
    CREATE INDEX review_comments_session ON review_comments (session_id, created_at, id)
  `;
  yield* sql`
    CREATE INDEX review_comments_sent_input ON review_comments (sent_input_id)
    WHERE sent_input_id IS NOT NULL
  `;

  yield* sql`
    ALTER TABLE session_inputs ADD COLUMN context TEXT
    CHECK (context IS NULL OR json_valid(context))
  `;
  yield* sql`ALTER TABLE session_inputs ADD COLUMN rendered_context TEXT`;
});

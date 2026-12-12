/**
 * Lets an agent link two outside things (#1184): a claim of type `agent`
 * beside `source`, `person` and `text`.
 *
 * - An `agent` claim is stamped like a `person` claim, with the actor that
 *   made it (`session:<id>`), and has no Connection. `agent_id` is the Agent
 *   the session ran as, null for a Thread, which runs as none. It names who
 *   linked the pair after the session is pruned, so it has no foreign key: a
 *   deleted Agent leaves its links, which then read as an agent's.
 * - The state `refused` is an agent claim the user called "Not related". It
 *   joins nothing and is never read as a link, and it stays so an agent never
 *   links that pair again: the user's act wins over the agent's judgment.
 *
 * SQLite cannot change a CHECK, so the table is rebuilt with every old column
 * in its old order and `agent_id` after them. No table references it. Every
 * row is copied into the new table unchanged, with its id, its type, its
 * state and every value, and a null `agent_id`. The `AUTOINCREMENT` counter is
 * kept too, so an id is never handed out twice.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const counter = yield* sql<{ readonly seq: number }>`
    SELECT seq FROM sqlite_sequence WHERE name = 'external_entity_relation_claims'`;

  yield* sql`
    CREATE TABLE external_entity_relation_claims_next (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      from_ref TEXT NOT NULL,
      relation TEXT NOT NULL CHECK (relation IN ('part-of', 'linked')),
      to_ref TEXT NOT NULL,
      claim_type TEXT NOT NULL CHECK (claim_type IN ('source', 'person', 'agent', 'text')),
      connection_id BLOB REFERENCES connections (id) ON DELETE CASCADE,
      actor TEXT,
      evidence_key TEXT NOT NULL,
      observed_revision TEXT,
      state TEXT NOT NULL CHECK (state IN ('current', 'conflicted', 'refused')),
      conflict_reason TEXT,
      observed_at TEXT NOT NULL,
      recognized_as TEXT,
      resolve_attempts INTEGER NOT NULL DEFAULT 0,
      next_resolve_at TEXT NOT NULL DEFAULT '',
      in_baseline INTEGER NOT NULL DEFAULT 0 CHECK (in_baseline IN (0, 1)),
      is_pending INTEGER GENERATED ALWAYS AS (substr(to_ref, 1, 11) = 'unresolved:') VIRTUAL,
      agent_id BLOB,
      CHECK (claim_type NOT IN ('person', 'agent') OR (actor IS NOT NULL AND connection_id IS NULL)),
      CHECK (claim_type IN ('person', 'agent') OR (connection_id IS NOT NULL AND actor IS NULL)),
      CHECK (agent_id IS NULL OR claim_type = 'agent'),
      CHECK (state <> 'refused' OR claim_type = 'agent')
    )
  `;
  yield* sql`
    INSERT INTO external_entity_relation_claims_next
      (id, from_ref, relation, to_ref, claim_type, connection_id, actor, evidence_key,
       observed_revision, state, conflict_reason, observed_at, recognized_as,
       resolve_attempts, next_resolve_at, in_baseline)
    SELECT id, from_ref, relation, to_ref, claim_type, connection_id, actor, evidence_key,
      observed_revision, state, conflict_reason, observed_at, recognized_as,
      resolve_attempts, next_resolve_at, in_baseline
    FROM external_entity_relation_claims
  `;
  yield* sql`DROP TABLE external_entity_relation_claims`;
  yield* sql`ALTER TABLE external_entity_relation_claims_next RENAME TO external_entity_relation_claims`;
  if (counter[0] !== undefined) {
    yield* sql`
      UPDATE sqlite_sequence SET seq = max(seq, ${counter[0].seq})
      WHERE name = 'external_entity_relation_claims'`;
  }

  yield* sql`
    CREATE UNIQUE INDEX external_entity_claims_source_ref
      ON external_entity_relation_claims (from_ref, relation, to_ref, connection_id)
      WHERE claim_type = 'source' AND evidence_key = ''
  `;
  yield* sql`
    CREATE UNIQUE INDEX external_entity_claims_source_url
      ON external_entity_relation_claims (from_ref, relation, connection_id, evidence_key)
      WHERE claim_type = 'source' AND evidence_key <> ''
  `;
  yield* sql`
    CREATE UNIQUE INDEX external_entity_claims_text
      ON external_entity_relation_claims (from_ref, relation, to_ref, connection_id, evidence_key)
      WHERE claim_type = 'text'
  `;
  yield* sql`
    CREATE UNIQUE INDEX external_entity_claims_person
      ON external_entity_relation_claims (from_ref, relation, to_ref, actor)
      WHERE claim_type = 'person'
  `;
  // One agent claim per pair and direction, whichever session made it: a
  // second agent agreeing adds nothing, and a refused one must stay found.
  yield* sql`
    CREATE UNIQUE INDEX external_entity_claims_agent
      ON external_entity_relation_claims (from_ref, relation, to_ref)
      WHERE claim_type = 'agent'
  `;
  yield* sql`
    CREATE INDEX external_entity_claims_conflicted_from
      ON external_entity_relation_claims (from_ref) WHERE state = 'conflicted'
  `;
  yield* sql`
    CREATE INDEX external_entity_claims_conflicted_to
      ON external_entity_relation_claims (to_ref) WHERE state = 'conflicted'
  `;
  yield* sql`
    CREATE INDEX external_entity_claims_from
      ON external_entity_relation_claims (from_ref, relation, to_ref) WHERE state = 'current'
  `;
  yield* sql`
    CREATE INDEX external_entity_claims_to
      ON external_entity_relation_claims (to_ref, relation) WHERE state = 'current'
  `;
  yield* sql`
    CREATE INDEX external_entity_claims_pending
      ON external_entity_relation_claims (next_resolve_at, id) WHERE is_pending = 1
  `;
});

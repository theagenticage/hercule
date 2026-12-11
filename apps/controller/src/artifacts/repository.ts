/**
 * Reads and writes Artifacts and their revisions. Nothing here decides
 * policy: who may put, what a revision copies, what gets logged.
 *
 * A revision's HTML and data are files named by their hashes (`files.ts`);
 * a row keeps only the hashes.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type { ArtifactKind, ArtifactRevisionSummary, ArtifactSummary } from "@hercule/contract";
import {
  buildPage,
  mintUuid,
  prepareKeysetListing,
  uuidFromString,
  uuidToString,
  type CursorError,
  type Page,
  type SortColumn,
} from "../db";

/** The artifact without its revisions. */
export type ArtifactRecord = Omit<ArtifactSummary, "newest">;

/** Everything one revision stores. `dataHash` names the file of its JSON data, or is `null` for none. */
export interface NewArtifactRevision {
  readonly title: string;
  readonly htmlHash: string;
  readonly dataHash: string | null;
  readonly takesInput: boolean;
  readonly note: string | undefined;
  readonly at: string;
  readonly actor: string;
}

/** What the next revision of an artifact copies from its newest one. */
export interface NewestRevision {
  readonly revision: number;
  readonly title: string;
  readonly dataHash: string | null;
  readonly takesInput: boolean;
}

/** One revision's summary, with the hashes of the files of its HTML and data. */
export interface StoredArtifactRevision extends ArtifactRevisionSummary {
  readonly htmlHash: string;
  readonly dataHash: string | null;
}

/** Which artifacts a listing holds: one session's, or those of every session of a workspace. */
export type ArtifactScope =
  | { readonly sessionId: string; readonly workspaceId?: undefined }
  | { readonly workspaceId: string; readonly sessionId?: undefined };

interface ArtifactRow {
  readonly id: Uint8Array;
  readonly session_id: Uint8Array;
  readonly kind: string;
  readonly created_at: string;
  readonly actor: string;
}

interface RevisionRow {
  readonly revision: number;
  readonly title: string;
  readonly takes_input: number;
  readonly note: string | null;
  readonly has_data: number;
  readonly at: string;
  readonly revision_actor: string;
}

const REVISION_COLUMNS =
  "revision, title, takes_input, note, data_hash IS NOT NULL AS has_data, created_at AS at, actor AS revision_actor";

/** The newest revision of an artifact is the one with the highest number. */
const NEWEST_REVISION =
  "r.revision = (SELECT max(revision) FROM artifact_revisions WHERE artifact_id = a.id)";

/** Artifacts are listed newest first, by the time of their newest revision. */
const SORT_COLUMNS: Record<"at", SortColumn<ArtifactSummary>> = {
  at: { column: "at", valueType: "string", readValue: (artifact) => artifact.newest.at },
};

const AT_DESCENDING = [{ field: "at", direction: "desc" }] as const;

// The cast is safe because the table's check holds `kind` to the contract's kinds.
const toRecord = (row: ArtifactRow): ArtifactRecord => ({
  id: uuidToString(row.id),
  sessionId: uuidToString(row.session_id),
  kind: row.kind as ArtifactKind,
  createdAt: row.created_at,
  createdBy: row.actor,
});

const toRevisionSummary = (row: RevisionRow): ArtifactRevisionSummary => ({
  revision: row.revision,
  title: row.title,
  takesInput: row.takes_input === 1,
  ...(row.note === null ? {} : { note: row.note }),
  hasData: row.has_data === 1,
  at: row.at,
  actor: row.revision_actor,
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const insertRevision = (artifactId: string, revision: number, content: NewArtifactRevision) =>
    sql`
      INSERT INTO artifact_revisions
        (artifact_id, revision, title, html_hash, data_hash, takes_input, note, created_at, actor)
      VALUES (${uuidFromString(artifactId)}, ${revision}, ${content.title}, ${content.htmlHash},
              ${content.dataHash}, ${content.takesInput ? 1 : 0}, ${content.note ?? null},
              ${content.at}, ${content.actor})
    `;

  return {
    /** Returns the artifact, without its revisions, or `None`. */
    read: (id: string): Effect.Effect<Option.Option<ArtifactRecord>, SqlError> =>
      Effect.map(
        sql<ArtifactRow>`SELECT id, session_id, kind, created_at, actor FROM artifacts
                         WHERE id = ${uuidFromString(id)}`,
        (rows) => Option.map(Option.fromNullishOr(rows[0]), toRecord),
      ),

    /** Returns every revision's summary, newest first. */
    listRevisions: (id: string): Effect.Effect<ReadonlyArray<ArtifactRevisionSummary>, SqlError> =>
      Effect.map(
        sql<RevisionRow>`SELECT ${sql.literal(REVISION_COLUMNS)} FROM artifact_revisions
                         WHERE artifact_id = ${uuidFromString(id)} ORDER BY revision DESC`,
        (rows) => rows.map(toRevisionSummary),
      ),

    /** Returns one revision with the hashes of its files, or `None` when the artifact has no such revision. */
    readRevision: (
      id: string,
      revision: number,
    ): Effect.Effect<Option.Option<StoredArtifactRevision>, SqlError> =>
      Effect.map(
        sql<RevisionRow & { readonly html_hash: string; readonly data_hash: string | null }>`
          SELECT ${sql.literal(REVISION_COLUMNS)}, html_hash, data_hash FROM artifact_revisions
          WHERE artifact_id = ${uuidFromString(id)} AND revision = ${revision}
        `,
        (rows) =>
          Option.map(Option.fromNullishOr(rows[0]), (row) => ({
            ...toRevisionSummary(row),
            htmlHash: row.html_hash,
            dataHash: row.data_hash,
          })),
      ),

    /** Returns one revision's summary, or `None` when the artifact has no such revision. */
    readRevisionSummary: (
      id: string,
      revision: number,
    ): Effect.Effect<Option.Option<ArtifactRevisionSummary>, SqlError> =>
      Effect.map(
        sql<RevisionRow>`SELECT ${sql.literal(REVISION_COLUMNS)} FROM artifact_revisions
                         WHERE artifact_id = ${uuidFromString(id)} AND revision = ${revision}`,
        (rows) => Option.map(Option.fromNullishOr(rows[0]), toRevisionSummary),
      ),

    /**
     * Returns what the next revision copies from the newest: its number, its
     * title, the hash of its data or `null`, and whether it takes input.
     */
    readNewest: (id: string): Effect.Effect<NewestRevision, SqlError> =>
      Effect.map(
        sql<{
          readonly revision: number;
          readonly title: string;
          readonly data_hash: string | null;
          readonly takes_input: number;
        }>`
          SELECT revision, title, data_hash, takes_input FROM artifact_revisions
          WHERE artifact_id = ${uuidFromString(id)} ORDER BY revision DESC LIMIT 1
        `,
        // Every artifact is inserted with its first revision.
        ([row]) => ({
          revision: row!.revision,
          title: row!.title,
          dataHash: row!.data_hash,
          takesInput: row!.takes_input === 1,
        }),
      ),

    /**
     * Inserts an artifact and returns it. Its first revision follows in the
     * same transaction, with `insertRevision`.
     */
    insert: (
      sessionId: string,
      kind: ArtifactKind,
      at: string,
      actor: string,
    ): Effect.Effect<ArtifactRecord, SqlError> =>
      Effect.gen(function* () {
        const id = uuidToString(mintUuid());
        yield* sql`
          INSERT INTO artifacts (id, session_id, kind, created_at, actor)
          VALUES (${uuidFromString(id)}, ${uuidFromString(sessionId)}, ${kind}, ${at}, ${actor})
        `;
        return { id, sessionId, kind, createdAt: at, createdBy: actor };
      }),

    insertRevision,

    /** Returns every hash a revision names, for its HTML or its data, once each, sorted. */
    listFileHashes: (): Effect.Effect<ReadonlyArray<string>, SqlError> =>
      Effect.map(
        sql<{ readonly hash: string }>`
          SELECT html_hash AS hash FROM artifact_revisions
          UNION SELECT data_hash FROM artifact_revisions WHERE data_hash IS NOT NULL
          ORDER BY hash
        `,
        (rows) => rows.map((row) => row.hash),
      ),

    /** Returns whether a session with this id exists. */
    hasSession: (id: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql`SELECT 1 FROM sessions WHERE id = ${uuidFromString(id)}`,
        (rows) => rows.length > 0,
      ),

    /** Returns whether a workspace with this id exists, disposed ones included. */
    hasWorkspace: (id: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql`SELECT 1 FROM workspaces WHERE id = ${uuidFromString(id)}`,
        (rows) => rows.length > 0,
      ),

    /**
     * Returns one page of the artifacts in `scope`, each with its newest
     * revision's summary, newest first. The workspace scope reaches the
     * artifacts through their sessions' `workspace_id`, which a disposed
     * workspace's sessions keep.
     */
    list: (
      scope: ArtifactScope,
      limit: number,
      cursor: string | undefined,
    ): Effect.Effect<Page<ArtifactSummary>, CursorError | SqlError> =>
      Effect.gen(function* () {
        const { keyset, order, encodeNextCursor } = yield* prepareKeysetListing(
          sql,
          "artifact.query",
          AT_DESCENDING,
          SORT_COLUMNS,
          "id",
          cursor,
        );
        const inScope =
          scope.sessionId === undefined
            ? sql`a.session_id IN (SELECT id FROM sessions
                                   WHERE workspace_id = ${uuidFromString(scope.workspaceId)})`
            : sql`a.session_id = ${uuidFromString(scope.sessionId)}`;
        const rows = yield* sql<ArtifactRow & RevisionRow>`
          SELECT * FROM (
            SELECT a.id, a.session_id, a.kind, a.created_at, a.actor, r.revision, r.title,
                   r.takes_input, r.note, r.data_hash IS NOT NULL AS has_data, r.created_at AS at,
                   r.actor AS revision_actor
            FROM artifacts a JOIN artifact_revisions r ON r.artifact_id = a.id
            WHERE ${inScope} AND ${sql.literal(NEWEST_REVISION)}
          )
          WHERE ${keyset} ${order} LIMIT ${limit + 1}
        `;
        return yield* buildPage(
          rows,
          limit,
          (found) =>
            Effect.succeed(
              found.map((row) => ({ ...toRecord(row), newest: toRevisionSummary(row) })),
            ),
          encodeNextCursor,
        );
      }),
  };
});

/** The repository for Artifacts and their revisions. */
export const artifactRepository = make;

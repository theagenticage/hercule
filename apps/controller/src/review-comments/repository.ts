/**
 * The repository for Review Comments: the `review_comments` rows, and the
 * few reads of other tables the rules of a comment need (the session it is
 * for, the checkouts of that session's workspace, and the ref of an External
 * Entity).
 *
 * Nothing here checks who may do what; the service does.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import type {
  ReviewComment,
  ReviewCommentAnchor,
  ReviewCommentOrigin,
  ReviewCommentState,
} from "@hercule/contract";
import {
  buildKeyset,
  buildPage,
  decodeCursor,
  encodeCursor,
  uuidFromString,
  uuidToString,
  type CursorError,
  type CursorScope,
  type Page,
} from "../db";

interface ReviewCommentRow {
  readonly id: Uint8Array;
  readonly session_id: Uint8Array;
  readonly anchor_kind: "workspaceDiff" | "entityDiff";
  readonly checkout_id: Uint8Array | null;
  readonly entity_id: Uint8Array | null;
  readonly path: string;
  readonly side: "old" | "new";
  readonly start_line: number;
  readonly end_line: number;
  readonly excerpt: string;
  readonly body: string;
  readonly origin: string | null;
  readonly state: ReviewCommentState;
  readonly sent_input_id: Uint8Array | null;
  readonly sent_by: string | null;
  readonly created_at: string;
  readonly created_by: string;
  readonly updated_at: string;
  readonly commit_sha: string | null;
  readonly published_url: string | null;
  readonly published_at: string | null;
}

const COLUMNS =
  "id, session_id, anchor_kind, checkout_id, entity_id, path, side, start_line, end_line, " +
  "excerpt, body, origin, state, sent_input_id, sent_by, created_at, created_by, updated_at, " +
  "commit_sha, published_url, published_at";

/** Returns the anchor a row holds in its flattened columns. */
const readAnchor = (row: ReviewCommentRow): ReviewCommentAnchor => {
  const lines = {
    path: row.path,
    side: row.side,
    startLine: row.start_line,
    endLine: row.end_line,
    excerpt: row.excerpt,
  };
  // The table's checks set exactly the id column of the row's anchor kind.
  return row.anchor_kind === "workspaceDiff"
    ? { kind: "workspaceDiff", checkoutId: uuidToString(row.checkout_id!), ...lines }
    : {
        kind: "entityDiff",
        entityId: uuidToString(row.entity_id!),
        ...(row.commit_sha === null ? {} : { commit: row.commit_sha }),
        ...lines,
      };
};

const toComment = (row: ReviewCommentRow): ReviewComment => ({
  id: uuidToString(row.id),
  sessionId: uuidToString(row.session_id),
  anchor: readAnchor(row),
  body: row.body,
  ...(row.origin === null ? {} : { origin: JSON.parse(row.origin) as ReviewCommentOrigin }),
  ...(row.published_url === null || row.published_at === null
    ? {}
    : { publication: { url: row.published_url, publishedAt: row.published_at } }),
  state: row.state,
  ...(row.sent_input_id === null || row.sent_by === null
    ? {}
    : { sentInputId: uuidToString(row.sent_input_id), sentBy: row.sent_by }),
  createdAt: row.created_at,
  createdBy: row.created_by,
  updatedAt: row.updated_at,
});

/** The most input ids one statement of `listSentWith` names. */
const MAX_INPUTS_PER_STATEMENT = 500;

/** The paging input of one session's comment list, oldest first. */
export interface ReviewCommentPageRequest {
  readonly sessionId: string;
  /** Only the comments in these states; empty for every state. */
  readonly states: ReadonlyArray<ReviewCommentState>;
  readonly limit: number;
  readonly cursor: string | undefined;
}

/**
 * Builds the cursor scope of one session's comment list. The session id is
 * part of it, so a cursor from one session's list never pages another's.
 */
const buildCursorScope = (sessionId: string): CursorScope => ({
  op: "reviewComment.query",
  sort: [{ field: `createdAt:${sessionId}`, direction: "asc" }],
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  return {
    insert: (comment: ReviewComment): Effect.Effect<void, SqlError> => {
      const { anchor } = comment;
      return Effect.asVoid(sql`
        INSERT INTO review_comments
          (id, session_id, anchor_kind, checkout_id, entity_id, path, side, start_line, end_line,
           excerpt, body, origin, external_thread_id, state, created_at, created_by, updated_at,
           commit_sha)
        VALUES (${uuidFromString(comment.id)}, ${uuidFromString(comment.sessionId)}, ${anchor.kind},
                ${anchor.kind === "workspaceDiff" ? uuidFromString(anchor.checkoutId) : null},
                ${anchor.kind === "entityDiff" ? uuidFromString(anchor.entityId) : null},
                ${anchor.path}, ${anchor.side}, ${anchor.startLine}, ${anchor.endLine},
                ${anchor.excerpt}, ${comment.body},
                ${comment.origin === undefined ? null : JSON.stringify(comment.origin)},
                ${comment.origin?.externalThreadId ?? null}, ${comment.state},
                ${comment.createdAt}, ${comment.createdBy}, ${comment.updatedAt},
                ${anchor.kind === "entityDiff" ? (anchor.commit ?? null) : null})
      `);
    },

    /** Returns one comment, or `none` when there is no comment with this id. */
    read: (id: string): Effect.Effect<Option.Option<ReviewComment>, SqlError> =>
      Effect.map(
        sql<ReviewCommentRow>`
          SELECT ${sql.literal(COLUMNS)} FROM review_comments WHERE id = ${uuidFromString(id)}
        `,
        (rows) => Option.map(Option.fromNullishOr(rows[0]), toComment),
      ),

    /** Returns the comments with these ids that exist, by id. */
    readMany: (
      ids: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyMap<string, ReviewComment>, SqlError> =>
      Effect.map(
        sql<ReviewCommentRow>`
          SELECT ${sql.literal(COLUMNS)} FROM review_comments
          WHERE id IN ${sql.in(ids.map(uuidFromString))}
        `,
        (rows) => new Map(rows.map((row) => [uuidToString(row.id), toComment(row)])),
      ),

    /**
     * Returns the session's active (`open` or `included`) comment that quotes
     * the outside review thread `externalThreadId` of the entity, or `none`.
     * There is at most one (`review_comments_active_external`).
     */
    readActiveForThread: (
      sessionId: string,
      entityId: string,
      externalThreadId: string,
    ): Effect.Effect<Option.Option<ReviewComment>, SqlError> =>
      Effect.map(
        sql<ReviewCommentRow>`
          SELECT ${sql.literal(COLUMNS)} FROM review_comments
          WHERE session_id = ${uuidFromString(sessionId)}
            AND entity_id = ${uuidFromString(entityId)}
            AND external_thread_id = ${externalThreadId}
            AND state IN ('open', 'included')
        `,
        (rows) => Option.map(Option.fromNullishOr(rows[0]), toComment),
      ),

    /** Returns one page of a session's comments, oldest first. */
    list: (
      request: ReviewCommentPageRequest,
    ): Effect.Effect<Page<ReviewComment>, CursorError | SqlError> =>
      Effect.gen(function* () {
        const scope = buildCursorScope(request.sessionId);
        const after =
          request.cursor === undefined
            ? undefined
            : yield* decodeCursor(request.cursor, scope, ["string"]);
        const { keyset, order } = buildKeyset(
          sql,
          [{ column: "created_at", direction: "asc" }],
          ["id"],
          after === undefined ? undefined : [...after.values, uuidFromString(after.id)],
        );
        const states =
          request.states.length === 0 ? sql`1 = 1` : sql`state IN ${sql.in(request.states)}`;
        const rows = yield* sql<ReviewCommentRow>`
          SELECT ${sql.literal(COLUMNS)} FROM review_comments
          WHERE session_id = ${uuidFromString(request.sessionId)} AND ${states} AND ${keyset}
          ${order} LIMIT ${request.limit + 1}
        `;
        return yield* buildPage(
          rows,
          request.limit,
          (page) => Effect.succeed(page.map(toComment)),
          (last) => encodeCursor(scope, [last.createdAt], last.id),
        );
      }),

    /** Writes a comment's body and state, and when it changed. */
    update: (
      id: string,
      change: { readonly body: string; readonly state: ReviewCommentState; readonly at: string },
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE review_comments
        SET body = ${change.body}, state = ${change.state}, updated_at = ${change.at}
        WHERE id = ${uuidFromString(id)}
      `),

    /** Moves the comments `ids` to `included`, all in one statement. */
    markIncluded: (ids: ReadonlyArray<string>, at: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE review_comments SET state = 'included', updated_at = ${at}
        WHERE id IN ${sql.in(ids.map(uuidFromString))}
      `),

    /**
     * Writes the receipt of a comment posted at its entity's source, and
     * returns how many comments it wrote on: 0 when the comment is gone.
     */
    markPublished: (
      id: string,
      publication: { readonly url: string; readonly publishedAt: string },
    ): Effect.Effect<number, SqlError> =>
      Effect.map(
        sql<{ readonly id: Uint8Array }>`
          UPDATE review_comments
          SET published_url = ${publication.url}, published_at = ${publication.publishedAt},
              updated_at = ${publication.publishedAt}
          WHERE id = ${uuidFromString(id)}
          RETURNING id
        `,
        (rows) => rows.length,
      ),

    delete: (id: string): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`DELETE FROM review_comments WHERE id = ${uuidFromString(id)}`),

    /** Marks the comments `sent`, with the input that carries them and the actor who sent it. */
    markSent: (
      ids: ReadonlyArray<string>,
      inputId: string,
      sentBy: string,
      at: string,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE review_comments
        SET state = 'sent', sent_input_id = ${uuidFromString(inputId)}, sent_by = ${sentBy},
            updated_at = ${at}
        WHERE id IN ${sql.in(ids.map(uuidFromString))}
      `),

    /**
     * Returns the `sent` comments these inputs carried: input by input in the
     * given order, and each input's comments oldest first. A boot can cancel
     * any number of inputs at once, so they are read
     * `MAX_INPUTS_PER_STATEMENT` at a time, which keeps each statement's
     * parameters under SQLite's limit.
     */
    listSentWith: (
      inputIds: ReadonlyArray<string>,
    ): Effect.Effect<ReadonlyArray<ReviewComment>, SqlError> =>
      Effect.gen(function* () {
        const byInput = new Map<string, ReviewComment[]>();
        for (let start = 0; start < inputIds.length; start += MAX_INPUTS_PER_STATEMENT) {
          const chunk = inputIds.slice(start, start + MAX_INPUTS_PER_STATEMENT);
          const rows = yield* sql<ReviewCommentRow>`
            SELECT ${sql.literal(COLUMNS)} FROM review_comments
            WHERE sent_input_id IN ${sql.in(chunk.map(uuidFromString))} AND state = 'sent'
            ORDER BY created_at, id
          `;
          for (const comment of rows.map(toComment)) {
            // A `sent` row always has its input (the table's checks).
            const carried = byInput.get(comment.sentInputId!) ?? [];
            carried.push(comment);
            byInput.set(comment.sentInputId!, carried);
          }
        }
        return inputIds.flatMap((inputId) => byInput.get(inputId) ?? []);
      }),

    /** Moves a `sent` comment back to `state`, clearing the input that carried it. */
    returnFromInput: (
      id: string,
      state: ReviewCommentState,
      at: string,
    ): Effect.Effect<void, SqlError> =>
      Effect.asVoid(sql`
        UPDATE review_comments
        SET state = ${state}, sent_input_id = NULL, sent_by = NULL, updated_at = ${at}
        WHERE id = ${uuidFromString(id)} AND state = 'sent'
      `),

    /**
     * Returns the workspace of the session `sessionId`: its id, `null` for a
     * session with no workspace, or `none` when there is no such session.
     */
    readSessionWorkspace: (
      sessionId: string,
    ): Effect.Effect<Option.Option<string | null>, SqlError> =>
      Effect.map(
        sql<{ readonly workspace_id: Uint8Array | null }>`
          SELECT workspace_id FROM sessions WHERE id = ${uuidFromString(sessionId)}
        `,
        (rows) =>
          Option.map(Option.fromNullishOr(rows[0]), (row) =>
            row.workspace_id === null ? null : uuidToString(row.workspace_id),
          ),
      ),

    /** Checks whether the checkout `checkoutId` is one of the workspace's. */
    isCheckoutOf: (checkoutId: string, workspaceId: string): Effect.Effect<boolean, SqlError> =>
      Effect.map(
        sql`
          SELECT 1 FROM checkouts
          WHERE id = ${uuidFromString(checkoutId)} AND workspace_id = ${uuidFromString(workspaceId)}
        `,
        (rows) => rows.length > 0,
      ),

    /** Returns the External Ref of the stored External Entity `entityId`, or `none`. */
    readEntityRef: (entityId: string): Effect.Effect<Option.Option<string>, SqlError> =>
      Effect.map(
        sql<{ readonly ref: string }>`
          SELECT ref FROM external_entities WHERE id = ${uuidFromString(entityId)}
        `,
        (rows) => Option.map(Option.fromNullishOr(rows[0]), (row) => row.ref),
      ),
  };
});

export const reviewCommentRepository = make;

/**
 * Tests the Review Comments migration on a database at the previous head: an
 * existing input keeps every column and has no review context, and the new
 * table refuses a row that breaks its checks or a second active comment for
 * one outside review thread.
 *
 * The tests stop at this migration, so a later migration cannot change what
 * they check.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { runMigrations } from "../migrate";
import { TestDatabaseWriter } from "../testing";
import { migrations } from "./index";

const BEFORE = migrations.filter(([id]) => id < 140);
const UP_TO_REVIEW_COMMENTS = migrations.filter(([id]) => id <= 140);

/** The columns of one comment row, so a test can change one of them. */
interface CommentRow {
  readonly id: string;
  readonly anchor_kind: string;
  readonly checkout_id: string | null;
  readonly entity_id: string | null;
  readonly start_line: number;
  readonly end_line: number;
  readonly side: string;
  readonly origin: string | null;
  readonly external_thread_id: string | null;
  readonly state: string;
  readonly sent_input_id: string | null;
  readonly sent_by: string | null;
}

const WORKSPACE_COMMENT: CommentRow = {
  id: "c1",
  anchor_kind: "workspaceDiff",
  checkout_id: "checkout",
  entity_id: null,
  start_line: 3,
  end_line: 4,
  side: "new",
  origin: null,
  external_thread_id: null,
  state: "open",
  sent_input_id: null,
  sent_by: null,
};

const QUOTING_COMMENT: CommentRow = {
  ...WORKSPACE_COMMENT,
  id: "c2",
  anchor_kind: "entityDiff",
  checkout_id: null,
  entity_id: "pr",
  origin: '{"entityId":"pr"}',
  external_thread_id: "thread-1",
  state: "included",
};

/** Inserts one comment row for the session `s1`; fails when a check or the unique index refuses it. */
const insertComment = (row: CommentRow) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO review_comments
        (id, session_id, anchor_kind, checkout_id, entity_id, path, side, start_line, end_line,
         excerpt, body, origin, external_thread_id, state, sent_input_id, sent_by,
         created_at, created_by, updated_at)
      VALUES (${row.id}, 's1', ${row.anchor_kind}, ${row.checkout_id}, ${row.entity_id},
              'src/a.ts', ${row.side}, ${row.start_line}, ${row.end_line}, 'x', 'body',
              ${row.origin}, ${row.external_thread_id}, ${row.state}, ${row.sent_input_id},
              ${row.sent_by}, 'now', 'user', 'now')
    `,
  );

/** Runs the migration on a fresh database, then `test` on it. */
const runAfterMigration = <A>(test: Effect.Effect<A, unknown, SqlClient.SqlClient>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* runMigrations(UP_TO_REVIEW_COMMENTS);
      return yield* test;
    }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
  );

/** Returns whether the insert of `row` was accepted. */
const tryInsert = (row: CommentRow) =>
  insertComment(row).pipe(
    Effect.as("accepted"),
    Effect.catch(() => Effect.succeed("refused")),
  );

describe("the review comments migration", () => {
  it("keeps an existing input as it was, with no review context", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(BEFORE);
        yield* sql`INSERT INTO session_inputs (id, session_id, source, actor, text, status, created_at)
          VALUES ('i1', 's1', 'user', 'user', 'Carry on.', 'queued', 'old')`;
        const before = yield* sql`SELECT * FROM session_inputs`;
        yield* runMigrations(UP_TO_REVIEW_COMMENTS);
        const after = yield* sql`SELECT * FROM session_inputs`;
        return { before, after };
      }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
    );

    expect(result.after).toEqual(
      result.before.map((row) => ({ ...row, context: null, rendered_context: null })),
    );
  });

  it("accepts a comment on a checkout's diff and one that quotes an outside thread", async () => {
    const results = await runAfterMigration(
      Effect.all([tryInsert(WORKSPACE_COMMENT), tryInsert(QUOTING_COMMENT)]),
    );
    expect(results).toEqual(["accepted", "accepted"]);
  });

  it.each<[string, CommentRow]>([
    ["a workspaceDiff row with no checkout", { ...WORKSPACE_COMMENT, checkout_id: null }],
    ["a workspaceDiff row with an entity", { ...WORKSPACE_COMMENT, entity_id: "pr" }],
    ["an entityDiff row with no entity", { ...QUOTING_COMMENT, entity_id: null }],
    ["an entityDiff row with a checkout", { ...QUOTING_COMMENT, checkout_id: "checkout" }],
    ["an outside thread on a workspaceDiff row", { ...WORKSPACE_COMMENT, external_thread_id: "t" }],
    ["an outside thread with no origin", { ...QUOTING_COMMENT, origin: null }],
    ["an origin that is not JSON", { ...QUOTING_COMMENT, origin: "{entityId" }],
    ["a sent row with no input", { ...WORKSPACE_COMMENT, state: "sent", sent_by: "user" }],
    ["a sent row with no sender", { ...WORKSPACE_COMMENT, state: "sent", sent_input_id: "i1" }],
    ["an open row with an input", { ...WORKSPACE_COMMENT, sent_input_id: "i1", sent_by: "user" }],
    ["an unknown state", { ...WORKSPACE_COMMENT, state: "resolved" }],
    ["an unknown side", { ...WORKSPACE_COMMENT, side: "both" }],
    ["a line 0", { ...WORKSPACE_COMMENT, start_line: 0 }],
    ["lines that run backwards", { ...WORKSPACE_COMMENT, start_line: 5, end_line: 4 }],
  ])("refuses %s", async (_name, row) => {
    expect(await runAfterMigration(tryInsert(row))).toBe("refused");
  });

  it("keeps one active comment per outside thread and session, and any number of others", async () => {
    const results = await runAfterMigration(
      Effect.all([
        tryInsert(QUOTING_COMMENT),
        tryInsert({ ...QUOTING_COMMENT, id: "twin", state: "open" }),
        tryInsert({ ...QUOTING_COMMENT, id: "dismissed", state: "dismissed" }),
        tryInsert({
          ...QUOTING_COMMENT,
          id: "sent",
          state: "sent",
          sent_input_id: "i1",
          sent_by: "user",
        }),
        tryInsert({ ...QUOTING_COMMENT, id: "other", external_thread_id: "thread-2" }),
      ]),
    );
    expect(results).toEqual(["accepted", "refused", "accepted", "accepted", "accepted"]);
  });

  it("keeps an input's context JSON", async () => {
    const results = await runAfterMigration(
      Effect.flatMap(SqlClient.SqlClient, (sql) => {
        const tryContext = (id: string, context: string) =>
          sql`INSERT INTO session_inputs (id, session_id, source, actor, text, status, created_at, context)
              VALUES (${id}, 's1', 'user', 'user', '', 'queued', 'now', ${context})`.pipe(
            Effect.as("accepted"),
            Effect.catch(() => Effect.succeed("refused")),
          );
        return Effect.all([
          tryContext("i1", '[{"kind":"reviewComment","commentId":"c1"}]'),
          tryContext("i2", "[{kind"),
        ]);
      }),
    );
    expect(results).toEqual(["accepted", "refused"]);
  });
});

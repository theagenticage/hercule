/**
 * Tests what the transcript prefix index migration does to a database at the
 * previous head: a message written before it is found by a prefix of two, of
 * three and of more characters, a message written after it is found too, and
 * the index stays consistent with its content.
 *
 * The tests stop at this migration, so a later migration cannot change what
 * they check.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestDatabaseWriter } from "../testing";
import { runMigrations } from "../migrate";
import { migrations } from "./index";

const BEFORE = migrations.filter(([id]) => id < 149);
const UP_TO_PREFIX_INDEX = migrations.filter(([id]) => id <= 149);

/** Writes one assistant message at `position` of the session, as the previous head stores it. */
const insertMessage = (sessionId: string, position: number, text: string) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql`
      INSERT INTO session_stream (session_id, position, runner_seq, at, event)
      VALUES (${sessionId}, ${position}, ${position}, 'old', ${JSON.stringify({
        _tag: "content.delta",
        turnId: "t1",
        itemId: `i${position}`,
        streamKind: "assistant_text",
        delta: text,
      })})`,
  );

/** Returns the positions of the messages that match `query`, in order. */
const search = (query: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.map(
      sql<{ readonly position: number }>`
        SELECT ss.position FROM transcript_fts
        JOIN session_stream ss ON ss.rowid = transcript_fts.rowid
        WHERE transcript_fts MATCH ${query} ORDER BY ss.position`,
      (rows) => rows.map((row) => row.position),
    ),
  );

describe("the transcript prefix index migration", () => {
  it("indexes earlier messages and later ones for prefixes of every length, and stays consistent", async () => {
    const checked = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(BEFORE);
        yield* sql`
          INSERT INTO sessions (id, permission_profile_id, provider_account_id, runner_id, workspace_id, requested_access_mode, access_mode, spec, title, status, created_at, last_activity_at)
          VALUES ('a', 'profile', 'provider', 'runner', NULL, 'default', 'default', '{}', 'a', 'exited', 'old', 'old')`;
        yield* insertMessage("a", 1, "deployment of the staging cluster");
        yield* insertMessage("a", 2, "nothing to see");
        yield* runMigrations(UP_TO_PREFIX_INDEX);
        yield* insertMessage("a", 3, "Déploiement du cluster");

        const twoLetters = yield* search('"de"*');
        const threeLetters = yield* search('"dep"*');
        const longer = yield* search('"deploy"*');
        const accentFolded = yield* search('"deplo"*');
        const wholeWord = yield* search('"nothing"');
        // Fails when the index is out of step with its own content.
        yield* sql`INSERT INTO transcript_fts (transcript_fts, rank) VALUES ('integrity-check', 1)`;
        const definitions = yield* sql<{ readonly definition: string }>`
          SELECT sql AS definition FROM sqlite_master WHERE name = 'transcript_fts'`;
        const definition = definitions[0]?.definition;
        return { twoLetters, threeLetters, longer, accentFolded, wholeWord, definition };
      }).pipe(Effect.provide(TestDatabaseWriter)),
    );

    expect(checked).toMatchObject({
      twoLetters: [1, 3],
      threeLetters: [1, 3],
      longer: [1],
      accentFolded: [1, 3],
      wholeWord: [2],
    });
    // The prefix indexes are what keeps a short prefix cheap; nothing else shows them.
    expect(checked.definition).toContain("prefix = '2 3'");
  });
});

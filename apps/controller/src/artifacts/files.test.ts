/**
 * Tests the boot sweep of the Artifact files: it removes temp files and hash
 * files no revision names, leaves every other file alone, and does nothing
 * on a Data Root with no `artifacts/` folder.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { buildHomePaths, HerculeHome } from "../config";
import { runMigrations } from "../db/migrate";
import { TestDatabaseWriter } from "../db/testing";
import { buildArtifactsFolder, hashArtifactContent, sweepArtifactFiles } from "./files";

const ARTIFACT = "0199e0e77b2170008000000000000001";
const HTML = "<p>A page</p>";

let homes: Array<string> = [];

afterEach(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  homes = [];
});

/** Runs `effect` against a new, migrated database and a new Data Root. */
const run = <A>(
  effect: (dataDir: string) => Effect.Effect<A, unknown, SqlClient.SqlClient | HerculeHome>,
) => {
  const home = mkdtempSync(join(tmpdir(), "hercule-artifact-files-"));
  homes.push(home);
  const dataDir = join(home, "data");
  return Effect.runPromise(
    Effect.gen(function* () {
      yield* runMigrations();
      // The revision rows name an artifact the files never depend on.
      yield* Effect.flatMap(SqlClient.SqlClient, (sql) => sql`PRAGMA foreign_keys = OFF`);
      return yield* effect(dataDir);
    }).pipe(
      Effect.provide(
        TestDatabaseWriter.pipe(
          Layer.merge(Layer.succeed(HerculeHome, buildHomePaths(home, dataDir))),
        ),
      ),
      Effect.orDie,
    ),
  );
};

describe("the boot sweep", () => {
  it("removes temp files and files no revision names, and nothing else", async () => {
    const named = hashArtifactContent(HTML);
    const unnamed = hashArtifactContent("<p>A put whose transaction failed</p>");
    const left = await run((dataDir) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`INSERT INTO artifact_revisions
                     (artifact_id, revision, title, html_hash, data_hash, takes_input, note,
                      created_at, actor)
                   VALUES (unhex(${ARTIFACT}), 1, 'Page', ${named}, NULL, 0, NULL,
                           '2026-12-01T00:00:00.000Z', 'user')`;
        const folder = buildArtifactsFolder(dataDir);
        mkdirSync(folder, { recursive: true });
        for (const name of [named, unnamed, ".tmp-interrupted", "notes.txt"]) {
          writeFileSync(join(folder, name), "content");
        }
        yield* sweepArtifactFiles;
        return readdirSync(folder).sort();
      }),
    );

    expect(left).toEqual([named, "notes.txt"].sort());
  });

  it("ends every removal before it returns, also when one fails", async () => {
    const left = await run((dataDir) =>
      Effect.gen(function* () {
        const folder = buildArtifactsFolder(dataDir);
        // A directory cannot be removed without `recursive`, so its removal fails.
        mkdirSync(join(folder, ".tmp-directory"), { recursive: true });
        for (let index = 0; index < 50; index++) {
          writeFileSync(join(folder, hashArtifactContent(`<p>${String(index)}</p>`)), "content");
        }
        yield* sweepArtifactFiles;
        return readdirSync(folder);
      }),
    );

    expect(left).toEqual([".tmp-directory"]);
  });

  it("does nothing on a Data Root with no artifacts folder", async () => {
    const folderExists = await run((dataDir) =>
      Effect.gen(function* () {
        yield* sweepArtifactFiles;
        return existsSync(buildArtifactsFolder(dataDir));
      }),
    );

    expect(folderExists).toBe(false);
  });
});

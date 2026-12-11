/**
 * The files of Artifacts: each revision's HTML, and its data when it has
 * some, is one immutable file `<Data Root>/artifacts/<sha256>`, named by the
 * hash of its content (spec 04, "Artifact files"). The row keeps the hash, so
 * the database stores no path, and unchanged content is stored once across
 * revisions and artifacts.
 *
 * - **Write.** The content is written as `artifacts/.tmp-<random>` and then
 *   renamed to its hash, before the transaction that stores the row. A
 *   rename is atomic, so a half-written file never sits under a real hash. A
 *   file already under that hash holds the same content, so the rename
 *   replaces it with an equal one.
 * - **No lock and no cleanup after a commit**, unlike the Skill Library's
 *   files (`skills/files.ts`). Artifact rows are never deleted, so while the
 *   controller serves, files are only ever added, and no removal can race a
 *   write that reuses a hash. A put whose transaction fails, or a crash,
 *   leaves a file no row names, which the boot sweep removes. Whoever adds a
 *   way to delete artifact rows must add both: a lock from the rename
 *   through the commit, held also by a cleanup that removes the files of the
 *   deleted rows after its commit.
 * - **The boot sweep** removes what an interrupted write, a failed put or a
 *   crash left behind, before the controller serves requests.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { HerculeHome } from "../config";
import { artifactRepository } from "./repository";

const TEMP_FILE = /^\.tmp-/;
const HASH = /^[0-9a-f]{64}$/;

/** Returns the folder that holds every artifact file of the Data Root at `dataDir`. */
export const buildArtifactsFolder = (dataDir: string): string => join(dataDir, "artifacts");

/** Returns the path of the artifact file with this hash. */
export const buildArtifactFilePath = (dataDir: string, hash: string): string =>
  join(buildArtifactsFolder(dataDir), hash);

/** Returns the hash that names a file holding `content`: the SHA-256 of its bytes (UTF-8 for text), in hex. */
export const hashArtifactContent = (content: string | Uint8Array): string =>
  createHash("sha256").update(content).digest("hex");

/** Returns every hash an `artifact_revisions` row names, once each, sorted. */
export const listArtifactFileHashes: Effect.Effect<
  ReadonlyArray<string>,
  SqlError,
  SqlClient.SqlClient
> = Effect.flatMap(artifactRepository, (artifacts) => artifacts.listFileHashes());

/**
 * Writes `content` to the file named by its hash and returns the hash. A
 * failed write is a defect: the Data Root cannot be written.
 */
export const writeArtifactFile = (dataDir: string, content: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const hash = hashArtifactContent(content);
    const folder = buildArtifactsFolder(dataDir);
    const temp = join(folder, `.tmp-${crypto.randomUUID()}`);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(temp, content, { flag: "wx", mode: 0o600 });
    await rename(temp, buildArtifactFilePath(dataDir, hash));
    return hash;
  });

/**
 * Reads the artifact file with this hash. A missing file is a defect: every
 * hash a row names has its file, unless the Data Root lost it.
 */
export const readArtifactFile = (dataDir: string, hash: string): Effect.Effect<string> =>
  Effect.promise(() => readFile(buildArtifactFilePath(dataDir, hash), "utf8"));

/**
 * Removes every `.tmp-*` file in the Data Root's `artifacts/` folder, and
 * every hash file no revision names. Anything else there is left alone.
 *
 * It runs once at boot, before the controller serves requests, so nothing
 * else writes to `artifacts/` meanwhile. A leftover file only takes disk
 * space, so a failure is logged and the boot goes on.
 */
export const sweepArtifactFiles: Effect.Effect<void, SqlError, SqlClient.SqlClient | HerculeHome> =
  Effect.gen(function* () {
    const { dataDir } = yield* HerculeHome;
    const named = new Set(yield* listArtifactFileHashes);
    const folder = buildArtifactsFolder(dataDir);
    yield* Effect.tryPromise(async () => {
      const names = await readdir(folder).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      const stray = names.filter(
        (name) => TEMP_FILE.test(name) || (HASH.test(name) && !named.has(name)),
      );
      // Every removal ends before the sweep returns, the failed ones too: a
      // removal still running once the controller serves could delete a
      // file a put has just named again.
      const removed = await Promise.allSettled(
        stray.map((name) => rm(join(folder, name), { force: true })),
      );
      const failures = removed.filter((result) => result.status === "rejected");
      if (failures.length > 0)
        throw new AggregateError(failures.map((failure): unknown => failure.reason));
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Could not remove the leftover artifact files in ${folder}; the next boot tries again`,
          error.cause,
        ),
      ),
    );
  });

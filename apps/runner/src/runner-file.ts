/**
 * Reads and writes `runner.json`, which holds the runner's durable identity.
 * Only this module touches the file. It decodes the file with a schema instead
 * of casting it, so a hand-edited file fails as an invalid file instead of
 * producing an undefined credential.
 */
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SchemaIssue from "effect/SchemaIssue";
import { locateRunnerFile } from "@hercule/home";

export const CONTROLLER_URL_SCHEMES: ReadonlyArray<string> = ["http:", "https:"];

/**
 * The contents of `runner.json`.
 *
 * The controller URL is stored here instead of in `config.toml` because it is
 * not a bootstrap key: it records which controller this runner belongs to.
 *
 * The URL is a plain string, not a validated URL. `set-controller` is how the
 * user fixes a runner whose URL does not parse, so an invalid URL must not
 * stop the rest of the file from being read.
 */
export const RunnerFile = Schema.Struct({
  runnerId: Schema.String,
  credential: Schema.String,
  controllerUrl: Schema.String,
  controllerIdentityId: Schema.String,
  controllerPublicKey: Schema.String,
  /** The directory's name, not its path, because the Hercule Home can move. */
  storageDirectory: Schema.String,
});

export type RunnerFile = Schema.Schema.Type<typeof RunnerFile>;

export class NotEnrolled extends Schema.TaggedError<NotEnrolled>()("NotEnrolled", {
  message: Schema.String,
}) {}

/**
 * Writes `runner.json` to a new temporary file and renames it over `path`.
 * Throws when the write or the rename fails.
 *
 * Writing into the existing file instead would cause two problems:
 *
 * - `mode` applies only when a file is created, so the new credential would
 *   keep whatever mode the old file had;
 * - a half-written file would lose both the old and the new credential, and
 *   the controller keeps only their hashes.
 */
export const writeRunnerFile = (path: string, contents: RunnerFile): void => {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(contents, null, 2)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
};

/**
 * Formats a schema issue so that every leaf says only "invalid". The default
 * messages quote the rejected value, and `runner.json` holds the runner's
 * credential.
 */
const formatIssuePaths = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: () => "invalid",
  checkHook: () => "invalid",
});

/**
 * Returns the names of the fields of `runner.json` a decode failure is about,
 * such as `credential, controllerUrl`, and never a value from the file. A
 * failure about the whole file (for example, it is not an object) is named
 * `the file`.
 */
const listInvalidFields = (issue: SchemaIssue.Issue): string => {
  const fields = formatIssuePaths(issue).issues.map((entry) =>
    (entry.path ?? [])
      .map((segment) => String(typeof segment === "object" ? segment.key : segment))
      .join("."),
  );
  return [...new Set(fields.map((field) => (field === "" ? "the file" : field)))].join(", ");
};

/**
 * Reads `runner.json` from the Hercule Home. Fails with `NotEnrolled` when the
 * file cannot be read, or does not decode. The message of a decode failure
 * names the fields that failed and never their values, because it reaches the
 * user's screen and the file holds the credential.
 */
export const readRunnerFile = (home: string): Effect.Effect<RunnerFile, NotEnrolled> =>
  Effect.gen(function* () {
    const path = locateRunnerFile(home);
    const raw = yield* Effect.try({
      try: () => JSON.parse(readFileSync(path, "utf8")) as unknown,
      catch: () =>
        new NotEnrolled({
          message: `cannot read ${path}. Run \`hercule runner join <controller-url> --token <token>\` first.`,
        }),
    });
    return yield* Effect.mapError(
      Schema.decodeUnknownEffect(RunnerFile, { errors: "all" })(raw),
      (error) =>
        new NotEnrolled({
          message:
            `${path} is not a valid runner configuration: ${listInvalidFields(error.issue)}. ` +
            "Run `hercule runner join <controller-url> --token <token>` again.",
        }),
    );
  });

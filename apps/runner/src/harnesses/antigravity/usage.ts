/**
 * Reads an Antigravity account's quota with `agy usage --json` and turns it
 * into Account Usage readings (spec 06 section 18). Only Google's Gemini quota
 * is read, and every reading is scoped `gemini`, because a Google account also
 * runs Claude and GPT models whose limits are not Gemini's.
 *
 * `agy usage` takes no `--gemini-dir`: it keeps its log, with the account's
 * email in it, a summary database and other files in `$HOME/.gemini`. So it
 * runs with a `HOME` of its own, a folder made for one read and removed after
 * it, where a link points at the account's token file in the Harness Home.
 * Nothing of the read stays, in the Harness Home or anywhere else.
 */
import { mkdir, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Timestamp, UsageReading, UsageWindow } from "@hercule/protocol";
import { RecordNotRemoved } from "../../recorded-folders";
import { now } from "../../report";
import type { HarnessRunnerContext } from "../index";
import type { Run } from "../process";
import { describeFileFailure } from "../session-files";
import { truncateFact } from "../text";
import { clampPercent } from "../usage-values";
import { ANTIGRAVITY_NAME, buildAgyEnv } from "./agy";
import { APP_DATA_DIR, TOKEN_FILE } from "./harness-home";

/** The scope of every reading: Google's quota for its Gemini models. */
const GEMINI_SCOPE = "gemini";

/** The start of the name of the `HOME` of one usage read, in the runner's temporary folder. */
const USAGE_HOME_PREFIX = "hercule-agy-usage-";

/**
 * A quota bucket as `agy usage --json` prints it (`printmode.bucketJSON` in
 * `agy` 1.5.22). `agy` copies it from Google's `QuotaSummaryBucket`, and
 * `window` and `name` are Google's own words. `remaining_fraction` is from 0
 * to 1. Fields Hercule does not read (`id`, `description`,
 * `remaining_amount`) are ignored.
 */
const QuotaBucket = Schema.Struct({
  name: Schema.String,
  window: Schema.optionalKey(Schema.String),
  disabled: Schema.optionalKey(Schema.Boolean),
  remaining_fraction: Schema.optionalKey(Schema.Finite),
  reset_time: Schema.optionalKey(Schema.String),
});

type QuotaBucket = Schema.Schema.Type<typeof QuotaBucket>;

/**
 * The whole answer of `agy usage --json` (`printmode.quotaJSON`): groups of
 * buckets, such as one group for Gemini models. A Go list that is empty is
 * printed as `null`, so both lists may be `null`.
 */
const QuotaAnswer = Schema.fromJsonString(
  Schema.Struct({
    groups: Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          buckets: Schema.NullOr(Schema.Array(QuotaBucket)),
        }),
      ),
    ),
  }),
);

const decodeQuotaAnswer = Schema.decodeUnknownOption(QuotaAnswer);

/** A group whose name has the word "Gemini" holds the Gemini quota. */
const GEMINI_GROUP = /\bgemini\b/i;

/** The words of a bucket's window, or of its name when it has no window, that name each window Hercule knows. */
const WINDOW_WORDS: ReadonlyArray<readonly [UsageWindow["window"], RegExp]> = [
  ["five-hour", /\b(?:5|five)[\s-]*h(?:ours?|rs?)?\b/i],
  ["weekly", /\bweek(?:ly)?\b|\b7[\s-]*d(?:ays?)?\b/i],
  ["monthly", /\bmonth(?:ly)?\b|\b30[\s-]*d(?:ays?)?\b/i],
];

const readWindow = (bucket: QuotaBucket): UsageWindow["window"] | undefined => {
  const words = bucket.window ?? bucket.name;
  return WINDOW_WORDS.find(([, pattern]) => pattern.test(words))?.[0];
};

/** Converts `reset_time` to a protocol timestamp, or `null` when it is missing or not a time. */
const readResetTime = (text: string | undefined): Timestamp | null => {
  if (text === undefined) return null;
  const at = new Date(text);
  return Number.isNaN(at.getTime()) ? null : at.toISOString();
};

/**
 * Builds the readings in what `agy usage --json` printed, taken at `takenAt`.
 * Returns `undefined` when the text is not the answer `agy` 1.5.22 prints.
 *
 * - Only the buckets of a group named for Gemini are read, and every reading
 *   is scoped `gemini`.
 * - A bucket is read when its window names five hours, a week or a month,
 *   and it has a remaining fraction. Any other bucket is left out, as is a
 *   `disabled` one: Google turned that limit off, and nothing is estimated.
 * - `usedPercent` is 100 minus the remaining share, clamped to 0-100, and
 *   `hit` is true at 100.
 * - Of several buckets of one window, the most used one is kept, because it
 *   is the one that stops the account first.
 */
export const parseAgyUsage = (
  text: string,
  takenAt: Timestamp,
): ReadonlyArray<UsageWindow> | undefined => {
  const answer = decodeQuotaAnswer(text);
  if (Option.isNone(answer)) return undefined;
  const byWindow = new Map<UsageWindow["window"], UsageWindow>();
  for (const group of answer.value.groups ?? []) {
    if (!GEMINI_GROUP.test(group.name)) continue;
    for (const bucket of group.buckets ?? []) {
      const window = readWindow(bucket);
      if (window === undefined || bucket.disabled === true) continue;
      if (bucket.remaining_fraction === undefined) continue;
      const usedPercent = clampPercent(100 - bucket.remaining_fraction * 100);
      const reading: UsageWindow = {
        kind: "window",
        window,
        usedPercent,
        resetsAt: readResetTime(bucket.reset_time),
        hit: usedPercent >= 100,
        scope: GEMINI_SCOPE,
        takenAt,
      };
      const kept = byWindow.get(window);
      if (kept === undefined || reading.usedPercent > kept.usedPercent)
        byWindow.set(window, reading);
    }
  }
  return [...byWindow.values()];
};

/**
 * Makes the `HOME` of one usage read in `folder`: `.gemini/antigravity-cli`,
 * where `agy usage` looks for the login, with a link to the account's token
 * file in it. The folder is in the runner's temporary folder, never in the
 * Harness Home, so the link is never inside a Harness Home.
 */
const fillUsageHome = async (ctx: HarnessRunnerContext, folder: string): Promise<void> => {
  const appData = join(folder, ".gemini", "antigravity-cli");
  await mkdir(appData, { recursive: true, mode: 0o700 });
  await symlink(join(ctx.home, APP_DATA_DIR, TOKEN_FILE), join(appData, TOKEN_FILE));
};

/**
 * The environment of `agy usage`: the one of every `agy` process of the
 * account (`buildAgyEnv`), with `HOME` set to the read's own folder and
 * without the `XDG_` variables, which `agy` would follow out of that `HOME`.
 */
const buildUsageEnv = (
  ctx: HarnessRunnerContext,
  home: string,
): Record<string, string | undefined> => ({
  ...Object.fromEntries(
    Object.entries(buildAgyEnv(ctx)).filter(([name]) => !name.startsWith("XDG_")),
  ),
  HOME: home,
});

/**
 * Reads the account's Gemini quota with `agy usage --json` and returns its
 * readings, or `null` when there are none or the read fails, and logs why. It
 * never fails, because a failed usage read never fails the probe. The caller
 * holds the Harness Home's read lease and bounds the time it takes
 * (`readUsageWithinProbeBudget`); a read cut short stops `agy`, and the
 * read's folder is removed either way.
 */
export const readAgyUsage = (
  run: Run,
  ctx: HarnessRunnerContext,
  binary: string,
): Effect.Effect<ReadonlyArray<UsageReading> | null> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => ctx.recordedFolders.make(tmpdir(), USAGE_HOME_PREFIX),
      catch: describeFileFailure,
    }),
    (home) =>
      Effect.gen(function* () {
        yield* Effect.tryPromise({
          try: () => fillUsageHome(ctx, home),
          catch: describeFileFailure,
        });
        const ran = yield* run([binary, "usage", "--json"], buildUsageEnv(ctx, home));
        if (ran.code !== 0) {
          return yield* Effect.fail(
            `agy usage exited with code ${String(ran.code)}: ${truncateFact(ran.stderr.trim())}`,
          );
        }
        const readings = parseAgyUsage(ran.stdout, now());
        if (readings === undefined)
          return yield* Effect.fail("agy usage printed an unknown answer");
        return readings.length === 0 ? null : readings;
      }),
    // `remove` reports a folder it cannot remove to the runner's folder
    // problems, and its record stays for the next start. A record that cannot
    // be removed is not a folder problem, so it is logged here.
    (home) =>
      Effect.try(() => ctx.recordedFolders.remove(home)).pipe(
        Effect.catch((error) =>
          error.cause instanceof RecordNotRemoved
            ? Effect.logWarning(`${ANTIGRAVITY_NAME}: ${error.cause.message}`)
            : Effect.void,
        ),
      ),
  ).pipe(
    Effect.catch((reason) =>
      Effect.as(Effect.logWarning(`Did not read the ${ANTIGRAVITY_NAME} usage: ${reason}`), null),
    ),
  );

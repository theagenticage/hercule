/**
 * Tests the reading of an Antigravity account's Gemini quota: how the answer
 * of `agy usage --json` becomes Account Usage readings, and how the command is
 * run, in a `HOME` of its own that links to the account's login and is
 * removed after. A fake command stands in for `agy`, which is never started.
 */
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import type { UsageWindow } from "@hercule/protocol";
import type { Run } from "../process";
import { cleanupHomes } from "../testing";
import { BINARY, buildContext, createSignedInHome } from "./fake-agy.testing";
import { APP_DATA_DIR, TOKEN_FILE } from "./harness-home";
import { parseAgyUsage, readAgyUsage } from "./usage";

afterEach(() => {
  cleanupHomes();
});

const TAKEN_AT = "2026-12-02T12:00:00.000Z";

/**
 * A real answer of `agy usage --json` (agy 1.5.22, Linux, a Google AI Ultra
 * account, 2026-12-04): the result envelope, with the quota in
 * `command.data`. The `response` text is shortened and the descriptions of
 * the buckets are left out.
 */
const ANSWER = {
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t87%\t2026-12-10T15:28:51Z\n",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  },
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit and a 5-hour limit.",
      groups: [
        {
          name: "Gemini Models",
          description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.8708711266517639,
              reset_time: "2026-12-10T15:28:51Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 1,
              reset_time: "2026-12-04T17:45:28Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.9100716710090637,
              reset_time: "2026-12-11T10:43:12Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.8201434016227722,
              reset_time: "2026-12-04T15:43:12Z",
            },
          ],
        },
      ],
    },
  },
};

/** Returns an answer of `agy usage --json` whose quota holds `groups`. */
const buildAnswer = (groups: unknown): string =>
  JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups } } });

const geminiWindow = (
  window: UsageWindow["window"],
  fields: Partial<UsageWindow>,
): UsageWindow => ({
  kind: "window",
  window,
  usedPercent: 0,
  resetsAt: null,
  hit: false,
  scope: "gemini",
  takenAt: TAKEN_AT,
  ...fields,
});

/** Returns an answer with one Gemini group holding `buckets`. */
const geminiAnswer = (buckets: ReadonlyArray<Record<string, unknown>>): string =>
  buildAnswer([{ name: "Gemini", buckets }]);

describe("the readings of an answer", () => {
  it("reads the Gemini group's weekly and five-hour windows, scoped gemini, and leaves Claude and GPT out", () => {
    expect(parseAgyUsage(JSON.stringify(ANSWER), TAKEN_AT)).toEqual([
      geminiWindow("weekly", {
        usedPercent: expect.closeTo(12.91, 2) as number,
        resetsAt: "2026-12-10T15:28:51.000Z",
      }),
      geminiWindow("five-hour", { usedPercent: 0, resetsAt: "2026-12-04T17:45:28.000Z" }),
    ]);
  });

  it("reads a monthly window, and the window from the bucket's name when it names none", () => {
    expect(
      parseAgyUsage(
        geminiAnswer([
          { name: "Monthly limit", remaining_fraction: 0.5 },
          { name: "Gemini", window: "30 days", remaining_fraction: 0.9 },
        ]),
        TAKEN_AT,
      ),
    ).toEqual([geminiWindow("monthly", { usedPercent: 50 })]);
  });

  it("marks a window with nothing left as hit", () => {
    expect(
      parseAgyUsage(
        geminiAnswer([{ name: "Gemini", window: "5h", remaining_fraction: 0 }]),
        TAKEN_AT,
      ),
    ).toEqual([geminiWindow("five-hour", { usedPercent: 100, hit: true })]);
  });

  it("clamps a remaining share outside 0 to 1", () => {
    expect(
      parseAgyUsage(
        geminiAnswer([
          { name: "Gemini", window: "5 hours", remaining_fraction: -0.2 },
          { name: "Gemini", window: "weekly", remaining_fraction: 1.3 },
        ]),
        TAKEN_AT,
      ),
    ).toEqual([
      geminiWindow("five-hour", { usedPercent: 100, hit: true }),
      geminiWindow("weekly", { usedPercent: 0 }),
    ]);
  });

  it("keeps the most used of two buckets of one window", () => {
    expect(
      parseAgyUsage(
        geminiAnswer([
          { name: "Gemini Flash", window: "weekly", remaining_fraction: 0.8 },
          { name: "Gemini Pro", window: "weekly", remaining_fraction: 0.3 },
          { name: "Gemini Lite", window: "weekly", remaining_fraction: 0.5 },
        ]),
        TAKEN_AT,
      ),
    ).toEqual([geminiWindow("weekly", { usedPercent: 70 })]);
  });

  it.each([
    [
      "a disabled bucket",
      { name: "Gemini", window: "5 hours", disabled: true, remaining_fraction: 0 },
    ],
    [
      "a bucket with no remaining share",
      { name: "Gemini", window: "5 hours", remaining_amount: 3 },
    ],
    ["a window of another length", { name: "Gemini", window: "Daily", remaining_fraction: 0.5 }],
    ["no window, and a name that names none", { name: "Gemini", remaining_fraction: 0.5 }],
  ])("leaves out %s", (_case, bucket) => {
    expect(parseAgyUsage(geminiAnswer([bucket]), TAKEN_AT)).toEqual([]);
  });

  it("gives no reset time for one that is missing or not a time", () => {
    expect(
      parseAgyUsage(
        geminiAnswer([
          { name: "Gemini", window: "5 hours", remaining_fraction: 0.5 },
          { name: "Gemini", window: "weekly", remaining_fraction: 0.5, reset_time: "soon" },
        ]),
        TAKEN_AT,
      ),
    ).toEqual([
      geminiWindow("five-hour", { usedPercent: 50 }),
      geminiWindow("weekly", { usedPercent: 50 }),
    ]);
  });

  it.each([
    ["no groups", buildAnswer(null)],
    ["a Gemini group with no buckets", buildAnswer([{ name: "Gemini", buckets: null }])],
    ["only other groups", buildAnswer(ANSWER.command.data.groups.slice(1))],
  ])("gives no readings for %s", (_case, text) => {
    expect(parseAgyUsage(text, TAKEN_AT)).toEqual([]);
  });

  it.each([
    ["text that is not JSON", "Error: Please sign in"],
    ["an empty text", ""],
    ["the quota outside the result envelope", JSON.stringify(ANSWER.command.data)],
    ["a quota with no groups field", JSON.stringify({ command: { data: { description: "" } } })],
    ["a group with no name", buildAnswer([{ buckets: [] }])],
    [
      "a remaining share that is not a number",
      geminiAnswer([{ name: "Gemini", window: "weekly", remaining_fraction: "half" }]),
    ],
  ])("cannot read %s", (_case, text) => {
    expect(parseAgyUsage(text, TAKEN_AT)).toBeUndefined();
  });
});

interface UsageRun {
  readonly command: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly tokenLink: string | undefined;
  readonly homeMode: number;
}

/**
 * Builds a fake `agy usage --json` that answers `answer` and records how it
 * was run: its command, its environment, where the token link in its `HOME`
 * points, and the mode of that `HOME`.
 */
const buildUsageRun =
  (
    answer: { readonly code: number; readonly stdout: string; readonly stderr: string },
    runs: Array<UsageRun>,
  ): Run =>
  (command, env) =>
    Effect.sync(() => {
      const home = env["HOME"]!;
      const link = join(home, ".gemini", "antigravity-cli", TOKEN_FILE);
      runs.push({
        command,
        env,
        tokenLink: lstatSync(link).isSymbolicLink() ? readlinkSync(link) : undefined,
        homeMode: lstatSync(home).mode & 0o777,
      });
      return answer;
    });

const SUCCESS = { code: 0, stdout: JSON.stringify(ANSWER), stderr: "" };

describe("running agy usage", () => {
  it("runs it in a HOME of its own that links to the account's login, and removes that HOME after", async () => {
    const home = createSignedInHome();
    const runs: Array<UsageRun> = [];
    const ctx = buildContext(home, BINARY, {
      PATH: "/usr/bin",
      HOME: "/home/runner",
      XDG_CONFIG_HOME: "/home/runner/.config",
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "0",
    });

    const readings = await Effect.runPromise(
      readAgyUsage(buildUsageRun(SUCCESS, runs), ctx, BINARY),
    );

    expect(readings).toHaveLength(2);
    expect(runs).toHaveLength(1);
    const [ran] = runs;
    expect(ran!.command).toEqual([BINARY, "usage", "--json"]);
    expect(ran!.tokenLink).toBe(join(home, APP_DATA_DIR, TOKEN_FILE));
    expect(ran!.homeMode).toBe(0o700);
    expect(basename(ran!.env["HOME"]!).startsWith("hercule-agy-usage-")).toBe(true);
    expect(dirname(ran!.env["HOME"]!)).toBe(tmpdir());
    expect(ran!.env).toEqual({
      PATH: "/usr/bin",
      HOME: ran!.env["HOME"],
      AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true",
      SSH_CONNECTION: "127.0.0.1 0 127.0.0.1 0",
      AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    });
    expect(existsSync(ran!.env["HOME"]!)).toBe(false);
  });

  it.each([
    ["exits with an error", { code: 1, stdout: "", stderr: "Error: Eligibility check failed" }],
    ["prints an answer it cannot read", { code: 0, stdout: "not json", stderr: "" }],
    ["prints no Gemini window", { code: 0, stdout: buildAnswer(null), stderr: "" }],
  ])("gives no readings, and removes its HOME, when agy %s", async (_case, answer) => {
    const runs: Array<UsageRun> = [];

    const readings = await Effect.runPromise(
      readAgyUsage(buildUsageRun(answer, runs), buildContext(createSignedInHome()), BINARY),
    );

    expect(readings).toBeNull();
    expect(existsSync(runs[0]!.env["HOME"]!)).toBe(false);
  });

  it("gives no readings, and runs nothing, when its HOME cannot be made", async () => {
    const runs: Array<UsageRun> = [];
    const ctx = {
      ...buildContext(createSignedInHome()),
      recordedFolders: {
        make: () => {
          throw new Error("EACCES: permission denied, mkdir");
        },
        remove: () => undefined,
      },
    };

    const readings = await Effect.runPromise(
      readAgyUsage(buildUsageRun(SUCCESS, runs), ctx, BINARY),
    );

    expect(readings).toBeNull();
    expect(runs).toHaveLength(0);
  });
});

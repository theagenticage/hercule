/**
 * Tests what the exact session models migration does to sessions stored with a
 * model alias: each takes the model that last ran in it, and keeps the
 * alias when the transcript does not say which model the alias stands for.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestDatabaseWriter } from "../testing";
import { runMigrations } from "../migrate";
import { migrations } from "./index";

const BEFORE = migrations.filter(([id]) => id < 158);
const UP_TO_EXACT_MODELS = migrations.filter(([id]) => id <= 158);

/**
 * One stored event: an assistant message and the model it names, or a turn's
 * result and every model it lists. A subagent wrote it when it names one.
 */
type Answer =
  | { readonly model: string; readonly subagentId?: string }
  | { readonly used: ReadonlyArray<string>; readonly subagentId?: string };

/** The event as the Claude Code adapter stores it. */
const buildEvent = (answer: Answer) =>
  "model" in answer
    ? {
        _tag: "item.started",
        raw: {
          source: "claude.sdk.message",
          payload: { type: "assistant", message: { model: answer.model } },
        },
      }
    : {
        _tag: "session.usage.updated",
        raw: {
          source: "claude.sdk.message",
          payload: {
            type: "result",
            modelUsage: Object.fromEntries(answer.used.map((model) => [model, {}])),
          },
        },
      };

interface SessionCase {
  readonly name: string;
  readonly harnessId?: string;
  readonly model: string;
  readonly answers: ReadonlyArray<Answer>;
  readonly expected: string;
}

const CASES: ReadonlyArray<SessionCase> = [
  {
    name: "takes the newest answer",
    model: "opus",
    answers: [{ model: "claude-opus-4-8" }, { model: "claude-opus-5-5" }],
    expected: "claude-opus-5-5",
  },
  {
    name: "ignores subagents and messages no model wrote",
    model: "opus",
    answers: [
      { model: "claude-opus-5-5" },
      { model: "claude-opus-5-6", subagentId: "sub-1" },
      { model: "<synthetic>" },
    ],
    expected: "claude-opus-5-5",
  },
  {
    name: "takes any model for the default alias",
    model: "default",
    answers: [{ model: "claude-sonnet-5" }],
    expected: "claude-sonnet-5",
  },
  {
    name: "keeps the alias when the last answer is from another family",
    model: "sonnet",
    answers: [{ model: "claude-opus-5-5" }],
    expected: "sonnet",
  },
  {
    name: "reads a reply that streamed as text alone from the turn's result",
    model: "opus",
    answers: [{ used: ["claude-haiku-5-5", "claude-opus-5-5"] }],
    expected: "claude-opus-5-5",
  },
  {
    name: "takes a newer result over an older message",
    model: "opus",
    answers: [{ model: "claude-opus-4-8" }, { used: ["claude-opus-5-5"] }],
    expected: "claude-opus-5-5",
  },
  {
    name: "takes the message when the result lists two models of the family",
    model: "opus",
    answers: [{ model: "claude-opus-5-5" }, { used: ["claude-opus-4-8", "claude-opus-5-5"] }],
    expected: "claude-opus-5-5",
  },
  {
    name: "ignores the background model for the default alias",
    model: "default",
    answers: [{ used: ["claude-haiku-5-5", "claude-opus-5-5"] }],
    expected: "claude-opus-5-5",
  },
  {
    name: "keeps the alias when a newer result lists no model of the family",
    model: "sonnet",
    answers: [{ model: "claude-sonnet-5" }, { used: ["claude-opus-5-5"] }],
    expected: "sonnet",
  },
  { name: "keeps the alias when nothing answered", model: "opus", answers: [], expected: "opus" },
  {
    name: "leaves an exact model alone",
    model: "claude-opus-4-8",
    answers: [{ model: "claude-opus-5-5" }],
    expected: "claude-opus-4-8",
  },
  {
    name: "leaves another harness alone",
    harnessId: "pi/pi",
    model: "opus",
    answers: [{ model: "claude-opus-5-5" }],
    expected: "opus",
  },
];

describe("the exact session models migration", () => {
  it("gives each session the model that last answered in it, and keeps its options", async () => {
    const stored = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(BEFORE);
        for (const one of CASES) {
          const selection = JSON.stringify({ model: one.model, options: { effort: "high" } });
          yield* sql`
            INSERT INTO sessions (id, permission_profile_id, provider_account_id, harness_id, runner_id, requested_access_mode, access_mode, spec, model_selection, title, status, created_at, last_activity_at)
            VALUES (${one.name}, 'profile', 'account', ${one.harnessId ?? "claude-code/claude-code"}, 'runner', 'auto', 'auto', '{}', ${selection}, 'a', 'exited', 'old', 'old')`;
          for (const [index, answer] of one.answers.entries()) {
            const event = JSON.stringify(buildEvent(answer));
            yield* sql`
              INSERT INTO session_stream (session_id, position, runner_seq, at, event, subagent_id)
              VALUES (${one.name}, ${index + 1}, ${index + 1}, 'old', ${event}, ${answer.subagentId ?? null})`;
          }
        }
        yield* runMigrations(UP_TO_EXACT_MODELS);
        return yield* sql<{ readonly id: string; readonly model_selection: string }>`
          SELECT id, model_selection FROM sessions`;
      }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
    );

    const selections = Object.fromEntries(
      stored.map((row) => [row.id, JSON.parse(row.model_selection) as unknown]),
    );
    expect(selections).toEqual(
      Object.fromEntries(
        CASES.map((one) => [one.name, { model: one.expected, options: { effort: "high" } }]),
      ),
    );
  });
});

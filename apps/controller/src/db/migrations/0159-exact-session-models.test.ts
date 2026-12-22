/**
 * Tests what the exact session models migration does to stored Claude Code
 * sessions: each turn names the model it ran on, and an alias becomes the model
 * of the last turn. Both stay as they are when the transcript does not say
 * which model ran.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { TestDatabaseWriter } from "../testing";
import { runMigrations } from "../migrate";
import { migrations } from "./index";

const BEFORE = migrations.filter(([id]) => id < 159);
const UP_TO_EXACT_MODELS = migrations.filter(([id]) => id <= 159);

const OPUS_4 = "claude-opus-4-8";
const OPUS_5 = "claude-opus-5-5";
const OPUS_5_6 = "claude-opus-5-6";
const SONNET = "claude-sonnet-5";
const HAIKU = "claude-haiku-5-5";

/**
 * One stored event: a turn's start with the model it names, a message with the
 * model that wrote it, or a result with the output tokens it counts for each
 * model.
 */
type StoredEvent =
  | { readonly turn: string | null }
  | { readonly message: string; readonly subagentId?: string }
  | { readonly result: Readonly<Record<string, number>> };

const START: StoredEvent = { turn: null };

/** The event as the Claude Code adapter stores it. */
const buildEvent = (event: StoredEvent) => {
  if ("turn" in event) {
    return { _tag: "turn.started", ...(event.turn === null ? {} : { model: event.turn }) };
  }
  if ("message" in event) {
    return {
      _tag: "item.started",
      raw: {
        source: "claude.sdk.message",
        payload: { type: "assistant", message: { model: event.message } },
      },
    };
  }
  return {
    _tag: "session.usage.updated",
    raw: {
      source: "claude.sdk.message",
      payload: {
        type: "result",
        modelUsage: Object.fromEntries(
          Object.entries(event.result).map(([model, outputTokens]) => [model, { outputTokens }]),
        ),
      },
    },
  };
};

interface SessionCase {
  readonly name: string;
  readonly harnessId?: string;
  readonly model: string;
  readonly events: ReadonlyArray<StoredEvent>;
  readonly expected: string;
  /** The model each turn names afterwards, and `null` for one that names none. */
  readonly turns: ReadonlyArray<string | null>;
}

const CASES: ReadonlyArray<SessionCase> = [
  {
    name: "takes the model each turn's messages name",
    model: "opus",
    events: [START, { message: OPUS_4 }, START, { message: OPUS_5 }],
    expected: OPUS_5,
    turns: [OPUS_4, OPUS_5],
  },
  {
    name: "ignores subagents and messages no model wrote",
    model: "opus",
    events: [
      START,
      { message: OPUS_5 },
      { message: OPUS_5_6, subagentId: "sub-1" },
      { message: "<synthetic>" },
    ],
    expected: OPUS_5,
    turns: [OPUS_5],
  },
  {
    name: "reads a reply that streamed as text alone from the result, without the background model",
    model: "default",
    events: [START, { result: { [HAIKU]: 5, [OPUS_5]: 20 } }],
    expected: OPUS_5,
    turns: [OPUS_5],
  },
  {
    name: "takes the background model when nothing else ran",
    model: "haiku",
    events: [START, { result: { [HAIKU]: 5 } }],
    expected: HAIKU,
    turns: [HAIKU],
  },
  {
    name: "tells the turns of one process apart by the counts that changed",
    model: "opus",
    events: [
      START,
      { message: OPUS_4 },
      { result: { [OPUS_4]: 10 } },
      START,
      { result: { [OPUS_4]: 10, [OPUS_5]: 20 } },
    ],
    expected: OPUS_5,
    turns: [OPUS_4, OPUS_5],
  },
  {
    name: "takes a changed model for the default alias",
    model: "default",
    events: [
      START,
      { result: { [SONNET]: 10 } },
      START,
      { result: { [SONNET]: 10, [OPUS_5]: 20 } },
    ],
    expected: OPUS_5,
    turns: [SONNET, OPUS_5],
  },
  {
    name: "starts counting again when the session resumed in a new process",
    model: "opus",
    events: [START, { result: { [OPUS_5]: 50 } }, START, { result: { [OPUS_5]: 20 } }],
    expected: OPUS_5,
    turns: [OPUS_5, OPUS_5],
  },
  {
    name: "looks past a last turn that no model answered",
    model: "opus",
    events: [START, { message: OPUS_5 }, START],
    expected: OPUS_5,
    turns: [OPUS_5, null],
  },
  {
    name: "keeps the alias and the turn when two models of the family ran in it",
    model: "opus",
    events: [START, { result: { [OPUS_4]: 10, [OPUS_5]: 20 } }],
    expected: "opus",
    turns: [null],
  },
  {
    name: "keeps the alias when the last answer is from another family",
    model: "sonnet",
    events: [START, { message: SONNET }, START, { message: OPUS_5 }],
    expected: "sonnet",
    turns: [SONNET, OPUS_5],
  },
  {
    name: "leaves an exact model and a turn that names its model alone",
    model: OPUS_4,
    events: [{ turn: OPUS_5_6 }, { message: OPUS_5 }, START, { message: OPUS_5 }],
    expected: OPUS_4,
    turns: [OPUS_5_6, OPUS_5],
  },
  {
    name: "leaves another harness alone",
    harnessId: "pi/pi",
    model: "opus",
    events: [START, { message: OPUS_5 }],
    expected: "opus",
    turns: [null],
  },
];

describe("the exact session models migration", () => {
  it("names the model on each turn and in place of an alias, and keeps the options", async () => {
    const stored = await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations(BEFORE);
        for (const one of CASES) {
          const selection = JSON.stringify({ model: one.model, options: { effort: "high" } });
          yield* sql`
            INSERT INTO sessions (id, permission_profile_id, provider_account_id, harness_id, runner_id, requested_access_mode, access_mode, spec, model_selection, title, status, created_at, last_activity_at)
            VALUES (${one.name}, 'profile', 'account', ${one.harnessId ?? "claude-code/claude-code"}, 'runner', 'auto', 'auto', '{}', ${selection}, 'a', 'exited', 'old', 'old')`;
          for (const [index, event] of one.events.entries()) {
            const subagentId = "subagentId" in event ? event.subagentId : null;
            yield* sql`
              INSERT INTO session_stream (session_id, position, runner_seq, at, event, subagent_id)
              VALUES (${one.name}, ${index + 1}, ${index + 1}, 'old', ${JSON.stringify(buildEvent(event))}, ${subagentId ?? null})`;
          }
        }
        yield* runMigrations(UP_TO_EXACT_MODELS);
        const sessions = yield* sql<{ readonly id: string; readonly selection: string }>`
          SELECT id, model_selection AS selection FROM sessions`;
        const turns = yield* sql<{ readonly id: string; readonly model: string | null }>`
          SELECT session_id AS id, json_extract(event, '$.model') AS model FROM session_stream
          WHERE json_extract(event, '$._tag') = 'turn.started'
          ORDER BY session_id, position`;
        return sessions.map(({ id, selection }) => ({
          name: id,
          selection: JSON.parse(selection) as unknown,
          turns: turns.filter((turn) => turn.id === id).map((turn) => turn.model),
        }));
      }).pipe(Effect.provide(TestDatabaseWriter), Effect.orDie),
    );

    const byName = new Map(stored.map((one) => [one.name, one]));
    for (const one of CASES) {
      expect(byName.get(one.name)).toEqual({
        name: one.name,
        selection: { model: one.expected, options: { effort: "high" } },
        turns: one.turns,
      });
    }
  });
});

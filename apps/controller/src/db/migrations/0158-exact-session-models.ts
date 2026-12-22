/**
 * Records which exact model ran in each Claude Code session stored before the
 * harness reported exact models: on each turn (`turn.started.model`), and in
 * place of an alias (`opus`) the session stores as its model.
 *
 * The harness decides what an alias means when a session starts or resumes,
 * so an old session would move to a newer model by itself. And a turn that
 * names no model is shown under the session's current one. The exact model is
 * in the harness's own messages, stored as `raw` on the transcript's events:
 *
 * - an `assistant` message names the model that wrote it. It is stored for a
 *   tool call, and for text that did not stream;
 * - a turn's `result` counts the tokens of every model the process has used
 *   so far, those of subagents and of small background calls too. A reply
 *   that streamed as text alone leaves only this one, and the models whose
 *   count changed since the previous result are those the turn used.
 *
 * Where these name no single model, the turn and the alias stay as they are.
 *
 * It reads the transcript of every Claude Code session, about a second per
 * gigabyte once the database is in memory, and the controller does not listen
 * until it is done. So it says when it starts and how long it took. The
 * updates change no message text, so the transcript search index stays right.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

const ALIASES = new Set(["default", "opus", "sonnet", "haiku", "fable"]);

/** One stored event that starts a turn or tells which model ran. */
interface EvidenceRow {
  readonly position: number;
  readonly tag: string;
  readonly turnModel: string | null;
  readonly messageModel: string | null;
  /** The `modelUsage` of a result, as JSON. */
  readonly usage: string | null;
}

/** A turn, and the models it can have run on: one when the transcript is clear. */
interface Turn {
  readonly position: number;
  readonly isStamped: boolean;
  models: ReadonlyArray<string>;
}

/**
 * Returns the session's turns in order, each with the models it can have run
 * on. The last message decides, else the result. Haiku does not count in a
 * result that names another model too: Claude Code uses it in the background
 * of every session.
 */
const findTurnModels = (rows: ReadonlyArray<EvidenceRow>): ReadonlyArray<Turn> => {
  const turns: Array<Turn> = [];
  let hasMessage = false;
  let counted = new Map<string, number>();
  for (const row of rows) {
    if (row.tag === "turn.started") {
      turns.push({ position: row.position, isStamped: row.turnModel !== null, models: [] });
      hasMessage = false;
      continue;
    }
    const turn = turns.at(-1);
    if (row.messageModel !== null) {
      if (turn !== undefined) turn.models = [row.messageModel];
      hasMessage = true;
    } else if (row.usage !== null) {
      const usage = JSON.parse(row.usage) as Record<string, { readonly outputTokens?: number }>;
      const previous = counted;
      counted = new Map(
        Object.entries(usage).map(([model, one]) => [model, one.outputTokens ?? 0]),
      );
      const used = [...counted.keys()].filter(
        (model) => counted.get(model) !== (previous.get(model) ?? 0),
      );
      const main = used.filter((model) => !model.includes("haiku"));
      if (turn !== undefined && !hasMessage && used.length > 0) {
        turn.models = main.length > 0 ? main : used;
      }
    }
  }
  return turns;
};

/**
 * Returns the exact model for the alias: the one of the last turn that names
 * any. An alias other than `default` only becomes a model of its own family,
 * because the user can have changed the model after that turn.
 */
const findExactModel = (alias: string, turns: ReadonlyArray<Turn>): string | undefined => {
  const last = turns.findLast((turn) => turn.models.length > 0);
  const possible = (last?.models ?? []).filter(
    (model) => alias === "default" || model.includes(alias),
  );
  return possible.length === 1 ? possible[0] : undefined;
};

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* sql<{ readonly id: Uint8Array; readonly model: string }>`
    SELECT id, json_extract(model_selection, '$.model') AS model FROM sessions
    WHERE harness_id = 'claude-code/claude-code'`;
  if (sessions.length === 0) return;

  const startedAt = yield* Clock.currentTimeMillis;
  yield* Effect.logInfo(
    `Finding the exact model of every turn in ${String(sessions.length)} Claude Code sessions; ` +
      `this can take a while on a large database. The controller listens once it is done.`,
  );

  for (const { id, model } of sessions) {
    // The rows of the session's own agent, through the index. Claude Code
    // writes `<synthetic>` on messages no model wrote.
    const rows = yield* sql<EvidenceRow>`
      SELECT * FROM (
        SELECT
          position,
          json_extract(event, '$._tag') AS tag,
          json_extract(event, '$.model') AS turnModel,
          nullif(json_extract(event, '$.raw.payload.message.model'), '<synthetic>') AS messageModel,
          json_extract(event, '$.raw.payload.modelUsage') AS usage
        FROM session_stream INDEXED BY session_stream_agent
        WHERE session_id = ${id} AND subagent_id IS NULL
      )
      WHERE tag = 'turn.started' OR messageModel IS NOT NULL OR usage IS NOT NULL
      ORDER BY position`;
    const turns = findTurnModels(rows);
    for (const turn of turns) {
      if (turn.isStamped || turn.models.length !== 1) continue;
      yield* sql`
        UPDATE session_stream SET event = json_set(event, '$.model', ${turn.models[0]!})
        WHERE session_id = ${id} AND position = ${turn.position}`;
    }
    const exact = ALIASES.has(model) ? findExactModel(model, turns) : undefined;
    if (exact === undefined) continue;
    yield* sql`
      UPDATE sessions SET model_selection = json_set(model_selection, '$.model', ${exact})
      WHERE id = ${id}`;
  }

  const seconds = ((yield* Clock.currentTimeMillis) - startedAt) / 1000;
  yield* Effect.logInfo(
    `Found the exact model of the turns in ${String(sessions.length)} Claude Code sessions in ${seconds.toFixed(1)} seconds.`,
  );
});

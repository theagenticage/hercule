/**
 * Gives each Claude Code session that stored a model alias (`opus`) the exact
 * model that last ran in it (`claude-opus-5-5`).
 *
 * The harness decides what an alias means when a session starts or resumes,
 * so an old session would move to a newer model by itself, and it was shown
 * under that newer model's name. The exact model is in the harness's own
 * messages, stored as `raw` on the transcript's events:
 *
 * - an `assistant` message names the model that wrote it. It is stored for a
 *   tool call, and for text that did not stream;
 * - a turn's `result` lists every model the process has used so far, those of
 *   subagents and of small background calls too. A reply that streamed as text
 *   alone leaves only this one.
 *
 * `findExactModel` decides between them. The alias stays when they do not name
 * a model it can stand for.
 */
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/** Where in the transcript a session's own agent last named a model, and which. */
interface Evidence {
  readonly position: number;
  readonly models: ReadonlyArray<string>;
}

/**
 * Returns the exact model for the alias, or `undefined` when the transcript
 * does not tell. An alias other than `default` only becomes a model of its own
 * family, because the user can have changed the model after the last turn.
 *
 * - The last result, when it is the newest and holds one model the alias can
 *   stand for. For `default`, Haiku does not count: Claude Code uses it in the
 *   background of every session.
 * - Otherwise the last message. It is skipped when the newer result holds no
 *   model of the family, since the message then came from before a change.
 */
const findExactModel = (
  alias: string,
  message: Evidence | undefined,
  result: Evidence | undefined,
): string | undefined => {
  if (
    result !== undefined &&
    result.models.length > 0 &&
    result.position > (message?.position ?? 0)
  ) {
    const possible = result.models.filter((model) =>
      alias === "default" ? !model.includes("haiku") : model.includes(alias),
    );
    if (possible.length === 1) return possible[0];
    if (possible.length === 0 && alias !== "default") return undefined;
  }
  return message?.models.find((model) => alias === "default" || model.includes(alias));
};

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const sessions = yield* sql<{ readonly id: Uint8Array; readonly alias: string }>`
    SELECT id, json_extract(model_selection, '$.model') AS alias FROM sessions
    WHERE harness_id = 'claude-code/claude-code'
      AND json_extract(model_selection, '$.model')
        IN ('default', 'opus', 'sonnet', 'haiku', 'fable')`;

  for (const { id, alias } of sessions) {
    // Both walk the rows of the session's own agent newest first, through the
    // index, and stop at the first match. Claude Code writes `<synthetic>` on
    // messages no model wrote.
    const [message] = yield* sql<{ readonly position: number; readonly model: string }>`
      SELECT position, json_extract(event, '$.raw.payload.message.model') AS model
      FROM session_stream INDEXED BY session_stream_agent
      WHERE session_id = ${id} AND subagent_id IS NULL
        AND json_extract(event, '$.raw.source') = 'claude.sdk.message'
        AND json_extract(event, '$.raw.payload.message.model') <> '<synthetic>'
      ORDER BY position DESC
      LIMIT 1`;
    const results = yield* sql<{ readonly position: number; readonly model: string | null }>`
      SELECT last.position, used.key AS model
      FROM (
        SELECT position, json_extract(event, '$.raw.payload.modelUsage') AS usage
        FROM session_stream INDEXED BY session_stream_agent
        WHERE session_id = ${id} AND subagent_id IS NULL
          AND json_extract(event, '$.raw.source') = 'claude.sdk.message'
          AND json_extract(event, '$.raw.payload.type') = 'result'
        ORDER BY position DESC
        LIMIT 1
      ) AS last, json_each(last.usage) AS used`;

    const model = findExactModel(
      alias,
      message === undefined ? undefined : { position: message.position, models: [message.model] },
      results[0] === undefined
        ? undefined
        : {
            position: results[0].position,
            models: results.flatMap((row) => (row.model === null ? [] : [row.model])),
          },
    );
    if (model === undefined) continue;
    yield* sql`
      UPDATE sessions SET model_selection = json_set(model_selection, '$.model', ${model})
      WHERE id = ${id}`;
  }
});

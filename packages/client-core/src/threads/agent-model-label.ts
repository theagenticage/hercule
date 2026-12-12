/**
 * The short model label an agent row of the Thread Card draws beside its
 * mark (#1459). The mark says whose model an agent runs, not which one: a
 * thread on Opus and one on Sonnet both draw Claude's mark. So where two
 * agents behind one mark run different models, each row also names its model,
 * as short as still tells them apart: "Opus" beside "Sonnet", but "Opus 5.5"
 * beside "Opus 4.8". Where every agent behind a mark runs the same model, no
 * row names it, and the hover card always does.
 */

/** Returns `word` with its first letter in capitals, and "gpt" as "GPT". */
const capitalize = (word: string): string =>
  word === "gpt" ? "GPT" : word.charAt(0).toUpperCase() + word.slice(1);

/**
 * Returns a model's name as short as a row can draw it, from its catalog name
 * or, when the catalog has none, its raw id:
 *
 * - a qualifier in brackets at the end goes: "Sonnet 4.6 (Thinking)" is "Sonnet 4.6";
 * - a leading "Claude" goes, because Claude's mark already says it: pi's
 *   catalog names "Claude Sonnet 4", Claude Code's names "Sonnet 5.5";
 * - a raw id, all lower case, loses its vendor path, a leading "claude-" and
 *   a date at its end, and reads as words: "claude-haiku-4-5-20251001" is
 *   "Haiku 4.5", "anthropic/claude-opus-4" is "Opus 4", "gpt-6-luna" is "GPT-6 Luna".
 */
export const shortenModelName = (name: string): string => {
  const plain = name.replace(/\s*\([^)]*\)\s*$/, "").trim();
  if (!/^[a-z0-9.\-_/:]+$/.test(plain)) return plain.replace(/^claude\s+/i, "") || plain;
  const words = plain
    .slice(plain.lastIndexOf("/") + 1)
    .replace(/-\d{8}$/, "")
    .replace(/^claude-/, "")
    .replace(/(\d)-(?=\d)/g, "$1.")
    // "gpt-6" keeps its hyphen, as OpenAI writes "GPT-6".
    .replace(/^gpt-(?=\d)/, "gpt~")
    .split("-")
    .filter((word) => word !== "")
    .map(capitalize);
  return words.join(" ").replace(/^Gpt~/, "GPT-") || plain;
};

/** Returns the first word of a short model name, its family: "Sonnet" of "Sonnet 5.5". */
const readFamily = (short: string): string => short.split(" ")[0]!;

/**
 * Returns the label of each model in `models`, which run behind one mark,
 * keyed by model id: the family alone ("Opus", "Sonnet") when every model
 * has a family of its own, else the short name ("Opus 5.5", "Opus 4.8").
 * `nameOf` returns a model's display name (its catalog name, else its id).
 * Returns no label when the models are one model.
 */
export const labelModels = (
  models: readonly string[],
  nameOf: (model: string) => string,
): ReadonlyMap<string, string> => {
  const distinct = [...new Set(models)];
  if (distinct.length < 2) return new Map();
  const shorts = distinct.map((model) => shortenModelName(nameOf(model)));
  const families = new Set(shorts.map(readFamily));
  const byFamily = families.size === distinct.length;
  return new Map(
    distinct.map((model, index) => [model, byFamily ? readFamily(shorts[index]!) : shorts[index]!]),
  );
};

/** What `labelSiblingModels` reads of an agent row: the thread, its harness and model. */
export interface ModelledAgent {
  readonly sessionId: string;
  readonly model: string;
}

/**
 * Returns the model label of each of `agents` that draws the same mark as
 * another of them on another model, keyed by session id. `markOf` says which
 * mark an agent draws, as the screen resolves it: a harness can draw the mark
 * of its provider, as pi does, so two harnesses can share one mark and one
 * harness can draw several. The thread the user is in is not one of them:
 * its composer names its model, and counting it would label every row in the
 * common case of a lead on one model with helpers on another. Every one of
 * the work's other threads counts, the folded ones too, so unfolding or
 * folding them never adds or takes a label from a row on screen.
 */
export const labelSiblingModels = <T extends ModelledAgent>(
  agents: readonly T[],
  markOf: (agent: T) => string,
  nameOf: (agent: T) => string,
): ReadonlyMap<string, string> => {
  const labels = new Map<string, string>();
  const marks = agents.map(markOf);
  for (const mark of new Set(marks)) {
    const behind = agents.filter((_, index) => marks[index] === mark);
    const names = new Map(behind.map((agent) => [agent.model, nameOf(agent)]));
    const byModel = labelModels(
      behind.map((agent) => agent.model),
      (model) => names.get(model) ?? model,
    );
    for (const agent of behind) {
      const label = byModel.get(agent.model);
      if (label !== undefined) labels.set(agent.sessionId, label);
    }
  }
  return labels;
};

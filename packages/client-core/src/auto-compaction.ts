/**
 * What the System settings draw for `session.autoCompactTokenLimit`: the
 * context size at which a new session's harness compacts, which caps its
 * context. The web app and the desktop app both read this, so they offer the
 * same choices and the same note.
 */
import type { Harness } from "@hercule/contract";
import { joinNamesWithAnd } from "./join-names";

/** The caps the select offers, within the setting's bounds of 100,000 to 1,000,000 tokens. */
const PRESET_LIMITS = [100_000, 200_000, 300_000, 500_000, 1_000_000] as const;

/** One choice of the select. `limit` is the value saved: `null` for the harness default. */
export interface AutoCompactionChoice {
  readonly key: string;
  readonly label: string;
  readonly limit: number | null;
}

export interface AutoCompactionField {
  readonly choices: ReadonlyArray<AutoCompactionChoice>;
  readonly selectedKey: string;
  /**
   * Names the harnesses that compact at their own threshold whatever the
   * setting says, such as "Antigravity ignores the cap and compacts at its
   * own threshold.", or `null`
   * when every harness takes it.
   */
  readonly unsupportedNote: string | null;
}

/** Returns a token count as the select writes it: "200k tokens", or "1M tokens". */
const formatLimit = (limit: number): string =>
  limit % 1_000_000 === 0
    ? `${String(limit / 1_000_000)}M tokens`
    : `${String(Math.round(limit / 1000))}k tokens`;

const keyOf = (limit: number | null): string => (limit === null ? "default" : String(limit));

const toChoice = (limit: number | null): AutoCompactionChoice => ({
  key: keyOf(limit),
  label: limit === null ? "Harness default" : formatLimit(limit),
  limit,
});

/**
 * Returns the select for the stored cap: Harness default first, then the
 * presets from small to large. A stored cap that is no preset, such as one
 * set from the CLI, is offered too, in its place by size, so the select
 * never shows a value other than the one saved. The note names the
 * harnesses that declare `autoCompactTokenLimit: "unsupported"`.
 */
export const buildAutoCompactionField = (
  stored: number | null | undefined,
  harnesses: ReadonlyArray<Pick<Harness, "displayName" | "declared">>,
): AutoCompactionField => {
  const limit = stored ?? null;
  const limits = [...new Set<number>([...PRESET_LIMITS, ...(limit === null ? [] : [limit])])].sort(
    (a, b) => a - b,
  );
  const unsupported = harnesses
    .filter((harness) => harness.declared.autoCompactTokenLimit === "unsupported")
    .map((harness) => harness.displayName);
  return {
    choices: [toChoice(null), ...limits.map(toChoice)],
    selectedKey: keyOf(limit),
    unsupportedNote:
      unsupported.length === 0
        ? null
        : unsupported.length === 1
          ? `${unsupported[0]!} ignores the cap and compacts at its own threshold.`
          : `${joinNamesWithAnd(unsupported)} ignore the cap and compact at their own threshold.`,
  };
};

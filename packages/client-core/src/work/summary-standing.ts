/**
 * The words of the details pane's "where it stands": the summary's text and
 * the quiet line under it that says how old it is, or why there is none.
 */
import type { TextGenerationStatus, WorkCard } from "@hercule/contract";
import { describeAge } from "../threads/age";
import { PENDING_SUMMARY_WORDS } from "./card-words";

/** What the pane shows for where a Task stands. */
export interface SummaryStanding {
  /** The text of "where it stands", or `null` when there is none to show. */
  readonly standing: string | null;
  /** The quiet line under it, or `null` when there is nothing to say. */
  readonly note: string | null;
  /** True when the note is about Text Generation, so the pane links it to that setting. */
  readonly linksToTextGeneration: boolean;
}

/**
 * Describes where a Task stands from its card's `summary` and `summaryDue`,
 * as of `now`.
 *
 * - A summary: its standing text, and the note "Written 12 minutes ago", with
 *   " · newer work since" when the summary is stale.
 * - No summary, one is due, and Text Generation can run: the note "Writing a
 *   summary".
 * - No summary and none due, while Text Generation can run: no note, because
 *   nothing is coming until the Task's work changes.
 * - No summary, and Text Generation is off or cannot run
 *   (`textGeneration.unavailableReason` is set): the note "Summaries are
 *   off", linked to the setting.
 * - A stale summary while Text Generation is off or cannot run: the note
 *   gains " · summaries are off", linked to the setting, because it will not
 *   catch up until the user turns Text Generation on.
 *
 * `textGeneration` is `undefined` until the controller has been read. Then
 * nothing is promised and nothing is said to be off: a Task with no summary
 * has no note, and a stale summary has no " · summaries are off".
 *
 * The note is never an error: a stale or missing summary is quiet.
 */
export const describeSummaryStanding = (
  { summary, summaryDue }: Pick<WorkCard, "summary" | "summaryDue">,
  now: Date,
  textGeneration: Pick<TextGenerationStatus, "unavailableReason"> | undefined,
): SummaryStanding => {
  const off = textGeneration !== undefined && textGeneration.unavailableReason !== null;
  if (summary === undefined) {
    const coming = textGeneration !== undefined && !off && summaryDue;
    return {
      standing: null,
      note: off ? "Summaries are off" : coming ? PENDING_SUMMARY_WORDS : null,
      linksToTextGeneration: off,
    };
  }
  const written = `Written ${describeAge(summary.generatedAt, now)}`;
  const standing = summary.standing.trim() === "" ? null : summary.standing;
  if (!summary.stale) return { standing, note: written, linksToTextGeneration: false };
  return {
    standing,
    note: `${written} · newer work since${off ? " · summaries are off" : ""}`,
    linksToTextGeneration: off,
  };
};

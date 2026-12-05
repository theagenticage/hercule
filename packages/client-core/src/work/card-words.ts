/**
 * The words a card carries: the stage names, the line that says a run failed,
 * the second line a card shows (what broke, what a Thread asks, what its
 * agent said last while it works, or the Task's summary), and the name a
 * screen reader reads for a card.
 */
import type { WorkCard } from "@hercule/contract";
import { describeDeskAge } from "../desk/age";
import { dropClosingFullStops } from "../text";
import { describeCardBlockers } from "./card-state";
import { STAGE_NAMES } from "./stage-names";

export { STAGE_NAMES };

/**
 * Returns the cause on one line, without a closing full stop (the line adds
 * its own), or `undefined` when nothing is left.
 */
const cleanCause = (cause: string): string | undefined =>
  dropClosingFullStops(cause.replace(/\s+/g, " ").trim()) || undefined;

/**
 * Returns the line a failed card shows: "Review PR failed: the branch changed
 * mid-run." with a cause, and "Review PR failed." without one. A cause that
 * spans several lines is joined into one.
 */
const describeCardFailure = (failure: NonNullable<WorkCard["failure"]>): string => {
  const cause = cleanCause(failure.cause);
  return `${failure.workflowName} failed${cause === undefined ? "" : `: ${cause}`}.`;
};

/** The words shown for a question the agent asked with no text. */
export const BLANK_QUESTION_WORDS = "Has a question";

/**
 * Returns the words a card shows for its open question: the question itself,
 * or `BLANK_QUESTION_WORDS` when the agent asked an empty one or one of only
 * whitespace.
 */
const describeCardQuestion = (question: NonNullable<WorkCard["openQuestion"]>): string =>
  question.text.trim() === "" ? BLANK_QUESTION_WORDS : question.text;

/** The words a card, and the details pane's note, show while the Task's first summary is coming. */
export const PENDING_SUMMARY_WORDS = "Writing a summary";

/** What a screen reader reads for a card whose summary is not written yet. */
const PENDING_SUMMARY_READING = "Summary being written";

/**
 * A card as the board draws it: the card as read, plus the words of the
 * answer the user gave to its question while that answer is held. Only
 * `showHeldAnswers` sets `heldAnswer`.
 */
export type ShownWorkCard = WorkCard & {
  /** What the user answered, as `You said: “Ship it”.`, until the controller accepts or refuses it. */
  readonly heldAnswer?: string;
};

/**
 * The line under a card's title, and how it reads:
 *
 * - `failed`: what broke.
 * - `question`: what a Thread asks.
 * - `blocked`: what the card waits on.
 * - `working`: the first line of what the card's working agent said last.
 * - `summary`: the Task's summary line, or the words of the answer given to
 *   its question while that answer is held.
 * - `pending`: no summary has been written yet, and one is coming.
 */
export interface CardSecondLine {
  readonly text: string;
  readonly tone: "failed" | "question" | "blocked" | "working" | "summary" | "pending";
}

/**
 * Returns the second line of `card`, or `null` when the card has none. What
 * broke takes the line first, then what a Thread asks, then the answer the
 * user gave that is still held (`You said: “Ship it”.`), then what a blocked
 * card waits on (`Waits on Add a refund button.`), then, while a session of
 * the Task works, the first line of what its agent said last
 * (`workingMessage`), then the summary line, then "Writing a summary" for a
 * Task whose first summary is coming. A summary draws the same whether it is
 * stale or not, and it is never shown beside a failure, a question, a
 * blocker or a working agent's line. When the work stops, the card has no
 * `workingMessage` and the summary line comes back.
 *
 * A summary is coming only when the Task's summary is due (`summaryDue`) and
 * `canWriteSummaries`, which says whether Text Generation can run. Otherwise
 * a card with no summary has no second line rather than promising one. A
 * card has no second line either when its summary has a blank line.
 */
export const chooseCardSecondLine = (
  card: ShownWorkCard,
  canWriteSummaries: boolean,
): CardSecondLine | null => {
  if (card.failure !== undefined) {
    return { text: describeCardFailure(card.failure), tone: "failed" };
  }
  if (card.openQuestion !== undefined) {
    return { text: describeCardQuestion(card.openQuestion), tone: "question" };
  }
  if (card.heldAnswer !== undefined) return { text: card.heldAnswer, tone: "summary" };
  const blockers = describeCardBlockers(card);
  if (blockers !== null) return { text: `${blockers.words}.`, tone: "blocked" };
  if (card.workingMessage !== undefined) return { text: card.workingMessage, tone: "working" };
  if (card.summary === undefined) {
    return canWriteSummaries && card.summaryDue
      ? { text: PENDING_SUMMARY_WORDS, tone: "pending" }
      : null;
  }
  const line = card.summary.line.trim();
  return line === "" ? null : { text: line, tone: "summary" };
};

/**
 * Returns the name a screen reader reads for a card, in this order: the
 * title, what broke, what it asks, what it waits on, the stage, what its
 * working agent said last or else the summary, the age. What broke comes
 * before what it asks because a failure outranks everything else on a card.
 * The agent's line and the summary are read only where the card shows them:
 * not beside a failure, a question or a blocker. A Task whose first summary
 * is coming reads "Summary being written" (see `chooseCardSecondLine`).
 * `now` is a parameter so a test can fix it.
 */
export const describeCardForReader = (
  card: ShownWorkCard,
  now: Date,
  canWriteSummaries: boolean,
): string => {
  const failure = card.failure === undefined ? [] : [describeCardFailure(card.failure)];
  const question = card.openQuestion === undefined ? [] : [describeCardQuestion(card.openQuestion)];
  const blockers = describeCardBlockers(card)?.words;
  const secondLine = chooseCardSecondLine(card, canWriteSummaries);
  const summary =
    secondLine?.tone === "pending"
      ? [PENDING_SUMMARY_READING]
      : secondLine?.tone === "summary" || secondLine?.tone === "working"
        ? [secondLine.text]
        : [];
  return [
    card.title,
    ...failure,
    ...question,
    ...(blockers === undefined ? [] : [blockers]),
    STAGE_NAMES[card.stage],
    ...summary,
    describeDeskAge(card.lastActivityAt, now),
  ].join(", ");
};

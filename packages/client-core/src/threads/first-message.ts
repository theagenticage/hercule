/**
 * Decides which message is the session's first, the only one whose entity
 * block is read apart from the user's words. The controller appends an
 * entity block only when it spawns a session, and that spawn is always the
 * session's first input. Any later message keeps its entity block as words:
 * an agent could otherwise hide text behind the fold, or make the app read
 * the ids of things it chose, by typing a block into a message to itself. A
 * subagent's brief is written by its parent agent, so a subagent has no such
 * message.
 *
 * A review block, which carries Review Comments with any message the user
 * sends, is read apart from the words of every message. Its fold shows what
 * the block says, comment by comment, so it hides nothing an agent could
 * slip past the user.
 *
 * The artifact line, which names the Artifact Revision whose page sent a
 * message, is read apart from the words of every message too. A message
 * still sending holds its words alone, so its artifact comes from the
 * input's `context`.
 *
 * The thread's turns, its blocks and the messages still sending all decide
 * here, so they never read a block differently.
 */
import { splitPromptContext, type Input, type TranscriptRow } from "@hercule/contract";
import { readJsonObject } from "../json-shape";
import type { AgentState } from "./agent-state";
import { readMessageInputId } from "./queued-inputs";
import type { TranscriptExtent } from "./transcript";
import type { ThreadUserMessage } from "./turns";

type ItemStarted = Extract<TranscriptRow["event"], { _tag: "item.started" }>;

/** The fields of a `ThreadUserMessage` that come from the text that was sent. */
export type SentText = Pick<ThreadUserMessage, "text" | "context" | "review" | "artifact">;

/** What separates a block from the words before it. */
const BLOCK_SEPARATOR = "\n\n";

/**
 * Splits the text of a sent message into the user's words (`text`), the
 * entity block the controller appended to the session's first message
 * (`context`), and the review block or the artifact line it appended to any
 * message (`review`, `artifact`), when there is one. With `isFirstMessage`
 * false, an entity block stays in the words.
 */
export const splitSentText = (sentText: string, isFirstMessage: boolean): SentText => {
  const { words, context, review, artifact } = splitPromptContext(sentText);
  // An artifact's message is the words its page sent and the line, nothing else.
  if (artifact !== undefined) return { text: words, artifact };
  const reviewed = review === undefined ? {} : { review };
  if (isFirstMessage)
    return { text: words, ...(context === undefined ? {} : { context }), ...reviewed };
  if (review === undefined) return { text: sentText };
  // The block ends the text, after a blank line or as the whole text.
  const before = sentText.slice(0, sentText.length - review.text.length);
  return {
    text: before.endsWith(BLOCK_SEPARATOR) ? before.slice(0, -BLOCK_SEPARATOR.length) : before,
    review,
  };
};

/** Returns the `item.started` event of the first `user_message` in `rows`, or `undefined` when there is none. */
const findFirstUserMessage = (rows: readonly TranscriptRow[]): ItemStarted | undefined => {
  const first = rows.find(
    ({ event }) => event._tag === "item.started" && event.kind === "user_message",
  )?.event;
  return first?._tag === "item.started" ? first : undefined;
};

/**
 * Returns the item id of the session's first message in `rows`, whoever sent
 * it. Returns `undefined` when `rows` hold no message yet, and always for a
 * subagent.
 */
export const findFirstMessageItemId = (
  rows: readonly TranscriptRow[],
  agent: AgentState,
): string | undefined => (agent.isSubagent ? undefined : findFirstUserMessage(rows)?.itemId);

/**
 * Splits the text of each input in `sending`, the messages still on their way
 * into the session (oldest first), and returns the results in the same order.
 * Only the oldest one can be the session's first message, and only when the
 * transcript `rows` are whole (`extent`): the latest turns alone come long
 * after the session's first input, and what they hold says nothing of it. It
 * is, when:
 *
 * - the transcript `rows` hold no message yet: the first input of a session
 *   is carried by its start, so it is still sending until its message reaches
 *   the transcript; or
 * - the transcript's first message carries no input id
 *   (`readMessageInputId`), because an older runner reported it, and has the
 *   same text: with no id, the input stays sending for a moment after its
 *   message reached the transcript. Folding it shows nothing the transcript's
 *   own copy, already split, does not show. A message that carries an id is
 *   this input's only when the id is the input's, never because the words
 *   match: a later input with the same words keeps its block as words.
 *
 * An input sent from an artifact's page carries that artifact as `artifact`.
 */
export const splitSendingTexts = (
  rows: readonly TranscriptRow[],
  sending: readonly Input[],
  extent: TranscriptExtent = "whole",
): readonly SentText[] => {
  const first = findFirstUserMessage(rows);
  const firstInputId = first === undefined ? undefined : readMessageInputId(first.detail);
  const firstText = first === undefined ? undefined : readJsonObject(first.detail)?.text;
  const isFirstMessage = (input: Input): boolean =>
    first === undefined ||
    (firstInputId === undefined ? input.text === firstText : input.id === firstInputId);
  return sending.map((input, index) => {
    const split = splitSentText(
      input.text,
      index === 0 && extent === "whole" && isFirstMessage(input),
    );
    const sentFrom = input.context?.find((reference) => reference.kind === "artifact");
    // The controller writes the title into the stored reference, so a stored input has one.
    if (sentFrom?.title === undefined) return split;
    const { artifactId, revision, title } = sentFrom;
    return { ...split, artifact: { artifactId, revision, title } };
  });
};

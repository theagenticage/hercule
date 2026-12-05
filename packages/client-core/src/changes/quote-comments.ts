/**
 * The writes that add an outside review thread to the next message (spec 17
 * §Change views, Review Comments): a Review Comment that quotes the thread
 * is created, kept `open`, and then included, two writes with one failure
 * between them to name.
 */
import type { ReviewComment, ReviewCommentCreateInput } from "@hercule/contract";
import type { HerculeClient } from "../client";
import type { QuoteAllStep } from "./review-threads";

/** What the user reads when the quote was saved but could not join the message. */
const QUOTE_NOT_ADDED = "Quote saved. Couldn't add it to the message.";

/** Includes the comment `id` in the user's next message and returns it. */
const includeComment = (client: HerculeClient, id: string): Promise<ReviewComment> =>
  client.reviewComment.update({ params: { id }, payload: { state: "included" } });

/**
 * Creates the comment `payload` for the thread `owner` and includes it, also
 * when the controller answers with an `open` one that already quotes the
 * same thread. When the include fails the comment stays, `open`: this fails
 * with `QUOTE_NOT_ADDED`, and a retry includes that comment by its id
 * (`writeQuoteStep`) rather than creating it again.
 */
export const createQuoteComment = async (
  client: HerculeClient,
  owner: string,
  payload: ReviewCommentCreateInput,
): Promise<ReviewComment> => {
  const created = await client.reviewComment.create({ params: { id: owner }, payload });
  if (created.state !== "open") return created;
  try {
    return await includeComment(client, created.id);
  } catch (cause) {
    throw new Error(QUOTE_NOT_ADDED, { cause });
  }
};

/**
 * Writes one step of "Add all to message" (`planQuoteAll`) for the thread
 * `owner`: the include of the open comment that already quotes a thread, or
 * the creation of the quote for the thread's `create` payload. Returns the
 * comment as the controller answered.
 */
export const writeQuoteStep = (
  client: HerculeClient,
  owner: string,
  step: QuoteAllStep,
): Promise<ReviewComment> =>
  "include" in step
    ? includeComment(client, step.include)
    : createQuoteComment(client, owner, step.create);

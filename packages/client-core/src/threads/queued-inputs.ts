/**
 * Where a thread's view draws the session's queued inputs, and what it offers
 * on them. A queued input is not always waiting: the controller may already
 * have handed it to the runner. The view draws what the user expects at Send,
 * not the row's raw status, so a message that goes straight into the session
 * is never shown as queued.
 */
import type { Input, Session, TranscriptRow } from "@hercule/contract";
import { canSteerOrCancelQueuedInputs } from "../assistants/conversation";
import { readJsonObject } from "../json-shape";

/** A session's queued inputs, split by where the thread's view draws them. */
export interface QueuedInputPlaces {
  /** The inputs that wait for the running turn to end, oldest first. The queue above the composer shows them. */
  readonly waiting: readonly Input[];
  /** The inputs on their way into the session, oldest first. The transcript shows them as being sent. */
  readonly sending: readonly Input[];
}

/**
 * Splits a session's queued inputs by where the thread's view draws them.
 * `inputs` are the session's inputs, oldest first, and any that is not
 * `queued` is left out.
 *
 * An input is sending in two cases:
 *
 * - the controller has handed it to the runner (its `sentAt` is set), on the
 *   idle path, in a start or in a steer;
 * - the session waits to start, and the input is its oldest one that has not
 *   been handed over: the start carries that input.
 *
 * The controller refuses to steer or cancel either one, and the message goes
 * straight in as soon as the session runs. Every other queued input waits
 * for the running turn to end.
 */
export const splitQueuedInputs = (
  session: Session,
  inputs: readonly Input[],
): QueuedInputPlaces => {
  const queued = inputs.filter((input) => input.status === "queued");
  const carriedByStart =
    session.status === "queued" ? queued.find((input) => input.sentAt === null) : undefined;
  return {
    waiting: queued.filter((input) => input.sentAt === null && input !== carriedByStart),
    sending: queued.filter((input) => input.sentAt !== null || input === carriedByStart),
  };
};

/**
 * Returns the id of the Queued Input a `user_message` delivered, from its
 * detail's `inputId`. Returns `undefined` for a message no Queued Input stands
 * behind, such as an answer to a question, and for every message a runner
 * older than the field reported.
 */
export const readMessageInputId = (detail: unknown): string | undefined => {
  const inputId = readJsonObject(detail)?.inputId;
  return typeof inputId === "string" && inputId !== "" ? inputId : undefined;
};

/**
 * Returns the inputs of `sending` (`QueuedInputPlaces.sending`) whose message
 * the transcript `rows` do not hold yet. The message of an input reaches the
 * transcript before the input reads `delivered`, so without this the thread
 * would draw the message twice for a moment: once from the transcript and
 * once as sending.
 *
 * A message names its input by id (`readMessageInputId`), never by text, so
 * two inputs with the same words are told apart. A message with no id, from
 * an older runner, removes nothing: its input shows as sending until it reads
 * `delivered`, as before the id existed.
 *
 * Returns `sending` itself when it removes nothing, so a memoized list keeps
 * its identity. Reads no row when nothing is sending, and otherwise reads the
 * rows from the newest back, stopping once every input is found: a message
 * on its way lands at the end of the transcript.
 */
export const dropInputsInTranscript = (
  sending: readonly Input[],
  rows: readonly TranscriptRow[],
): readonly Input[] => {
  if (sending.length === 0) return sending;
  const notFound = new Set(sending.map((input) => input.id));
  for (let index = rows.length - 1; index >= 0 && notFound.size > 0; index--) {
    const { event } = rows[index]!;
    if (event._tag !== "item.started" || event.kind !== "user_message") continue;
    const inputId = readMessageInputId(event.detail);
    if (inputId !== undefined) notFound.delete(inputId);
  }
  return notFound.size === sending.length
    ? sending
    : sending.filter((input) => notFound.has(input.id));
};

/**
 * Checks whether the queue offers Steer on the session's waiting inputs.
 * Only a busy session has a turn to steer an input into, and a session that
 * answers an assistant's conversation offers neither Steer nor Cancel (see
 * `canSteerOrCancelQueuedInputs`).
 */
export const canSteerQueuedInputs = (session: Session): boolean =>
  session.status === "busy" && canSteerOrCancelQueuedInputs(session);

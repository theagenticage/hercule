/**
 * What a thread whose workspace could not be made still has to show. Such a
 * thread never reached a runner, so its transcript holds no message of the
 * user's, only the exit. The controller keeps what the user sent: it cancels
 * each waiting input with the runner's error as its reason, and writes the
 * same error on the exit row. These functions find that case and those
 * inputs, so a screen can show the user what was never sent, and why.
 */
import type { Input, TranscriptRow } from "@hercule/contract";
import type { ErrorBlock, ThreadBlock, UserBlock } from "./blocks";
import { splitSendingTexts } from "./first-message";
import { readInputSender } from "./sender";

/** A thread's workspace that could not be made, as its exit row tells it. */
export interface WorkspaceFailure {
  /** The runner's error, or null when it gave none. */
  readonly message: string | null;
  readonly at: string;
}

/**
 * Returns the workspace failure that ended a thread before any message of
 * the user's reached it, or null for any other thread. `rows` are the
 * thread's transcript rows. A thread whose transcript holds a user message
 * reached a runner, so a later exit with `workspace_failed` is not this case.
 */
export const findWorkspaceFailure = (rows: readonly TranscriptRow[]): WorkspaceFailure | null => {
  let failure: WorkspaceFailure | null = null;
  for (const { event } of rows) {
    if (event._tag === "item.started" && event.kind === "user_message") return null;
    if (event._tag === "session.exited" && event.reason === "workspace_failed") {
      failure = { message: event.message ?? null, at: event.at };
    }
  }
  return failure;
};

/**
 * Returns the inputs `failure` left unsent, in the order of `inputs`: the
 * cancelled ones whose reason is the failure's message, because the
 * controller cancels every input still waiting with that message. An input
 * the user cancelled by hand has no such reason, so it is left out. With no
 * message, nothing tells the two apart, and none is returned.
 */
export const pickUnsentInputs = (
  inputs: readonly Input[],
  failure: WorkspaceFailure,
): readonly Input[] =>
  failure.message === null
    ? []
    : inputs.filter((input) => input.status === "cancelled" && input.reason === failure.message);

/** Returns the sentence that says why a thread's workspace could not be made, with the runner's error when it gave one. */
export const describeWorkspaceFailure = (failure: WorkspaceFailure): string =>
  failure.message === null
    ? "The thread's workspace could not be made."
    : `The thread's workspace could not be made: ${failure.message}`;

/**
 * Returns `blocks` followed by a message per input in `unsent`, marked
 * `unsent`, then an error block that says why they were not sent. `unsent`
 * are the inputs `pickUnsentInputs` returned for `failure`, oldest first,
 * and `rows` the thread's transcript rows, which decide how the first
 * message's text splits, as for a message still sending.
 */
export const appendUnsentMessages = (
  blocks: readonly ThreadBlock[],
  rows: readonly TranscriptRow[],
  failure: WorkspaceFailure,
  unsent: readonly Input[],
): readonly ThreadBlock[] => {
  const sentTexts = splitSendingTexts(rows, unsent);
  const messages = unsent.map((input, index): UserBlock => {
    const senderSessionId = readInputSender(input);
    return {
      kind: "user",
      key: `unsent:${input.id}`,
      itemId: input.id,
      ...sentTexts[index]!,
      attachments: input.attachments,
      skills: [],
      steered: false,
      ...(senderSessionId === undefined ? {} : { senderSessionId }),
      at: input.createdAt,
      unsent: true,
    };
  });
  const reason: ErrorBlock = {
    kind: "error",
    key: "workspace-failed",
    message: describeWorkspaceFailure(failure),
    at: failure.at,
  };
  return [...blocks, ...messages, reason];
};

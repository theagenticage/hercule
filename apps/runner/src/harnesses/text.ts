/**
 * Prepares text from a harness for the protocol: truncates it to the lengths
 * the protocol accepts. It lives in one module because two adapters truncating the same
 * vendor string to different lengths, or one not truncating at all, would
 * produce a frame the runner cannot encode, and the runner drops an event it
 * cannot encode.
 */
import {
  MAX_FACT_LENGTH,
  MAX_MESSAGE_LENGTH,
  MAX_PROPOSED_CHANGES,
  type ProposedChange,
} from "@hercule/protocol";

/**
 * Returns `value` unchanged when it fits in `maxLength` UTF-16 code units, and
 * otherwise its start ended with `…`, at most `maxLength` code units in all.
 * The cut never splits a surrogate pair: an emoji cut in half would leave a
 * lone surrogate, which a surface draws as garbage.
 */
export const truncateWithMarker = (value: string, maxLength: number): string => {
  if (value.length <= maxLength) return value;
  const kept = value.slice(0, maxLength - 1);
  const last = kept.charCodeAt(kept.length - 1);
  const isHighSurrogate = last >= 0xd800 && last <= 0xdbff;
  return `${isHighSurrogate ? kept.slice(0, -1) : kept}…`;
};

/**
 * Truncates a short value, such as an id, a name, a version or a path, to
 * `MAX_FACT_LENGTH`, ending it with `…` when it was cut. The marker matters: a
 * cut value read as complete misleads the user, as a cut path can name a
 * different file than the one the agent reads.
 */
export const truncateFact = (value: string): string => truncateWithMarker(value, MAX_FACT_LENGTH);

/**
 * Truncates free text a harness wrote to `MAX_MESSAGE_LENGTH`, ending it with
 * `…` when it was cut. The marker matters: a user who reads a truncated command
 * as complete would approve something other than what runs.
 */
export const truncateMessage = (value: string): string =>
  truncateWithMarker(value, MAX_MESSAGE_LENGTH);

/**
 * Returns a field Claude sent as text. Throws when it is anything else, so
 * the caller shows the message or block as an `unknown` item instead of passing
 * a list or an object on as the text of an event. `what` names the field for the
 * log line that reports the failure.
 */
export const requireText = (value: unknown, what: string): string => {
  if (typeof value !== "string") throw new Error(`${what} is not text`);
  return value;
};

/**
 * Returns the error's message, truncated to fit a `Fact`. An `Error` can have an
 * empty message, which a `Fact` does not accept, so an empty message is
 * replaced with a fixed one.
 */
export const describeErrorAsFact = (error: unknown): string => {
  const said = truncateFact(error instanceof Error ? error.message : String(error));
  return said === "" ? "the harness failed with an empty error message" : said;
};

/** A change a harness proposes to a file, as its request states it, before it is bounded. */
export interface StatedChange {
  readonly path: string;
  readonly oldText?: string;
  readonly newText: string;
  readonly replaceAll?: true;
}

/**
 * Returns the detail fields a `file_change_approval` carries for the changes
 * a harness stated: the first `MAX_PROPOSED_CHANGES`, each path and text cut
 * to the protocol's bounds, and `changesTruncated` when anything was left out
 * or cut, so the card says it shows only part of the change. No change gives
 * no field.
 */
export const boundProposedChanges = (
  stated: ReadonlyArray<StatedChange>,
): { readonly changes?: ReadonlyArray<ProposedChange>; readonly changesTruncated?: true } => {
  if (stated.length === 0) return {};
  let truncated = stated.length > MAX_PROPOSED_CHANGES;
  const changes = stated.slice(0, MAX_PROPOSED_CHANGES).map((change): ProposedChange => {
    const path = truncateFact(change.path);
    const newText = truncateMessage(change.newText);
    const oldText = change.oldText === undefined ? undefined : truncateMessage(change.oldText);
    if (path !== change.path || newText !== change.newText || oldText !== change.oldText) {
      truncated = true;
    }
    return {
      path,
      ...(oldText === undefined ? {} : { oldText }),
      newText,
      ...(change.replaceAll === true ? { replaceAll: true } : {}),
    };
  });
  return { changes, ...(truncated ? { changesTruncated: true } : {}) };
};

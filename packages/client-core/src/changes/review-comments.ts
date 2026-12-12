/**
 * What a client draws of Review Comments (spec 17 §Change views, Review
 * Comments): the comments of a checkout and of a file, their lines in words,
 * the composer's chips and what taking one off a message does, the context a
 * message sends them with, and the order the keys step through. Where a
 * comment sits on a diff is review-placement.ts's, and what an outside
 * review thread quotes is review-threads.ts's, which only the diffs need,
 * so the composer's chips do not carry them: this module reads no patch.
 */
import {
  MAX_REVIEW_COMMENTS_PER_INPUT,
  type Input,
  type ReviewComment,
  type ReviewCommentContextReference,
} from "@hercule/contract";
import type { HerculeClient } from "../client";
import { isNotFound, readErrorMessage } from "../errors";

/**
 * Returns the comments of `comments` that the Changes surface of the
 * checkout `checkoutId` draws: those on its diff, never a dismissed one, in
 * the order they were written.
 */
export const listCheckoutComments = (
  comments: readonly ReviewComment[],
  checkoutId: string,
): readonly ReviewComment[] =>
  comments.filter(
    (comment) =>
      comment.anchor.kind === "workspaceDiff" &&
      comment.anchor.checkoutId === checkoutId &&
      comment.state !== "dismissed",
  );

/** Checks whether the user wrote a comment, rather than a session. */
export const isOwnComment = (comment: Pick<ReviewComment, "createdBy">): boolean =>
  comment.createdBy === "user";

/**
 * Checks whether a comment waits on the user: a finding, a comment a session
 * wrote, that is `open`. The user's own `open` comments are kept on the
 * diff, and nothing waits on the user for them.
 */
export const waitsOnUser = (comment: Pick<ReviewComment, "state" | "createdBy">): boolean =>
  comment.state === "open" && !isOwnComment(comment);

/** Returns a comment's lines in words: `12` for one line, `12–14` for several. */
export const describeCommentLines = (
  anchor: Pick<ReviewComment["anchor"], "startLine" | "endLine">,
): string =>
  anchor.startLine === anchor.endLine
    ? String(anchor.startLine)
    : `${String(anchor.startLine)}–${String(anchor.endLine)}`;

/**
 * Returns what a comment form calls the lines it is for, to follow "Comment
 * on": `line 44`, or `lines 43 to 48`, with ` (old side)` after it for lines
 * of the old side.
 */
export const describeCommentRange = (
  lines: Pick<ReviewComment["anchor"], "side" | "startLine" | "endLine">,
): string => {
  const which =
    lines.startLine === lines.endLine
      ? `line ${String(lines.startLine)}`
      : `lines ${String(lines.startLine)} to ${String(lines.endLine)}`;
  return lines.side === "old" ? `${which} (old side)` : which;
};

/** Returns where a comment is, short: its file's name and its lines, such as `checkout.ts:12–14`. */
export const describeCommentPlace = (
  anchor: Pick<ReviewComment["anchor"], "path" | "startLine" | "endLine">,
): string =>
  `${anchor.path.slice(anchor.path.lastIndexOf("/") + 1)}:${describeCommentLines(anchor)}`;

/**
 * Returns the folders of a comment's file: `src/app` for `src/app/cart.ts`,
 * and an empty string for a file at the root.
 */
export const describeCommentFolder = (path: string): string =>
  path.slice(0, Math.max(path.lastIndexOf("/"), 0));

/**
 * Returns the comments that go with the user's next message, the composer's
 * chips, in the order they were included.
 */
export const listIncludedComments = (
  comments: readonly ReviewComment[],
): readonly ReviewComment[] =>
  comments
    .filter((comment) => comment.state === "included")
    .toSorted((a, b) => a.updatedAt.localeCompare(b.updatedAt));

/**
 * Returns the comments the keys n and p step through: those not sent yet, in
 * the order of `paths`, the files as the surface lists them, then by line.
 * A comment on a file the list does not hold is left out.
 */
export const orderSteppedComments = (
  comments: readonly ReviewComment[],
  paths: readonly string[],
): readonly ReviewComment[] => {
  const order = new Map(paths.map((path, index) => [path, index]));
  return comments
    .filter((comment) => comment.state !== "sent" && order.has(comment.anchor.path))
    .toSorted(
      (a, b) =>
        order.get(a.anchor.path)! - order.get(b.anchor.path)! ||
        a.anchor.startLine - b.anchor.startLine,
    );
};

/**
 * Checks whether `held` is newer than `answer`, an answer about the same
 * comment that arrived late: changed after it, or sent, which no update
 * undoes. A live read that saw a comment sent then wins over the answer to
 * an update made before the send.
 */
const isNewerThan = (held: ReviewComment, answer: ReviewComment): boolean =>
  (held.state === "sent" && answer.state !== "sent") ||
  Date.parse(held.updatedAt) > Date.parse(answer.updatedAt);

/**
 * Returns `comments`, a session's comments as the app reads them, with
 * `comment` as an answer of the controller just gave it: in its place, or
 * last when it is new. A dismissed comment leaves the list, which holds none.
 * An answer older than the comment the list holds changes nothing
 * (`isNewerThan`).
 */
export const putReviewComment = (
  comments: readonly ReviewComment[],
  comment: ReviewComment,
): readonly ReviewComment[] => {
  const held = comments.find((each) => each.id === comment.id);
  if (held !== undefined && isNewerThan(held, comment)) return comments;
  const others = comments.filter((each) => each.id !== comment.id);
  if (comment.state === "dismissed") return others;
  return others.length === comments.length
    ? [...comments, comment]
    : comments.map((each) => (each.id === comment.id ? comment : each));
};

/** Returns the `context` of a `session.input` that sends `comments` with the message: none for none. */
export const buildReviewContext = (
  comments: readonly Pick<ReviewComment, "id">[],
): { readonly context?: readonly ReviewCommentContextReference[] } =>
  comments.length === 0
    ? {}
    : { context: comments.map((comment) => ({ kind: "reviewComment", commentId: comment.id })) };

/** Returns `comments` by the path of the file they are on, each file's in the order given. */
export const groupCommentsByPath = (
  comments: readonly ReviewComment[],
): ReadonlyMap<string, readonly ReviewComment[]> => {
  const byPath = new Map<string, ReviewComment[]>();
  for (const comment of comments) {
    const list = byPath.get(comment.anchor.path);
    if (list === undefined) byPath.set(comment.anchor.path, [comment]);
    else list.push(comment);
  }
  return byPath;
};

/**
 * Returns the comments of `comments` on a file `paths` does not list, such
 * as a file whose changes were undone: the surface lists them on their own,
 * so none waits where nobody can see it.
 */
export const listUnlistedComments = (
  comments: readonly ReviewComment[],
  paths: readonly string[],
): readonly ReviewComment[] => {
  const listed = new Set(paths);
  return comments.filter((comment) => !listed.has(comment.anchor.path));
};

/**
 * Returns the ids of the Review Comments `input` carries, in order; none for
 * an input that carries none.
 */
export const listCarriedCommentIds = (input: Pick<Input, "context">): readonly string[] =>
  (input.context ?? []).flatMap((reference) =>
    reference.kind === "reviewComment" ? [reference.commentId] : [],
  );

/**
 * Returns how many of `included` a message cannot carry: those past
 * `MAX_REVIEW_COMMENTS_PER_INPUT`, the most one `session.input` takes. None
 * while it can carry them all.
 */
export const countCommentsOverLimit = (included: readonly unknown[]): number =>
  Math.max(0, included.length - MAX_REVIEW_COMMENTS_PER_INPUT);

/**
 * Returns what "Add kept comments" does for the thread's `comments`, oldest
 * first as the thread holds them: `kept`, how many of the user's own words
 * wait, `open` comments the user wrote (never a session's finding, nor a
 * quote of an outside thread, which its thread's card adds), and `add`, the
 * oldest of them that fit in the message beside those already included, up to
 * `MAX_REVIEW_COMMENTS_PER_INPUT`. Nothing is added for fewer than two kept
 * comments: one is left to its card's "Add to message". The button names
 * `add.length` of `kept`.
 */
export const planIncludeKept = (
  comments: readonly ReviewComment[],
): { readonly kept: number; readonly add: readonly ReviewComment[] } => {
  const kept = comments.filter(
    (comment) => comment.state === "open" && isOwnComment(comment) && comment.origin === undefined,
  );
  const room = Math.max(
    0,
    MAX_REVIEW_COMMENTS_PER_INPUT -
      comments.filter((comment) => comment.state === "included").length,
  );
  return { kept: kept.length, add: kept.length < 2 ? [] : kept.slice(0, room) };
};

/**
 * Checks whether the composer's review row shows for the thread's
 * `comments`: for a chip, or for "Add kept comments" (`planIncludeKept`)
 * when nothing is included yet.
 */
export const showsReviewRow = (comments: readonly ReviewComment[]): boolean =>
  listIncludedComments(comments).length > 0 || planIncludeKept(comments).add.length > 0;

/**
 * Returns what taking a comment off the message does to it, whichever way the
 * user does it (its chip's x, or its card's "In next message" toggle): a quote
 * of an outside review thread (it has an `origin`) is `delete`d, since the
 * user wrote none of it and adding the thread again makes it anew; the
 * user's own words and a session's finding go back to `open`, kept on the diff.
 */
export const decideRemovalFromMessage = (
  comment: Pick<ReviewComment, "origin">,
): "delete" | "open" => (comment.origin === undefined ? "open" : "delete");

/**
 * Returns the write that flips a comment's place in the next message: an
 * included one comes out as `decideRemovalFromMessage` says, any other goes in.
 */
export const planInclusionToggle = (
  comment: Pick<ReviewComment, "origin" | "state">,
): { readonly delete: true } | { readonly update: { readonly state: "open" | "included" } } => {
  if (comment.state !== "included") return { update: { state: "included" } };
  return decideRemovalFromMessage(comment) === "delete"
    ? { delete: true }
    : { update: { state: "open" } };
};

/** What including several comments did: the comments as the controller answered, and why some were not included. */
export interface KeptCommentsInclusion {
  readonly included: readonly ReviewComment[];
  /** Says how many comments could not be added, and why; undefined when all were. */
  readonly failure: string | undefined;
}

/** Returns what to say when `reasons` (one per comment that could not be added, maybe repeated) of `total` failed. */
const describeInclusionFailure = (reasons: readonly string[], total: number): string | undefined =>
  reasons.length === 0
    ? undefined
    : `${String(reasons.length)} of ${String(total)} comments could not be added: ${[...new Set(reasons)].join(" ")}`;

/**
 * Includes `comments`, those of the session `sessionId`, in the user's next
 * message with one `reviewComment.include`: one round trip, one transaction
 * and one push, however many there are. A comment the controller refuses
 * leaves the others included, and the answer says how many failed and why.
 *
 * A controller that answers `not_found` may be an older one, without
 * `reviewComment.include`: the comments are then included one
 * `reviewComment.update` after another, as before, a failure leaving the
 * others to go on. A missing session fails each of those too, so the answer
 * is the same either way. Any other failure of the call rejects, and nothing
 * was included.
 */
export const includeKeptComments = async (
  client: HerculeClient,
  sessionId: string,
  comments: readonly ReviewComment[],
): Promise<KeptCommentsInclusion> => {
  if (comments.length === 0) return { included: [], failure: undefined };
  let results;
  try {
    ({ results } = await client.reviewComment.include({
      params: { id: sessionId },
      payload: { commentIds: comments.map((comment) => comment.id) },
    }));
  } catch (error) {
    if (!isNotFound(error)) throw error;
    return includeOneByOne(client, comments);
  }
  const included: ReviewComment[] = [];
  const reasons: string[] = [];
  for (const result of results) {
    if (result._tag === "included") included.push(result.comment);
    else reasons.push(result.message);
  }
  return { included, failure: describeInclusionFailure(reasons, comments.length) };
};

/** Includes `comments` one `reviewComment.update` after another, for a controller without `reviewComment.include`. */
const includeOneByOne = async (
  client: HerculeClient,
  comments: readonly ReviewComment[],
): Promise<KeptCommentsInclusion> => {
  const included: ReviewComment[] = [];
  const reasons: string[] = [];
  for (const comment of comments) {
    try {
      included.push(
        await client.reviewComment.update({
          params: { id: comment.id },
          payload: { state: "included" },
        }),
      );
    } catch (error) {
      reasons.push(readErrorMessage(error));
    }
  }
  return { included, failure: describeInclusionFailure(reasons, comments.length) };
};

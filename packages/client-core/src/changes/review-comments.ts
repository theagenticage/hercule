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

/** Checks whether a comment waits on the user: a session's finding, or a comment taken off the next message. */
export const waitsOnUser = (comment: Pick<ReviewComment, "state">): boolean =>
  comment.state === "open";

/** Checks whether the user wrote a comment, rather than a session. */
export const isOwnComment = (comment: Pick<ReviewComment, "createdBy">): boolean =>
  comment.createdBy === "user";

/** Returns a comment's lines in words: `12` for one line, `12–14` for several. */
export const describeCommentLines = (
  anchor: Pick<ReviewComment["anchor"], "startLine" | "endLine">,
): string =>
  anchor.startLine === anchor.endLine
    ? String(anchor.startLine)
    : `${String(anchor.startLine)}–${String(anchor.endLine)}`;

/** Returns where a comment is, short: its file's name and its lines, such as `checkout.ts:12–14`. */
export const describeCommentPlace = (
  anchor: Pick<ReviewComment["anchor"], "path" | "startLine" | "endLine">,
): string =>
  `${anchor.path.slice(anchor.path.lastIndexOf("/") + 1)}:${describeCommentLines(anchor)}`;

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
 * first as the thread holds them: `kept`, how many of the user's own `open`
 * comments wait (quotes of outside threads too, never a session's finding),
 * and `add`, the oldest of them that fit in the message beside those already
 * included, up to `MAX_REVIEW_COMMENTS_PER_INPUT`. Nothing is added for fewer
 * than two kept comments: one is left to its card's "Add to message". The
 * button names `add.length` of `kept`.
 */
export const planIncludeKept = (
  comments: readonly ReviewComment[],
): { readonly kept: number; readonly add: readonly ReviewComment[] } => {
  const kept = comments.filter((comment) => comment.state === "open" && isOwnComment(comment));
  const room = Math.max(
    0,
    MAX_REVIEW_COMMENTS_PER_INPUT -
      comments.filter((comment) => comment.state === "included").length,
  );
  return { kept: kept.length, add: kept.length < 2 ? [] : kept.slice(0, room) };
};

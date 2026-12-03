/**
 * Where a Review Comment shows on a diff, and what a client draws of it: its
 * place in the margin or the file's outdated strip, its lines in words, the
 * order the keys step through, and what taking it off a message does (spec
 * 17 §Change views, Review Comments).
 *
 * A comment is placed by the lines it quotes, never by its line numbers: the
 * file may have changed since the comment was written, and an outside review
 * thread's numbers belong to a diff the checkout may be ahead of or behind.
 */
import {
  MAX_REVIEW_COMMENT_EXCERPT_LENGTH,
  type ReviewComment,
  type ReviewCommentContextReference,
  type ReviewCommentSide,
} from "@hercule/contract";
import { cutExcerpt, readPatchSide } from "./patch-lines";

/** Where a comment's excerpt is on a diff: the lines it matches, or nowhere (`outdated`). */
export type ReviewCommentPlace =
  | { readonly kind: "placed"; readonly startLine: number; readonly endLine: number }
  | { readonly kind: "outdated" };

/** A run of lines of one side of a patch whose numbers follow one another. */
interface LineRun {
  readonly firstLine: number;
  /** The run's lines joined by line feeds. */
  readonly text: string;
  /** Where each line starts in `text`. */
  readonly starts: readonly number[];
}

/** Returns the lines of one side of `patch` as runs of consecutive line numbers. */
const readRuns = (patch: string, side: ReviewCommentSide): readonly LineRun[] => {
  const lines = [...readPatchSide(patch, side)].toSorted(([a], [b]) => a - b);
  const runs: LineRun[] = [];
  let first = 0;
  for (let index = 1; index <= lines.length; index++) {
    if (index < lines.length && lines[index]![0] === lines[index - 1]![0] + 1) continue;
    const texts = lines.slice(first, index).map(([, text]) => text);
    const starts: number[] = [];
    let at = 0;
    for (const text of texts) {
      starts.push(at);
      at += text.length + 1;
    }
    if (texts.length > 0)
      runs.push({ firstLine: lines[first]![0], text: texts.join("\n"), starts });
    first = index;
  }
  return runs;
};

/** One match of an excerpt in a run: its first and last line numbers. */
interface Match {
  readonly startLine: number;
  readonly endLine: number;
}

/**
 * Returns the line numbers of the text of `run` from `from` to `to`, when
 * both are line boundaries: `from` starts a line and `to` ends one.
 */
const matchLines = (run: LineRun, from: number, to: number): Match | undefined => {
  const startIndex = run.starts.indexOf(from);
  const endsLine = to === run.text.length || run.text[to] === "\n";
  if (startIndex < 0 || !endsLine) return undefined;
  let endIndex = startIndex;
  while (endIndex + 1 < run.starts.length && run.starts[endIndex + 1]! <= to) endIndex++;
  return { startLine: run.firstLine + startIndex, endLine: run.firstLine + endIndex };
};

/** Returns every place in `runs` whose whole lines are exactly `excerpt`. */
const findWhole = (runs: readonly LineRun[], excerpt: string): readonly Match[] =>
  runs.flatMap((run) => {
    const found: Match[] = [];
    for (let at = run.text.indexOf(excerpt); at >= 0; at = run.text.indexOf(excerpt, at + 1)) {
      const match = matchLines(run, at, at + excerpt.length);
      if (match !== undefined) found.push(match);
    }
    return found;
  });

/** How many characters of each end of a cut excerpt pick out the places worth checking. */
const CUT_PROBE_LENGTH = 64;

/**
 * Returns every place in `runs` whose whole lines `cutExcerpt` cuts to
 * exactly `excerpt`: the lines of a quote too long to keep whole, whose
 * middle was cut out.
 */
const findCut = (runs: readonly LineRun[], excerpt: string): readonly Match[] => {
  const head = excerpt.slice(0, CUT_PROBE_LENGTH);
  const tail = excerpt.slice(-CUT_PROBE_LENGTH);
  return runs.flatMap((run) =>
    run.starts.flatMap((from) => {
      if (!run.text.startsWith(head, from)) return [];
      const ends = [...run.starts.slice(1).map((start) => start - 1), run.text.length];
      return ends.flatMap((to) => {
        if (to - from <= MAX_REVIEW_COMMENT_EXCERPT_LENGTH) return [];
        if (!run.text.startsWith(tail, to - tail.length)) return [];
        if (cutExcerpt(run.text.slice(from, to)) !== excerpt) return [];
        const match = matchLines(run, from, to);
        return match === undefined ? [] : [match];
      });
    }),
  );
};

/**
 * Returns where the lines `excerpt` quotes are on the `side` of `patch`, one
 * file's unified patch: the lines it matches, whole lines only and in one
 * run of consecutive lines. When it matches in several places, the place
 * whose first line is nearest `hintLine` wins, and the earlier of two as
 * near; with no `hintLine`, the first. An excerpt that matches nowhere is
 * `outdated`: the file changed under it, and it goes to the file's outdated
 * strip.
 *
 * An excerpt that `cutExcerpt` shortened in the middle matches the lines it
 * was cut from. A Review Comment passes its own excerpt and `startLine`; an
 * outside review thread passes the lines its hunk ends with.
 */
export const placeReviewComment = (
  patch: string,
  side: ReviewCommentSide,
  excerpt: string,
  hintLine?: number,
): ReviewCommentPlace => {
  const runs = readRuns(patch, side);
  const whole = findWhole(runs, excerpt);
  const matches =
    whole.length === 0 && excerpt.length >= MAX_REVIEW_COMMENT_EXCERPT_LENGTH - 2
      ? findCut(runs, excerpt)
      : whole;
  const distance = (match: Match): number =>
    hintLine === undefined ? 0 : Math.abs(match.startLine - hintLine);
  const best = matches.reduce<Match | undefined>(
    (current, match) =>
      current === undefined || distance(match) < distance(current) ? match : current,
    undefined,
  );
  return best === undefined ? { kind: "outdated" } : { kind: "placed", ...best };
};

/** A comment placed on its file's diff, at the lines its excerpt matches there. */
export interface PlacedReviewComment {
  readonly comment: ReviewComment;
  readonly startLine: number;
  readonly endLine: number;
}

/** The comments of one file, as its diff draws them. */
export interface FileReviewComments {
  /** In the margin, by their last line. */
  readonly placed: readonly PlacedReviewComment[];
  /** In the file's outdated strip, oldest first: their excerpt matches nowhere now. */
  readonly outdated: readonly ReviewComment[];
}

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

/**
 * Places each of `comments`, the comments of one file, on `patch`, the
 * file's unified patch (`placeReviewComment`).
 */
export const placeFileComments = (
  comments: readonly ReviewComment[],
  patch: string,
): FileReviewComments => {
  const placed: PlacedReviewComment[] = [];
  const outdated: ReviewComment[] = [];
  for (const comment of comments) {
    const { side, excerpt, startLine } = comment.anchor;
    const place = placeReviewComment(patch, side, excerpt, startLine);
    if (place.kind === "outdated") outdated.push(comment);
    else placed.push({ comment, startLine: place.startLine, endLine: place.endLine });
  }
  return { placed: placed.toSorted((a, b) => a.endLine - b.endLine), outdated };
};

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
 * Returns what taking a comment off the next message does: the user's own
 * comment is deleted, and a session's goes back to `open`, where it waits in
 * the margin.
 */
export const decideChipRemoval = (comment: Pick<ReviewComment, "createdBy">): "delete" | "open" =>
  isOwnComment(comment) ? "delete" : "open";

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
 * Returns `comments`, a session's comments as the app reads them, with
 * `comment` as an answer of the controller just gave it: in its place, or
 * last when it is new. A dismissed comment leaves the list, which holds none.
 */
export const putReviewComment = (
  comments: readonly ReviewComment[],
  comment: ReviewComment,
): readonly ReviewComment[] => {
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

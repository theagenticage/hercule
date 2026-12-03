/**
 * Where a Review Comment shows on a diff: at the lines its excerpt matches,
 * or in the file's outdated strip (spec 17 §Change views, Review Comments).
 *
 * A comment is placed by the lines it quotes, never by its line numbers: the
 * file may have changed since the comment was written, and an outside review
 * thread's numbers belong to a diff the checkout may be ahead of or behind.
 */
import {
  MAX_REVIEW_COMMENT_EXCERPT_LENGTH,
  type ReviewComment,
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
  readonly lines: readonly string[];
  /** The run's lines joined by line feeds. */
  readonly text: string;
  /** Where each line starts in `text`. */
  readonly starts: readonly number[];
}

/** Returns the lines of one side of `patch` as runs of consecutive line numbers. */
const readRuns = (patch: string, side: ReviewCommentSide): readonly LineRun[] => {
  const numbered = [...readPatchSide(patch, side)].toSorted(([a], [b]) => a - b);
  const runs: LineRun[] = [];
  let first = 0;
  for (let index = 1; index <= numbered.length; index++) {
    if (index < numbered.length && numbered[index]![0] === numbered[index - 1]![0] + 1) continue;
    const lines = numbered.slice(first, index).map(([, text]) => text);
    const starts: number[] = [];
    let at = 0;
    for (const line of lines) {
      starts.push(at);
      at += line.length + 1;
    }
    if (lines.length > 0) {
      runs.push({ firstLine: numbered[first]![0], lines, text: lines.join("\n"), starts });
    }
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
 * Returns every place in `runs` whose lines are exactly `excerptLines`,
 * compared line by line, so a long run of equal lines costs one pass per
 * start, never a search through the whole text.
 */
const findWhole = (runs: readonly LineRun[], excerptLines: readonly string[]): readonly Match[] =>
  runs.flatMap((run) => {
    const found: Match[] = [];
    const count = excerptLines.length;
    for (let start = 0; start + count <= run.lines.length; start++) {
      let equal = true;
      for (let offset = 0; offset < count && equal; offset++) {
        equal = run.lines[start + offset] === excerptLines[offset];
      }
      if (equal) {
        found.push({
          startLine: run.firstLine + start,
          endLine: run.firstLine + start + count - 1,
        });
      }
    }
    return found;
  });

/** How many characters of each end of a cut excerpt pick out the places worth checking. */
const CUT_PROBE_LENGTH = 64;

/**
 * Returns every place in `runs` of `span` lines that `cutExcerpt` cuts to
 * exactly `excerpt`: the lines of a quote too long to keep whole, whose
 * middle was cut out. Each start is tried once, for its `span` lines only,
 * and only cut when both ends of the excerpt are where they must be.
 */
const findCut = (runs: readonly LineRun[], excerpt: string, span: number): readonly Match[] => {
  const head = excerpt.slice(0, CUT_PROBE_LENGTH);
  const tail = excerpt.slice(-CUT_PROBE_LENGTH);
  return runs.flatMap((run) => {
    const found: Match[] = [];
    for (let start = 0; start + span <= run.lines.length; start++) {
      const from = run.starts[start]!;
      const last = start + span - 1;
      const to = run.starts[last]! + run.lines[last]!.length;
      if (to - from <= MAX_REVIEW_COMMENT_EXCERPT_LENGTH) continue;
      if (!run.text.startsWith(head, from) || !run.text.startsWith(tail, to - tail.length)) {
        continue;
      }
      if (cutExcerpt(run.text.slice(from, to)) !== excerpt) continue;
      found.push({ startLine: run.firstLine + start, endLine: run.firstLine + last });
    }
    return found;
  });
};

/** Where to look first, and how many lines the quoted text took when it was written. */
export interface PlacementHint {
  /** The first line the excerpt was quoted from. A match nearest it wins. */
  readonly line: number;
  /** How many lines it quoted, which a cut excerpt cannot tell by itself. */
  readonly span: number;
}

/** Returns the match of `matches` nearest `hint`, the earlier of two as near, or the first with no hint. */
const pickNearest = (
  matches: readonly Match[],
  hint: PlacementHint | undefined,
): Match | undefined => {
  const distance = (match: Match): number =>
    hint === undefined ? 0 : Math.abs(match.startLine - hint.line);
  return matches.reduce<Match | undefined>(
    (current, match) =>
      current === undefined || distance(match) < distance(current) ? match : current,
    undefined,
  );
};

/** Places `excerpt` on `runs`, one side of a patch read once (see `placeReviewComment`). */
const placeOnRuns = (
  runs: readonly LineRun[],
  excerpt: string,
  hint: PlacementHint | undefined,
): ReviewCommentPlace => {
  const whole = findWhole(runs, excerpt.split("\n"));
  const matches =
    whole.length === 0 &&
    hint !== undefined &&
    excerpt.length >= MAX_REVIEW_COMMENT_EXCERPT_LENGTH - 2
      ? findCut(runs, excerpt, hint.span)
      : whole;
  const best = pickNearest(matches, hint);
  return best === undefined ? { kind: "outdated" } : { kind: "placed", ...best };
};

/**
 * Returns where the lines `excerpt` quotes are on the `side` of `patch`, one
 * file's unified patch: the lines it matches, whole lines only and in one
 * run of consecutive lines. When it matches in several places, the place
 * whose first line is nearest `hint.line` wins, and the earlier of two as
 * near; with no hint, the first. An excerpt that matches nowhere is
 * `outdated`: the file changed under it, and it goes to the file's outdated
 * strip.
 *
 * An excerpt that `cutExcerpt` shortened in the middle matches `hint.span`
 * lines it was cut from, never fewer or more; with no hint it matches
 * nowhere. A Review Comment passes its own excerpt, first line and number of
 * lines; an outside review thread passes the lines its hunk ends with.
 */
export const placeReviewComment = (
  patch: string,
  side: ReviewCommentSide,
  excerpt: string,
  hint?: PlacementHint,
): ReviewCommentPlace => placeOnRuns(readRuns(patch, side), excerpt, hint);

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
 * Places each of `comments`, the comments of one file, on `patch`, the
 * file's unified patch (`placeReviewComment`), with the comment's own first
 * line and number of lines as the hint. Each side of the patch is read once,
 * however many comments there are.
 */
export const placeFileComments = (
  comments: readonly ReviewComment[],
  patch: string,
): FileReviewComments => {
  const placed: PlacedReviewComment[] = [];
  const outdated: ReviewComment[] = [];
  const sides = new Map<ReviewCommentSide, readonly LineRun[]>();
  for (const comment of comments) {
    const { side, excerpt, startLine, endLine } = comment.anchor;
    const runs = sides.get(side) ?? readRuns(patch, side);
    sides.set(side, runs);
    const place = placeOnRuns(runs, excerpt, { line: startLine, span: endLine - startLine + 1 });
    if (place.kind === "outdated") outdated.push(comment);
    else placed.push({ comment, startLine: place.startLine, endLine: place.endLine });
  }
  return { placed: placed.toSorted((a, b) => a.endLine - b.endLine), outdated };
};

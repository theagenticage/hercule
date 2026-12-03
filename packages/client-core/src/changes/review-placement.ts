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
import { cutExcerpt, readPatchSide, splitCutExcerpt } from "./patch-lines";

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
 * Returns every index of `lines` where `pattern` starts, its lines equal one
 * by one, in order, by Knuth-Morris-Pratt over whole lines: each line of
 * `lines` is compared a bounded number of times, so a long run of repeated
 * lines costs one pass. An empty pattern starts at every index.
 */
const findLines = (lines: readonly string[], pattern: readonly string[]): readonly number[] => {
  if (pattern.length === 0) return Array.from({ length: lines.length + 1 }, (_, index) => index);
  // fallback[i]: how many of the pattern's lines still match after a mismatch past line i.
  const fallback = [0];
  for (let index = 1, matched = 0; index < pattern.length; index++) {
    while (matched > 0 && pattern[index] !== pattern[matched]) matched = fallback[matched - 1]!;
    if (pattern[index] === pattern[matched]) matched++;
    fallback.push(matched);
  }
  const starts: number[] = [];
  for (let index = 0, matched = 0; index < lines.length; index++) {
    while (matched > 0 && lines[index] !== pattern[matched]) matched = fallback[matched - 1]!;
    if (lines[index] === pattern[matched]) matched++;
    if (matched === pattern.length) {
      starts.push(index - pattern.length + 1);
      matched = fallback[matched - 1]!;
    }
  }
  return starts;
};

/** Returns every place in `runs` whose lines are exactly `excerptLines`. */
const findWhole = (runs: readonly LineRun[], excerptLines: readonly string[]): readonly Match[] =>
  runs.flatMap((run) =>
    findLines(run.lines, excerptLines).map((start) => ({
      startLine: run.firstLine + start,
      endLine: run.firstLine + start + excerptLines.length - 1,
    })),
  );

/**
 * Returns the places in `runs` of `span` lines that `cutExcerpt` may have
 * cut to `excerpt`, the lines of a quote too long to keep whole: those that
 * start with the lines its head holds and end with the lines its tail
 * holds, and are longer than an excerpt keeps. The head's whole lines and
 * the tail's are found once per run (`findLines`); the line each ends in
 * the middle of is compared alone.
 */
const findCutCandidates = (
  runs: readonly LineRun[],
  excerpt: string,
  span: number,
): readonly (Match & { readonly run: LineRun; readonly start: number })[] => {
  const parts = splitCutExcerpt(excerpt);
  if (parts === undefined) return [];
  const headLines = parts.head.split("\n");
  const headPart = headLines.pop()!;
  const tailLines = parts.tail.split("\n");
  const tailPart = tailLines.shift()!;
  return runs.flatMap((run) => {
    const heads = new Set(findLines(run.lines, headLines));
    const tails = new Set(findLines(run.lines, tailLines));
    const found: (Match & { readonly run: LineRun; readonly start: number })[] = [];
    for (let start = 0; start + span <= run.lines.length; start++) {
      const last = start + span - 1;
      const headPartAt = start + headLines.length;
      const tailPartAt = last - tailLines.length;
      if (headPartAt > last || tailPartAt < start) continue;
      if (!heads.has(start) || !tails.has(tailPartAt + 1)) continue;
      if (!run.lines[headPartAt]!.startsWith(headPart)) continue;
      if (!run.lines[tailPartAt]!.endsWith(tailPart)) continue;
      const length = run.starts[last]! + run.lines[last]!.length - run.starts[start]!;
      if (length <= MAX_REVIEW_COMMENT_EXCERPT_LENGTH) continue;
      found.push({ run, start, startLine: run.firstLine + start, endLine: run.firstLine + last });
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

/**
 * Returns the place nearest `hint` that `cutExcerpt` cuts to exactly
 * `excerpt`. The candidates (`findCutCandidates`) are in line order, so they
 * are cut nearest first by walking out from the hint's line, the earlier of
 * two as near, and the first that matches wins: a run of repeated lines cuts
 * one.
 */
const findNearestCut = (
  runs: readonly LineRun[],
  excerpt: string,
  hint: PlacementHint,
): Match | undefined => {
  const candidates = findCutCandidates(runs, excerpt, hint.span);
  const matches = ({ run, start }: (typeof candidates)[number]): boolean => {
    const last = start + hint.span - 1;
    const text = run.text.slice(run.starts[start], run.starts[last]! + run.lines[last]!.length);
    return cutExcerpt(text) === excerpt;
  };
  let after = candidates.findIndex((candidate) => candidate.startLine >= hint.line);
  if (after < 0) after = candidates.length;
  let before = after - 1;
  while (before >= 0 || after < candidates.length) {
    const earlier = candidates[before];
    const later = candidates[after];
    const takeEarlier =
      later === undefined ||
      (earlier !== undefined && hint.line - earlier.startLine <= later.startLine - hint.line);
    const candidate = takeEarlier ? earlier! : later;
    if (takeEarlier) before--;
    else after++;
    if (matches(candidate)) return { startLine: candidate.startLine, endLine: candidate.endLine };
  }
  return undefined;
};

/** Places `excerpt` on `runs`, one side of a patch read once (see `placeReviewComment`). */
const placeOnRuns = (
  runs: readonly LineRun[],
  excerpt: string,
  hint: PlacementHint | undefined,
): ReviewCommentPlace => {
  const whole = pickNearest(findWhole(runs, excerpt.split("\n")), hint);
  const best =
    whole === undefined &&
    hint !== undefined &&
    excerpt.length >= MAX_REVIEW_COMMENT_EXCERPT_LENGTH - 2
      ? findNearestCut(runs, excerpt, hint)
      : whole;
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

/** What places one item on a patch: the side its lines are on, the lines it quotes, and the hint. */
export interface PatchQuote {
  readonly side: ReviewCommentSide;
  readonly excerpt: string;
  readonly hint: PlacementHint;
}

/** Items of one file placed on its diff: those in the margin, by their last line, and the outdated ones. */
export interface PlacedQuotes<Item> {
  readonly placed: readonly {
    readonly item: Item;
    readonly startLine: number;
    readonly endLine: number;
  }[];
  /** In their order given: their quote matches nowhere now, or they quote no lines. */
  readonly outdated: readonly Item[];
}

/**
 * Places each of `items`, the items of one file, on `patch`, the file's
 * unified patch, at the lines `quoteOf` says it quotes
 * (`placeReviewComment`); an item `quoteOf` gives no quote for is outdated.
 * Each side of the patch is read once, however many items there are. The one
 * engine that places Review Comments and outside review threads alike.
 */
export const placeFileQuotes = <Item>(
  items: readonly Item[],
  patch: string,
  quoteOf: (item: Item) => PatchQuote | undefined,
): PlacedQuotes<Item> => {
  const placed: { item: Item; startLine: number; endLine: number }[] = [];
  const outdated: Item[] = [];
  const sides = new Map<ReviewCommentSide, readonly LineRun[]>();
  for (const item of items) {
    const quote = quoteOf(item);
    if (quote === undefined) {
      outdated.push(item);
      continue;
    }
    const runs = sides.get(quote.side) ?? readRuns(patch, quote.side);
    sides.set(quote.side, runs);
    const place = placeOnRuns(runs, quote.excerpt, quote.hint);
    if (place.kind === "outdated") outdated.push(item);
    else placed.push({ item, startLine: place.startLine, endLine: place.endLine });
  }
  return { placed: placed.toSorted((a, b) => a.endLine - b.endLine), outdated };
};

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
  const { placed, outdated } = placeFileQuotes(comments, patch, ({ anchor }) => ({
    side: anchor.side,
    excerpt: anchor.excerpt,
    hint: { line: anchor.startLine, span: anchor.endLine - anchor.startLine + 1 },
  }));
  return {
    placed: placed.map(({ item, startLine, endLine }) => ({ comment: item, startLine, endLine })),
    outdated,
  };
};

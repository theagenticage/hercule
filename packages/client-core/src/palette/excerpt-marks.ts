/**
 * Decides which words of a transcript passage's excerpt to mark for a query,
 * and which part of the excerpt a one-line row shows. The command palette's
 * "In transcripts" rows draw with it.
 */
import { hasSearchWordOfLength, splitSearchWords } from "@hercule/contract";
import { foldField, mapToOriginalRanges } from "./field-match";

/** The text a row draws and where it is marked: sorted, non-overlapping, end exclusive. */
export interface ExcerptMarks {
  readonly text: string;
  readonly ranges: ReadonlyArray<readonly [start: number, end: number]>;
}

/** How many words of the excerpt stay in front of the first mark when the text is clipped. */
const WORDS_BEFORE_FIRST_MARK = 3;

/**
 * How many characters of the excerpt may stand in front of the first mark. A
 * long identifier or address among the words before it would otherwise push
 * the mark out of the one line a row has.
 */
const MAX_CHARS_BEFORE_FIRST_MARK = 40;

/** The cut that tells the reader the text goes on. */
const ELLIPSIS = "…";

/** The fewest letters or digits a query word has to be marked as a word start; a shorter one marks a whole word, as the controller matches it. */
const MIN_PREFIX_LETTERS = 2;

/**
 * A word of the controller's search: a run of letters and digits. The
 * controller's index cuts words there, so marks follow the same boundaries
 * and ignore the camelCase and letter-digit breaks the title ranker uses.
 */
const WORD = /[\p{L}\p{N}]+/gu;

/**
 * Returns the text of `excerpt` to draw on one line, and the ranges to mark
 * in it, for the words of `query`.
 *
 * - A word of the excerpt is marked when it starts with a word of the query,
 *   and the marked part is the query word's length. Only word starts count:
 *   there are no initials, no letters in the middle of a word and no gaps, as
 *   the ranker of titles allows. A query word of one letter or digit marks
 *   only a whole word, as the controller's search matches it.
 * - Case and accents are folded, so `cafe` marks `Café`, also when the
 *   excerpt writes the accent as a separate combining mark.
 * - The controller's search and this function may cut words differently, and
 *   with several query words the excerpt need not hold each of them, so an
 *   excerpt may come back with no mark at all.
 * - With a mark, the text is clipped to start at most three words and 40
 *   characters before the first mark, with a leading `…`, so a one-line row
 *   shows the match. The 40 characters are counted from where the text starts
 *   now, so leading punctuation counts. A word is never cut: when the word
 *   before the mark is itself longer than 40 characters, the text starts at
 *   the marked word. Without a mark, or when the first mark is near the start,
 *   the excerpt is returned as it is.
 *
 * Never fails.
 */
export function buildExcerptMarks(excerpt: string, query: string): ExcerptMarks {
  // Whether a word is whole-word or prefix is decided on the typed word, as the
  // controller does: folding splits a Hangul syllable into two letters, so the
  // folded word would count one syllable as two.
  const queryWords = splitSearchWords(query)
    .map((word) => ({
      folded: foldField(word).text,
      wholeWord: !hasSearchWordOfLength(word, MIN_PREFIX_LETTERS),
    }))
    .filter((word) => word.folded !== "");
  if (queryWords.length === 0) return { text: excerpt, ranges: [] };

  const folded = foldField(excerpt);
  const foldedRanges: Array<readonly [number, number]> = [];
  const wordStarts: number[] = [];
  let firstMarkedWord = -1;
  for (const match of folded.text.matchAll(WORD)) {
    const word = match[0];
    const start = match.index;
    wordStarts.push(start);
    const longestHit = queryWords
      .filter(({ folded, wholeWord }) => (wholeWord ? word === folded : word.startsWith(folded)))
      .reduce((longest, { folded }) => Math.max(longest, folded.length), 0);
    if (longestHit === 0) continue;
    if (firstMarkedWord < 0) firstMarkedWord = wordStarts.length - 1;
    foldedRanges.push([start, start + longestHit]);
  }
  if (foldedRanges.length === 0) return { text: excerpt, ranges: [] };

  const ranges = mapToOriginalRanges(folded, foldedRanges);
  const firstMarkAt = folded.originalStart[wordStarts[firstMarkedWord]!]!;
  // Where the text starts when it is shown from word `index`: the first word
  // follows whatever punctuation the excerpt opens with, which stays unless
  // the text is clipped.
  const startOf = (index: number): number =>
    index === 0 ? 0 : folded.originalStart[wordStarts[index]!]!;
  let firstShownWord = Math.max(0, firstMarkedWord - WORDS_BEFORE_FIRST_MARK);
  while (
    firstShownWord < firstMarkedWord &&
    firstMarkAt - startOf(firstShownWord) > MAX_CHARS_BEFORE_FIRST_MARK
  ) {
    firstShownWord++;
  }
  if (firstShownWord === 0 && firstMarkAt <= MAX_CHARS_BEFORE_FIRST_MARK)
    return { text: excerpt, ranges };

  const cutAt = folded.originalStart[wordStarts[firstShownWord]!]!;
  const shift = ELLIPSIS.length - cutAt;
  return {
    text: ELLIPSIS + excerpt.slice(cutAt),
    ranges: ranges.map(([start, end]) => [start + shift, end + shift] as const),
  };
}

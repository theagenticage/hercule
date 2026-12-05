/**
 * Folds a piece of text for matching and scores one query token against it.
 * The command palette ranks with these; nothing else reads them.
 */

/** A word of a folded text, as a half-open range of indices into it. */
interface Word {
  readonly start: number;
  readonly end: number;
}

/**
 * A text lowercased and stripped of diacritics, with what is needed to point
 * back into the text it came from.
 */
export interface FoldedField {
  readonly text: string;
  /** For each UTF-16 index of `text`, where the character it came from starts in the original. */
  readonly originalStart: ReadonlyArray<number>;
  /** For each UTF-16 index of `text`, where the character it came from ends (exclusive) in the original. */
  readonly originalEnd: ReadonlyArray<number>;
  readonly words: ReadonlyArray<Word>;
}

/**
 * The best way a token matches a field: a score from 0 to 1 and the folded
 * characters it covers. An ordered-subsequence match covers none, so it is
 * not highlighted.
 */
export interface TokenMatch {
  readonly score: number;
  readonly ranges: ReadonlyArray<readonly [start: number, end: number]>;
}

type CharClass = "separator" | "lower" | "upper" | "digit" | "other";

const SEPARATORS = new Set("-_/.:#()[]");
const SEPARATOR_RUN = /[\s\-_/.:#()[\]]+/u;
const COMBINING_MARKS = /\p{M}/gu;
const WHITESPACE = /\s/u;
const DIGIT = /\p{Nd}/u;

const WHOLE_WORD_SCORE = 1;
const PREFIX_BASE_SCORE = 0.75;
const PREFIX_COVERAGE_SCORE = 0.2;
const INITIALS_SCORE = 0.65;
const MID_WORD_SCORE = 0.35;
const SUBSEQUENCE_BEST_SCORE = 0.2;
const SUBSEQUENCE_WORST_SCORE = 0.05;
const INITIALS_MIN_LENGTH = 2;
const FUZZY_MIN_LENGTH = 3;

function classifyChar(char: string): CharClass {
  if (WHITESPACE.test(char) || SEPARATORS.has(char)) return "separator";
  if (DIGIT.test(char)) return "digit";
  const isLower = char === char.toLowerCase();
  const isUpper = char === char.toUpperCase();
  if (isLower && !isUpper) return "lower";
  if (isUpper && !isLower) return "upper";
  return "other";
}

/** Returns whether a word starts at a character, given the class of the one before it. */
function startsWord(previous: CharClass, current: CharClass): boolean {
  if (current === "separator") return false;
  if (previous === "separator") return true;
  if (previous === "lower" && current === "upper") return true;
  return (previous === "digit") !== (current === "digit");
}

/**
 * Lowercases a text and strips its diacritics, splitting it into words at
 * separators, camelCase changes and letter-digit changes. Never fails.
 * Combining marks fold away to nothing, so the maps back to the original text
 * stay exact: a mark counts as part of the character before it.
 */
export function foldField(original: string): FoldedField {
  let text = "";
  const originalStart: Array<number> = [];
  const originalEnd: Array<number> = [];
  const words: Array<Word> = [];
  let wordStart = -1;
  let previous: CharClass = "separator";

  const closeWord = (): void => {
    if (wordStart >= 0) words.push({ start: wordStart, end: text.length });
    wordStart = -1;
  };

  for (let index = 0; index < original.length;) {
    const char = String.fromCodePoint(original.codePointAt(index) ?? 0);
    const next = index + char.length;
    const lowered = char.toLowerCase();
    // Plain ASCII needs no normalising; this keeps the common case cheap.
    const folded =
      lowered < "\u0080" ? lowered : lowered.normalize("NFD").replace(COMBINING_MARKS, "");
    if (folded === "") {
      const last = originalEnd.length - 1;
      if (last >= 0) originalEnd[last] = next;
      index = next;
      continue;
    }
    const current = classifyChar(char);
    if (current === "separator") closeWord();
    else if (startsWord(previous, current)) {
      closeWord();
      wordStart = text.length;
    }
    // One entry per UTF-16 unit, because a range indexes `text` by unit and a
    // character outside the Basic Multilingual Plane, such as an emoji, takes two.
    for (let unit = 0; unit < folded.length; unit++) {
      text += folded[unit];
      originalStart.push(index);
      originalEnd.push(next);
    }
    previous = current;
    index = next;
  }
  closeWord();
  return { text, originalStart, originalEnd, words };
}

/**
 * Splits a folded text on whitespace and the separators of word boundaries,
 * dropping empty pieces. Queries and titles are both cut this way, so
 * `sign-out` finds "Fix sign out".
 */
export function splitTokens(foldedText: string): ReadonlyArray<string> {
  return foldedText.split(SEPARATOR_RUN).filter(Boolean);
}

function matchWholeWordOrPrefix(token: string, field: FoldedField): TokenMatch | null {
  let best: TokenMatch | null = null;
  for (const word of field.words) {
    if (!field.text.startsWith(token, word.start)) continue;
    const wordLength = word.end - word.start;
    const range: [number, number] = [word.start, word.start + token.length];
    if (wordLength === token.length) return { score: WHOLE_WORD_SCORE, ranges: [range] };
    const score =
      PREFIX_BASE_SCORE + PREFIX_COVERAGE_SCORE * Math.min(1, token.length / wordLength);
    if (best === null || score > best.score) best = { score, ranges: [range] };
  }
  return best;
}

function matchInitials(token: string, field: FoldedField): TokenMatch | null {
  const { words, text } = field;
  for (let first = 0; first + token.length <= words.length; first++) {
    let matches = true;
    for (let offset = 0; matches && offset < token.length; offset++) {
      matches = text[words[first + offset]!.start] === token[offset];
    }
    if (!matches) continue;
    const ranges = Array.from(token, (_, offset): [number, number] => {
      const start = words[first + offset]!.start;
      return [start, start + 1];
    });
    return { score: INITIALS_SCORE, ranges };
  }
  return null;
}

function matchSubsequence(token: string, field: FoldedField): TokenMatch | null {
  const ranges: Array<[number, number]> = [];
  for (let index = 0; index < field.text.length && ranges.length < token.length; index++) {
    if (field.text[index] === token[ranges.length]) ranges.push([index, index + 1]);
  }
  if (ranges.length < token.length) return null;
  // The letters are scattered over the text, so lighting them up would only
  // look like noise: the row matches, and none of it is marked.
  // The more characters were skipped between the first and last match, the weaker the match.
  const span = ranges[ranges.length - 1]![1] - ranges[0]![0];
  const score = Math.max(SUBSEQUENCE_WORST_SCORE, (SUBSEQUENCE_BEST_SCORE * token.length) / span);
  return { score, ranges: [] };
}

/**
 * Scores a folded token against one folded field, or returns null when it
 * does not match. The kinds of match rank strictly (whole word, word prefix,
 * initials, mid-word substring, ordered subsequence), so the first kind that
 * matches wins. Work is linear in the field's length.
 */
export function matchToken(token: string, field: FoldedField): TokenMatch | null {
  const wordMatch = matchWholeWordOrPrefix(token, field);
  if (wordMatch !== null) return wordMatch;
  if (token.length >= INITIALS_MIN_LENGTH) {
    const initials = matchInitials(token, field);
    if (initials !== null) return initials;
  }
  if (token.length < FUZZY_MIN_LENGTH) return null;
  const at = field.text.indexOf(token);
  if (at >= 0) return { score: MID_WORD_SCORE, ranges: [[at, at + token.length]] };
  return matchSubsequence(token, field);
}

/**
 * Converts ranges of a folded text into ranges of the text it came from:
 * sorted, with overlapping and touching ranges merged.
 */
export function mapToOriginalRanges(
  field: FoldedField,
  ranges: ReadonlyArray<readonly [start: number, end: number]>,
): ReadonlyArray<readonly [number, number]> {
  const original = ranges
    .map(([start, end]): [number, number] => [
      field.originalStart[start]!,
      field.originalEnd[end - 1]!,
    ])
    .toSorted((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of original) {
    const last = merged[merged.length - 1];
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/**
 * Reads the words of a search the way the controller's search cuts them, for
 * the command palette's decision which server searches are worth sending.
 */

/** A word of the controller's search: a run of letters, digits and combining marks. */
const WORD = /[\p{L}\p{N}\p{M}]+/gu;

const COMBINING_MARKS = /\p{M}/gu;

/**
 * Returns whether some word of `text` has at least `minLength` letters or
 * digits. A combining mark is not counted, so the decomposed `été` (the
 * letters with separate accent marks, 5 characters) is a word of 3.
 */
export function hasSearchWordOfLength(text: string, minLength: number): boolean {
  for (const [word] of text.matchAll(WORD)) {
    if ([...word.replace(COMBINING_MARKS, "")].length >= minLength) return true;
  }
  return false;
}

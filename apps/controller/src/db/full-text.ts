/**
 * Full-text search over the database's FTS5 indexes. Every search in the
 * controller turns the caller's words into a `MATCH` expression here, so all
 * of them treat the same text the same way.
 */

import { hasSearchWordOfLength, splitSearchWords } from "@hercule/contract";

/**
 * The shortest word that is matched as a prefix. A one-letter prefix would
 * read every term that starts with the letter, and no index holds those, so
 * on a large transcript index one letter costs more than the rest of the
 * search. A one-letter word is matched whole.
 */
const MIN_PREFIX_LENGTH = 2;

/** Returns whether the word has `MIN_PREFIX_LENGTH` letters or digits; its combining marks do not count. */
const isPrefixWord = (word: string): boolean => hasSearchWordOfLength(word, MIN_PREFIX_LENGTH);

/**
 * Builds the `MATCH` expression for a caller's plain words.
 *
 * - Every token is quoted, so `AND`, `OR` and a stray bracket are search terms
 *   rather than syntax.
 * - Tokens are joined with `AND`, so each extra word narrows the search, as a
 *   search box suggests.
 * - The text is split into words by `splitSearchWords`: on everything that is
 *   not a letter, a digit or a combining mark, so no token contains a
 *   character that needs escaping. A combining mark stays in its word, because
 *   text typed as a base letter plus an accent (`e` and U+0301) would
 *   otherwise split into two words that the index never holds. The index's
 *   tokenizer folds the accent away. A combining mark on its own is dropped,
 *   because the index reads it as nothing and the whole search would match
 *   nothing with it.
 *
 * Returns `undefined` when the text contains no word at all. The index holds
 * no punctuation either, so such a search can match nothing.
 */
export const buildMatchExpression = (text: string): string | undefined => {
  const tokens = splitSearchWords(text);
  return tokens.length === 0 ? undefined : tokens.map((token) => `"${token}"`).join(" AND ");
};

/**
 * Builds the `MATCH` expression for a search box that is searched as the user
 * types. It is `buildMatchExpression` with one difference: every word of two
 * letters or more is also a prefix, so `run test` finds `runner tests`. The
 * last word has to be one, because it is unfinished. The earlier words are
 * too, so the answer for `run test` keeps every row the answer for `run`
 * showed, and a row never leaves the list because the user typed a space. A
 * word of one letter is matched whole (`MIN_PREFIX_LENGTH`).
 *
 * Returns `undefined` when the text contains no word at all.
 */
export const buildPrefixMatchExpression = (text: string): string | undefined => {
  const tokens = splitSearchWords(text);
  return tokens.length === 0
    ? undefined
    : tokens.map((token) => (isPrefixWord(token) ? `"${token}"*` : `"${token}"`)).join(" AND ");
};

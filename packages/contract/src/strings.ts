/**
 * Bounds on what a caller writes: how long a string may be, and how many items
 * a list may hold.
 *
 * Every string and every list a caller controls has a maximum, declared here
 * rather than left to the transport: an unbounded field is an unbounded write,
 * and the audit log keeps what it records for at least 90 days. The bound
 * belongs in the contract so that a value that is too long fails with one
 * `validation` error before any handler runs, the same for every client.
 */
import { Schema } from "effect";
import { MAX_DEDUP_KEY_LENGTH } from "@hercule/plugin-host";
import { MAX_SECRET_VALUE_LENGTH } from "@hercule/protocol";

/** A string of at least `minimum` and at most `maximum` characters. */
export const bounded = (minimum: number, maximum: number) =>
  Schema.String.check(Schema.isBetweenLength(minimum, maximum));

/**
 * A caller's idempotency key on an operation that creates something: a repeat
 * of the call with the same key does nothing and returns the first call's
 * result. How a repeat is matched (by actor, by Connection, by operation) is
 * stated on each operation that takes a key.
 */
export const DedupKey = bounded(1, MAX_DEDUP_KEY_LENGTH);

/**
 * Counts the characters of a text as a person counts them: one per Unicode
 * code point, so an emoji is one character and not two UTF-16 units. Caps a
 * person reads, such as the memory caps, are counted this way.
 */
export const countCharacters = (text: string): number => Array.from(text).length;

/**
 * Returns the schema of a text that is not blank and holds at most `maximum`
 * characters, counted as `countCharacters` counts them. Use it for text a
 * person reads, where the cap is stated in characters. A text of nothing but
 * whitespace and invisible format characters, such as zero-width spaces,
 * counts as blank.
 */
export const nonBlankText = (maximum: number) =>
  Schema.String.check(
    // A character is at most two UTF-16 units, so this bound never refuses a
    // text the character count accepts. It is there for the schema's readers,
    // such as the OpenAPI document, which know only UTF-16 lengths.
    Schema.isMaxLength(maximum * 2),
    Schema.makeFilter((text: string) => {
      if (text.replace(/[\s\p{Cf}]/gu, "") === "") return "cannot be blank";
      const length = countCharacters(text);
      return length > maximum
        ? `is ${length.toLocaleString("en-US")} characters; the most allowed is ${maximum.toLocaleString("en-US")}`
        : undefined;
    }),
  );

/**
 * Returns the schema of a `nonBlankText` that is also one line: it holds no
 * line break, Unicode's line and paragraph separators and next-line included.
 */
export const nonBlankLine = (maximum: number) =>
  nonBlankText(maximum).check(
    Schema.makeFilter((text: string) =>
      /[\r\n\u0085\u2028\u2029]/.test(text) ? "must be one line, with no line break" : undefined,
    ),
  );

/**
 * Cuts a text to at most `maximum` characters, counted as `countCharacters`
 * counts them, keeping its end and starting with `...` to show it was cut.
 * Returns a text that fits unchanged. Used for file paths, whose end names
 * the file.
 */
export const cutKeepingEnd = (text: string, maximum: number): string => {
  const characters = Array.from(text);
  return characters.length <= maximum ? text : `...${characters.slice(-(maximum - 3)).join("")}`;
};

/**
 * Returns `text` with its first letter in lower case: "Review requested"
 * becomes "review requested". Text that starts with an acronym, such as
 * "FYI", is returned unchanged, because "fYI" would misspell it.
 */
export const lowerFirst = (text: string): string =>
  /^\p{Lu}{2}/u.test(text) ? text : text.charAt(0).toLowerCase() + text.slice(1);

/** The longest search text. Longer than a sentence is not a search. */
export const MAX_SEARCH_TEXT_LENGTH = 512;

/**
 * The most words a search text may hold. Every word of a search is one more
 * index to walk and join, so the cost of a search grows with the number of its
 * words, and a pasted paragraph is not a search. Twelve is what the Inbox's
 * text filter allows, so one limit covers every search box.
 */
export const MAX_SEARCH_WORDS = 12;

/**
 * Splits a search text into its words: everything that is not a letter, a
 * digit or a combining mark separates them. A piece with no letter or digit
 * in it, such as a combining mark on its own, is not a word: the index's
 * tokenizer reads it as nothing, and a search for nothing would match nothing.
 * Every search in the controller and the bound `SearchText` below count words
 * with this one function, so they cannot disagree.
 */
export const splitSearchWords = (text: string): ReadonlyArray<string> =>
  text.split(/[^\p{L}\p{N}\p{M}]+/u).filter((piece) => /[\p{L}\p{N}]/u.test(piece));

/**
 * Returns whether some word of `text` (as `splitSearchWords` cuts it) has at
 * least `letters` letters or digits. A combining mark is not counted, so the
 * decomposed `été` (the letters with separate accent marks, 5 characters) is a
 * word of 3. A letter outside the Basic Multilingual Plane counts once.
 */
export const hasSearchWordOfLength = (text: string, letters: number): boolean =>
  splitSearchWords(text).some((word) => Array.from(word.replace(/\p{M}/gu, "")).length >= letters);

/**
 * The text of a search that is searched as the user types (`task.query`,
 * `session.query` and `transcript.query`): not empty, at most
 * `MAX_SEARCH_TEXT_LENGTH` characters and `MAX_SEARCH_WORDS` words.
 */
export const SearchText = bounded(1, MAX_SEARCH_TEXT_LENGTH).check(
  Schema.makeFilter((text: string) => {
    const words = splitSearchWords(text).length;
    return words > MAX_SEARCH_WORDS
      ? `has ${words} words; a search takes at most ${MAX_SEARCH_WORDS}`
      : undefined;
  }),
);

/** A list of at most `maximum` items. */
export const atMost = <S extends Schema.Top>(item: S, maximum: number) =>
  Schema.Array(item).check(Schema.isMaxLength(maximum));

/**
 * The shortest password Hercule accepts. There is no brute-force lockout, so on a
 * LAN bind the password is the whole perimeter, and a one-character one is not
 * a perimeter.
 */
export const MIN_PASSWORD_LENGTH = 8;

/**
 * The longest secret anyone may present. A login attempt is unauthenticated, so
 * the maximum is the only thing standing between an anonymous caller and an
 * arbitrarily large hash and audit row.
 */
export const MAX_PASSWORD_LENGTH = 1024;

/**
 * A password being set. Both bounds apply: this is a value the user chooses.
 */
export const NewPassword = Schema.String.check(
  Schema.isMinLength(MIN_PASSWORD_LENGTH, {
    message: `A password must be at least ${String(MIN_PASSWORD_LENGTH)} characters.`,
  }),
  Schema.isMaxLength(MAX_PASSWORD_LENGTH, {
    message: `A password must be at most ${String(MAX_PASSWORD_LENGTH)} characters.`,
  }),
);

/** The longest login name. */
export const MAX_USERNAME_LENGTH = 64;

/**
 * A password presented at login. Only the maximum applies: rejecting a short
 * password before checking it would tell an anonymous caller the policy, and a
 * wrong password fails with `unauthenticated` either way. An empty field
 * reveals no policy, so its message tells the person what to do.
 */
export const PresentedPassword = Schema.String.check(
  Schema.isMinLength(1, { message: "Enter your password." }),
  Schema.isMaxLength(MAX_PASSWORD_LENGTH, {
    message: `A password must be at most ${String(MAX_PASSWORD_LENGTH)} characters.`,
  }),
);

/** A login name. */
export const Username = Schema.String.check(
  Schema.isMinLength(1, { message: "Enter your username." }),
  Schema.isMaxLength(MAX_USERNAME_LENGTH, {
    message: `A username must be at most ${String(MAX_USERNAME_LENGTH)} characters.`,
  }),
);

/**
 * The largest secret value the API stores, in characters. The protocol owns the
 * number, because a stored credential travels to a runner in a frame with the
 * same bound; see `MAX_SECRET_VALUE_LENGTH` there.
 */
export { MAX_SECRET_VALUE_LENGTH };

/** A secret's value. Empty is not a secret; use `secret.delete` instead. */
export const SecretValue = bounded(1, MAX_SECRET_VALUE_LENGTH);

/**
 * The longest IANA zone name. The longest the zone database carries is under
 * half of this; the bound is here because the value is caller-controlled text
 * that every `settings.read` returns.
 */
export const MAX_TIMEZONE_LENGTH = 64;

/**
 * An IANA zone name. The runtime decides which names exist, and the list
 * changes with the zone database. So the contract only bounds the length, and
 * a client that offers the field picks from the list its own runtime knows.
 */
export const Timezone = bounded(1, MAX_TIMEZONE_LENGTH);

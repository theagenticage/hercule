import {
  codeToTokens,
  isSupportedLanguage,
  type Theme,
  type ThemedToken,
} from "@pierre/highlights";

/**
 * The syntax highlighter of both apps' code blocks: `@pierre/highlights`,
 * which tokenizes with WebAssembly and has every language it knows in one
 * module. This is the only file that imports it (an eslint fence enforces
 * that), and it imports it statically by name, so the build leaves out the
 * library's bundled colour themes, which neither app uses. Every other module
 * loads this file lazily, through the store in `index.ts`.
 */

/** A stretch of a code block drawn in one colour. */
export interface SyntaxRun {
  readonly text: string;
  /** A `var(--syn-*)` reference, or undefined for the block's own ink. */
  readonly color: string | undefined;
}

/**
 * The suffix of a `--syn-*` token. Both apps declare all nine: the desktop
 * app in tokens.css, the web app in `@hercule/ui`'s styles.css.
 */
type SyntaxColor =
  | "keyword"
  | "string"
  | "function"
  | "constant"
  | "parameter"
  | "comment"
  | "punctuation"
  | "link"
  | "foreground";

/**
 * The scopes the highlighter names, by the `--syn-*` token each is coloured
 * with. `foreground` is the block's own ink, so its scopes stay plain. Every
 * scope the library lists in `tokenNames` is here once, which a test checks,
 * so an upgrade that adds a scope fails that test instead of drawing with a
 * token the apps do not declare. The choices follow the CSS-variable theme
 * of `@pierre/diffs`, so a scope reads the same in a code block and in a diff.
 *
 * Colour only: no scope sets a font style or weight, so a block's glyphs and
 * its line wrapping stay the same when the colours arrive.
 */
export const SCOPES_BY_COLOR: Readonly<Record<SyntaxColor, ReadonlyArray<string>>> = {
  keyword: [
    "keyword",
    "keyword.control",
    "keyword.declaration",
    "keyword.import",
    "keyword.jsdoc",
    "keyword.operator",
    "operator",
    "preproc",
    "property.json_key",
  ],
  string: [
    "string",
    "string.regex",
    "string.special",
    "string.special.symbol",
    "tag",
    "tag.component.jsx",
    "tag.doctype",
    "tag.jsx",
    "text.literal",
  ],
  function: [
    "attribute",
    "attribute.jsx",
    "constructor",
    "function",
    "function.definition",
    "function.method",
    "type",
    "type.builtin",
    "type.class",
    "type.jsdoc",
  ],
  constant: [
    "boolean",
    "constant",
    "constant.builtin",
    "number",
    "property",
    "string.escape",
    "variable.special",
  ],
  parameter: ["variable.parameter"],
  comment: ["comment", "comment.doc"],
  punctuation: [
    "punctuation",
    "punctuation.bracket",
    "punctuation.bracket.html",
    "punctuation.bracket.jsx",
    "punctuation.delimiter",
    "punctuation.delimiter.html",
    "punctuation.delimiter.jsx",
    "punctuation.list_marker",
    "punctuation.markup",
    "punctuation.special",
  ],
  link: ["link_text", "link_uri"],
  foreground: [
    "background",
    "diff.minus",
    "diff.plus",
    "embedded",
    "emphasis",
    "emphasis.strong",
    "emphasis.strong.italic",
    "enum",
    "foreground",
    "hint",
    "label",
    "markup.strikethrough",
    "namespace",
    "none",
    "predictive",
    "primary",
    "selector",
    "selector.class",
    "selector.id",
    "selector.pseudo",
    "text.jsx",
    "title",
    "variable",
    "variable.jsdoc",
    "variant",
  ],
};

/**
 * The theme the highlighter colours with. Its colours are the names of CSS
 * custom properties, so a token's colour is `var(--syn-keyword)` and each
 * theme of each app sets the value.
 */
const SYNTAX_THEME: Theme = {
  name: "syntax",
  appearance: "light",
  cssVariables: { prefix: "--syn-" },
  style: {
    syntax: Object.fromEntries(
      Object.entries(SCOPES_BY_COLOR).flatMap(([color, scopes]) =>
        scopes.map((scope) => [scope, color]),
      ),
    ),
  },
};

/** The colour of a token the theme leaves plain. */
const PLAIN_COLOR = "var(--syn-foreground)";

/** The most lines a block may have and still be coloured. */
const MAX_LINES = 2_000;

/** The most UTF-8 bytes a block may have and still be coloured. */
const MAX_HIGHLIGHTED_BYTES = 200 * 1024;

/**
 * The most runs a block may turn into and still be coloured, so a block of
 * short tokens, such as a long table of numbers, cannot turn into tens of
 * thousands of elements.
 */
const MAX_RUNS = 20_000;

/** Counts UTF-8 bytes; one encoder serves every block. */
const encoder = new TextEncoder();

/**
 * Checks whether `text` has more UTF-8 bytes than a coloured block may have.
 * The store calls it too, to keep such a block out of its cache. A UTF-16 code
 * unit takes 1 to 3 UTF-8 bytes, so the bytes are counted only when the
 * length alone cannot tell.
 */
export function exceedsHighlightBytes(text: string): boolean {
  if (text.length > MAX_HIGHLIGHTED_BYTES) return true;
  return (
    text.length * 3 > MAX_HIGHLIGHTED_BYTES &&
    encoder.encode(text).byteLength > MAX_HIGHLIGHTED_BYTES
  );
}

/**
 * A line at least this long becomes one plain token, so a minified line
 * cannot turn into thousands of elements. 1,000 is the limit `@pierre/diffs`
 * uses too.
 */
const MAX_TOKENIZED_LINE_LENGTH = 1_000;

/**
 * Returns the code block `text` as runs of one colour each, top to bottom, or
 * null when it stays plain:
 *
 * - `language` is undefined, unknown to the highlighter, or `ansi` (terminal
 *   output, whose escape codes the highlighter strips from the text);
 * - the block has more than 2,000 lines or more than 200 KiB, or would turn
 *   into more than 20,000 runs;
 * - nothing in it is coloured;
 * - the highlighter fails on it. A code block is never worth failing a
 *   message's render for, so the error is dropped and the block shows plain;
 * - the runs would not join back to `text` exactly, such as a block with a
 *   carriage return, which the highlighter treats as a line break. The block
 *   then shows its text as written rather than a coloured copy that differs.
 *
 * Neighbouring tokens of one colour are merged into one run, line breaks
 * included, so a block draws as few elements as it can. Logs nothing.
 */
export function tokenizeCode(
  text: string,
  language: string | undefined,
): ReadonlyArray<SyntaxRun> | null {
  if (language === undefined || language.toLowerCase() === "ansi") return null;
  if (!isSupportedLanguage(language)) return null;
  if (exceedsHighlightBytes(text)) return null;
  if (text.split("\n", MAX_LINES + 1).length > MAX_LINES) return null;

  let tokens: ThemedToken[][];
  try {
    ({ tokens } = codeToTokens(text, {
      lang: language,
      theme: SYNTAX_THEME,
      tokenizeMaxLineLength: MAX_TOKENIZED_LINE_LENGTH,
    }));
  } catch {
    return null;
  }
  const runs: { text: string; color: string | undefined }[] = [];
  const appendRun = (part: string, color: string | undefined) => {
    const last = runs.at(-1);
    if (last !== undefined && last.color === color) last.text += part;
    else runs.push({ text: part, color });
  };
  tokens.forEach((line, index) => {
    if (index > 0) appendRun("\n", undefined);
    for (const token of line) {
      appendRun(token.content, token.color === PLAIN_COLOR ? undefined : token.color);
    }
  });
  if (runs.length > MAX_RUNS || !runs.some((run) => run.color !== undefined)) return null;
  if (runs.map((run) => run.text).join("") !== text) return null;
  return runs;
}

/**
 * The blocks of text the controller writes after a user's words, and the
 * reading of those blocks back out of a prompt. There are two:
 *
 * - The **entity block** tells an agent about things (External Entities) at
 *   the start of a Thread. `appendPromptContext` writes it into the stored
 *   prompt itself.
 * - The **review block** carries Review Comments with a later message.
 *   `formatReviewContext` writes it, the controller stores it apart from the
 *   words (`rendered_context`), and `composePrompt` joins the two into what
 *   the agent gets.
 *
 * *(Added 2026-12-11, #1511.)* A third, the **artifact line**, says which
 * Artifact Revision's page sent a message (`formatArtifactContext`); it is
 * stored and joined like the review block.
 *
 * A client that wants to draw a block folded, not as a wall of text, finds it
 * again with `splitPromptContext`. Both directions live here so each block
 * has one spelling.
 *
 * The entity block looks like this, after a blank line that ends the user's
 * words:
 *
 *     From your linked group “Show the delivery cost” (2 things)
 *     1. linear:issue:northwind/SHOP-142 · “Show the delivery cost” · In Progress · priority High · <id>
 *     2. github:pull-request:northwind/web#6244 · “Add delivery cost” · Open · priority High · <id>
 *     They share: priority High
 *     Read any of them in full: hercule entity read <id>
 *
 * Every text that came from outside Hercule (a title, a status, a field) is
 * collapsed to one line first, so none of it can start a line of its own and
 * pass for another part of the block. The typographic double quotes “ and ”
 * in it become a plain `"`, so the quotes around a title and a group label
 * always mark where the text ends, and a status can never pass for a title.
 * Every other character stays as it was written: apostrophes, plain quotes,
 * backticks and semicolons are part of what a thing says.
 *
 * The review block is framed by a random boundary token instead, so nothing
 * in it is escaped or changed (see `formatReviewContext`).
 */
import { flattenToOneLine } from "./agent-text";
import type { EntityFieldValue } from "./groups/external-entity";
import {
  isReviewThreadUrl,
  MAX_REVIEW_COMMENT_BODY_LENGTH,
  MAX_REVIEW_COMMENT_EXCERPT_LENGTH,
} from "./groups/review-comment";
import { MAX_CONTEXT_REFERENCES, MAX_REVIEW_COMMENTS_PER_INPUT } from "./groups/session";
import { isExternalRef, isId } from "./ids";

/** The longest title written in the block, in characters. A longer title is cut and ends with an ellipsis. */
const MAX_TITLE_LENGTH = 200;

/** The longest field value written in the block, in characters. A longer value is cut and ends with an ellipsis. */
const MAX_FIELD_VALUE_LENGTH = 80;

/** The longest status written in the block, in characters. A longer status is cut and ends with an ellipsis. */
const MAX_STATUS_LENGTH = 100;

/**
 * The most characters one entry spends between its ref and its id, on the
 * title, the status and the fields together. It keeps a block of 50 things far
 * below the prompt size limit. The agent can always read a thing in full.
 */
const MAX_ENTRY_DETAIL_LENGTH = 400;

/** What marks an entry or a list of fields as cut short. */
const ELLIPSIS = "…";

/** What separates the parts of one entry. */
const PART_SEPARATOR = " · ";

const READ_LINE = "Read any of them in full: hercule entity read <id>";
/** The start of the line that lists what the things share. */
const SHARE_LINE_PREFIX = "They share: ";
const GROUP_ORIGIN_PATTERN = /^From your linked group “(.*)” \((\d+) things\)$/;
const SELECTION_ORIGIN_PATTERN = /^From your selection \((\d+) things\)$/;
const ONE_ORIGIN_LINE = "From your Inbox (1 thing)";

/**
 * Where the things came from, which decides the block's first line:
 *
 * - `group`: the things are exactly the members of one linked group in the
 *   Inbox, and `label` is the group's label. Needs at least 2 things;
 * - `selection`: 2 or more things the user picked that are not exactly one
 *   group;
 * - `one`: a single thing, from the Inbox.
 */
export type PromptContextOrigin =
  | { readonly kind: "group"; readonly label: string }
  | { readonly kind: "selection" }
  | { readonly kind: "one" };

/** One thing in the block. `title`, `status` and every field may be absent for a thing seen only through a signal. */
export interface PromptContextThing {
  readonly entityId: string;
  /** The thing's External Ref, such as `linear:issue:northwind/SHOP-142`. */
  readonly ref: string;
  readonly title?: string;
  /** The label of the thing's status, such as `In Progress`. */
  readonly status?: string;
  /** The thing's declared field values, written into its entry and compared for the share line. */
  readonly fields: readonly EntityFieldValue[];
}

/** Everything `appendPromptContext` needs to write a block. `things` holds one thing for `one`, and 2 or more for the other origins. */
export interface PromptContextInput {
  readonly origin: PromptContextOrigin;
  readonly things: readonly PromptContextThing[];
}

/** A block found in a prompt by `splitPromptContext`. */
export interface PromptContextBlock {
  /** The block exactly as it was sent, lines joined by line feeds. */
  readonly text: string;
  /** How many lines `text` has. */
  readonly lineCount: number;
  /**
   * The things the block names, in order. `title` is the thing's title as the
   * block wrote it (cut if it was long), for a card to show when reading the
   * live thing fails. It is absent when the thing had no title.
   */
  readonly things: readonly {
    readonly entityId: string;
    readonly ref: string;
    readonly title?: string;
  }[];
}

/** Cuts text to at most `maxLength` characters, counting whole characters, and ends a cut text with an ellipsis. */
const cutWithEllipsis = (text: string, maxLength: number): string => {
  const characters = Array.from(text);
  return characters.length <= maxLength ? text : `${characters.slice(0, maxLength).join("")}…`;
};

/**
 * Returns text from outside Hercule as one line, with the typographic double
 * quotes “ and ” replaced by a plain `"`, cut at `maxLength` characters with
 * an ellipsis. The block writes those two quotes itself around a title and a
 * group label, so text from outside must not hold them.
 */
const prepareExternalText = (text: string, maxLength: number): string =>
  cutWithEllipsis(flattenToOneLine(text).replace(/[“”]/g, '"'), maxLength);

/**
 * Returns a field's value as the text the prompt shows next to its label.
 * Numbers are written plainly, money as `<amount> <currency>`, an age as the
 * ISO time it counts from (an agent cannot use a relative "3d" that goes stale
 * in a transcript), and a flag as `yes` or `no`.
 */
const writeFieldValue = (field: EntityFieldValue): string => {
  switch (field.type) {
    case "text":
    case "person":
    case "enum":
      return field.text;
    case "number":
      return String(field.number);
    case "money":
      return `${String(field.amount)} ${field.currency}`;
    case "age":
      return field.since;
    case "bool":
      return field.value ? "yes" : "no";
  }
};

const writeField = (field: EntityFieldValue): string =>
  `${prepareExternalText(field.label, MAX_TITLE_LENGTH)} ${prepareExternalText(writeFieldValue(field), MAX_FIELD_VALUE_LENGTH)}`;

const hasValue = (field: EntityFieldValue): boolean =>
  flattenToOneLine(writeFieldValue(field)).length > 0;

/**
 * Returns what makes two fields the same field for the share line: the key,
 * the type, and then the ref the field points at, or else its value. Labels
 * alone never decide it, because two different fields can have the same
 * label. A text field that names another thing is compared by that thing's
 * ref, because its value is only the title and two unrelated things can have
 * the same title. The tag keeps a ref and a plain value apart, because a text
 * value may look exactly like a ref.
 */
const buildFieldIdentity = (field: EntityFieldValue): string =>
  JSON.stringify([
    field.key,
    field.type,
    ...(field.type === "text" && field.ref !== undefined
      ? ["ref", field.ref]
      : ["value", writeFieldValue(field)]),
  ]);

/**
 * Returns the title, status and fields of one thing as the parts between its
 * ref and its id. The parts add up to at most `MAX_ENTRY_DETAIL_LENGTH`
 * characters, separators included. Fields are written in order until the next
 * one would not fit, and then a single ellipsis stands for the rest.
 */
const writeEntryDetails = (thing: PromptContextThing): string[] => {
  const title = prepareExternalText(thing.title ?? "", MAX_TITLE_LENGTH);
  const status = prepareExternalText(thing.status ?? "", MAX_STATUS_LENGTH);
  const parts = [title.length > 0 ? `“${title}”` : "", status].filter((part) => part.length > 0);
  const fieldTexts = thing.fields.filter(hasValue).map(writeField);

  const fits = (text: string): boolean =>
    [...parts, text].join(PART_SEPARATOR).length <= MAX_ENTRY_DETAIL_LENGTH;
  const written: string[] = [];
  for (const text of fieldTexts) {
    const next = [...written, text].join(", ");
    if (fits(next)) {
      written.push(text);
      continue;
    }
    // Keep room for the ellipsis that replaces this field and the ones after it.
    while (written.length > 0 && !fits(`${written.join(", ")}, ${ELLIPSIS}`)) written.pop();
    written.push(ELLIPSIS);
    break;
  }
  return written.length > 0 ? [...parts, written.join(", ")] : parts;
};

const writeEntry = (thing: PromptContextThing, number: number): string =>
  `${String(number)}. ${[thing.ref, ...writeEntryDetails(thing), thing.entityId].join(PART_SEPARATOR)}`;

/**
 * Returns the text of the share line: the fields that at least two of the
 * things hold with the same key and type, and the same ref (or the same
 * value, for a field with no ref; see `buildFieldIdentity`). Returns `undefined` when the things share
 * nothing. Fields come in the order they first appear.
 */
const writeSharedFields = (things: readonly PromptContextThing[]): string | undefined => {
  const shared = new Map<string, { holders: Set<string>; text: string }>();
  for (const thing of things)
    for (const field of thing.fields) {
      if (!hasValue(field)) continue;
      const identity = buildFieldIdentity(field);
      const entry = shared.get(identity) ?? { holders: new Set(), text: writeField(field) };
      entry.holders.add(thing.entityId);
      shared.set(identity, entry);
    }
  const texts = [...shared.values()].filter((entry) => entry.holders.size >= 2).map((e) => e.text);
  return texts.length === 0 ? undefined : texts.join(", ");
};

const writeOriginLine = (origin: PromptContextOrigin, count: number): string => {
  switch (origin.kind) {
    case "group":
      return `From your linked group “${prepareExternalText(origin.label, MAX_TITLE_LENGTH)}” (${String(count)} things)`;
    case "selection":
      return `From your selection (${String(count)} things)`;
    case "one":
      return ONE_ORIGIN_LINE;
  }
};

/**
 * Returns the text of the block that tells an agent about things: an origin
 * line, one numbered entry per thing, a line with what the things share when
 * there is something, and a line that tells the agent how to read a thing in
 * full. The lines are joined by line feeds, with no blank line and no trailing
 * line feed.
 *
 * Each entry is `<n>. <ref> · “<title>” · <status> · <label value, ...> · <id>`.
 * A part with no text is left out, so a thing with no title has no quoted
 * part.
 *
 * - The typographic quotes “ and ” in the title, the status, the labels, the
 *   values and the group label become a plain `"`, so the closing quote of a
 *   title is always the first one.
 * - The title is cut at 200 characters, the status at 100 and each field
 *   value at 80. An ellipsis marks a cut.
 * - Everything between the ref and the id adds up to at most 400 characters.
 *   Fields are written in order until the next one would not fit, and then
 *   one `…` stands for the rest. The ref and the id always stay.
 * - The share line lists the fields that two or more things hold with the
 *   same key and type, and the same ref (or value, when there is no ref).
 *
 * The origin must match the things: one thing for `one`, and two or more for
 * `group` and `selection`. `splitPromptContext` refuses a block that does not
 * match.
 */
const formatPromptContext = (input: PromptContextInput): string => {
  const lines = [
    writeOriginLine(input.origin, input.things.length),
    ...input.things.map((thing, index) => writeEntry(thing, index + 1)),
  ];
  const shared = writeSharedFields(input.things);
  if (shared !== undefined) lines.push(`${SHARE_LINE_PREFIX}${shared}`);
  lines.push(READ_LINE);
  return lines.join("\n");
};

/** What ends the user's words and starts the block. */
const BLOCK_SEPARATOR = "\n\n";

/**
 * Returns the prompt an agent gets: the user's `words`, a blank line, and the
 * block that describes the things of `input` (see `formatPromptContext` for
 * the block's shape). When `words` is empty the prompt is only the block.
 * `splitPromptContext` takes the result apart again into the same words and
 * block.
 *
 * Words that end in line feeds are kept as they are: the blank line goes after
 * them. The caller checks the length of the result against
 * `MAX_PROMPT_LENGTH`.
 */
export const appendPromptContext = (words: string, input: PromptContextInput): string => {
  const block = formatPromptContext(input);
  return words === "" ? block : `${words}${BLOCK_SEPARATOR}${block}`;
};

/** Returns how many things the origin line announces, or `undefined` when the line is not an origin line. */
const readOriginCount = (line: string): number | undefined => {
  if (line === ONE_ORIGIN_LINE) return 1;
  const count = GROUP_ORIGIN_PATTERN.exec(line)?.[2] ?? SELECTION_ORIGIN_PATTERN.exec(line)?.[1];
  const parsed = count === undefined ? undefined : Number(count);
  return parsed !== undefined && parsed >= 2 ? parsed : undefined;
};

/**
 * Reads one entry line as the thing it names, or returns `undefined` when the
 * line is not entry number `number`.
 *
 * - The line must start with its number and a valid External Ref, and end
 *   with an id.
 * - The title is read only when the part after the ref starts with an opening
 *   quote. It ends at the first closing quote, which is exact because the
 *   block's title holds no typographic quotes.
 * - The rest of the text between the ref and the id is not read.
 */
const readEntry = (
  line: string,
  number: number,
): PromptContextBlock["things"][number] | undefined => {
  const numberPrefix = `${String(number)}. `;
  if (!line.startsWith(numberPrefix)) return undefined;
  const rest = line.slice(numberPrefix.length);
  const refEnd = rest.indexOf(PART_SEPARATOR);
  const idStart = rest.lastIndexOf(PART_SEPARATOR);
  if (refEnd < 0) return undefined;
  const ref = rest.slice(0, refEnd);
  const entityId = rest.slice(idStart + PART_SEPARATOR.length);
  if (!isExternalRef(ref) || !isId(entityId)) return undefined;
  const details = idStart > refEnd ? rest.slice(refEnd + PART_SEPARATOR.length, idStart) : "";
  const titleEnd = details.indexOf("”");
  const title = details.startsWith("“") && titleEnd > 1 ? details.slice(1, titleEnd) : undefined;
  return title === undefined ? { entityId, ref } : { entityId, ref, title };
};

/**
 * Reads the entity block at the end of a text: the whole last paragraph (the
 * text after the last blank line), or the whole text when the text is only a
 * block. Returns `undefined` when there is none (see `splitPromptContext`).
 */
const readEntityBlock = (
  text: string,
): { readonly words: string; readonly context: PromptContextBlock } | undefined => {
  const blankLine = text.lastIndexOf(BLOCK_SEPARATOR);
  const block = blankLine < 0 ? text : text.slice(blankLine + BLOCK_SEPARATOR.length);
  const lines = block.split("\n");
  const count = readOriginCount(lines[0] ?? "");
  if (count === undefined || count > MAX_CONTEXT_REFERENCES) return undefined;

  const things: PromptContextBlock["things"][number][] = [];
  for (let number = 1; number <= count; number++) {
    const thing = readEntry(lines[number] ?? "", number);
    if (thing === undefined) return undefined;
    things.push(thing);
  }
  if (new Set(things.map((thing) => thing.entityId)).size !== things.length) return undefined;

  // After the entries come an optional share line (only for 2 or more things) and the read line.
  const tail = lines.slice(count + 1);
  const shareLine = tail.length === 2 && count >= 2 ? tail[0] : undefined;
  const hasValidShareLine = shareLine?.startsWith(SHARE_LINE_PREFIX) === true;
  const tailMatches = tail.length === 1 || (tail.length === 2 && hasValidShareLine);
  if (!tailMatches || tail.at(-1) !== READ_LINE) return undefined;

  return {
    words: blankLine < 0 ? "" : text.slice(0, blankLine),
    context: { text: block, lineCount: lines.length, things },
  };
};

/**
 * Splits a prompt into the user's words and the block that ends it. It never
 * fails: a text with no block comes back as `words` alone.
 *
 * - `review` is a review block (see `formatReviewContext`), found at the end
 *   of any message whose last line closes one. It must be exactly what
 *   `formatReviewContext` writes, after a blank line or as the whole text,
 *   and its token must appear nowhere in the words or the comments. When
 *   there is one, `context` is looked for at the end of the words before it.
 * - `context` is an entity block, found only as the whole last paragraph (the
 *   text after the last blank line), or as the whole text when the text is
 *   only a block. It must be exactly what `appendPromptContext` writes:
 *   - an origin line that announces N things;
 *   - exactly N entries, numbered 1 to N, each starting with a valid External
 *     Ref and ending with an id, with no id twice;
 *   - an N that is at most `MAX_CONTEXT_REFERENCES`, the most things a Thread
 *     can start on;
 *   - a share line, only when N is at least 2;
 *   - the read line, last.
 *
 * Anything else keeps the whole text as `words`, verbatim: a wrong count, too
 * many things, a repeated id, a bad ref or id, a missing line, a block that
 * is not last, or a review block cut short. The match is for showing the
 * block nicely, never for trusting it: a user who types a block by hand gets
 * it shown the same way, and nothing else changes.
 *
 * `words` is the text before the blank line, without that blank line, and is
 * empty when the text is only a block.
 */
export const splitPromptContext = (
  text: string,
): {
  readonly words: string;
  readonly context?: PromptContextBlock;
  readonly review?: ReviewContextBlock;
  readonly artifact?: ArtifactContextLine;
} => {
  const artifact = readArtifactLine(text);
  if (artifact !== undefined) return { words: artifact.words, artifact: artifact.artifact };
  const review = readReviewBlock(text);
  if (review === undefined) return readEntityBlock(text) ?? { words: text };
  // A review block ends the message; the words before it may end with an
  // entity block of their own, which is found the same way.
  return { ...(readEntityBlock(review.words) ?? { words: review.words }), review: review.review };
};

/** One Review Comment as the review block quotes it. */
export interface ReviewContextComment {
  /** The comment's UUIDv7, which `hercule review-comment read` takes. */
  readonly id: string;
  readonly path: string;
  readonly side: "old" | "new";
  readonly startLine: number;
  readonly endLine: number;
  readonly excerpt: string;
  readonly body: string;
  /**
   * Who wrote it: the Actor (`user`, `session:<id>`) for a comment written in
   * Hercule, or the outside reviewer's name for one that quotes an outside
   * review thread.
   */
  readonly author: string;
  /** The outside review thread's address, for a comment that quotes one. */
  readonly url?: string;
}

/** A review block found in a message by `splitPromptContext`. */
export interface ReviewContextBlock {
  /** The block exactly as it was sent, lines joined by line feeds. */
  readonly text: string;
  /** The comments the block quotes, in order. */
  readonly comments: ReadonlyArray<ReviewContextComment>;
}

/**
 * Returns a fresh boundary token: 8 random lowercase hex characters. The
 * controller passes it to `formatReviewContext`; a test passes a source of
 * fixed tokens instead.
 */
export const drawBoundaryToken = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(4)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

/** What a boundary token looks like. */
const BOUNDARY_TOKEN_PATTERN = /^[0-9a-f]{8}$/;

/** The start of the review block's first line, before the token. */
const REVIEW_OPENING_PREFIX = "~~~hercule-review-comments boundary=";

const REVIEW_READ_LINE = "Read one again: hercule review-comment read <id>";

const writeReviewIntroLine = (count: number): string =>
  `Review comments (${String(count)}). Each is about the quoted lines of a file. Line numbers are those of the diff the reviewer saw.`;

/**
 * The language each file extension names, for the excerpt's fence. An
 * extension not listed names none, and the fence then has no language. A map,
 * not an object, so an extension such as `constructor` names nothing.
 */
const LANGUAGE_OF_EXTENSION: ReadonlyMap<string, string> = new Map([
  ["c", "c"],
  ["cc", "cpp"],
  ["cjs", "js"],
  ["cpp", "cpp"],
  ["cs", "csharp"],
  ["css", "css"],
  ["go", "go"],
  ["h", "c"],
  ["hpp", "cpp"],
  ["html", "html"],
  ["java", "java"],
  ["js", "js"],
  ["json", "json"],
  ["jsx", "jsx"],
  ["kt", "kotlin"],
  ["kts", "kotlin"],
  ["md", "markdown"],
  ["mjs", "js"],
  ["mts", "ts"],
  ["cts", "ts"],
  ["php", "php"],
  ["py", "python"],
  ["rb", "ruby"],
  ["rs", "rust"],
  ["scss", "scss"],
  ["sh", "sh"],
  ["sql", "sql"],
  ["svelte", "svelte"],
  ["swift", "swift"],
  ["toml", "toml"],
  ["ts", "ts"],
  ["tsx", "tsx"],
  ["vue", "vue"],
  ["xml", "xml"],
  ["yaml", "yaml"],
  ["yml", "yaml"],
  ["zsh", "sh"],
]);

/** Returns the language the extension of `path`'s file name names, or `""` when it names none. */
const findLanguage = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : (LANGUAGE_OF_EXTENSION.get(name.slice(dot + 1).toLowerCase()) ?? "");
};

/** Returns a run of backticks longer than any run in `excerpt`, and at least 4. */
const buildFence = (excerpt: string): string => {
  const longest = Math.max(0, ...(excerpt.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(4, longest + 1));
};

/** Writes the line that starts comment `number` of `count`. */
const writeCommentHeader = (
  token: string,
  comment: ReviewContextComment,
  number: number,
  count: number,
): string =>
  [
    `--- ${token} comment ${String(number)}/${String(count)}`,
    `id=${comment.id}`,
    `path=${JSON.stringify(comment.path)}`,
    `lines=${String(comment.startLine)}-${String(comment.endLine)}`,
    `side=${comment.side}`,
    `author=${JSON.stringify(comment.author)}`,
    ...(comment.url === undefined ? [] : [`url=${comment.url}`]),
  ].join(PART_SEPARATOR);

/** Writes the whole review block with `token` as its boundary. */
const writeReviewBlock = (token: string, comments: ReadonlyArray<ReviewContextComment>): string => {
  const count = comments.length;
  const lines = [
    `${REVIEW_OPENING_PREFIX}${token} count=${String(count)}`,
    writeReviewIntroLine(count),
  ];
  comments.forEach((comment, index) => {
    const fence = buildFence(comment.excerpt);
    lines.push(
      writeCommentHeader(token, comment, index + 1, count),
      `${fence}${findLanguage(comment.path)}`,
      comment.excerpt,
      fence,
      comment.body,
    );
  });
  lines.push(`--- ${token} end`, REVIEW_READ_LINE, `~~~${token}`);
  return lines.join("\n");
};

/** Counts the places `token` appears in `text`. */
const countOccurrences = (text: string, token: string): number => text.split(token).length - 1;

/**
 * Checks that `token` appears in `block` only where the block itself writes
 * it: on the first line, on each of the `count` comment headers, on the end
 * line and on the last line. So it appears in no comment's text, and in the
 * words before the block.
 */
const isUniqueBoundary = (block: string, words: string, token: string, count: number): boolean =>
  !words.includes(token) && countOccurrences(block, token) === count + 3;

/**
 * Returns the review block that carries `comments` to an agent after the
 * user's `words`. The block, with nothing escaped:
 *
 *     ~~~hercule-review-comments boundary=<token> count=<n>
 *     Review comments (<n>). Each is about the quoted lines of a file. Line numbers are those of the diff the reviewer saw.
 *     --- <token> comment <i>/<n> · id=<id> · path=<json> · lines=<start>-<end> · side=<old|new> · author=<json>[ · url=<url>]
 *     <fence><language>
 *     <excerpt>
 *     <fence>
 *     <body>
 *     --- <token> end
 *     Read one again: hercule review-comment read <id>
 *     ~~~<token>
 *
 * The lines from the comment header to the body repeat for each comment, in
 * the given order.
 *
 * - `<token>` comes from `drawToken`, and is drawn again until it appears in
 *   none of the words, excerpts, bodies, paths, authors, URLs and ids. So no
 *   line a comment holds can pass for a line of the block, and nothing needs
 *   escaping.
 * - `path` and `author` are JSON strings.
 * - `<fence>` is a run of backticks, at least 4 and longer than any run in
 *   the excerpt. `<language>` is the language the path's file extension
 *   names (`ts` for `.ts`), and is empty when it names none.
 *
 * The caller checks the composed prompt (`composePrompt`) against
 * `MAX_PROMPT_LENGTH`.
 */
export const formatReviewContext = (
  words: string,
  comments: ReadonlyArray<ReviewContextComment>,
  drawToken: () => string = drawBoundaryToken,
): string => {
  for (;;) {
    const token = drawToken();
    const block = writeReviewBlock(token, comments);
    if (isUniqueBoundary(block, words, token, comments.length)) return block;
  }
};

/**
 * Returns the prompt an agent gets for an input: the user's `words`, a blank
 * line, and the stored review block. With no block it is the words alone,
 * and with empty words it is the block alone. Every dispatch, resume and
 * steer of the input sends this same text.
 */
export const composePrompt = (words: string, renderedContext: string | null): string =>
  renderedContext === null
    ? words
    : words === ""
      ? renderedContext
      : `${words}${BLOCK_SEPARATOR}${renderedContext}`;

/** Reads the boundary token and the count from a review block's first line, or `undefined`. */
const readReviewOpening = (
  line: string,
): { readonly token: string; readonly count: number } | undefined => {
  if (!line.startsWith(REVIEW_OPENING_PREFIX)) return undefined;
  const match = /^([0-9a-f]{8}) count=([1-9][0-9]?)$/.exec(
    line.slice(REVIEW_OPENING_PREFIX.length),
  );
  if (match === null) return undefined;
  return { token: match[1]!, count: Number(match[2]) };
};

/**
 * Returns the stored review block with a fresh boundary token when the
 * user's new `words` contain its token, and the block unchanged otherwise.
 * `input.update` calls it, so the edited words can never end the block or
 * start a comment. Only the token changes: the comments stay exactly as they
 * were quoted when the input was accepted.
 *
 * The new token is drawn until it appears nowhere in the words and nowhere
 * in the block but where the block writes it.
 */
export const replacePromptContextBoundary = (
  renderedContext: string,
  words: string,
  drawToken: () => string = drawBoundaryToken,
): string => {
  const lines = renderedContext.split("\n");
  const opening = readReviewOpening(lines[0] ?? "");
  if (opening === undefined) throw new Error("The stored review block has no opening line.");
  if (!words.includes(opening.token)) return renderedContext;
  const { token: old, count } = opening;
  for (;;) {
    const token = drawToken();
    if (renderedContext.includes(token)) continue;
    // Only the lines the block itself starts with the token change: no line a
    // comment holds contains the old token.
    const replaced = lines
      .map((line, index) => {
        if (index === 0) return `${REVIEW_OPENING_PREFIX}${token} count=${String(count)}`;
        if (index === lines.length - 1 && line === `~~~${old}`) return `~~~${token}`;
        return line.startsWith(`--- ${old} `) ? `--- ${token} ${line.slice(old.length + 5)}` : line;
      })
      .join("\n");
    if (isUniqueBoundary(replaced, words, token, count)) return replaced;
  }
};

/**
 * Reads one JSON string at the start of `text`. Returns the string and the
 * rest of the text after it, or `undefined` when `text` does not start with
 * one.
 */
const readJsonString = (
  text: string,
): { readonly value: string; readonly rest: string } | undefined => {
  if (!text.startsWith('"')) return undefined;
  for (let end = 1; end < text.length; end++) {
    if (text[end] === "\\") {
      end++;
      continue;
    }
    if (text[end] !== '"') continue;
    try {
      const value: unknown = JSON.parse(text.slice(0, end + 1));
      return typeof value === "string" ? { value, rest: text.slice(end + 1) } : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
};

/**
 * Reads the header line of comment `number` of `count`, or returns
 * `undefined` when the line is not exactly what `writeCommentHeader` writes.
 */
const readCommentHeader = (
  line: string,
  token: string,
  number: number,
  count: number,
): Omit<ReviewContextComment, "excerpt" | "body"> | undefined => {
  const prefix = `--- ${token} comment ${String(number)}/${String(count)}${PART_SEPARATOR}id=`;
  if (!line.startsWith(prefix)) return undefined;
  const afterPrefix = line.slice(prefix.length);
  const pathStart = afterPrefix.indexOf(`${PART_SEPARATOR}path=`);
  const id = afterPrefix.slice(0, pathStart);
  if (pathStart < 0 || !isId(id)) return undefined;
  const path = readJsonString(afterPrefix.slice(pathStart + PART_SEPARATOR.length + 5));
  if (path === undefined) return undefined;
  const middle = /^ · lines=([1-9][0-9]*)-([1-9][0-9]*) · side=(old|new) · author=/.exec(path.rest);
  if (middle === null) return undefined;
  const author = readJsonString(path.rest.slice(middle[0].length));
  if (author === undefined) return undefined;
  const url = author.rest.startsWith(`${PART_SEPARATOR}url=`)
    ? author.rest.slice(PART_SEPARATOR.length + 4)
    : undefined;
  if (author.rest !== "" && (url === undefined || url === "")) return undefined;
  const startLine = Number(middle[1]);
  const endLine = Number(middle[2]);
  if (endLine < startLine) return undefined;
  const side = middle[3] as "old" | "new";
  const read = { id, path: path.value, side, startLine, endLine, author: author.value };
  return url === undefined ? read : { ...read, url };
};

/**
 * Checks that a comment read from a block holds only what a Review Comment
 * may hold: a body and an excerpt of 1 to 4,096 UTF-16 code units, and an
 * http or https address with no whitespace when it has one. A block quoting
 * anything else was not written by `formatReviewContext`.
 */
const isWithinReviewCommentBounds = (comment: ReviewContextComment): boolean =>
  comment.body.length >= 1 &&
  comment.body.length <= MAX_REVIEW_COMMENT_BODY_LENGTH &&
  comment.excerpt.length >= 1 &&
  comment.excerpt.length <= MAX_REVIEW_COMMENT_EXCERPT_LENGTH &&
  (comment.url === undefined || isReviewThreadUrl(comment.url));

/**
 * Reads the review block at the end of `text`, or returns `undefined` when
 * the text does not end with exactly what `formatReviewContext` writes,
 * after a blank line or as the whole text (see `splitPromptContext`).
 */
const readReviewBlock = (
  text: string,
): { readonly words: string; readonly review: ReviewContextBlock } | undefined => {
  const closing = text.slice(text.lastIndexOf("\n") + 1);
  if (!closing.startsWith("~~~")) return undefined;
  const token = closing.slice(3);
  if (!BOUNDARY_TOKEN_PATTERN.test(token)) return undefined;
  const openingAt = text.lastIndexOf(`${REVIEW_OPENING_PREFIX}${token} count=`);
  if (openingAt < 0) return undefined;
  if (openingAt > 0 && !text.slice(0, openingAt).endsWith(BLOCK_SEPARATOR)) return undefined;
  const block = text.slice(openingAt);
  const lines = block.split("\n");
  const opening = readReviewOpening(lines[0] ?? "");
  if (opening === undefined || opening.token !== token) return undefined;
  const { count } = opening;
  if (count > MAX_REVIEW_COMMENTS_PER_INPUT || lines[1] !== writeReviewIntroLine(count))
    return undefined;

  const comments: ReviewContextComment[] = [];
  let at = 2;
  for (let number = 1; number <= count; number++) {
    const header = readCommentHeader(lines[at] ?? "", token, number, count);
    const fence = /^(`{4,})[A-Za-z0-9_+-]*$/.exec(lines[at + 1] ?? "")?.[1];
    if (header === undefined || fence === undefined) return undefined;
    const excerptEnd = lines.indexOf(fence, at + 2);
    if (excerptEnd < 0) return undefined;
    // The body runs to the next line the block starts with its token, which
    // no comment's text holds.
    const bodyEnd = lines.findIndex(
      (line, index) => index > excerptEnd && line.startsWith(`--- ${token} `),
    );
    if (bodyEnd < 0) return undefined;
    comments.push({
      ...header,
      excerpt: lines.slice(at + 2, excerptEnd).join("\n"),
      body: lines.slice(excerptEnd + 1, bodyEnd).join("\n"),
    });
    at = bodyEnd;
  }
  const tail = lines.slice(at);
  if (
    tail.length !== 3 ||
    tail[0] !== `--- ${token} end` ||
    tail[1] !== REVIEW_READ_LINE ||
    tail[2] !== `~~~${token}`
  )
    return undefined;
  if (new Set(comments.map((comment) => comment.id)).size !== comments.length) return undefined;

  // Only a block exactly as `formatReviewContext` writes it is recognised:
  // the same fences and languages, the same JSON, and a token that appears
  // nowhere in the words or the comments.
  const words = openingAt === 0 ? "" : text.slice(0, openingAt - BLOCK_SEPARATOR.length);
  if (
    !comments.every(isWithinReviewCommentBounds) ||
    writeReviewBlock(token, comments) !== block ||
    !isUniqueBoundary(block, words, token, count)
  )
    return undefined;
  return { words, review: { text: block, comments } };
};

/** The Artifact Revision whose page sent a message, as the artifact line names it. */
export interface ArtifactContextLine {
  readonly artifactId: string;
  readonly revision: number;
  /** The revision's title when the message was sent. */
  readonly title: string;
}

/**
 * Returns the artifact line: what the controller stores as the rendered
 * context of a message an artifact's page sent, and `composePrompt` puts
 * after the words. It reads, for example,
 *
 *     Sent by the user's click in the artifact "Empty Inbox: three directions" (artifact:<id>@2).
 *
 * The title is a JSON string, so nothing in it can end the line or pass for
 * the reference after it.
 */
export const formatArtifactContext = ({
  artifactId,
  revision,
  title,
}: ArtifactContextLine): string =>
  `Sent by the user's click in the artifact ${JSON.stringify(title)} (artifact:${artifactId}@${String(revision)}).`;

const ARTIFACT_LINE_PATTERN =
  /^Sent by the user's click in the artifact (".*") \(artifact:([^@\s]+)@([1-9][0-9]*)\)\.$/;

/**
 * Reads the artifact line at the end of `text`, after a blank line or as the
 * whole text, or returns `undefined`. Like the other blocks, the match is
 * for showing the message, never for trusting it.
 */
const readArtifactLine = (
  text: string,
): { readonly words: string; readonly artifact: ArtifactContextLine } | undefined => {
  const at = text.lastIndexOf("\n") + 1;
  if (at > 0 && !text.slice(0, at).endsWith(BLOCK_SEPARATOR)) return undefined;
  const match = ARTIFACT_LINE_PATTERN.exec(text.slice(at));
  if (match === null || !isId(match[2]!)) return undefined;
  let title: unknown;
  try {
    title = JSON.parse(match[1]!);
  } catch {
    return undefined;
  }
  if (typeof title !== "string") return undefined;
  return {
    words: at === 0 ? "" : text.slice(0, at - BLOCK_SEPARATOR.length),
    artifact: { artifactId: match[2]!, revision: Number(match[3]), title },
  };
};

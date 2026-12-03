/**
 * The lines a Review Comment quotes, read from a File Diff's unified patch.
 * The CLI's `hercule review-comment add` and the desktop gutter both quote
 * lines this way, so a comment's excerpt is the same whichever wrote it.
 */
import { MAX_REVIEW_COMMENT_EXCERPT_LENGTH, type ReviewCommentSide } from "@hercule/contract";

/** A hunk header: `@@ -<old start>[,<old count>] +<new start>[,<new count>] @@`. */
const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Returns lines `startLine` to `endLine` of one side of a unified patch,
 * joined by line feeds, or `undefined` when any of them is not in a hunk on
 * that side. Lines are numbered as the diff numbers them: `old` counts the
 * file before the change (context and removed lines), `new` the file after
 * it (context and added lines).
 *
 * The text before the first hunk header (`diff --git`, `---`, `+++`) is
 * skipped, and so is git's `\ No newline at end of file` marker.
 */
export const extractPatchLines = (
  patch: string,
  side: ReviewCommentSide,
  startLine: number,
  endLine: number,
): string | undefined => {
  const found = new Map<number, string>();
  let oldLine: number | undefined;
  let newLine: number | undefined;
  for (const line of patch.split("\n")) {
    const header = HUNK_HEADER.exec(line);
    if (header !== null) {
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      continue;
    }
    if (oldLine === undefined || newLine === undefined) continue;
    const marker = line[0];
    const text = line.slice(1);
    if (marker === " ") {
      found.set(side === "old" ? oldLine : newLine, text);
      oldLine++;
      newLine++;
    } else if (marker === "-") {
      if (side === "old") found.set(oldLine, text);
      oldLine++;
    } else if (marker === "+") {
      if (side === "new") found.set(newLine, text);
      newLine++;
    }
  }
  const lines: string[] = [];
  for (let number = startLine; number <= endLine; number++) {
    const text = found.get(number);
    if (text === undefined) return undefined;
    lines.push(text);
  }
  return lines.join("\n");
};

/** What stands for the part of a long excerpt that is cut out. */
const CUT_MARK = "\n…\n";

/**
 * Returns `excerpt` cut in the middle to at most
 * `MAX_REVIEW_COMMENT_EXCERPT_LENGTH` UTF-16 code units, the most a Review
 * Comment keeps, with a line holding `…` where the middle was. A shorter
 * excerpt is returned unchanged. The start and the end are what place the
 * comment again after the file changed, so both are kept. A cut never splits
 * a character made of two code units.
 */
export const cutExcerpt = (excerpt: string): string => {
  if (excerpt.length <= MAX_REVIEW_COMMENT_EXCERPT_LENGTH) return excerpt;
  const room = MAX_REVIEW_COMMENT_EXCERPT_LENGTH - CUT_MARK.length;
  let headEnd = Math.ceil(room / 2);
  let tailStart = excerpt.length - (room - headEnd);
  // Moves each cut off the middle of a surrogate pair, to the side that keeps the text shorter.
  if (isLowSurrogate(excerpt.charCodeAt(headEnd))) headEnd--;
  if (isLowSurrogate(excerpt.charCodeAt(tailStart))) tailStart++;
  return `${excerpt.slice(0, headEnd)}${CUT_MARK}${excerpt.slice(tailStart)}`;
};

/** Checks whether a UTF-16 code unit is the second half of a surrogate pair. */
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/**
 * The lines a Review Comment quotes, read from a File Diff's unified patch.
 * The CLI's `hercule review-comment add` and the desktop gutter both quote
 * lines this way, so a comment's excerpt is the same whichever wrote it.
 */
import { MAX_REVIEW_COMMENT_EXCERPT_LENGTH, type ReviewCommentSide } from "@hercule/contract";

/** A hunk header: `@@ -<old start>[,<old count>] +<new start>[,<new count>] @@`. A count left out is 1. */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** One line of a hunk, as the diff numbers it: a removed line has only an old number, an added one only a new number. */
export interface PatchRow {
  /** Which hunk of the patch the line is in, counted from 0. */
  readonly hunk: number;
  readonly kind: "context" | "removed" | "added";
  readonly oldLine?: number;
  readonly newLine?: number;
  readonly text: string;
}

/**
 * Returns the lines of a unified patch, in the order the patch holds them.
 * Lines are numbered as the diff numbers them: `old` counts the file before
 * the change (context and removed lines), `new` the file after it (context
 * and added lines).
 *
 * Each hunk is read for exactly the lines its header counts, so nothing
 * after it is taken for a line of the file: not the text before the first
 * hunk header (`diff --git`, `---`, `+++`), and not the headers of a second
 * section, which a patch has when a file changes type, such as from a
 * regular file to a symbolic link. Git's `\ No newline at end of file` marker
 * is skipped.
 */
export const readPatchRows = (patch: string): readonly PatchRow[] => {
  const rows: PatchRow[] = [];
  let hunk = -1;
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    const marker = line[0];
    const text = line.slice(1);
    if (marker === " " && oldLeft > 0 && newLeft > 0) {
      rows.push({ hunk, kind: "context", oldLine: oldLine++, newLine: newLine++, text });
      oldLeft--;
      newLeft--;
    } else if (marker === "-" && oldLeft > 0) {
      rows.push({ hunk, kind: "removed", oldLine: oldLine++, text });
      oldLeft--;
    } else if (marker === "+" && newLeft > 0) {
      rows.push({ hunk, kind: "added", newLine: newLine++, text });
      newLeft--;
    } else if (marker !== "\\") {
      // Any other line is outside every hunk, and may start the next one. A
      // hunk cut short ends here too.
      const header = HUNK_HEADER.exec(line);
      if (header !== null) hunk++;
      oldLine = Number(header?.[1] ?? 0);
      oldLeft = header === null ? 0 : Number(header[2] ?? 1);
      newLine = Number(header?.[3] ?? 0);
      newLeft = header === null ? 0 : Number(header[4] ?? 1);
    }
  }
  return rows;
};

/**
 * Returns the lines of one side of a unified patch, by line number, in the
 * order the patch holds them (`readPatchRows`).
 */
export const readPatchSide = (
  patch: string,
  side: ReviewCommentSide,
): ReadonlyMap<number, string> => {
  const found = new Map<number, string>();
  for (const row of readPatchRows(patch)) {
    const line = side === "old" ? row.oldLine : row.newLine;
    if (line !== undefined) found.set(line, row.text);
  }
  return found;
};

/**
 * Returns lines `startLine` to `endLine` of one side of a unified patch
 * (`readPatchSide`), joined by line feeds, or `undefined` when any of them is
 * not in a hunk on that side.
 */
export const extractPatchLines = (
  patch: string,
  side: ReviewCommentSide,
  startLine: number,
  endLine: number,
): string | undefined => {
  const found = readPatchSide(patch, side);
  const lines: string[] = [];
  for (let number = startLine; number <= endLine; number++) {
    const text = found.get(number);
    if (text === undefined) return undefined;
    lines.push(text);
  }
  return lines.join("\n");
};

/** What starts a file's section of a git patch, at the start of a line. */
const SECTION_HEADER = "diff --git ";

/**
 * Returns the first file section of `patch`: the text before its second
 * `diff --git` line, or the whole patch when it has one section or none. A
 * file whose type changed, such as from a regular file to a symbolic link,
 * has two sections, and the diff draws the first only, so a comment is
 * placed, and a new one quotes its lines, on that section alone. Lines end
 * at a line feed only, as git and the diff split them: a carriage return or
 * a Unicode line separator inside a changed line starts no section.
 */
export const readFirstSection = (patch: string): string => {
  const first = patch.startsWith(SECTION_HEADER) ? 0 : patch.indexOf(`\n${SECTION_HEADER}`);
  if (first < 0) return patch;
  const second = patch.indexOf(`\n${SECTION_HEADER}`, first + 1);
  return second < 0 ? patch : patch.slice(0, second + 1);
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
export const cutExcerpt = (excerpt: string): string =>
  cutInMiddle(excerpt, MAX_REVIEW_COMMENT_EXCERPT_LENGTH);

/**
 * Returns `text` cut in the middle to at most `maximum` UTF-16 code units,
 * with a line holding `…` where the middle was, or `text` unchanged when it
 * fits. A cut never splits a character made of two code units.
 */
export const cutInMiddle = (text: string, maximum: number): string => {
  if (text.length <= maximum) return text;
  const room = maximum - CUT_MARK.length;
  let headEnd = Math.ceil(room / 2);
  let tailStart = text.length - (room - headEnd);
  // Moves each cut off the middle of a surrogate pair, to the side that keeps the text shorter.
  if (isLowSurrogate(text.charCodeAt(headEnd))) headEnd--;
  if (isLowSurrogate(text.charCodeAt(tailStart))) tailStart++;
  return `${text.slice(0, headEnd)}${CUT_MARK}${text.slice(tailStart)}`;
};

/**
 * Returns the two parts `cutExcerpt` kept of a long excerpt, the text before
 * its cut mark and the text after it, or undefined when `excerpt` is not
 * what `cutExcerpt` returns for a text it cut. The mark sits where the cut
 * puts it, so a mark the text itself holds elsewhere is never taken for it.
 */
export const splitCutExcerpt = (
  excerpt: string,
): { readonly head: string; readonly tail: string } | undefined => {
  const room = MAX_REVIEW_COMMENT_EXCERPT_LENGTH - CUT_MARK.length;
  const headEnd = Math.ceil(room / 2);
  // The cut moves back one code unit when it would split a surrogate pair.
  for (const at of [headEnd, headEnd - 1]) {
    if (excerpt.startsWith(CUT_MARK, at)) {
      return { head: excerpt.slice(0, at), tail: excerpt.slice(at + CUT_MARK.length) };
    }
  }
  return undefined;
};

/** Checks whether a UTF-16 code unit is the second half of a surrogate pair. */
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

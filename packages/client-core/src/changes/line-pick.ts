/**
 * The lines a drag over a File Diff picks for a Review Comment. A drag can
 * run over lines a comment cannot quote, so the pick is cut to what it can:
 * lines of one side, in one hunk. The drag is drawn with the same cut, so
 * what the user sees picked is what the comment saves.
 *
 * The cut reads line numbers only, never the order of the patch's rows or of
 * the screen's: the diff library may draw a replaced block's added lines
 * above its removed ones, and a pick that followed either order would
 * quote lines the user never swept.
 */
import type { ReviewCommentSide } from "@hercule/contract";
import { readFirstSection, readPatchRows } from "./patch-lines";

/** One end of a drag: a line, counted on one side. A context line counts on both. */
export interface PickPoint {
  readonly side: ReviewCommentSide;
  readonly line: number;
}

/** Lines of one side, counted as the diff numbers them. */
export interface PickedLines {
  readonly side: ReviewCommentSide;
  readonly startLine: number;
  readonly endLine: number;
}

/** The first and last line one side of each hunk holds, for the hunks that hold any, in ascending order. */
interface SideRanges {
  readonly first: number[];
  readonly last: number[];
}

/** The patch's lines as a pick reads them: built once per patch by `indexPatchLines`. */
export interface PatchLineIndex {
  readonly old: SideRanges;
  readonly new: SideRanges;
  /** Each run of consecutive context lines: where it starts on each side, and its length. In ascending order. */
  readonly context: {
    readonly old: number[];
    readonly new: number[];
    readonly length: number[];
  };
}

/** Returns the index of the last of ascending `values` that is at most `value`, or -1. */
const lastAtMost = (values: readonly number[], value: number): number => {
  let low = 0;
  let high = values.length - 1;
  let found = -1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if ((values[middle] ?? Infinity) <= value) {
      found = middle;
      low = middle + 1;
    } else high = middle - 1;
  }
  return found;
};

/**
 * Returns the index of `patch`'s lines, read from its first file section
 * (`readFirstSection`), for `clampLinePick`.
 */
export const indexPatchLines = (patch: string): PatchLineIndex => {
  const index: PatchLineIndex = {
    old: { first: [], last: [] },
    new: { first: [], last: [] },
    context: { old: [], new: [], length: [] },
  };
  let hunk = -1;
  let seen = { old: -1, new: -1 };
  let run = -1;
  for (const row of readPatchRows(readFirstSection(patch))) {
    if (row.hunk !== hunk) {
      hunk = row.hunk;
      seen = { old: -1, new: -1 };
      run = -1;
    }
    for (const side of ["old", "new"] as const) {
      const line = side === "old" ? row.oldLine : row.newLine;
      if (line === undefined) continue;
      const ranges = index[side];
      if (seen[side] === hunk) ranges.last[ranges.last.length - 1] = line;
      else {
        seen[side] = hunk;
        ranges.first.push(line);
        ranges.last.push(line);
      }
    }
    if (row.kind !== "context") run = -1;
    else if (run >= 0) index.context.length[run] = (index.context.length[run] ?? 0) + 1;
    else {
      run = index.context.length.length;
      index.context.old.push(row.oldLine ?? 0);
      index.context.new.push(row.newLine ?? 0);
      index.context.length.push(1);
    }
  }
  return index;
};

/** Returns the line of the other side that the context line `line` of `side` is, or undefined when it is not a context line. */
const mapContextLine = (
  index: PatchLineIndex,
  side: ReviewCommentSide,
  line: number,
): number | undefined => {
  const from = index.context[side];
  const to = index.context[side === "old" ? "new" : "old"];
  const run = lastAtMost(from, line);
  const offset = line - (from[run] ?? 0);
  return run >= 0 && offset < (index.context.length[run] ?? 0)
    ? (to[run] ?? 0) + offset
    : undefined;
};

/**
 * Returns the lines of the pick that runs from `anchor`, where the press
 * started, to `current`, where the pointer is, or undefined when the pointer
 * gives the pick nothing new: `anchor` is not a line of the patch, or
 * `current` is a changed line of the other side. The caller then keeps the
 * pick's last lines.
 *
 * The pick stays on the side of `anchor`. A context line counts on the
 * anchor's side, as the line it is there. A `current` in another hunk counts
 * as the edge of the anchor's hunk on that side, in the direction of the
 * pointer, so a pick never spans lines the diff leaves out. The lines are in
 * ascending order whichever way the drag runs.
 */
export const clampLinePick = (
  index: PatchLineIndex,
  anchor: PickPoint,
  current: PickPoint,
): PickedLines | undefined => {
  const ranges = index[anchor.side];
  const hunk = lastAtMost(ranges.first, anchor.line);
  const low = ranges.first[hunk];
  const high = ranges.last[hunk];
  if (low === undefined || high === undefined || anchor.line > high) return undefined;
  const end =
    current.side === anchor.side ? current.line : mapContextLine(index, current.side, current.line);
  if (end === undefined) return undefined;
  const clamped = Math.min(Math.max(end, low), high);
  return {
    side: anchor.side,
    startLine: Math.min(anchor.line, clamped),
    endLine: Math.max(anchor.line, clamped),
  };
};

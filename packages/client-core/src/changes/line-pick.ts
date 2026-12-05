/**
 * The lines a drag over a File Diff picks for a Review Comment. A drag can
 * run over lines a comment cannot quote, so the pick is cut to what it can:
 * lines of one side, in one hunk. The drag is drawn with the same cut, so
 * what the user sees picked is what the comment saves.
 */
import type { ReviewCommentSide } from "@hercule/contract";
import type { PatchRow } from "./patch-lines";

/** How a diff lays its rows out, as far as a pick cares. */
export type PickLayout = "stacked" | "split";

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

const lineOf = (row: PatchRow, side: ReviewCommentSide): number | undefined =>
  side === "old" ? row.oldLine : row.newLine;

/**
 * Returns, for each row, the row of the screen it is drawn on. Stacked, that
 * is its own. Split, a removed line and an added line of one change sit side
 * by side, the first with the first, so a change takes as many screen rows
 * as its longer half.
 */
const screenRows = (rows: readonly PatchRow[], layout: PickLayout): readonly number[] => {
  if (layout === "stacked") return rows.map((_, index) => index);
  const screen: number[] = [];
  let base = 0;
  let removed = 0;
  let added = 0;
  let hunk = -1;
  for (const row of rows) {
    if (row.kind === "context" || row.hunk !== hunk) {
      base += Math.max(removed, added);
      removed = 0;
      added = 0;
      hunk = row.hunk;
    }
    if (row.kind === "context") screen.push(base++);
    else if (row.kind === "removed") screen.push(base + removed++);
    else screen.push(base + added++);
  }
  return screen;
};

/**
 * Returns the lines of the pick that runs from `anchor`, where the press
 * started, to `current`, where the pointer is, or undefined when `anchor` is
 * not a line of the patch. `rows` are the patch's lines (`readPatchRows`).
 *
 * The pick is on the side of `anchor`, and in the hunk of `anchor`: a
 * `current` in another hunk counts as the edge of the anchor's hunk on its
 * way, so a pick never spans lines the diff leaves out. A `current` on the
 * other side counts as the screen row it is on, and the pick takes the
 * anchor's side lines from there to the anchor, so dragging from a removed
 * line down into an added one picks the removed lines down to the added
 * ones, in the stacked layout. A `current` that is not a line of the patch
 * leaves the anchor's line alone. The lines are in ascending order whichever
 * way the drag runs.
 */
export const clampLinePick = (
  rows: readonly PatchRow[],
  layout: PickLayout,
  anchor: PickPoint,
  current: PickPoint,
): PickedLines | undefined => {
  const find = (point: PickPoint): number =>
    rows.findIndex((row) => lineOf(row, point.side) === point.line);
  const anchorIndex = find(anchor);
  const anchorRow = rows[anchorIndex];
  if (anchorRow === undefined) return undefined;
  const found = find(current);
  const currentRow = rows[found] ?? anchorRow;
  const screen = screenRows(rows, layout);
  let currentScreen = screen[found < 0 ? anchorIndex : found] ?? 0;
  const anchorScreen = screen[anchorIndex] ?? 0;
  if (currentRow.hunk !== anchorRow.hunk) {
    // The screen row of the anchor's hunk's far edge, toward the pointer.
    const inHunk = rows.flatMap((row, index) =>
      row.hunk === anchorRow.hunk ? [screen[index] ?? 0] : [],
    );
    currentScreen = currentRow.hunk > anchorRow.hunk ? Math.max(...inHunk) : Math.min(...inHunk);
  }
  const first = Math.min(anchorScreen, currentScreen);
  const last = Math.max(anchorScreen, currentScreen);
  const lines = rows.flatMap((row, index) => {
    const line = lineOf(row, anchor.side);
    const at = screen[index] ?? 0;
    return row.hunk === anchorRow.hunk && line !== undefined && at >= first && at <= last
      ? [line]
      : [];
  });
  return { side: anchor.side, startLine: Math.min(...lines), endLine: Math.max(...lines) };
};

/**
 * Returns what a comment form calls the lines it is for, to follow "Comment on": `line 46`, or
 * `lines 46 to 52`, with ` (removed)` after it for the lines of the old
 * side.
 */
export const describePickedLines = (lines: PickedLines): string => {
  const which =
    lines.startLine === lines.endLine
      ? `line ${String(lines.startLine)}`
      : `lines ${String(lines.startLine)} to ${String(lines.endLine)}`;
  return lines.side === "old" ? `${which} (removed)` : which;
};

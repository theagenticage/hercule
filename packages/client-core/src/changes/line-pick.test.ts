/**
 * Tests the cut a drag over a diff gets: one side, one hunk, ascending, and
 * the same lines drawn as saved, in both layouts; and the name a form gives
 * the lines.
 */
import { describe, expect, it } from "vitest";
import { clampLinePick, describePickedLines, type PickLayout } from "./line-pick";
import { readPatchRows } from "./patch-lines";

const PATCH = [
  "diff --git a/src/cart.ts b/src/cart.ts",
  "--- a/src/cart.ts",
  "+++ b/src/cart.ts",
  "@@ -10,5 +10,6 @@",
  " context a",
  "-removed 1",
  "-removed 2",
  "+added 1",
  "+added 2",
  "+added 3",
  " context b",
  " context c",
  "@@ -40,2 +41,2 @@",
  "-removed 40",
  "+added 41",
  " context z",
].join("\n");
// Old: a 10, removed 11 and 12, b 13, c 14, then 40 removed, 41 z.
// New: a 10, added 11 to 13, b 14, c 15, then 41 added, 42 z.

const ROWS = readPatchRows(PATCH);
const pick = (
  layout: PickLayout,
  anchor: readonly ["old" | "new", number],
  current: readonly ["old" | "new", number],
) =>
  clampLinePick(
    ROWS,
    layout,
    { side: anchor[0], line: anchor[1] },
    { side: current[0], line: current[1] },
  );

describe("clampLinePick", () => {
  it("picks the lines between the ends on the side the press started on", () => {
    expect(pick("stacked", ["new", 11], ["new", 13])).toEqual({
      side: "new",
      startLine: 11,
      endLine: 13,
    });
    expect(pick("stacked", ["old", 11], ["old", 11])).toEqual({
      side: "old",
      startLine: 11,
      endLine: 11,
    });
  });

  it("puts the lines in ascending order when the drag runs upward", () => {
    expect(pick("stacked", ["new", 13], ["new", 11])).toEqual({
      side: "new",
      startLine: 11,
      endLine: 13,
    });
  });

  it("stops a drag from a removed line into added ones at the last removed line, stacked", () => {
    expect(pick("stacked", ["old", 11], ["new", 12])).toEqual({
      side: "old",
      startLine: 11,
      endLine: 12,
    });
  });

  it("stops a drag from an added line up into removed ones at the first added line, stacked", () => {
    expect(pick("stacked", ["new", 12], ["old", 11])).toEqual({
      side: "new",
      startLine: 11,
      endLine: 12,
    });
  });

  it("counts a context line on both sides, so a drag over it stays on the side of its press", () => {
    // New side from context a down to context b: the removed lines are not on it.
    expect(pick("stacked", ["new", 10], ["new", 14])).toEqual({
      side: "new",
      startLine: 10,
      endLine: 14,
    });
    // Old side, with the end on a context line the diff numbers 14 on the new side.
    expect(pick("stacked", ["old", 11], ["new", 14])).toEqual({
      side: "old",
      startLine: 11,
      endLine: 13,
    });
    // The same context line, pressed on the old side.
    expect(pick("stacked", ["old", 10], ["old", 13])).toEqual({
      side: "old",
      startLine: 10,
      endLine: 13,
    });
  });

  it("stops at the edge of the hunk the press started in, either way", () => {
    expect(pick("stacked", ["new", 14], ["new", 42])).toEqual({
      side: "new",
      startLine: 14,
      endLine: 15,
    });
    expect(pick("stacked", ["old", 41], ["old", 10])).toEqual({
      side: "old",
      startLine: 40,
      endLine: 41,
    });
  });

  it("keeps a drag to the screen rows it crosses in the split layout", () => {
    // Removed 11 sits beside added 11: a drag across the columns picks one line.
    expect(pick("split", ["old", 11], ["new", 11])).toEqual({
      side: "old",
      startLine: 11,
      endLine: 11,
    });
    expect(pick("split", ["new", 11], ["old", 12])).toEqual({
      side: "new",
      startLine: 11,
      endLine: 12,
    });
    // Added 13 has nothing beside it, so a drag down from removed 12 stops at it.
    expect(pick("split", ["old", 11], ["new", 13])).toEqual({
      side: "old",
      startLine: 11,
      endLine: 12,
    });
  });

  it("picks nothing from a press that is not on a line of the patch, and the anchor alone for an end that is not", () => {
    expect(pick("stacked", ["new", 99], ["new", 11])).toBeUndefined();
    expect(pick("stacked", ["new", 11], ["new", 99])).toEqual({
      side: "new",
      startLine: 11,
      endLine: 11,
    });
  });
});

describe("describePickedLines", () => {
  it("names one line, a range, and the removed side", () => {
    expect(describePickedLines({ side: "new", startLine: 46, endLine: 46 })).toBe("line 46");
    expect(describePickedLines({ side: "new", startLine: 46, endLine: 52 })).toBe("lines 46 to 52");
    expect(describePickedLines({ side: "old", startLine: 46, endLine: 46 })).toBe(
      "line 46 (removed)",
    );
    expect(describePickedLines({ side: "old", startLine: 46, endLine: 52 })).toBe(
      "lines 46 to 52 (removed)",
    );
  });
});

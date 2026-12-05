/**
 * Tests the cut a drag over a diff gets: one side, one hunk, ascending, read
 * from line numbers alone.
 */
import { describe, expect, it } from "vitest";
import { clampLinePick, indexPatchLines } from "./line-pick";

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

const INDEX = indexPatchLines(PATCH);
type Point = readonly ["old" | "new", number];
const pick = (anchor: Point, current: Point) =>
  clampLinePick(
    INDEX,
    { side: anchor[0], line: anchor[1] },
    { side: current[0], line: current[1] },
  );

describe("clampLinePick", () => {
  it("picks the lines between the ends on the anchor's side, ascending whichever way the drag runs", () => {
    expect(pick(["new", 11], ["new", 13])).toEqual({ side: "new", startLine: 11, endLine: 13 });
    expect(pick(["new", 13], ["new", 11])).toEqual({ side: "new", startLine: 11, endLine: 13 });
    expect(pick(["old", 12], ["old", 11])).toEqual({ side: "old", startLine: 11, endLine: 12 });
    expect(pick(["new", 12], ["new", 12])).toEqual({ side: "new", startLine: 12, endLine: 12 });
  });

  it("gives a pointer on a changed line of the other side nothing, so the caller keeps its last lines", () => {
    expect(pick(["old", 11], ["new", 12])).toBeUndefined();
    expect(pick(["new", 11], ["old", 12])).toBeUndefined();
  });

  it("gives a pointer on an added line inside a replaced block nothing when the anchor is old-side context", () => {
    // Drawn `context a, added..., removed...`, or the other way round: either way the added
    // lines are not lines of the old side.
    expect(pick(["old", 10], ["new", 11])).toBeUndefined();
    expect(pick(["old", 10], ["new", 13])).toBeUndefined();
    expect(pick(["old", 10], ["old", 12])).toEqual({ side: "old", startLine: 10, endLine: 12 });
  });

  it("counts a context line on the anchor's side as the line it is there", () => {
    // Context b is old 13 and new 14, context c old 14 and new 15.
    expect(pick(["old", 11], ["new", 14])).toEqual({ side: "old", startLine: 11, endLine: 13 });
    expect(pick(["new", 11], ["old", 14])).toEqual({ side: "new", startLine: 11, endLine: 15 });
    expect(pick(["new", 15], ["old", 10])).toEqual({ side: "new", startLine: 10, endLine: 15 });
  });

  it("cuts a pointer in another hunk to the anchor's hunk edge on its way, down and up", () => {
    expect(pick(["new", 12], ["new", 42])).toEqual({ side: "new", startLine: 12, endLine: 15 });
    expect(pick(["old", 12], ["old", 41])).toEqual({ side: "old", startLine: 12, endLine: 14 });
    expect(pick(["new", 42], ["new", 10])).toEqual({ side: "new", startLine: 41, endLine: 42 });
    expect(pick(["old", 41], ["new", 10])).toEqual({ side: "old", startLine: 40, endLine: 41 });
    // A context line of another hunk counts on the anchor's side too.
    expect(pick(["old", 12], ["new", 42])).toEqual({ side: "old", startLine: 12, endLine: 14 });
  });

  it("picks nothing from a press that is not on a line of the patch", () => {
    expect(pick(["new", 99], ["new", 11])).toBeUndefined();
    expect(pick(["new", 5], ["new", 11])).toBeUndefined();
    // New 16 to 40 lie between the hunks.
    expect(pick(["new", 30], ["new", 11])).toBeUndefined();
  });

  it("cuts a pointer move over a 200,000-line patch in no time", () => {
    // 50,000 blocks of a context line, a removed line, and two added lines: 100,000 old and 150,000 new lines.
    const blocks = 50_000;
    const lines = [`@@ -1,${String(blocks * 2)} +1,${String(blocks * 3)} @@`];
    for (let block = 0; block < blocks; block++) lines.push(" same", "-old", "+new", "+new");
    const patch = lines.join("\n");
    const index = indexPatchLines(patch);
    const started = performance.now();
    expect(clampLinePick(index, { side: "old", line: 10 }, { side: "new", line: 149_998 })).toEqual(
      {
        side: "old",
        startLine: 10,
        endLine: 99_999,
      },
    );
    expect(clampLinePick(index, { side: "new", line: 150_000 }, { side: "old", line: 1 })).toEqual({
      side: "new",
      startLine: 1,
      endLine: 150_000,
    });
    for (let move = 0; move < 1000; move++) {
      clampLinePick(index, { side: "old", line: 10 }, { side: "old", line: move * 100 });
    }
    expect(performance.now() - started).toBeLessThan(100);
  });
});

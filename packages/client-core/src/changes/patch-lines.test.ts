/**
 * Tests that the lines a Review Comment quotes are read from either side of a
 * unified patch as the diff numbers them, that a line outside every hunk
 * quotes nothing, and that a long excerpt is cut in the middle.
 */
import { MAX_REVIEW_COMMENT_EXCERPT_LENGTH } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import { cutExcerpt, extractPatchLines, readFirstSection, splitCutExcerpt } from "./patch-lines";
import { placeReviewComment } from "./review-placement";

const PATCH = [
  "diff --git a/src/cart.ts b/src/cart.ts",
  "--- a/src/cart.ts",
  "+++ b/src/cart.ts",
  "@@ -10,4 +10,5 @@ export const total = (items) => {",
  "   const sum = items.reduce(add, 0);",
  "-  return sum;",
  "+  const delivery = deliveryCost(items);",
  "+  return sum + delivery;",
  " }",
  " ",
  "@@ -40,2 +41,2 @@",
  "-old tail",
  "+new tail",
  " last",
  "\\ No newline at end of file",
].join("\n");

/**
 * A pull request's file as the GitHub plugin writes it: the git header lines
 * it puts before GitHub's hunks, here for a rename, and GitHub's hunks, which
 * end with no line feed.
 */
const GITHUB_PATCH = [
  "diff --git a/src/basket.ts b/src/cart.ts",
  "rename from src/basket.ts",
  "rename to src/cart.ts",
  "--- a/src/basket.ts",
  "+++ b/src/cart.ts",
  "@@ -1,3 +1,3 @@",
  " export const total = (items) =>",
  "-  items.reduce(add, 0);",
  "+  items.reduce(add, 0) + delivery(items);",
].join("\n");

describe("a patch with the header lines the GitHub plugin writes", () => {
  it("quotes lines of either side and places a comment on them, past the rename lines", () => {
    expect(extractPatchLines(GITHUB_PATCH, "new", 1, 2)).toBe(
      "export const total = (items) =>\n  items.reduce(add, 0) + delivery(items);",
    );
    expect(extractPatchLines(GITHUB_PATCH, "old", 2, 2)).toBe("  items.reduce(add, 0);");
    expect(
      placeReviewComment(GITHUB_PATCH, "new", "  items.reduce(add, 0) + delivery(items);"),
    ).toEqual({ kind: "placed", startLine: 2, endLine: 2 });
  });

  it("quotes nothing from a rename alone, which has no hunk", () => {
    const renameOnly = "diff --git a/a.png b/b.png\nrename from a.png\nrename to b.png";
    expect(extractPatchLines(renameOnly, "new", 1, 1)).toBeUndefined();
  });
});

describe("extractPatchLines", () => {
  it("reads added and context lines on the new side", () => {
    expect(extractPatchLines(PATCH, "new", 10, 12)).toBe(
      [
        "  const sum = items.reduce(add, 0);",
        "  const delivery = deliveryCost(items);",
        "  return sum + delivery;",
      ].join("\n"),
    );
  });

  it("reads removed and context lines on the old side", () => {
    expect(extractPatchLines(PATCH, "old", 11, 12)).toBe(["  return sum;", "}"].join("\n"));
  });

  it("reads one line, an empty context line, and a later hunk", () => {
    expect(extractPatchLines(PATCH, "new", 14, 14)).toBe("");
    expect(extractPatchLines(PATCH, "new", 41, 42)).toBe("new tail\nlast");
    expect(extractPatchLines(PATCH, "old", 40, 41)).toBe("old tail\nlast");
  });

  it("quotes nothing when a line is outside every hunk on that side", () => {
    expect(extractPatchLines(PATCH, "new", 9, 10)).toBeUndefined();
    expect(extractPatchLines(PATCH, "new", 14, 41)).toBeUndefined();
    expect(extractPatchLines(PATCH, "old", 14, 14)).toBeUndefined();
    expect(extractPatchLines("", "new", 1, 1)).toBeUndefined();
  });

  it("reads each section of a file that changed type, and no header of the second for a line", () => {
    // A regular file replaced by a symbolic link: git writes two sections.
    const typeChange = [
      "diff --git a/link b/link",
      "deleted file mode 100644",
      "index 3b18e51..0000000",
      "--- a/link",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-line one",
      "-line two",
      "diff --git a/link b/link",
      "new file mode 120000",
      "index 0000000..1de5659",
      "--- /dev/null",
      "+++ b/link",
      "@@ -0,0 +1 @@",
      "+target",
      "\\ No newline at end of file",
    ].join("\n");
    expect(extractPatchLines(typeChange, "old", 1, 2)).toBe("line one\nline two");
    expect(extractPatchLines(typeChange, "old", 3, 3)).toBeUndefined();
    expect(extractPatchLines(typeChange, "new", 1, 1)).toBe("target");
    expect(extractPatchLines(typeChange, "new", 2, 2)).toBeUndefined();
  });

  it("reads a hunk that follows one cut short", () => {
    const cut = ["@@ -1,3 +1,3 @@", " one", "@@ -9,1 +9,1 @@", "-nine", "+NINE"].join("\n");
    expect(extractPatchLines(cut, "new", 9, 9)).toBe("NINE");
    expect(extractPatchLines(cut, "new", 2, 2)).toBeUndefined();
  });

  it("does not take the file headers for lines", () => {
    expect(extractPatchLines("--- a/x\n+++ b/x\n", "new", 1, 1)).toBeUndefined();
  });
});

describe("cutExcerpt", () => {
  it("returns an excerpt within the limit unchanged", () => {
    const excerpt = "x".repeat(MAX_REVIEW_COMMENT_EXCERPT_LENGTH);
    expect(cutExcerpt(excerpt)).toBe(excerpt);
  });

  it("keeps the start and the end of a longer excerpt, with a mark for the middle", () => {
    const excerpt = `${"a".repeat(3000)}${"b".repeat(3000)}`;
    const cut = cutExcerpt(excerpt);
    expect(cut).toHaveLength(MAX_REVIEW_COMMENT_EXCERPT_LENGTH);
    expect(cut.startsWith("a".repeat(2000))).toBe(true);
    expect(cut.endsWith("b".repeat(2000))).toBe(true);
    expect(cut).toContain("\n…\n");
  });

  it("never splits a character made of two code units", () => {
    const cut = cutExcerpt("😀".repeat(MAX_REVIEW_COMMENT_EXCERPT_LENGTH));
    expect(cut.length).toBeLessThanOrEqual(MAX_REVIEW_COMMENT_EXCERPT_LENGTH);
    expect(cut).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );
  });
});

describe("readFirstSection", () => {
  it("keeps the first section of a file whose type changed, which is the one the diff draws", () => {
    const first = [
      "diff --git a/link b/link",
      "deleted file mode 100644",
      "--- a/link",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-target.txt",
      "",
    ].join("\n");
    const second = [
      "diff --git a/link b/link",
      "new file mode 120000",
      "--- /dev/null",
      "+++ b/link",
      "@@ -0,0 +1 @@",
      "+target.txt",
      "",
    ].join("\n");
    expect(readFirstSection(`${first}${second}`)).toBe(first);
    expect(readFirstSection(first)).toBe(first);
    expect(readFirstSection(PATCH)).toBe(PATCH);
  });

  it("starts a section only at a line feed, never at a carriage return or a Unicode line separator", () => {
    const section = [
      "diff --git a/notes.txt b/notes.txt",
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1 +1,3 @@",
      "-old",
      "+one\rdiff --git a/x b/x",
      "+two\u2028diff --git a/y b/y",
      "+three\u2029diff --git a/z b/z",
      "",
    ].join("\n");
    expect(readFirstSection(section)).toBe(section);
  });
});

describe("splitCutExcerpt", () => {
  it("returns the head and the tail a cut kept, and nothing for an excerpt that was not cut", () => {
    const long = `${"a".repeat(3000)}\n${"b".repeat(3000)}`;
    const parts = splitCutExcerpt(cutExcerpt(long))!;
    expect(parts.head).toBe("a".repeat(2047));
    expect(`${parts.head}\n…\n${parts.tail}`).toBe(cutExcerpt(long));
    expect(splitCutExcerpt("a\n…\nb")).toBeUndefined();
  });
});

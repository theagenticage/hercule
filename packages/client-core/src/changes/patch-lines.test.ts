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

describe("patch lines and excerpts", () => {
  it("extracts lines from unified, GitHub rename, type-change, and truncated hunks and rejects out-of-hunk ranges", () => {
    expect(extractPatchLines(GITHUB_PATCH, "new", 1, 2)).toBe(
      "export const total = (items) =>\n  items.reduce(add, 0) + delivery(items);",
    );
    expect(extractPatchLines(GITHUB_PATCH, "old", 2, 2)).toBe("  items.reduce(add, 0);");
    expect(
      placeReviewComment(GITHUB_PATCH, "new", "  items.reduce(add, 0) + delivery(items);"),
    ).toEqual({ kind: "placed", startLine: 2, endLine: 2 });
    expect(
      extractPatchLines(
        "diff --git a/a.png b/b.png\nrename from a.png\nrename to b.png",
        "new",
        1,
        1,
      ),
    ).toBeUndefined();

    expect(extractPatchLines(PATCH, "new", 10, 12)).toBe(
      [
        "  const sum = items.reduce(add, 0);",
        "  const delivery = deliveryCost(items);",
        "  return sum + delivery;",
      ].join("\n"),
    );
    expect(extractPatchLines(PATCH, "old", 11, 12)).toBe("  return sum;\n}");
    expect(extractPatchLines(PATCH, "new", 14, 14)).toBe("");
    expect(extractPatchLines(PATCH, "new", 41, 42)).toBe("new tail\nlast");
    expect(extractPatchLines(PATCH, "old", 40, 41)).toBe("old tail\nlast");

    expect(extractPatchLines(PATCH, "new", 9, 10)).toBeUndefined();
    expect(extractPatchLines(PATCH, "new", 14, 41)).toBeUndefined();
    expect(extractPatchLines(PATCH, "old", 14, 14)).toBeUndefined();
    expect(extractPatchLines("", "new", 1, 1)).toBeUndefined();
    expect(extractPatchLines("--- a/x\n+++ b/x\n", "new", 1, 1)).toBeUndefined();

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

    const cut = ["@@ -1,3 +1,3 @@", " one", "@@ -9,1 +9,1 @@", "-nine", "+NINE"].join("\n");
    expect(extractPatchLines(cut, "new", 9, 9)).toBe("NINE");
    expect(extractPatchLines(cut, "new", 2, 2)).toBeUndefined();
  });

  it("cuts and splits long excerpts without splitting surrogate pairs", () => {
    const atLimit = "x".repeat(MAX_REVIEW_COMMENT_EXCERPT_LENGTH);
    expect(cutExcerpt(atLimit)).toBe(atLimit);

    const cut = cutExcerpt(`${"a".repeat(3000)}${"b".repeat(3000)}`);
    expect(cut).toHaveLength(MAX_REVIEW_COMMENT_EXCERPT_LENGTH);
    expect(cut.startsWith("a".repeat(2000))).toBe(true);
    expect(cut.endsWith("b".repeat(2000))).toBe(true);
    expect(cut).toContain("\n…\n");

    const emojis = cutExcerpt("😀".repeat(MAX_REVIEW_COMMENT_EXCERPT_LENGTH));
    expect(emojis.length).toBeLessThanOrEqual(MAX_REVIEW_COMMENT_EXCERPT_LENGTH);
    expect(emojis).not.toMatch(
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    );

    const long = `${"a".repeat(3000)}\n${"b".repeat(3000)}`;
    const parts = splitCutExcerpt(cutExcerpt(long))!;
    expect(parts.head).toBe("a".repeat(2047));
    expect(`${parts.head}\n…\n${parts.tail}`).toBe(cutExcerpt(long));
    expect(splitCutExcerpt("a\n…\nb")).toBeUndefined();
  });

  it("reads only the first git diff section and only splits on LF", () => {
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

    const nonLf = [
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
    expect(readFirstSection(nonLf)).toBe(nonLf);
  });
});

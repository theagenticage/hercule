/**
 * Tests the diff adapter's one options builder. The diff library keeps one
 * highlighter for the page and the first options that ask for one pick its
 * engine, so every options object must name the highlights engine, or a
 * diff could load the library's default Shiki, which the app does not ship.
 */
import { describe, expect, it } from "vitest";
import { buildDiffOptions, opensFormOnDragEnd, readPatchFile, readPickedLines } from "./diff-view";

const LOOKS = [
  { layout: "stacked", wrap: true },
  { layout: "stacked", wrap: false },
  { layout: "split", wrap: true },
  { layout: "split", wrap: false },
] as const;

describe("buildDiffOptions", () => {
  it.each(LOOKS)(
    "names the highlights engine and the app's theme for $layout, wrap $wrap",
    (look) => {
      const options = buildDiffOptions(look);
      expect(options.preferredHighlighter).toBe("highlights");
      expect(options.theme).toBe("bureau");
    },
  );

  it("draws the layout and the wrap it is asked for, with no header, gutter button or line selection", () => {
    expect(buildDiffOptions({ layout: "split", wrap: false })).toMatchObject({
      diffStyle: "split",
      overflow: "scroll",
      disableFileHeader: true,
      enableGutterUtility: false,
      enableLineSelection: false,
    });
    expect(buildDiffOptions({ layout: "stacked", wrap: true })).toMatchObject({
      diffStyle: "unified",
      overflow: "wrap",
    });
  });

  it("styles the shadow root with the app's code font, no ligatures and the app's colour scheme", () => {
    const css = buildDiffOptions({ layout: "stacked", wrap: true }).unsafeCSS!;
    expect(css).toContain("--diffs-font-family: var(--font-mono);");
    expect(css).toContain("font-variant-ligatures: none;");
    expect(css).toContain("color-scheme: inherit;");
    expect(css).toContain("[data-code] { scrollbar-gutter: auto; }");
  });
});

describe("the hanging indent", () => {
  it("is set after each render only on a diff that wraps", () => {
    expect(buildDiffOptions({ layout: "stacked", wrap: true }).onPostRender).toBeTypeOf("function");
    expect(buildDiffOptions({ layout: "stacked", wrap: false }).onPostRender).toBeUndefined();
  });

  it("gives each line the width of its own leading spaces and tabs", () => {
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    for (const text of ["const a = 1;", "    return b;", "\t\tc();", "  "]) {
      const line = root.appendChild(document.createElement("div"));
      line.dataset.line = "";
      line.textContent = text;
    }
    buildDiffOptions({ layout: "stacked", wrap: true }).onPostRender!(
      host,
      undefined as never,
      "mount",
    );
    expect(
      [...root.querySelectorAll<HTMLElement>("[data-line]")].map((line) =>
        line.style.getPropertyValue("--diff-indent"),
      ),
    ).toEqual(["", "4ch", "4ch", "2ch"]);
  });
});

describe("a drag over line numbers", () => {
  it("opens a comment's form over two rows, even two lines of one number on either side", () => {
    expect(opensFormOnDragEnd({ start: 4, end: 6, side: "additions", endSide: "additions" })).toBe(
      true,
    );
    // A removed line 5 and the added line 5 that replaced it, in the stacked layout.
    expect(opensFormOnDragEnd({ start: 5, end: 5, side: "deletions", endSide: "additions" })).toBe(
      true,
    );
    // A press on one line only picks it.
    expect(opensFormOnDragEnd({ start: 5, end: 5, side: "additions" })).toBe(false);
    expect(opensFormOnDragEnd({ start: 5, end: 5, side: "additions", endSide: "additions" })).toBe(
      false,
    );
    expect(opensFormOnDragEnd(null)).toBe(false);
  });

  it("comments on the last line alone when it runs from one side to the other", () => {
    expect(readPickedLines({ start: 5, end: 5, side: "deletions", endSide: "additions" })).toEqual({
      side: "new",
      startLine: 5,
      endLine: 5,
    });
    expect(readPickedLines({ start: 9, end: 7, side: "deletions" })).toEqual({
      side: "old",
      startLine: 7,
      endLine: 9,
    });
  });
});

const patchOf = (name: string): string =>
  `--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n-old\n+new ${name}\n`;

describe("readPatchFile", () => {
  it("parses a patch once: the same text gives the same file", () => {
    const patch = patchOf("a.ts");
    const file = readPatchFile(patch);
    expect(file?.hunks).toHaveLength(1);
    expect(readPatchFile(patch)).toBe(file);
    // A copy of the text is the same patch.
    expect(readPatchFile(patchOf("a.ts"))).toBe(file);
  });

  it("gives another file for another patch, and none for a text with no file", () => {
    expect(readPatchFile(patchOf("b.ts"))).not.toBe(readPatchFile(patchOf("c.ts")));
    expect(readPatchFile("")).toBeUndefined();
  });
});

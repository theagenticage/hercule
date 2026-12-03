/**
 * Tests the diff adapter's one options builder. The diff library keeps one
 * highlighter for the page and the first options that ask for one pick its
 * engine, so every options object must name the highlights engine, or a
 * diff could load the library's default Shiki, which the app does not ship.
 */
import { describe, expect, it } from "vitest";
import { buildDiffOptions } from "./diff-view";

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

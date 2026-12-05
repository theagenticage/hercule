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

describe("a diff the user can comment on", () => {
  const handlers = {
    onLineSelectionStart: () => {},
    onLineSelectionChange: () => {},
    onLineSelectionEnd: () => {},
    onGutterUtilityClick: () => {},
  };

  it("takes the library's own gutter button, which a press can drag from, and reports a drag as it runs", () => {
    const options = buildDiffOptions({ layout: "stacked", wrap: false }, handlers);
    expect(options).toMatchObject({
      enableGutterUtility: true,
      enableLineSelection: true,
      ...handlers,
    });
    // The library refuses to hold its own gutter button beside a custom one.
    expect("renderGutterUtility" in options).toBe(false);
  });

  it("names the gutter button, also one the library adds after the render", async () => {
    for (const wrap of [true, false]) {
      const host = document.createElement("div");
      const root = host.attachShadow({ mode: "open" });
      const onPostRender = buildDiffOptions({ layout: "stacked", wrap }, handlers).onPostRender!;
      onPostRender(host, undefined as never, "mount");
      const button = root.appendChild(document.createElement("button"));
      button.setAttribute("data-utility-button", "");
      await Promise.resolve();
      expect(button.getAttribute("aria-label")).toBe("Comment on this line");
      expect(button.getAttribute("title")).toBe("Comment on this line");
      onPostRender(host, undefined as never, "unmount");
    }
  });
});

/**
 * Tests the diff adapter's one options builder. The diff library keeps one
 * highlighter for the page and the first options that ask for one pick its
 * engine, so every options object must name the highlights engine, or a
 * diff could load the library's default Shiki, which the app does not ship.
 */
import { describe, expect, it, vi } from "vitest";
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

  it("looks at the nodes added, not the whole tree, and stops when the diff stops taking comments", async () => {
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    const withComments = buildDiffOptions({ layout: "stacked", wrap: false }, handlers);
    const withoutComments = buildDiffOptions({ layout: "stacked", wrap: false });
    withComments.onPostRender!(host, undefined as never, "mount");
    const line = root.appendChild(document.createElement("div"));
    const inner = line.appendChild(document.createElement("button"));
    inner.setAttribute("data-utility-button", "");
    await Promise.resolve();
    expect(inner.getAttribute("aria-label")).toBe("Comment on this line");
    // A button added where no mutation record names it is not looked for.
    const spy = vi.spyOn(root, "querySelector");
    line.append(document.createElement("span"));
    await Promise.resolve();
    expect(spy).not.toHaveBeenCalled();
    withoutComments.onPostRender!(host, undefined as never, "mount");
    const late = root.appendChild(document.createElement("button"));
    late.setAttribute("data-utility-button", "");
    await Promise.resolve();
    expect(late.hasAttribute("aria-label")).toBe(false);
  });
});

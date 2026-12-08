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
  it("uses highlights engine, bureau theme, layout/wrap options, and shadow-root CSS across all look combinations", () => {
    for (const look of LOOKS) {
      const options = buildDiffOptions(look);
      expect(options.preferredHighlighter).toBe("highlights");
      expect(options.theme).toBe("bureau");
    }
    expect(buildDiffOptions({ layout: "split", wrap: false })).toMatchObject({
      diffStyle: "split",
      overflow: "scroll",
      disableFileHeader: true,
      enableGutterUtility: false,
      enableLineSelection: false,
    });
    const stackedWrap = buildDiffOptions({ layout: "stacked", wrap: true });
    expect(stackedWrap).toMatchObject({ diffStyle: "unified", overflow: "wrap" });
    expect(stackedWrap.unsafeCSS).toContain("--diffs-font-family: var(--font-mono);");
    expect(stackedWrap.unsafeCSS).toContain("font-variant-ligatures: none;");
    expect(stackedWrap.unsafeCSS).toContain("color-scheme: inherit;");
    expect(stackedWrap.unsafeCSS).toContain("[data-code] { scrollbar-gutter: auto; }");
  });

  it("computes hanging indent widths from leading spaces and tabs", () => {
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

  it("enables commenting gutter button, labels added buttons without scanning whole tree, and stops when disabled", async () => {
    const handlers = {
      onLineSelectionStart: () => {},
      onLineSelectionChange: () => {},
      onLineSelectionEnd: () => {},
      onGutterUtilityClick: () => {},
    };
    const options = buildDiffOptions({ layout: "stacked", wrap: false }, handlers);
    expect(options).toMatchObject({
      enableGutterUtility: true,
      enableLineSelection: true,
      ...handlers,
    });
    expect("renderGutterUtility" in options).toBe(false);

    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    options.onPostRender!(host, undefined as never, "mount");
    const line = root.appendChild(document.createElement("div"));
    const inner = line.appendChild(document.createElement("button"));
    inner.setAttribute("data-utility-button", "");
    await Promise.resolve();
    expect(inner.getAttribute("aria-label")).toBe("Comment on this line");
    expect(inner.getAttribute("title")).toBe("Comment on this line");

    const spy = vi.spyOn(root, "querySelector");
    line.append(document.createElement("span"));
    await Promise.resolve();
    expect(spy).not.toHaveBeenCalled();

    buildDiffOptions({ layout: "stacked", wrap: false }).onPostRender!(
      host,
      undefined as never,
      "mount",
    );
    const late = root.appendChild(document.createElement("button"));
    late.setAttribute("data-utility-button", "");
    await Promise.resolve();
    expect(late.hasAttribute("aria-label")).toBe(false);
  });
});

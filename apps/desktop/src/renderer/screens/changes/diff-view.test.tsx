/**
 * Tests the diff adapter's one options builder, and the gutter's "+" pressed
 * from the keyboard. The diff library keeps one highlighter for the page and
 * the first options that ask for one pick its engine, so every options object
 * must name the highlights engine, or a diff could load the library's default
 * Shiki, which the app does not ship.
 *
 * jsdom draws no shadow root the library could fill, so its `FileDiff` is
 * replaced by a stand-in that keeps the props it is drawn with. While the diff
 * takes comments, the stand-in draws the gutter's "+" as the library does, a
 * button in a line's number cell, which the keyboard tests press for real.
 */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PickedLines } from "@hercule/client-core/changes";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildDiffOptions, DiffView, type DiffSelectionHandlers } from "./diff-view";

/** What the stand-in for the library's `FileDiff` keeps of the props it is drawn with. */
interface DrawnDiff {
  readonly options: Partial<DiffSelectionHandlers> & { readonly enableGutterUtility?: boolean };
}

const drawn = vi.hoisted(() => ({
  props: undefined as DrawnDiff | undefined,
  /** The number cell the "+" sits in: its line, its type, and whether it is in a split diff's removed column. */
  plus: { line: 4, type: "change-addition", removedColumn: false },
}));

vi.mock("@pierre/diffs/react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  FileDiff: (props: DrawnDiff) => {
    drawn.props = props;
    if (props.options.enableGutterUtility !== true) return null;
    const cell = (
      <div data-column-number={String(drawn.plus.line)} data-line-type={drawn.plus.type}>
        <button type="button" data-utility-button="" aria-label="Comment on this line" />
      </div>
    );
    return drawn.plus.removedColumn ? <div data-deletions="">{cell}</div> : cell;
  },
}));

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

/**
 * A patch of one file in one hunk: old 1 to 5 and new 1 to 6, where old 2
 * and 3 became new 2 to 4.
 */
const PATCH = `diff --git a/notes.txt b/notes.txt
--- a/notes.txt
+++ b/notes.txt
@@ -1,5 +1,6 @@
 one
-two
-three
+TWO
+THREE
+FOUR
 five
 six
`;

/** Draws the diff of `PATCH` taking comments, and returns what it calls `onComment` with. */
const drawDiff = () => {
  const comments: PickedLines[] = [];
  const view = render(
    <DiffView
      patch={PATCH}
      look={{ layout: "stacked", wrap: false }}
      emptyNotice={null}
      notes={[]}
      commenting={{
        owner: "thread-1",
        draft: undefined,
        onComment: (lines) => {
          comments.push(lines);
        },
      }}
    />,
  );
  return { comments, unmount: view.unmount };
};

describe('the gutter\'s "+" from the keyboard', () => {
  beforeEach(() => {
    drawn.plus = { line: 4, type: "change-addition", removedColumn: false };
  });

  const focusPlus = () => {
    act(() => {
      screen.getByRole("button", { name: "Comment on this line" }).focus();
    });
  };

  it("comments on the lines picked on Enter", async () => {
    const { comments } = drawDiff();
    // A click on line 2's number, as the library reports it: a press, then its end.
    act(() => {
      drawn.props!.options.onLineSelectionStart!({ start: 2, end: 2, side: "additions" });
    });
    act(() => {
      drawn.props!.options.onLineSelectionEnd!(null);
    });
    focusPlus();
    await userEvent.keyboard("{Enter}");
    expect(comments).toEqual([{ side: "new", startLine: 2, endLine: 2 }]);
  });

  it("comments on its own line on Space, with none picked", async () => {
    const { comments } = drawDiff();
    focusPlus();
    await userEvent.keyboard(" ");
    expect(comments).toEqual([{ side: "new", startLine: 4, endLine: 4 }]);
  });

  it("counts a removed line, stacked or split, on the old side", async () => {
    drawn.plus = { line: 3, type: "change-deletion", removedColumn: false };
    const stacked = drawDiff();
    focusPlus();
    await userEvent.keyboard("{Enter}");
    expect(stacked.comments).toEqual([{ side: "old", startLine: 3, endLine: 3 }]);
    stacked.unmount();

    drawn.plus = { line: 3, type: "context", removedColumn: true };
    const split = drawDiff();
    focusPlus();
    await userEvent.keyboard("{Enter}");
    expect(split.comments).toEqual([{ side: "old", startLine: 3, endLine: 3 }]);
  });

  it("leaves a pointer's click to the library, so a press opens one form", async () => {
    const { comments } = drawDiff();
    await userEvent.click(screen.getByRole("button", { name: "Comment on this line" }));
    expect(comments).toEqual([]);
  });
});

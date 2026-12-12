/**
 * Tests the web app's diff adapter: its one options builder, and how a press
 * or a drag over the diff picks lines and opens a comment's form. The diff
 * library keeps one highlighter for the page and the first options that ask
 * for one pick its engine, so every options object must name the highlights
 * engine, or a diff could load the library's default Shiki, which the app
 * does not ship.
 *
 * jsdom draws no shadow root the library could fill, so its `FileDiff` is
 * replaced by a stand-in that keeps the props it is drawn with: the tests
 * call the handlers the library would, with the library's raw ranges, and
 * read the lines the adapter hands back to draw. While the diff takes
 * comments, the stand-in draws the gutter's "+" as the library does, a
 * button in a line's number cell, which the keyboard tests press for real. Where a cut lands is
 * `clampLinePick`'s rule, tested in client-core; these test only that the
 * adapter applies it, live, and what ends a press.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PickedLines } from "@hercule/client-core/changes";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildDiffOptions, DiffView, type DiffSelectionHandlers } from "./diff-view";

/** What the stand-in for the library's `FileDiff` keeps of the props it is drawn with. */
interface DrawnDiff {
  readonly options: Partial<DiffSelectionHandlers> & {
    readonly enableGutterUtility?: boolean;
    readonly enableLineSelection?: boolean;
  };
  readonly selectedLines: unknown;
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
  it.each(LOOKS)(
    "names the highlights engine and the app's theme for $layout, wrap $wrap",
    (look) => {
      const options = buildDiffOptions(look);
      expect(options.preferredHighlighter).toBe("highlights");
      expect(options.theme).toBe("hercule");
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
    expect(css).toContain("--diffs-font-family: var(--mono);");
    expect(css).toContain("font-variant-ligatures: none;");
    expect(css).toContain("color-scheme: inherit;");
    expect(css).toContain("[data-code] { scrollbar-gutter: auto; }");
  });
});

describe("the hanging indent", () => {
  /** Returns the `--diff-indent` of each line after a render drawn with `wrap`. */
  const indentsAfterRender = (wrap: boolean): string[] => {
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    for (const text of ["const a = 1;", "    return b;", "\t\tc();", "  "]) {
      const line = root.appendChild(document.createElement("div"));
      line.dataset.line = "";
      line.textContent = text;
    }
    buildDiffOptions({ layout: "stacked", wrap }).onPostRender!(host, undefined as never, "mount");
    return [...root.querySelectorAll<HTMLElement>("[data-line]")].map((line) =>
      line.style.getPropertyValue("--diff-indent"),
    );
  };

  it("gives each line the width of its own leading spaces and tabs on a diff that wraps", () => {
    expect(indentsAfterRender(true)).toEqual(["", "4ch", "4ch", "2ch"]);
  });

  it("leaves the lines of a diff that does not wrap alone", () => {
    expect(indentsAfterRender(false)).toEqual(["", "", "", ""]);
  });
});

describe('the gutter\'s "+"', () => {
  const HANDLERS = {
    onLineSelectionStart: () => {},
    onLineSelectionChange: () => {},
    onLineSelectionEnd: () => {},
    onGutterUtilityClick: () => {},
  };

  it("is the library's own, which a drag can start from", () => {
    const options = buildDiffOptions({ layout: "stacked", wrap: false }, HANDLERS);
    expect(options).toMatchObject({
      enableGutterUtility: true,
      enableLineSelection: true,
      ...HANDLERS,
    });
    expect("renderGutterUtility" in options).toBe(false);
  });

  it("is named as the library puts it on a line, until the diff stops taking comments", async () => {
    const host = document.createElement("div");
    const root = host.attachShadow({ mode: "open" });
    buildDiffOptions({ layout: "stacked", wrap: false }, HANDLERS).onPostRender!(
      host,
      undefined as never,
      "mount",
    );
    const line = root.appendChild(document.createElement("div"));
    const button = line.appendChild(document.createElement("button"));
    button.setAttribute("data-utility-button", "");
    await Promise.resolve();
    expect(button.getAttribute("aria-label")).toBe("Comment on this line");
    expect(button.getAttribute("title")).toBe("Comment on this line");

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
 * Two hunks. The first: old lines 1 to 5 and new lines 1 to 6, where old 2
 * and 3 became new 2 to 4. The second: old 20 to 22 and new 21 to 23, where
 * old 21 became new 22.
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
@@ -20,3 +21,3 @@
 twenty
-old twenty-one
+new twenty-two
 end
`;

/** Draws the diff of `PATCH` taking comments for `owner`, and returns what it calls `onComment` with. */
const drawDiff = (owner = "thread-1", draft?: PickedLines) => {
  const comments: PickedLines[] = [];
  const diff = (forOwner: string, withDraft: PickedLines | undefined) => (
    <DiffView
      patch={PATCH}
      look={{ layout: "stacked", wrap: false }}
      emptyNotice={null}
      notes={[]}
      commenting={{
        owner: forOwner,
        draft: withDraft,
        onComment: (lines) => {
          comments.push(lines);
        },
      }}
    />
  );
  const view = render(diff(owner, draft));
  return {
    comments,
    redraw: (nextOwner: string) => {
      view.rerender(diff(nextOwner, undefined));
    },
    unmount: view.unmount,
  };
};

/** The library's callbacks, as the diff was last drawn with them, called as the library would. */
const library = {
  press: (line: number, side: "additions" | "deletions") => {
    act(() => {
      drawn.props!.options.onLineSelectionStart!({ start: line, end: line, side });
    });
  },
  move: (
    start: number,
    startSide: "additions" | "deletions",
    end: number,
    endSide: "additions" | "deletions",
  ) => {
    act(() => {
      drawn.props!.options.onLineSelectionChange!({ start, end, side: startSide, endSide });
    });
  },
  release: () => {
    act(() => {
      drawn.props!.options.onLineSelectionEnd!(null);
    });
  },
  releaseOnPlus: (start: number, end: number) => {
    act(() => {
      drawn.props!.options.onGutterUtilityClick!({
        start,
        end,
        side: "additions",
        endSide: "additions",
      });
    });
  },
};

const pressEscape = () => {
  act(() => {
    fireEvent.keyDown(document.body, { key: "Escape" });
  });
};

describe("a drag over the diff", () => {
  it("draws its lines as the pointer moves and comments on them once released", () => {
    const { comments } = drawDiff();
    library.press(2, "additions");
    expect(drawn.props!.selectedLines).toEqual({ start: 2, end: 2, side: "additions" });
    library.move(2, "additions", 4, "additions");
    expect(drawn.props!.selectedLines).toEqual({ start: 2, end: 4, side: "additions" });
    library.release();
    expect(comments).toEqual([{ side: "new", startLine: 2, endLine: 4 }]);
    expect(drawn.props!.selectedLines).toBeNull();
  });

  it("stays on the side and in the hunk it started in, drawn as it will be quoted", () => {
    const { comments } = drawDiff();
    library.press(2, "deletions");
    // Over an added line, the other side's: the pick stays as it was.
    library.move(2, "deletions", 3, "additions");
    expect(drawn.props!.selectedLines).toEqual({ start: 2, end: 2, side: "deletions" });
    // Over a context line of the next hunk: the pick runs to its own hunk's last old line.
    library.move(2, "deletions", 21, "additions");
    expect(drawn.props!.selectedLines).toEqual({ start: 2, end: 5, side: "deletions" });
    library.release();
    expect(comments).toEqual([{ side: "old", startLine: 2, endLine: 5 }]);
  });

  it('drawn from the gutter\'s "+" comments once, on the range it drew', () => {
    const { comments } = drawDiff();
    library.press(2, "additions");
    library.move(2, "additions", 4, "additions");
    library.releaseOnPlus(2, 4);
    library.release();
    expect(comments).toEqual([{ side: "new", startLine: 2, endLine: 4 }]);
  });

  it("is dropped by Esc, with no form", () => {
    const { comments } = drawDiff();
    library.press(2, "additions");
    library.move(2, "additions", 4, "additions");
    pressEscape();
    expect(drawn.props!.selectedLines).toBeNull();
    library.release();
    expect(comments).toEqual([]);
    expect(drawn.props!.selectedLines).toBeNull();
  });

  it("opens no form once its thread is another", () => {
    const { comments, redraw } = drawDiff("thread-1");
    library.press(2, "additions");
    library.move(2, "additions", 4, "additions");
    redraw("thread-2");
    expect(drawn.props!.selectedLines).toBeNull();
    library.release();
    expect(comments).toEqual([]);
  });
});

describe("a press on one line", () => {
  it("only picks it, and Esc takes it back", () => {
    const { comments } = drawDiff();
    library.press(3, "additions");
    library.release();
    expect(comments).toEqual([]);
    expect(drawn.props!.selectedLines).toEqual({ start: 3, end: 3, side: "additions" });
    pressEscape();
    expect(drawn.props!.selectedLines).toBeNull();
  });
});

describe("a comment being written", () => {
  it("keeps its lines drawn picked, and no line can be picked", () => {
    drawDiff("thread-1", { side: "old", startLine: 2, endLine: 3 });
    expect(drawn.props!.selectedLines).toEqual({ start: 2, end: 3, side: "deletions" });
    expect(drawn.props!.options).toMatchObject({
      enableGutterUtility: false,
      enableLineSelection: false,
    });
  });
});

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
    library.press(2, "additions");
    library.release();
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

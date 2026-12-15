/**
 * Tests the web app's diff adapter: its one options builder, how a press or a
 * drag over the diff picks lines and opens a comment's form, and a drag held
 * at the edge of the pane. The diff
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
 * adapter applies it, live, and what ends a press. The edge tests give the
 * stand-in's element a shadow root of numbered rows and the layout jsdom does
 * not have: rows 20px tall in a pane 100px tall.
 */
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PickedLines } from "@hercule/client-core/changes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildDiffOptions, DiffView, type DiffLook, type DiffSelectionHandlers } from "./diff-view";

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

/**
 * A patch of one file in two hunks: old 1 to 10 became new 1 to 20 (ten lines
 * of context, then ten added), and old 30 to 32 are new 40 to 42.
 */
const LONG_PATCH = [
  "diff --git a/long.txt b/long.txt",
  "--- a/long.txt",
  "+++ b/long.txt",
  "@@ -1,10 +1,20 @@",
  ...Array.from({ length: 10 }, (_, line) => ` context ${String(line + 1)}`),
  ...Array.from({ length: 10 }, (_, line) => `+added ${String(line + 11)}`),
  "@@ -30,3 +40,3 @@",
  " x",
  " y",
  " z",
  "",
].join("\n");

/** A row of the drawn diff: its old and new line, either absent, or none for the hunks' separator. */
type Row = { readonly old?: number; readonly new?: number };

/** The rows of `LONG_PATCH` from the top, as the library draws them in either layout. */
const LONG_ROWS: readonly Row[] = [
  ...Array.from({ length: 10 }, (_, row) => ({ old: row + 1, new: row + 1 })),
  ...Array.from({ length: 10 }, (_, row) => ({ new: row + 11 })),
  {},
  { old: 30, new: 40 },
  { old: 31, new: 41 },
  { old: 32, new: 42 },
];

const ROW_HEIGHT = 20;
const PANE_HEIGHT = 100;
const DIFF_WIDTH = 400;

/** The frames the page has asked for, run by `runFrames` at the time it keeps. */
const frames = { pending: new Map<number, FrameRequestCallback>(), next: 1, now: 0 };

/** Runs `count` frames, `every` milliseconds apart: 60 a second unless asked. */
const runFrames = (count: number, every = 1000 / 60): void => {
  for (let run = 0; run < count; run += 1) {
    frames.now += every;
    const due = [...frames.pending.values()];
    frames.pending.clear();
    act(() => {
      for (const callback of due) callback(frames.now);
    });
  }
};

/** Moves the pointer to `x`, `y` with the button held, or with it up when `held` is false. */
const movePointer = (x: number, y: number, held = true): void => {
  act(() => {
    document.dispatchEvent(
      new MouseEvent("pointermove", { clientX: x, clientY: y, buttons: held ? 1 : 0 }),
    );
  });
};

/**
 * Draws `LONG_PATCH` taking comments, in a pane scrolled to `scrollTop`, as
 * `look` lays it out. In the split layout the old side is the left half. A
 * `header` pixels tall sits above the diff and sticks to the pane's top, where
 * it covers the diff's rows as they scroll under it, as a file's header does.
 */
const drawLongDiff = (look: DiffLook, scrollTop = 0, header = 0) => {
  const comments: PickedLines[] = [];
  const view = render(
    <div data-testid="pane" style={{ overflowY: "auto" }}>
      <DiffView
        patch={LONG_PATCH}
        look={look}
        emptyNotice={null}
        notes={[]}
        commenting={{
          owner: "thread-1",
          draft: undefined,
          onComment: (lines) => {
            comments.push(lines);
          },
        }}
      />
    </div>,
  );
  const pane = screen.getByTestId("pane");
  let top = scrollTop;
  const bottom = header + LONG_ROWS.length * ROW_HEIGHT - PANE_HEIGHT;
  Object.defineProperty(pane, "scrollTop", {
    get: () => top,
    set: (value: number) => {
      top = Math.min(Math.max(value, 0), bottom);
    },
  });
  const box = (rectTop: number, height: number) =>
    DOMRect.fromRect({ x: 0, y: rectTop, width: DIFF_WIDTH, height });
  pane.getBoundingClientRect = () => box(0, PANE_HEIGHT);
  const host = pane.firstElementChild!.firstElementChild as HTMLElement;
  host.getBoundingClientRect = () => box(header - top, LONG_ROWS.length * ROW_HEIGHT);
  const root = host.attachShadow({ mode: "open" });
  const split = look.layout === "split";
  const columns = split
    ? {
        old: root.appendChild(document.createElement("div")),
        new: root.appendChild(document.createElement("div")),
      }
    : undefined;
  columns?.old.setAttribute("data-deletions", "");
  columns?.new.setAttribute("data-additions", "");
  const cells = LONG_ROWS.map((row) => {
    const make = (line: number | undefined, type: string, parent: Node): Element => {
      const cell = parent.appendChild(document.createElement("div"));
      if (line !== undefined) cell.setAttribute("data-line", String(line));
      cell.setAttribute("data-line-type", type);
      return cell;
    };
    const type = row.old !== undefined && row.new !== undefined ? "context" : "change-addition";
    return columns === undefined
      ? { old: make(row.new, type, root), new: make(row.new, type, root) }
      : { old: make(row.old, type, columns.old), new: make(row.new, type, columns.new) };
  });
  root.elementFromPoint = (x: number, y: number) => {
    const row = cells[Math.floor((y + top - header) / ROW_HEIGHT)];
    if (row === undefined || x < 0 || x >= DIFF_WIDTH || y < header) return null;
    return split && x < DIFF_WIDTH / 2 ? row.old : row.new;
  };
  /** Where to point at the line `line` of `side`, with the pane where it is now. */
  const at = (side: "old" | "new", line: number) => ({
    x: split && side === "old" ? DIFF_WIDTH / 4 : (DIFF_WIDTH * 3) / 4,
    y:
      header + LONG_ROWS.findIndex((row) => row[side] === line) * ROW_HEIGHT - top + ROW_HEIGHT / 2,
  });
  // The lines the adapter hands the library to draw picked, as the library's range.
  /** The new line drawn at the pointer's height `y`, as the pane is now. */
  const lineUnder = (y: number) => LONG_ROWS[Math.floor((y + top - header) / ROW_HEIGHT)]?.new;
  const picked = () =>
    drawn.props!.selectedLines as { start: number; end: number; side: string } | null;
  return { comments, pane, root, at, lineUnder, picked, unmount: view.unmount };
};

/** Starts a press on the line `line` of `side`, as the library reports one, with the pointer on it. */
const press = (diff: ReturnType<typeof drawLongDiff>, side: "old" | "new", line: number): void => {
  act(() => {
    drawn.props!.options.onLineSelectionStart!({
      start: line,
      end: line,
      side: side === "old" ? "deletions" : "additions",
    });
  });
  const { x, y } = diff.at(side, line);
  movePointer(x, y);
};

/**
 * Releases the button as the library answers it on the document
 * (`handleDocumentPointerUp`): the release of a press on the "+" reports the
 * line under the pointer, `under`, as a change, then the click on the "+",
 * then the end; a drag over numbers ends with no change. The release is a real
 * `pointerup`, so the adapter hears it before the library's listener, as in
 * the browser.
 */
const releaseAsTheLibrary = (from: "plus" | "number", anchor: number, under: number): void => {
  const range = { start: anchor, end: under, side: "additions" } as const;
  const onUp = (): void => {
    const options = drawn.props!.options;
    if (from === "plus") {
      options.onLineSelectionChange!(range);
      options.onGutterUtilityClick!(range);
    }
    options.onLineSelectionEnd!(range);
  };
  document.addEventListener("pointerup", onUp);
  act(() => {
    document.body.dispatchEvent(new MouseEvent("pointerup", { bubbles: true }));
  });
  document.removeEventListener("pointerup", onUp);
};

/** The pointer's height near the pane's bottom edge, and near its top. */
const NEAR_BOTTOM = PANE_HEIGHT - 8;
const NEAR_TOP = 8;

describe("a drag held at the pane's edge", () => {
  beforeEach(() => {
    frames.pending.clear();
    frames.now = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      frames.next += 1;
      frames.pending.set(frames.next, callback);
      return frames.next;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => {
      frames.pending.delete(id);
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  for (const layout of ["stacked", "split"] as const) {
    it(`scrolls down, with the pick, and stops at the end of its hunk (${layout})`, () => {
      const diff = drawLongDiff({ layout, wrap: false });
      press(diff, "new", 2);
      movePointer(diff.at("new", 2).x, NEAR_BOTTOM);
      runFrames(10);
      const midway = diff.pane.scrollTop;
      expect(midway).toBeGreaterThan(0);
      // The pick reaches the line under the pointer, which the pane brought there.
      const under = LONG_ROWS[Math.floor((NEAR_BOTTOM + midway) / ROW_HEIGHT)]!.new!;
      expect(diff.picked()).toEqual({ start: 2, end: under, side: "additions" });
      runFrames(120);
      expect(diff.picked()).toEqual({ start: 2, end: 20, side: "additions" });
      const stopped = diff.pane.scrollTop;
      // Line 20 is under the pointer, and the next hunk, below it, is not scrolled to.
      expect(Math.floor((NEAR_BOTTOM + stopped) / ROW_HEIGHT)).toBe(19);
      runFrames(30);
      expect(diff.pane.scrollTop).toBe(stopped);
    });

    it(`scrolls up, with the pick, to the start of its hunk (${layout})`, () => {
      const diff = drawLongDiff({ layout, wrap: false }, 120);
      press(diff, "new", 9);
      movePointer(diff.at("new", 9).x, NEAR_TOP);
      runFrames(120);
      expect(diff.picked()).toEqual({ start: 1, end: 9, side: "additions" });
      expect(diff.pane.scrollTop).toBeLessThan(ROW_HEIGHT);
    });
  }

  it("reads the line nearest the pointer when a header covers the top edge", () => {
    const diff = drawLongDiff({ layout: "stacked", wrap: false }, 150, 30);
    press(diff, "new", 12);
    movePointer(diff.at("new", 12).x, NEAR_TOP);
    runFrames(120);
    expect(diff.picked()).toEqual({ start: 1, end: 12, side: "additions" });
    expect(diff.pane.scrollTop).toBeLessThan(30);
  });

  it("does not scroll while no line can be read near the pointer, so the pick never falls behind", () => {
    const diff = drawLongDiff({ layout: "stacked", wrap: false });
    press(diff, "new", 2);
    diff.root.elementFromPoint = () => null;
    movePointer(diff.at("new", 2).x, NEAR_BOTTOM);
    runFrames(30);
    expect(diff.pane.scrollTop).toBe(0);
    expect(diff.picked()).toEqual({ start: 2, end: 2, side: "additions" });
  });

  it("keeps an old side's pick to the old lines of its hunk, in a split diff", () => {
    const diff = drawLongDiff({ layout: "split", wrap: false });
    press(diff, "old", 3);
    movePointer(diff.at("old", 3).x, NEAR_BOTTOM);
    runFrames(120);
    expect(diff.picked()).toEqual({ start: 3, end: 10, side: "deletions" });
    // Old 10 is the hunk's last old line: the pane stops once the pointer is on its row.
    expect(Math.floor((NEAR_BOTTOM + diff.pane.scrollTop) / ROW_HEIGHT)).toBe(9);
  });

  it("scrolls as far in the same time at 120 frames a second as at 60", () => {
    const at60 = drawLongDiff({ layout: "stacked", wrap: false });
    press(at60, "new", 1);
    movePointer(at60.at("new", 1).x, NEAR_BOTTOM);
    // The first frame only starts the clock, so both count 200 ms after it.
    runFrames(13, 1000 / 60);
    const far60 = at60.pane.scrollTop;
    at60.unmount();
    const at120 = drawLongDiff({ layout: "stacked", wrap: false });
    press(at120, "new", 1);
    movePointer(at120.at("new", 1).x, NEAR_BOTTOM);
    runFrames(25, 1000 / 120);
    expect(far60).toBeGreaterThan(50);
    expect(Math.abs(at120.pane.scrollTop - far60)).toBeLessThanOrEqual(1);
  });

  it('saves what is drawn picked when the button goes up after a step put a further line under the pointer, from the "+" or a number', () => {
    for (const from of ["plus", "number"] as const) {
      const diff = drawLongDiff({ layout: "stacked", wrap: false });
      press(diff, "new", 2);
      movePointer(diff.at("new", 2).x, NEAR_BOTTOM);
      runFrames(1);
      // Frames until the pane's last step put a line past the pick under the pointer.
      for (
        let frame = 0;
        frame < 60 && diff.lineUnder(NEAR_BOTTOM)! <= diff.picked()!.end;
        frame++
      ) {
        runFrames(1);
      }
      const drawnEnd = diff.picked()!.end;
      const under = diff.lineUnder(NEAR_BOTTOM)!;
      // Inside the hunk, so no clamp hides what the library reports.
      expect(under).toBeGreaterThan(drawnEnd);
      expect(under).toBeLessThan(20);
      releaseAsTheLibrary(from, 2, under);
      expect(diff.comments).toEqual([{ side: "new", startLine: 2, endLine: drawnEnd }]);
      expect(frames.pending.size).toBe(0);
      diff.unmount();
    }
  });

  it('saves the line of a press on the "+" with no drag, and the lines a move of the pointer added', () => {
    const clicked = drawLongDiff({ layout: "stacked", wrap: false });
    press(clicked, "new", 5);
    releaseAsTheLibrary("plus", 5, 5);
    expect(clicked.comments).toEqual([{ side: "new", startLine: 5, endLine: 5 }]);
    clicked.unmount();

    const dragged = drawLongDiff({ layout: "stacked", wrap: false });
    press(dragged, "new", 3);
    act(() => {
      drawn.props!.options.onLineSelectionChange!({ start: 3, end: 4, side: "additions" });
    });
    releaseAsTheLibrary("plus", 3, 4);
    expect(dragged.comments).toEqual([{ side: "new", startLine: 3, endLine: 4 }]);
  });

  for (const layout of ["stacked", "split"] as const) {
    it(`shrinks the pick back up to its start, scrolling up, once its start is off the top (${layout})`, () => {
      const diff = drawLongDiff({ layout, wrap: false });
      const x = diff.at("new", 1).x;
      press(diff, "new", 1);
      movePointer(x, NEAR_BOTTOM);
      for (let frame = 0; frame < 120 && diff.picked()!.end < 10; frame++) runFrames(1);
      movePointer(x, PANE_HEIGHT / 2);
      runFrames(2);
      // Line 1, where the press started, is above the pane.
      expect(diff.pane.scrollTop).toBeGreaterThan(ROW_HEIGHT);
      movePointer(x, NEAR_TOP);
      runFrames(120);
      expect(diff.picked()).toEqual({ start: 1, end: 1, side: "additions" });
      expect(diff.pane.scrollTop).toBeLessThan(ROW_HEIGHT);
    });

    it(`shrinks the pick back down to its start, scrolling down, once its start is off the bottom (${layout})`, () => {
      const diff = drawLongDiff({ layout, wrap: false }, 320);
      const x = diff.at("new", 20).x;
      press(diff, "new", 20);
      movePointer(x, NEAR_TOP);
      for (let frame = 0; frame < 120 && diff.picked()!.start > 11; frame++) runFrames(1);
      movePointer(x, PANE_HEIGHT / 2);
      runFrames(2);
      // Line 20, where the press started, is below the pane.
      expect(diff.at("new", 20).y).toBeGreaterThan(PANE_HEIGHT);
      movePointer(x, NEAR_BOTTOM);
      runFrames(120);
      expect(diff.picked()).toEqual({ start: 20, end: 20, side: "additions" });
      // The pane stops once line 20 is under the pointer: the next hunk is not scrolled to.
      expect(diff.lineUnder(NEAR_BOTTOM)).toBe(20);
    });
  }

  it("stops on Esc, and on the pointer's cancel", () => {
    const escaped = drawLongDiff({ layout: "stacked", wrap: false });
    press(escaped, "new", 2);
    movePointer(escaped.at("new", 2).x, NEAR_BOTTOM);
    runFrames(5);
    fireEvent.keyDown(document, { key: "Escape" });
    // Esc stops the frames at once, though the library ends the press only on release.
    expect(frames.pending.size).toBe(0);
    const atEscape = escaped.pane.scrollTop;
    runFrames(30);
    expect(escaped.pane.scrollTop).toBe(atEscape);
    expect(escaped.picked()).toBeNull();
    escaped.unmount();

    const cancelled = drawLongDiff({ layout: "stacked", wrap: false });
    press(cancelled, "new", 2);
    movePointer(cancelled.at("new", 2).x, NEAR_BOTTOM);
    runFrames(5);
    act(() => {
      document.dispatchEvent(new MouseEvent("pointercancel"));
    });
    expect(frames.pending.size).toBe(0);
    expect(cancelled.picked()).toBeNull();
  });

  it("does not scroll while the pointer is off the diff", () => {
    const diff = drawLongDiff({ layout: "stacked", wrap: false });
    press(diff, "new", 2);
    movePointer(DIFF_WIDTH + 20, NEAR_BOTTOM);
    runFrames(30);
    expect(diff.pane.scrollTop).toBe(0);
    expect(diff.picked()).toEqual({ start: 2, end: 2, side: "additions" });
  });

  it("stops when the button is up though the release went unseen, and when the window loses the focus", () => {
    const released = drawLongDiff({ layout: "stacked", wrap: false });
    press(released, "new", 2);
    movePointer(released.at("new", 2).x, NEAR_BOTTOM);
    runFrames(5);
    movePointer(released.at("new", 2).x, NEAR_BOTTOM, false);
    expect(frames.pending.size).toBe(0);
    released.unmount();

    const blurred = drawLongDiff({ layout: "stacked", wrap: false });
    press(blurred, "new", 2);
    movePointer(blurred.at("new", 2).x, NEAR_BOTTOM);
    runFrames(5);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(frames.pending.size).toBe(0);
  });

  it("stops when the diff unmounts mid-drag, and after a press with no drag", () => {
    const unmounted = drawLongDiff({ layout: "stacked", wrap: false });
    press(unmounted, "new", 2);
    movePointer(unmounted.at("new", 2).x, NEAR_BOTTOM);
    runFrames(5);
    unmounted.unmount();
    expect(frames.pending.size).toBe(0);

    const clicked = drawLongDiff({ layout: "stacked", wrap: false });
    act(() => {
      drawn.props!.options.onLineSelectionStart!({ start: 2, end: 2, side: "additions" });
    });
    act(() => {
      drawn.props!.options.onLineSelectionEnd!({ start: 2, end: 2, side: "additions" });
    });
    expect(frames.pending.size).toBe(0);
    expect(clicked.pane.scrollTop).toBe(0);
    expect(clicked.picked()).toEqual({ start: 2, end: 2, side: "additions" });
    expect(clicked.comments).toEqual([]);
  });
});

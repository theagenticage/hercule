/**
 * One file's diff, drawn by `@pierre/diffs`. This is the only file that
 * imports the library (an eslint fence enforces it), so its options are
 * built in one place, `buildDiffOptions`, and every diff in the app is drawn
 * alike (spec 17 §Change views).
 *
 * The library draws into a shadow root, which the app's stylesheet does not
 * reach. Its colours come through CSS custom properties, which do: the
 * Changes surface's stylesheet sets them from the app's tokens
 * (changes.css), and `DIFF_CSS` below styles what only the shadow root can.
 *
 * It tokenizes with `@pierre/highlights` on the main thread, the engine the
 * transcript's code blocks use, and never starts a worker: tokenizing a
 * 4,600-line file takes about 4 ms (ADR 0060).
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { parsePatchFiles, preloadHighlighter, registerCustomCSSVariableTheme } from "@pierre/diffs";
import {
  FileDiff,
  type DiffLineAnnotation,
  type FileDiffOptions,
  type SelectedLineRange,
} from "@pierre/diffs/react";
import type { DiffLayout, ReviewCommentSide } from "@hercule/contract";
import {
  clampLinePick,
  readFirstSection,
  readPatchRows,
  type PatchRow,
  type PickPoint,
} from "@hercule/client-core/changes";
import { useStableCallback } from "../../app/use-stable-callback";
import { holdFormOpen } from "./draft-escape";

/**
 * The name of the app's one diff theme. Its colours are the library's
 * `--diffs-token-*` custom properties, which changes.css sets from the app's
 * `--syn-*` tokens, so one theme serves the app's six.
 */
const DIFF_THEME = "bureau";

registerCustomCSSVariableTheme(DIFF_THEME, {});

/** The columns a tab takes, as `--diffs-tab-size` draws it. */
const TAB_COLUMNS = 2;

/** The app's plus (`PlusIcon`: 1.5 stroke on a 16 grid, round caps) as an image a CSS mask can draw. */
const PLUS_MASK =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.5' stroke-linecap='round'%3E%3Cpath d='M8 3.2v9.6M3.2 8h9.6'/%3E%3C/svg%3E";

/**
 * What only the shadow root can style. The library's rules sit in cascade
 * layers, and this sheet goes in the last of them, so it wins.
 *
 * - `:host` takes the app's code font, with no ligatures, so `===` is three
 *   characters, as in the transcript's code blocks. The library works its
 *   colours out on the host, so they are set there too.
 * - `color-scheme: inherit` gives the shadow root the app's light or dark
 *   scheme. The library sets the scheme of its theme, and a theme made of
 *   custom properties says it is dark, so without this a light theme would
 *   draw dark scrollbars and pick the dark side of every `light-dark()`.
 * - A changed or selected line takes the hue itself, not a tint of it: the
 *   library mixes `--diffs-bg-addition-override`, `--diffs-bg-deletion-override`,
 *   their `-number-` twins and both selection overrides into `--diffs-bg`
 *   on its own (12% on a light theme and 20% on a dark one for a line, 9%
 *   and 15% for its number; a selection 18% and 25% for a line, 25% and
 *   40% for its number), so a colour mixed here would be mixed twice and
 *   all but vanish. A changed word keeps the library's own fill, its hue
 *   at 15% or 20% over the line's band.
 * - A selected line takes the ink, not the accent, which is green in most
 *   themes and would read as added. Its target is the ink at half
 *   strength, on purpose: the full ink, at the library's selection mix,
 *   draws a grey heavier than an added line's band.
 * - `--diffs-bg-deletion` is the gaps in a deleted line's dashed bar, which
 *   would otherwise be the deletion hue, full, and draw a solid bar like an
 *   added line's: transparent, they show the number's band.
 * - The code area keeps no room for an upright scrollbar it never has.
 * - A wrapped line hangs 2ch past its own indentation: `--diff-indent` is
 *   the width of the line's leading whitespace, which `markLineIndents`
 *   sets on each line.
 * - A picked range takes every row between its ends, as the library shades by
 *   row: both columns of a split diff, and the added rows inside a range of
 *   removed lines in the stacked layout, or the removed rows inside one of
 *   added lines. Its host carries the side it is on (`diff-pick-old` or
 *   `diff-pick-new`), and the rows of the other side stay as they were.
 * - A diff the user can comment on keeps room between each line's number
 *   and its code for the gutter's "+", `--diff-utility-room`, which
 *   changes.css sets on such a diff's host. The "+" is the library's own
 *   button, which a press can start a drag from; it is drawn here as the
 *   app's accent dot with the app's plus (`PlusIcon`'s path), 3px from the
 *   line's number and from its code.
 */
const DIFF_CSS = `
:host {
  --diffs-font-family: var(--font-mono);
  --diffs-header-font-family: var(--font-ui);
  --diffs-font-size: var(--t-12);
  --diffs-line-height: 20px;
  --diffs-tab-size: ${String(TAB_COLUMNS)};
  --diffs-font-features: normal;
  font-variant-ligatures: none;
  color-scheme: inherit;
}
:host, [data-diff], [data-file], [data-virtualizer-buffer] {
  --diffs-bg: var(--diff-code-bg) !important;
  --diffs-light-bg: var(--diff-code-bg) !important;
  --diffs-dark-bg: var(--diff-code-bg) !important;
  --diffs-fg: var(--ink) !important;
  --diffs-fg-number-override: var(--faint);
  --diffs-bg-context-override: var(--diff-code-bg);
  --diffs-bg-context-gutter-override: var(--diff-code-bg);
  --diffs-bg-buffer-override: color-mix(in oklab, var(--diff-code-bg) 94%, var(--ink));
  --diffs-bg-separator-override: color-mix(in oklab, var(--diff-code-bg) 95%, var(--ink));
  --diffs-addition-color-override: var(--ok);
  --diffs-deletion-color-override: var(--fail);
  --diffs-modified-color-override: var(--accent);
  --diffs-bg-addition-override: var(--ok);
  --diffs-bg-addition-number-override: var(--ok);
  --diffs-bg-deletion-override: var(--fail);
  --diffs-bg-deletion-number-override: var(--fail);
  --diffs-bg-deletion: transparent;
  --diffs-fg-number-addition-override: var(--ok);
  --diffs-fg-number-deletion-override: var(--fail-ink);
  --diffs-bg-selection-override: color-mix(in oklab, var(--ink) 50%, var(--diff-code-bg));
  --diffs-bg-selection-number-override: color-mix(in oklab, var(--ink) 50%, var(--diff-code-bg));
  --diffs-selection-number-fg: var(--ink);
  background-color: var(--diff-code-bg) !important;
  color: var(--ink) !important;
}
[data-code] { scrollbar-gutter: auto; }
[data-separator] {
  font-family: var(--font-ui);
  font-feature-settings: var(--font-ui-features);
  font-size: var(--t-11);
  color: var(--faint);
}
[data-separator="line-info"] { background-color: var(--diffs-bg-separator); }
[data-separator="line-info"] [data-separator-wrapper],
[data-separator="line-info"] [data-separator-content] {
  border-radius: 0;
  background-color: transparent;
}
[data-line] { padding-inline-start: calc(1ch + var(--diff-utility-room, 0px)); }
[data-overflow="wrap"] [data-line] {
  padding-inline-start: calc(1ch + var(--diff-utility-room, 0px) + var(--diff-indent, 0ch) + 2ch);
  text-indent: calc(0ch - var(--diff-indent, 0ch) - 2ch);
}
[data-gutter-utility-slot] { z-index: 4; }
:host(.diff-pick-new) [data-deletions] [data-selected-line],
:host(.diff-pick-old) [data-additions] [data-selected-line],
:host(.diff-pick-new) [data-unified] [data-selected-line][data-line-type="change-deletion"],
:host(.diff-pick-old) [data-unified] [data-selected-line][data-line-type="change-addition"] {
  --diffs-computed-selected-line-bg: var(--diffs-computed-diff-line-bg);
  --diffs-selection-number-fg: var(--diffs-fg-number);
}
[data-utility-button] {
  width: 16px;
  height: 16px;
  margin: 2px -12px 0 0;
  border-radius: 50%;
  background-color: var(--accent);
  color: var(--accent-fg);
}
[data-utility-button] > svg { display: none; }
[data-utility-button]::after {
  content: "";
  width: 12px;
  height: 12px;
  background-color: currentColor;
  mask: url("${PLUS_MASK}") center / contain no-repeat;
}
`;

/**
 * Sets `--diff-indent` on each line of the diff drawn in `host`, the width
 * of the line's leading spaces and tabs in `ch`, so a wrapped line hangs
 * under its own text (`DIFF_CSS`). A line with none has the property
 * removed. The library calls it after every render, which may draw lines
 * anew; only a diff that wraps asks for it.
 */
const markLineIndents = (host: HTMLElement): void => {
  for (const line of host.shadowRoot?.querySelectorAll<HTMLElement>("[data-line]") ?? []) {
    const text = line.textContent;
    let columns = 0;
    for (const character of text) {
      if (character === " ") columns += 1;
      else if (character === "\t") columns += TAB_COLUMNS;
      else break;
    }
    if (columns === 0) line.style.removeProperty("--diff-indent");
    else line.style.setProperty("--diff-indent", `${String(columns)}ch`);
  }
};

/** How a diff is drawn: its layout, and whether long lines wrap. */
export interface DiffLook {
  readonly layout: DiffLayout;
  readonly wrap: boolean;
}

/**
 * What a diff the user can comment on reports of the lines the user picks.
 * Every range is the library's raw one: from where the press started to where
 * the pointer is, on either side, which the app cuts (`clampLinePick`).
 */
export interface DiffSelectionHandlers {
  /** Called when a press on a line number, or on the gutter's "+", starts a pick. */
  readonly onLineSelectionStart: (range: SelectedLineRange | null) => void;
  /** Called whenever a drag changes the lines, as the pointer moves. */
  readonly onLineSelectionChange: (range: SelectedLineRange | null) => void;
  /** Called when a press or a drag over line numbers ends, or on a click that unpicks. */
  readonly onLineSelectionEnd: (range: SelectedLineRange | null) => void;
  /** Called when a press, or a drag, that started on the gutter's "+" ends. */
  readonly onGutterUtilityClick: (range: SelectedLineRange) => void;
}

/**
 * Returns the options every diff of the app is drawn with, for `look`.
 * Nothing else builds them, so every diff passes the same engine:
 * `preferredHighlighter: "highlights"`. That matters because the library
 * keeps one highlighter for the whole page, and the first options to ask
 * for one pick its engine; the library's default is a JavaScript Shiki,
 * which this app does not ship.
 *
 * With `selection`, the user can comment on the diff: the gutter shows the
 * library's own "+" on the line under the pointer (`onGutterUtilityClick`,
 * never `renderGutterUtility`, whose "+" starts no drag), and pressing or
 * dragging over line numbers picks lines. The library draws a picked range
 * from the `selectedLines` the caller gives it, so it is controlled and
 * draws nothing the caller does not hand it. Without `selection`, the diff
 * offers neither, so it offers nothing that does nothing.
 */
export const buildDiffOptions = (
  look: DiffLook,
  selection?: DiffSelectionHandlers,
): FileDiffOptions<DiffNote, undefined> => ({
  theme: DIFF_THEME,
  preferredHighlighter: "highlights",
  diffStyle: look.layout === "split" ? "split" : "unified",
  overflow: look.wrap ? "wrap" : "scroll",
  diffIndicators: "bars",
  hunkSeparators: "line-info",
  lineDiffType: "word-alt",
  disableFileHeader: true,
  enableGutterUtility: selection !== undefined,
  enableLineSelection: selection !== undefined,
  ...(selection === undefined
    ? {}
    : {
        onLineSelectionStart: selection.onLineSelectionStart,
        onLineSelectionChange: selection.onLineSelectionChange,
        onLineSelectionEnd: selection.onLineSelectionEnd,
        onGutterUtilityClick: selection.onGutterUtilityClick,
      }),
  unsafeCSS: DIFF_CSS,
  ...(look.wrap ? { onPostRender: markLineIndents } : {}),
});

/**
 * Loads the diff's highlighter, once, with the app's theme. The Changes
 * surface awaits it before it draws its first diff, so a diff is coloured
 * in its first paint instead of drawing plain and then again in colour.
 * Resolves once it has loaded; a failed load leaves every diff plain, so the
 * promise never rejects.
 */
export const preloadDiffHighlighter = (): Promise<void> =>
  preloadHighlighter({
    themes: [DIFF_THEME],
    langs: [],
    preferredHighlighter: "highlights",
  }).catch(() => undefined);

/** Lines of one side of a diff, counted as the diff numbers them. */
export interface DiffLines {
  readonly side: ReviewCommentSide;
  readonly startLine: number;
  readonly endLine: number;
}

/** What a diff draws under one of its lines, such as a Review Comment's card. */
export interface DiffNote {
  /** Tells the notes apart, so each keeps its own state across renders. */
  readonly key: string;
  readonly side: ReviewCommentSide;
  readonly line: number;
  readonly content: ReactNode;
}

/** How the user comments on a diff: the gutter's "+" and the lines it picks. */
export interface DiffCommenting {
  /**
   * Whom the lines are picked for, such as the thread the comment would be
   * for. A pick made for another, or on another patch, is dropped.
   */
  readonly owner: string;
  /** The lines of the comment being written, kept picked while its form is open; undefined with none. */
  readonly draft: DiffLines | undefined;
  /** Called with the lines to write a comment on. */
  readonly onComment: (lines: DiffLines) => void;
}

/** Lines the user picked: for whom, on which patch, and the lines. */
interface Pick {
  readonly owner: string;
  readonly patch: string;
  readonly lines: DiffLines;
}

/** The press the user is making: what it ends in, and how to stop listening for it to be cancelled. */
interface Drag {
  /** Esc cut the drag short: the library still ends it, and nothing it reports counts. */
  cancelled: boolean;
  /** The gutter's "+" already opened the form for it. */
  opened: boolean;
  /** Stops listening for Esc and for the pointer's cancel, once. */
  stop: () => void;
}

/** The library's name of each side of a diff. */
const LIBRARY_SIDES = { old: "deletions", new: "additions" } as const;

/** Returns `lines` as the library's pick, so they show picked. */
const toLibraryRange = (lines: DiffLines): SelectedLineRange => ({
  start: lines.startLine,
  end: lines.endLine,
  side: LIBRARY_SIDES[lines.side],
});

const toPickPoint = (line: number, side: SelectedLineRange["side"]): PickPoint => ({
  side: side === "deletions" ? "old" : "new",
  line,
});

/** Returns where the library's range started, the press, and where it is now, the pointer. */
const readEnds = (range: SelectedLineRange): { anchor: PickPoint; current: PickPoint } => ({
  anchor: toPickPoint(range.start, range.side ?? range.endSide),
  current: toPickPoint(range.end, range.endSide ?? range.side),
});

/**
 * Renders `patch`, the unified patch of one file, as `look` asks, or
 * `emptyNotice` when the patch holds no changed line, such as a rename
 * without edits. The file's header is the Changes surface's own, so the
 * library draws none.
 *
 * `notes` are drawn under their lines, in the library's annotation slots,
 * which are in the page's own tree, so the app's stylesheet styles them.
 *
 * With `commenting`, the gutter shows a "+" on the line under the pointer.
 * Pressing it and releasing comments on that line; pressing it and dragging
 * comments on the range the drag drew, once released. A drag over line
 * numbers does the same, and a click on one number only picks it, so a click
 * on another with shift held comments on the range between. A range is cut
 * to the side the press started on and to its hunk (`clampLinePick`), as it
 * is drawn, so the lines drawn are the lines the comment quotes. Esc, or the
 * pointer's cancel, drops a drag with no form. While a comment is being
 * written, its lines stay drawn picked, the "+" is hidden and no line can be
 * picked.
 *
 * The patch is parsed with `parsePatchFiles`, never drawn with the
 * library's `PatchDiff`, which fails on a patch it reads as several files.
 */
export function DiffView({
  patch,
  look,
  emptyNotice,
  notes,
  commenting,
}: {
  readonly patch: string;
  readonly look: DiffLook;
  readonly emptyNotice: ReactNode;
  readonly notes: readonly DiffNote[];
  readonly commenting: DiffCommenting | undefined;
}): ReactNode {
  // The lines the user picked, drawn picked until a comment's form opens on them, kept with
  // whom and which patch they were picked on: a pick made for another thread, or before the
  // patch changed, is dropped. A drag updates it as the pointer moves.
  const [pick, setPick] = useState<Pick | null>(null);
  const owner = commenting?.owner;
  const picked = pick !== null && pick.owner === owner && pick.patch === patch ? pick.lines : null;
  const layout = look.layout === "split" ? "split" : "stacked";
  const drag = useRef<Drag | null>(null);
  const rows = useRef<{ patch: string; rows: readonly PatchRow[] } | null>(null);
  useEffect(() => () => drag.current?.stop(), []);
  /** Returns what the library's range picks, cut to what a comment can quote. */
  const clamp = (range: SelectedLineRange): DiffLines | undefined => {
    if (rows.current?.patch !== patch) {
      rows.current = { patch, rows: readPatchRows(readFirstSection(patch)) };
    }
    const { anchor, current } = readEnds(range);
    return clampLinePick(rows.current.rows, layout, anchor, current);
  };
  const showPick = (range: SelectedLineRange | null): void => {
    const lines = range === null || owner === undefined ? undefined : clamp(range);
    setPick((held) => {
      if (lines === undefined || owner === undefined) return null;
      const same =
        held?.owner === owner &&
        held.patch === patch &&
        held.lines.side === lines.side &&
        held.lines.startLine === lines.startLine &&
        held.lines.endLine === lines.endLine;
      return same ? held : { owner, patch, lines };
    });
  };
  const comment = (lines: DiffLines): void => {
    setPick(null);
    commenting?.onComment(lines);
  };
  // The library compares its options key by key, and draws the whole diff again when one
  // differs, so the handlers it is given keep their identity from one render to the next.
  const onLineSelectionStart = useStableCallback((range: SelectedLineRange | null) => {
    drag.current?.stop();
    // Esc takes the press back before anything else hears it, as it does for a form, and the
    // pointer's cancel does too, which the library ends its press on without a word.
    const press: Drag = { cancelled: false, opened: false, stop: () => {} };
    const releaseEscape = holdFormOpen(() => {
      press.cancelled = true;
      press.stop();
      setPick(null);
    });
    const onPointerCancel = (): void => {
      press.stop();
      drag.current = null;
      setPick(null);
    };
    document.addEventListener("pointercancel", onPointerCancel);
    let stopped = false;
    press.stop = () => {
      if (stopped) return;
      stopped = true;
      releaseEscape();
      document.removeEventListener("pointercancel", onPointerCancel);
    };
    drag.current = press;
    showPick(range);
  });
  const onLineSelectionChange = useStableCallback((range: SelectedLineRange | null) => {
    if (drag.current?.cancelled !== true) showPick(range);
  });
  const onGutterUtilityClick = useStableCallback((range: SelectedLineRange) => {
    const press = drag.current;
    if (press?.cancelled === true) return;
    if (press !== null) press.opened = true;
    const lines = clamp(range);
    if (lines !== undefined) comment(lines);
  });
  const onLineSelectionEnd = useStableCallback((range: SelectedLineRange | null) => {
    const press = drag.current;
    drag.current = null;
    press?.stop();
    if (press?.cancelled === true || press?.opened === true) return;
    const lines = range === null ? undefined : clamp(range);
    if (range === null || lines === undefined) {
      setPick(null);
      return;
    }
    const { anchor, current } = readEnds(range);
    // A press on one line only picks it; a drag over more, even two rows of one number on either side, comments.
    if (anchor.line !== current.line || anchor.side !== current.side) comment(lines);
    else showPick(range);
  });
  const file = parsePatchFiles(patch).flatMap((parsed) => parsed.files)[0];
  if (file === undefined || file.hunks.length === 0) return emptyNotice;
  const draft = commenting?.draft;
  // While a comment is being written, its lines stay picked and nothing else can be.
  const selects = commenting !== undefined && draft === undefined;
  const annotations: DiffLineAnnotation<DiffNote>[] = notes.map((note) => ({
    side: LIBRARY_SIDES[note.side],
    lineNumber: note.line,
    metadata: note,
  }));
  const drawn = draft ?? picked;
  return (
    <FileDiff<DiffNote>
      fileDiff={file}
      className={drawn === null || drawn === undefined ? "" : `diff-pick-${drawn.side}`}
      options={buildDiffOptions(
        look,
        selects
          ? {
              onLineSelectionStart,
              onLineSelectionChange,
              onLineSelectionEnd,
              onGutterUtilityClick,
            }
          : undefined,
      )}
      lineAnnotations={annotations}
      selectedLines={
        draft !== undefined
          ? toLibraryRange(draft)
          : picked === null
            ? null
            : toLibraryRange(picked)
      }
      renderAnnotation={(annotation) => annotation.metadata.content}
      disableWorkerPool
    />
  );
}

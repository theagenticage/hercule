/**
 * One file's diff, drawn by `@pierre/diffs`. This is the web app's only file
 * that imports the library (an eslint fence enforces it), so its options are
 * built in one place, `buildDiffOptions`, and every diff in the app is drawn
 * alike (spec 14 §Change views on the thread surface).
 *
 * The library draws into a shadow root, which the app's stylesheet does not
 * reach. Its colours come through CSS custom properties, which do: the
 * Changes surface sets them from the app's tokens (`DIFF_TOKENS`), and
 * `DIFF_CSS` below styles what only the shadow root can.
 *
 * It tokenizes with `@pierre/highlights` on the main thread, the engine the
 * transcript's code blocks use, and never starts a worker: tokenizing a
 * 4,600-line file takes about 4 ms (ADR 0060).
 */
import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { parsePatchFiles, preloadHighlighter, registerCustomCSSVariableTheme } from "@pierre/diffs";
import {
  FileDiff,
  type DiffLineAnnotation,
  type FileDiffOptions,
  type SelectedLineRange,
} from "@pierre/diffs/react";
import type { DiffLayout, ReviewCommentSide } from "@hercule/contract";
import { useStableCallback } from "../use-stable-callback";

/**
 * The name of the app's one diff theme. Its colours are the library's
 * `--diffs-token-*` custom properties, which `DIFF_TOKENS` sets from the
 * app's `--syn-*` tokens, so one theme serves light and dark.
 */
const DIFF_THEME = "hercule";

registerCustomCSSVariableTheme(DIFF_THEME, {});

/**
 * The diff's colours, set on the element the diffs sit in and inherited into
 * every diff's shadow root: the library's eleven token colours from the
 * app's syntax tokens, the ones the transcript's code blocks use, and
 * `--diff-code-bg`, the fill code sits on, the pane's `--surface`, as a
 * code block's.
 */
export const DIFF_TOKENS = {
  "--diff-code-bg": "var(--surface)",
  "--diffs-foreground": "var(--syn-foreground)",
  "--diffs-background": "var(--diff-code-bg)",
  "--diffs-token-keyword": "var(--syn-keyword)",
  "--diffs-token-string": "var(--syn-string)",
  "--diffs-token-string-expression": "var(--syn-string)",
  "--diffs-token-function": "var(--syn-function)",
  "--diffs-token-constant": "var(--syn-constant)",
  "--diffs-token-parameter": "var(--syn-parameter)",
  "--diffs-token-comment": "var(--syn-comment)",
  "--diffs-token-punctuation": "var(--syn-punctuation)",
  "--diffs-token-link": "var(--syn-link)",
  "--diffs-token-inserted": "var(--ok)",
  "--diffs-token-deleted": "var(--fail)",
} as CSSProperties;

/** The columns a tab takes, as `--diffs-tab-size` draws it. */
const TAB_COLUMNS = 2;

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
 * - The code area keeps no room for an upright scrollbar it never has.
 * - A wrapped line hangs 2ch past its own indentation: `--diff-indent` is
 *   the width of the line's leading whitespace, which `markLineIndents`
 *   sets on each line.
 * - An added or removed line's band, and its number's, name the hue only:
 *   the library mixes that hue into the code's fill itself (12% in light,
 *   20% in dark), so a colour already mixed here would be mixed twice and
 *   barely show.
 * - A diff the user can comment on keeps room between each line's number
 *   and its code for the gutter's "+", `--diff-utility-room`, which the
 *   file sets on such a diff's host (`DiffFileCard`).
 */
const DIFF_CSS = `
:host {
  --diffs-font-family: var(--mono);
  --diffs-header-font-family: var(--sans);
  --diffs-font-size: 12px;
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
  --diffs-bg-hover-override: color-mix(in oklab, var(--diff-code-bg) 94%, var(--ink));
  --diffs-addition-color-override: var(--ok);
  --diffs-deletion-color-override: var(--fail);
  --diffs-modified-color-override: var(--live);
  --diffs-bg-addition-override: var(--ok);
  --diffs-bg-addition-number-override: var(--ok);
  --diffs-bg-addition-emphasis-override: light-dark(
    color-mix(in oklab, var(--ok) 18%, var(--diff-code-bg)),
    color-mix(in oklab, var(--ok) 28%, var(--diff-code-bg))
  );
  --diffs-bg-deletion-override: var(--fail);
  --diffs-bg-deletion-number-override: var(--fail);
  --diffs-bg-deletion-emphasis-override: light-dark(
    color-mix(in oklab, var(--fail) 20%, var(--diff-code-bg)),
    color-mix(in oklab, var(--fail) 26%, var(--diff-code-bg))
  );
  --diffs-fg-number-addition-override: var(--ok);
  --diffs-fg-number-deletion-override: var(--fail);
  --diffs-bg-selection-override: color-mix(in oklab, var(--live) 14%, var(--diff-code-bg));
  --diffs-bg-selection-number-override: color-mix(in oklab, var(--live) 24%, var(--diff-code-bg));
  --diffs-selection-number-fg: var(--ink);
  background-color: var(--diff-code-bg) !important;
  color: var(--ink) !important;
}
[data-code] { scrollbar-gutter: auto; }
[data-separator] {
  font-family: var(--sans);
  font-size: 11px;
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

/** What a diff the user can comment on reports of the lines the user picks. */
export interface DiffSelectionHandlers {
  /** Called with the lines picked once a press or a drag over line numbers ends, or null when none are. */
  readonly onLineSelected: (range: SelectedLineRange | null) => void;
  /** Called when a drag over line numbers ends, with the lines it picked. */
  readonly onLineSelectionEnd: (range: SelectedLineRange | null) => void;
}

/**
 * Returns the options every diff of the app is drawn with, for `look`.
 * Nothing else builds them, so every diff passes the same engine:
 * `preferredHighlighter: "highlights"`. That matters because the library
 * keeps one highlighter for the whole page, and the first options to ask
 * for one pick its engine; the library's default is a JavaScript Shiki,
 * which this app does not ship.
 *
 * With `selection`, the user can comment on the diff: the gutter shows a
 * "+" on the line under the pointer, drawn by the caller
 * (`renderGutterUtility`, never the library's `onGutterUtilityClick`, which
 * the library refuses beside it), and pressing or dragging over line
 * numbers picks lines. Without it, the diff offers neither, so it offers
 * nothing that does nothing.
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
        onLineSelected: selection.onLineSelected,
        onLineSelectionEnd: selection.onLineSelectionEnd,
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

/** Lines the user picked: for whom, on which patch, and the library's range. */
interface Pick {
  readonly owner: string;
  readonly patch: string;
  readonly range: SelectedLineRange;
}

/** The library's name of each side of a diff. */
const LIBRARY_SIDES = { old: "deletions", new: "additions" } as const;

/**
 * Returns the lines a pick of the library holds, on one side: the side its
 * last line is on. A pick that starts on the other side, such as a drag in
 * the stacked layout from a removed line to an added one, is read as its
 * last line alone, so a comment never quotes lines of two files.
 */
export const readPickedLines = (range: SelectedLineRange): DiffLines => {
  const side = (range.endSide ?? range.side) === "deletions" ? "old" : "new";
  const startSide = range.side ?? range.endSide;
  if (startSide !== (range.endSide ?? range.side)) {
    return { side, startLine: range.end, endLine: range.end };
  }
  return {
    side,
    startLine: Math.min(range.start, range.end),
    endLine: Math.max(range.start, range.end),
  };
};

/**
 * Checks whether a drag that ended on `range` opens a comment's form at
 * once: one over two or more rows, which may be two lines of one number on
 * either side, such as a removed line and the line that replaced it in the
 * stacked layout. A press on one line only picks it.
 */
export const opensFormOnDragEnd = (range: SelectedLineRange | null): boolean =>
  range !== null &&
  (range.start !== range.end || (range.side ?? range.endSide) !== (range.endSide ?? range.side));

/** Returns `lines` as the library's pick, so they show picked. */
const toLibraryRange = (lines: DiffLines): SelectedLineRange => ({
  start: lines.startLine,
  end: lines.endLine,
  side: LIBRARY_SIDES[lines.side],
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
 * With `commenting`, the gutter shows a "+" on the line under the pointer,
 * 3px from the line's number and from its code, and the user can pick lines
 * by pressing or dragging over their numbers. Pressing "+" comments on the
 * lines picked, or on its own line when none are; a drag over two or more
 * lines comments on them at once. While a comment is being written, its
 * lines stay picked and the "+" is hidden.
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
  // patch changed, is dropped. The library reports a pick in the task before the click on
  // "+" that made it, so the click reads the ref rather than a render.
  const [pick, setPick] = useState<Pick | null>(null);
  const pickRef = useRef<Pick | null>(null);
  const owner = commenting?.owner;
  const isCurrent = (held: Pick | null): held is Pick =>
    held !== null && held.owner === owner && held.patch === patch;
  const picked = isCurrent(pick) ? pick.range : null;
  const comment = (lines: DiffLines): void => {
    pickRef.current = null;
    setPick(null);
    commenting?.onComment(lines);
  };
  // The library compares its options key by key, and draws the whole diff again when one
  // differs, so the handlers it is given keep their identity from one render to the next.
  const onLineSelected = useStableCallback((range: SelectedLineRange | null) => {
    const next = range === null || owner === undefined ? null : { owner, patch, range };
    pickRef.current = next;
    setPick(next);
  });
  const onLineSelectionEnd = useStableCallback((range: SelectedLineRange | null) => {
    if (range !== null && opensFormOnDragEnd(range)) comment(readPickedLines(range));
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
  return (
    <FileDiff<DiffNote>
      fileDiff={file}
      options={buildDiffOptions(look, selects ? { onLineSelected, onLineSelectionEnd } : undefined)}
      lineAnnotations={annotations}
      selectedLines={draft === undefined ? picked : toLibraryRange(draft)}
      renderAnnotation={(annotation) => annotation.metadata.content}
      {...(selects
        ? {
            renderGutterUtility: (getHoveredLine) => (
              <button
                type="button"
                // 3px from the line's number: the library draws the "+" 2px inside its
                // gutter's right edge, and the negative margin moves it out.
                className="mt-0.5 -mr-3 grid size-4 cursor-pointer place-items-center rounded-full border border-line bg-raised text-ink shadow-card hover:border-ink"
                aria-label="Comment on this line"
                title="Comment on this line"
                onClick={() => {
                  const held = pickRef.current;
                  const hovered = getHoveredLine();
                  if (isCurrent(held)) {
                    comment(readPickedLines(held.range));
                  } else if (hovered !== undefined) {
                    comment({
                      side: hovered.side === "deletions" ? "old" : "new",
                      startLine: hovered.lineNumber,
                      endLine: hovered.lineNumber,
                    });
                  }
                }}
              >
                <svg
                  viewBox="0 0 12 12"
                  className="size-2.5"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.5}
                  strokeLinecap="round"
                  aria-hidden="true"
                >
                  <path d="M6 2.5v7M2.5 6h7" />
                </svg>
              </button>
            ),
          }
        : {})}
      disableWorkerPool
    />
  );
}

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
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  parsePatchFiles,
  preloadHighlighter,
  registerCustomCSSVariableTheme,
  VirtualizedFileDiff,
  Virtualizer,
} from "@pierre/diffs";
import {
  FileDiff,
  VirtualizerContext,
  type DiffLineAnnotation,
  type FileDiffOptions,
  type SelectedLineRange,
} from "@pierre/diffs/react";
import type { DiffLayout, ReviewCommentSide } from "@hercule/contract";
import {
  clampLinePick,
  indexPatchLines,
  type PatchLineIndex,
  type PickedLines,
  type PickPoint,
} from "@hercule/client-core/changes";
import { useStableCallback } from "../../app/use-stable-callback";
import { takeEscapeFirst } from "./draft-escape";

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
 *   themes and would read as added. Its number takes the library's mix
 *   toward the ink at half strength. Its code row keeps its own band and
 *   takes a veil of the ink at 16% over it (`--diff-pick-veil`): the
 *   library's mix, 18% or 25% of a grey into the band, all but vanishes on
 *   an added or removed line, and a veil reads the same on every band.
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
 *   line's number and from its code. It takes the app's focus ring, which the
 *   app's own `:focus-visible` rule cannot draw in the shadow root.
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
[data-line][data-selected-line] {
  --diffs-computed-selected-line-bg: var(--diffs-computed-diff-line-bg);
  background-image: linear-gradient(var(--diff-pick-veil), var(--diff-pick-veil));
}
:host { --diff-pick-veil: color-mix(in oklab, var(--ink) 16%, transparent); }
:host(.diff-pick-new) [data-deletions] [data-selected-line],
:host(.diff-pick-old) [data-additions] [data-selected-line],
:host(.diff-pick-new) [data-unified] [data-selected-line][data-line-type="change-deletion"],
:host(.diff-pick-old) [data-unified] [data-selected-line][data-line-type="change-addition"] {
  --diffs-computed-selected-line-bg: var(--diffs-computed-diff-line-bg);
  --diffs-selection-number-fg: var(--diffs-fg-number);
  background-image: none;
}
[data-utility-button] {
  width: 16px;
  height: 16px;
  margin: 2px -12px 0 0;
  border-radius: 50%;
  background-color: var(--accent);
  color: var(--accent-fg);
}
[data-utility-button]:focus-visible { outline: 2px solid var(--focus); outline-offset: 1px; }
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

/** The name and tooltip of the gutter's "+" button. */
const UTILITY_LABEL = "Comment on this line";

/** The observers that name each diff's "+" as the library puts it on a line. */
const labelObservers = new WeakMap<HTMLElement, MutationObserver>();

/** Names `button`, unless it is named already. */
const nameButton = (button: Element): void => {
  if (button.hasAttribute("aria-label")) return;
  button.setAttribute("aria-label", UTILITY_LABEL);
  button.setAttribute("title", UTILITY_LABEL);
};

/**
 * Names the "+" an added node is or holds. It looks at the added node only,
 * never the whole shadow tree: the library moves the button onto each line
 * the pointer reaches, so this runs on every hover.
 */
const nameAddedButtons = (records: MutationRecord[]): void => {
  for (const record of records) {
    for (const node of record.addedNodes) {
      if (!(node instanceof Element)) continue;
      if (node.matches("[data-utility-button]")) nameButton(node);
      else {
        const inside = node.querySelector("[data-utility-button]");
        if (inside !== null) nameButton(inside);
      }
    }
  }
};

/** Stops naming the "+" of the diff drawn in `host`, if it was being named. */
const stopLabelling = (host: HTMLElement): void => {
  labelObservers.get(host)?.disconnect();
  labelObservers.delete(host);
};

/**
 * Names the gutter's "+" for assistive technology and a tooltip: the library's
 * button has neither, and it is made and moved onto a line as the pointer
 * moves, after the render the library reports. So the host's shadow root is
 * watched while the diff takes comments, and a button added to it is named.
 * The watch ends when the diff stops taking comments (`stopLabelling` as its
 * `onPostRender`) and when it is unmounted.
 */
const labelUtilityButton = (host: HTMLElement, _instance: unknown, phase: string): void => {
  const root = host.shadowRoot;
  if (root === null) return;
  const present = root.querySelector("[data-utility-button]");
  if (present !== null) nameButton(present);
  if (phase === "unmount") stopLabelling(host);
  else if (!labelObservers.has(host)) {
    const observer = new MutationObserver(nameAddedButtons);
    observer.observe(root, { childList: true, subtree: true });
    labelObservers.set(host, observer);
  }
};

/**
 * The library's instance of each diff that draws only its visible lines, by
 * the element it draws in, so `revealNote` can reach a line not drawn.
 */
const lineWindows = new WeakMap<HTMLElement, VirtualizedFileDiff<unknown, unknown>>();

/** Keeps `instance` in `lineWindows` while it draws in `host`, when it draws only its visible lines. */
const recordLineWindow = (host: HTMLElement, instance: unknown, phase: string): void => {
  if (phase === "unmount") lineWindows.delete(host);
  else if (instance instanceof VirtualizedFileDiff) lineWindows.set(host, instance);
};

const labelAndRecord = (host: HTMLElement, instance: unknown, phase: string): void => {
  recordLineWindow(host, instance, phase);
  labelUtilityButton(host, instance, phase);
};

const unlabelAndRecord = (host: HTMLElement, instance: unknown, phase: string): void => {
  recordLineWindow(host, instance, phase);
  stopLabelling(host);
};

const labelAndMarkIndents = (host: HTMLElement, instance: unknown, phase: string): void => {
  labelAndRecord(host, instance, phase);
  markLineIndents(host);
};

const unlabelAndMarkIndents = (host: HTMLElement, instance: unknown, phase: string): void => {
  unlabelAndRecord(host, instance, phase);
  markLineIndents(host);
};

/**
 * Returns the options that make the library call what a diff needs after each
 * render: always the same function for the same need, as the library redraws
 * the diff when an option's identity changes. A diff that takes no comments
 * still gets one, which ends the watch of a diff that took them before.
 */
const postRender = (
  wrap: boolean,
  commenting: boolean,
): { onPostRender: (host: HTMLElement, instance: unknown, phase: string) => void } => {
  if (commenting) return { onPostRender: wrap ? labelAndMarkIndents : labelAndRecord };
  return { onPostRender: wrap ? unlabelAndMarkIndents : unlabelAndRecord };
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
  ...postRender(look.wrap, selection !== undefined),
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

/** The `Virtualizer` of each `DiffList`, by its element. */
const listVirtualizers = new WeakMap<Element, Virtualizer>();

/**
 * Brings the line that `note`, an element inside a `DiffNote`'s content, is
 * drawn under into the view and calls `onDrawn` once the note is drawn,
 * when the diff it is in has not drawn that line (`DiffList`). Returns false,
 * and does nothing, when the note is drawn already or its diff draws every
 * line. The scroll stops when the user scrolls, and `onDrawn` is then not
 * called.
 */
export const revealNote = (note: Element, onDrawn: () => void): boolean => {
  if (note.getClientRects().length > 0) return false;
  const slot = note.closest("[slot]");
  const host = slot?.parentElement;
  const instance = host === null || host === undefined ? undefined : lineWindows.get(host);
  const place = /^annotation-(additions|deletions)-(\d+)$/.exec(slot?.getAttribute("slot") ?? "");
  let virtualizer: Virtualizer | undefined;
  for (let node = host?.parentElement; node && !virtualizer; node = node.parentElement) {
    virtualizer = listVirtualizers.get(node);
  }
  if (instance === undefined || place === null || virtualizer === undefined) return false;
  const side = place[1] as "additions" | "deletions";
  const line = Number(place[2]);
  const list = virtualizer;
  list.scrollSpanIntoView({
    align: "center",
    resolveSpan: () => {
      const position = instance.getLinePosition(line, side);
      return position === undefined
        ? undefined
        : { top: list.getOffsetInScrollContainer(host!) + position.top, height: position.height };
    },
    onDone: (result) => {
      if (result === "settled") onDrawn();
    },
  });
  return true;
};

/**
 * Renders `children`, a list of diffs, as a `div` with `className` and
 * `style` whose parent is the element they scroll in, where every `DiffView`
 * draws only its lines in and near the view, with the library's own
 * `Virtualizer`. A diff keeps its whole height, from the rows it has
 * measured and an estimate of the rest, so a file of 3,000 changed lines
 * costs about what a screen of them does, to draw and to switch layout.
 * The `div` is what the library watches for the list's height.
 */
export function DiffList({
  className,
  style,
  children,
}: {
  readonly className: string;
  readonly style: CSSProperties;
  readonly children: ReactNode;
}): ReactNode {
  const [virtualizer] = useState(() => new Virtualizer());
  const listRef = useRef<HTMLDivElement>(null);
  // A diff that mounts before the list is set up waits in the library's queue until it is. The
  // parent is read from the list, not from a ref of its own: a parent mounted in the same commit
  // has its ref set only after this effect runs.
  useLayoutEffect(() => {
    const list = listRef.current!;
    virtualizer.setup(list.parentElement!, list);
    listVirtualizers.set(list, virtualizer);
    return () => {
      listVirtualizers.delete(list);
      virtualizer.cleanUp();
    };
  }, [virtualizer]);
  return (
    <VirtualizerContext.Provider value={virtualizer}>
      <div ref={listRef} className={className} style={style}>
        {children}
      </div>
    </VirtualizerContext.Provider>
  );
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
  readonly draft: PickedLines | undefined;
  /** Called with the lines to write a comment on. */
  readonly onComment: (lines: PickedLines) => void;
}

/** Lines the user picked: for whom, on which patch, and the lines. */
interface Pick {
  readonly owner: string;
  readonly patch: string;
  readonly lines: PickedLines;
}

/**
 * The press the user is making. It keeps who and what it started on, and the
 * lines it has picked, so what ends it never depends on the library's
 * range or on when React drew.
 */
interface Gesture {
  readonly owner: string;
  readonly patch: string;
  /** Where the press started. */
  readonly anchor: PickPoint;
  /** What the drag picks so far: the last cut `clampLinePick` gave. */
  lines: PickedLines | undefined;
  /**
   * The lines the diff last drew picked while the press lasted, which can be a frame
   * behind `lines`: a release saves these, the lines the user saw.
   */
  shown: PickedLines | undefined;
  /** Esc cut the drag short: the library still ends it, and nothing it reports counts. */
  cancelled: boolean;
  /** The gutter's "+" already opened the form for it. */
  opened: boolean;
  /**
   * The button went up. On the release of a press on the "+", the library reads the
   * line under the pointer once more and reports it as a change before it ends the
   * press, and that line can be past the lines drawn when the pane scrolled since the
   * pointer last moved: from here on, what it reports does not move the pick.
   */
  released: boolean;
  /** Stops following the pointer and scrolling the pane (`followPaneEdge`). */
  stopScrolling: () => void;
  /** Stops listening for the pointer's cancel and its release, and stops scrolling the pane, once. */
  stop: () => void;
}

/** The library's name of each side of a diff. */
const LIBRARY_SIDES = { old: "deletions", new: "additions" } as const;

/** Returns `lines` as the library's pick, so they show picked. */
const toLibraryRange = (lines: PickedLines): SelectedLineRange => ({
  start: lines.startLine,
  end: lines.endLine,
  side: LIBRARY_SIDES[lines.side],
});

const toPickPoint = (line: number, side: SelectedLineRange["side"]): PickPoint => ({
  side: side === "deletions" ? "old" : "new",
  line,
});

/** Returns where the library's range ends, the pointer's end of it. */
const rangeEnd = (range: SelectedLineRange): PickPoint =>
  toPickPoint(range.end, range.endSide ?? range.side);

/**
 * Returns the line the gutter's "+" `button` sits on, or undefined when it is
 * not on a numbered line. The library puts the button in the line's number
 * cell, which carries the number; the line is on the old side in the
 * removed column of a split diff, or as a removed line of a stacked one.
 */
const readPlusLine = (button: Element): PickedLines | undefined => {
  const cell = button.closest("[data-column-number]");
  const line = Number(cell?.getAttribute("data-column-number"));
  if (cell === null || !Number.isInteger(line) || line <= 0) return undefined;
  const old =
    cell.closest("[data-deletions]") !== null ||
    cell.getAttribute("data-line-type") === "change-deletion";
  return { side: old ? "old" : "new", startLine: line, endLine: line };
};

/** Returns the gutter's "+" a click went through, or undefined when it went through none. */
const findPlus = (event: Event): Element | undefined =>
  event
    .composedPath()
    .find(
      (node): node is Element => node instanceof Element && node.matches("[data-utility-button]"),
    );

/** How near the top or bottom edge of its pane, in pixels, a held drag scrolls the pane. */
const EDGE_BAND = 32;

/**
 * How fast a held drag scrolls the pane, in pixels a millisecond: the slowest,
 * at the band's inner edge, how much faster each pixel nearer the edge, or past
 * it, makes it, and the fastest. Counted in time, not frames, so a 120 Hz screen
 * scrolls as fast as a 60 Hz one.
 */
const EDGE_SPEED = { slowest: 0.12, perPixel: 0.03, fastest: 1.5 } as const;

/** The longest gap between frames the scroll counts, in milliseconds, so a frame that came late does not jump the pane. */
const LONGEST_FRAME = 50;

/**
 * Returns the line drawn at `x`, `y` in the diff of `host`, or undefined when
 * no numbered line is there. The line is on the old side in the removed column
 * of a split diff, or as a removed line of a stacked one.
 */
const readPointAt = (host: Element, x: number, y: number): PickPoint | undefined => {
  const row = host.shadowRoot?.elementFromPoint(x, y)?.closest("[data-column-number], [data-line]");
  if (row === null || row === undefined) return undefined;
  const line = Number(row.getAttribute("data-column-number") ?? row.getAttribute("data-line"));
  if (!Number.isInteger(line) || line <= 0) return undefined;
  const old =
    row.closest("[data-deletions]") !== null ||
    row.getAttribute("data-line-type") === "change-deletion";
  return { side: old ? "old" : "new", line };
};

/**
 * How far, in pixels, and in what steps, a frame looks from the pointer toward
 * the pane's middle for a line when there is none under the pointer, as when a
 * file's sticky header covers the top of the pane.
 */
const LOOK_REACH = 64;
const LOOK_STEP = 8;

/**
 * Returns the line at `x`, `y` in the diff of `host`, or the nearest one
 * within `LOOK_REACH` of it in the direction `toward` (1 down, -1 up, 0 that
 * line only), or undefined when there is none.
 */
const readPointNear = (
  host: Element,
  x: number,
  y: number,
  toward: number,
): PickPoint | undefined => {
  for (let offset = 0; offset <= LOOK_REACH; offset += LOOK_STEP) {
    const point = readPointAt(host, x, y + toward * offset);
    if (point !== undefined || toward === 0) return point;
  }
  return undefined;
};

/**
 * Follows a held drag in the diff of `host` until the returned function is
 * called. The library extends a pick only when the pointer moves, so a pointer
 * held still while the pane scrolls under it would leave the pick behind.
 * Each frame, this reads the line under the pointer and hands it to `onFrame`,
 * with the way the pane should scroll: down while the pointer is within
 * `EDGE_BAND` of the pane's bottom edge or below it, up near or above its top,
 * and not at all elsewhere, or when the pointer is to the side of the diff. A
 * pointer above or below the part of the diff the pane shows is read at that
 * part's edge, and near an edge the line read is the one nearest the pointer
 * that is drawn, as the file's header may cover the pointer (`readPointNear`).
 * When a line was read and `onFrame` says the pick can still grow that way,
 * the pane scrolls one step, by the time since the last frame, from where it
 * is: a virtualized list may move the pane itself as rows are drawn, so a
 * target worked out earlier could be stale. The line is read before the step,
 * so what is drawn picked is what the pointer reached. A diff in no scrolling
 * pane only follows.
 *
 * It stops as soon as the button is up, even when the release went unseen,
 * outside the window, and when the window loses the focus.
 */
const followPaneEdge = (
  host: Element,
  onFrame: (point: PickPoint | undefined, direction: number) => boolean,
): (() => void) => {
  let pane = host.parentElement;
  while (pane !== null && !/(auto|scroll)/.test(getComputedStyle(pane).overflowY)) {
    pane = pane.parentElement;
  }
  const scroller = pane;
  let pointer: { readonly x: number; readonly y: number } | undefined;
  let frame = 0;
  let last: number | undefined;
  let carry = 0;
  const tick = (now: number): void => {
    frame = requestAnimationFrame(tick);
    const elapsed = Math.min(now - (last ?? now), LONGEST_FRAME);
    last = now;
    if (pointer === undefined) return;
    const area = host.getBoundingClientRect();
    const box = scroller?.getBoundingClientRect() ?? area;
    // The part of the diff the pane shows: a pointer above or below it is read at its edge.
    const top = Math.max(area.top, box.top) + 1;
    const bottom = Math.min(area.bottom, box.bottom) - 1;
    const over = pointer.x > area.left && pointer.x < area.right && top < bottom;
    const y = Math.min(Math.max(pointer.y, top), bottom);
    if (!over) {
      carry = 0;
      return;
    }
    const above = pointer.y - (box.top + EDGE_BAND);
    const below = pointer.y - (box.bottom - EDGE_BAND);
    const depth = scroller === null ? 0 : above < 0 ? above : below > 0 ? below : 0;
    const point = readPointNear(host, pointer.x, y, -Math.sign(depth));
    const grows = onFrame(point, Math.sign(depth));
    if (scroller === null || depth === 0 || point === undefined || !grows) {
      carry = 0;
      return;
    }
    const speed = Math.min(
      EDGE_SPEED.fastest,
      EDGE_SPEED.slowest + Math.abs(depth) * EDGE_SPEED.perPixel,
    );
    carry += Math.sign(depth) * speed * elapsed;
    const step = Math.trunc(carry);
    carry -= step;
    if (step !== 0) scroller.scrollTop += step;
  };
  const onMove = (event: PointerEvent): void => {
    if (event.buttons === 0) stop();
    else pointer = { x: event.clientX, y: event.clientY };
  };
  const stop = (): void => {
    cancelAnimationFrame(frame);
    document.removeEventListener("pointermove", onMove);
    document.removeEventListener("pointerup", stop);
    window.removeEventListener("blur", stop);
  };
  document.addEventListener("pointermove", onMove, { passive: true });
  document.addEventListener("pointerup", stop);
  window.addEventListener("blur", stop);
  frame = requestAnimationFrame(tick);
  return stop;
};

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
 * or at the end of the lines picked, named "Comment on this line". Pressing it
 * and releasing comments on that line, or, while lines are picked, extends
 * that pick to the line, as the library does for a shift-click (the "+" does
 * not comment on its line alone). Enter or Space on it, once it has the
 * focus, comments on the lines picked, or on its own line when none are: the
 * library answers only the pointer, so the keyboard's click is read here
 * (`readPlusLine`). Pressing it and dragging
 * comments on the range the drag drew, once released. A drag over line
 * numbers does the same when it picks more than one line, and a click on one
 * number only picks it, so a click on another with shift held comments on the
 * range between. A range is cut to the side the press started on and to its
 * hunk (`clampLinePick`), as it is drawn, so the lines drawn are the lines the
 * comment quotes; a pointer over a changed line of the other side leaves the
 * range as it was. A drag held near the top or bottom edge of the pane scrolls
 * the pane, and the pick follows the pointer, until it reaches the end of its
 * hunk (`followPaneEdge`). Esc, or the pointer's cancel, drops a drag with no form,
 * and Esc drops a picked line too, before the pane's own shortcuts. A drag
 * that outlives its thread or its patch is dropped, and opens no form. While
 * a comment is being written, its lines stay drawn picked, the "+" is hidden
 * and no line can be picked.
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
  const gesture = useRef<Gesture | null>(null);
  const wrapper = useRef<HTMLDivElement | null>(null);
  const index = useRef<{ patch: string; index: PatchLineIndex } | null>(null);
  const holdsEscape = picked !== null;
  // The library draws `selectedLines` as the diff commits, so what a press shows is its pick as
  // of the last commit.
  useLayoutEffect(() => {
    if (gesture.current !== null) gesture.current.shown = picked ?? undefined;
  });
  // A press does not outlive the thread or the patch it started on.
  useEffect(
    () => () => {
      gesture.current?.stop();
      gesture.current = null;
    },
    [owner, patch],
  );
  // While any line is picked, Esc takes the pick back before anything else hears it, as it does
  // for a form.
  useEffect(() => {
    if (!holdsEscape) return undefined;
    return takeEscapeFirst(() => {
      if (gesture.current !== null) {
        gesture.current.cancelled = true;
        gesture.current.stopScrolling();
      }
      setPick(null);
    });
  }, [holdsEscape]);
  const drop = (): void => {
    gesture.current?.stop();
    gesture.current = null;
  };
  /** Returns the press, or null when there is none or it was not made on this thread and patch, which it then drops. */
  const current = (): Gesture | null => {
    const press = gesture.current;
    if (press === null || (press.owner === owner && press.patch === patch)) return press;
    drop();
    setPick(null);
    return null;
  };
  const lineIndex = (): PatchLineIndex => {
    if (index.current?.patch !== patch) index.current = { patch, index: indexPatchLines(patch) };
    return index.current.index;
  };
  /** Returns what a pick from `press` to `end` takes, cut to what a comment can quote; the last lines when `end` adds none. */
  const cut = (press: Gesture, end: PickPoint): PickedLines | undefined =>
    clampLinePick(lineIndex(), press.anchor, end) ?? press.lines;
  const advance = (press: Gesture, lines: PickedLines | undefined): void => {
    press.lines = lines;
    setPick((held) => {
      if (lines === undefined) return null;
      const same =
        held?.owner === press.owner &&
        held.patch === press.patch &&
        held.lines.side === lines.side &&
        held.lines.startLine === lines.startLine &&
        held.lines.endLine === lines.endLine;
      return same ? held : { owner: press.owner, patch: press.patch, lines };
    });
  };
  /**
   * Extends `press` to `point`, the line under the pointer held still, and says
   * whether the pick's moving end, the one away from where the press started,
   * can still go one line toward `direction` (1 down, -1 up) inside its hunk,
   * growing the pick or shrinking it back toward its start. That is how far the
   * pane scrolls for it.
   */
  const followEdge = (press: Gesture, point: PickPoint | undefined, direction: number): boolean => {
    if (press.cancelled || press.released || gesture.current !== press) return false;
    if (point !== undefined) advance(press, cut(press, point));
    const lines = press.lines;
    if (lines === undefined || direction === 0) return false;
    const end = lines.startLine === press.anchor.line ? lines.endLine : lines.startLine;
    const next = clampLinePick(lineIndex(), press.anchor, {
      side: lines.side,
      line: end + direction,
    });
    return (
      next !== undefined && (next.startLine !== lines.startLine || next.endLine !== lines.endLine)
    );
  };
  const comment = (lines: PickedLines): void => {
    setPick(null);
    commenting?.onComment(lines);
  };
  // The library compares its options key by key, and draws the whole diff again when one
  // differs, so the handlers it is given keep their identity from one render to the next.
  const onLineSelectionStart = useStableCallback((range: SelectedLineRange | null) => {
    drop();
    if (range === null || owner === undefined) {
      setPick(null);
      return;
    }
    const press: Gesture = {
      owner,
      patch,
      anchor: toPickPoint(range.start, range.side ?? range.endSide),
      lines: undefined,
      shown: undefined,
      cancelled: false,
      opened: false,
      released: false,
      stopScrolling: () => {},
      stop: () => {},
    };
    // The pointer's cancel ends the library's press without a word.
    const onPointerCancel = (): void => {
      press.stop();
      if (gesture.current === press) gesture.current = null;
      setPick(null);
    };
    // Heard before the library's own listener on the document, which ends the press.
    const onRelease = (): void => {
      press.released = true;
    };
    document.addEventListener("pointercancel", onPointerCancel);
    window.addEventListener("pointerup", onRelease, true);
    // The library draws the diff in the wrapper's one child, the host of its shadow root.
    const host = wrapper.current?.firstElementChild;
    if (host !== null && host !== undefined) {
      press.stopScrolling = followPaneEdge(host, (point, direction) =>
        followEdge(press, point, direction),
      );
    }
    let stopped = false;
    press.stop = () => {
      if (stopped) return;
      stopped = true;
      document.removeEventListener("pointercancel", onPointerCancel);
      window.removeEventListener("pointerup", onRelease, true);
      press.stopScrolling();
    };
    gesture.current = press;
    advance(press, cut(press, rangeEnd(range)));
  });
  const onLineSelectionChange = useStableCallback((range: SelectedLineRange | null) => {
    const press = current();
    if (press !== null && !press.cancelled && !press.released && range !== null) {
      advance(press, cut(press, rangeEnd(range)));
    }
  });
  const onGutterUtilityClick = useStableCallback((range: SelectedLineRange) => {
    const press = current();
    if (press === null || press.cancelled) return;
    press.opened = true;
    // The lines drawn picked (`shown`), never the line the library read again on release
    // (`released`).
    const lines = press.shown ?? press.lines ?? cut(press, rangeEnd(range));
    if (lines !== undefined) comment(lines);
  });
  const onLineSelectionEnd = useStableCallback(() => {
    const press = current();
    drop();
    // With no press, the library ended a click that unpicks the one line picked.
    if (press === null) {
      setPick(null);
      return;
    }
    if (press.cancelled || press.opened) return;
    const lines = press.shown ?? press.lines;
    // A press on one line only picks it; a drag over more comments.
    if (lines !== undefined && lines.startLine !== lines.endLine) comment(lines);
    else if (lines === undefined) setPick(null);
  });
  // Enter or Space on the "+" clicks it with no pointer, which the library does not answer.
  const onKeyboardPlus = useStableCallback((button: Element) => {
    if (gesture.current !== null) return;
    const lines = picked ?? readPlusLine(button);
    if (lines !== undefined) comment(lines);
  });
  // The wrapper is kept for a drag to find the diff's host, and hears the keyboard's click.
  const attachWrapper = useCallback(
    (element: HTMLDivElement | null) => {
      wrapper.current = element;
      if (element === null) return undefined;
      const onClick = (event: MouseEvent): void => {
        // A click the pointer made counts a press or more; the keyboard's counts none.
        if (event.detail !== 0) return;
        const button = findPlus(event);
        if (button !== undefined) onKeyboardPlus(button);
      };
      element.addEventListener("click", onClick);
      return () => {
        wrapper.current = null;
        element.removeEventListener("click", onClick);
      };
    },
    [onKeyboardPlus],
  );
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
    // The diff's host lays out as if this element were not there.
    <div ref={attachWrapper} className="changes-diff-keys">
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
    </div>
  );
}

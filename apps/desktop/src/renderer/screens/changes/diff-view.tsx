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
import type { ReactNode } from "react";
import { parsePatchFiles, preloadHighlighter, registerCustomCSSVariableTheme } from "@pierre/diffs";
import { FileDiff, type FileDiffOptions } from "@pierre/diffs/react";
import type { DiffLayout } from "@hercule/contract";

/**
 * The name of the app's one diff theme. Its colours are the library's
 * `--diffs-token-*` custom properties, which changes.css sets from the app's
 * `--syn-*` tokens, so one theme serves the app's six.
 */
const DIFF_THEME = "bureau";

registerCustomCSSVariableTheme(DIFF_THEME, {});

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
  --diffs-bg-hover-override: color-mix(in oklab, var(--diff-code-bg) 94%, var(--ink));
  --diffs-addition-color-override: var(--ok);
  --diffs-deletion-color-override: var(--fail);
  --diffs-modified-color-override: var(--accent);
  --diffs-bg-addition-override: color-mix(in oklab, var(--ok) 11%, var(--diff-code-bg));
  --diffs-bg-addition-number-override: color-mix(in oklab, var(--ok) 17%, var(--diff-code-bg));
  --diffs-bg-addition-emphasis-override: light-dark(
    color-mix(in oklab, var(--ok) 18%, var(--diff-code-bg)),
    color-mix(in oklab, var(--ok) 28%, var(--diff-code-bg))
  );
  --diffs-bg-deletion-override: color-mix(in oklab, var(--fail) 10%, var(--diff-code-bg));
  --diffs-bg-deletion-number-override: color-mix(in oklab, var(--fail) 16%, var(--diff-code-bg));
  --diffs-bg-deletion-emphasis-override: light-dark(
    color-mix(in oklab, var(--fail) 20%, var(--diff-code-bg)),
    color-mix(in oklab, var(--fail) 26%, var(--diff-code-bg))
  );
  --diffs-fg-number-addition-override: var(--ok);
  --diffs-fg-number-deletion-override: var(--fail-ink);
  --diffs-bg-selection-override: color-mix(in oklab, var(--accent) 14%, var(--diff-code-bg));
  --diffs-bg-selection-number-override: color-mix(in oklab, var(--accent) 24%, var(--diff-code-bg));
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
[data-overflow="wrap"] [data-line] {
  padding-inline-start: calc(1ch + var(--diff-indent, 0ch) + 2ch);
  text-indent: calc(0ch - var(--diff-indent, 0ch) - 2ch);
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
 * Returns the options every diff of the app is drawn with, for `look`.
 * Nothing else builds them, so every diff passes the same engine:
 * `preferredHighlighter: "highlights"`. That matters because the library
 * keeps one highlighter for the whole page, and the first options to ask
 * for one pick its engine; the library's default is a JavaScript Shiki,
 * which this app does not ship.
 *
 * The gutter's "+" and line selection stay off until Review Comments can be
 * written, so the diff offers nothing that does nothing.
 */
export const buildDiffOptions = (look: DiffLook): FileDiffOptions<undefined, undefined> => ({
  theme: DIFF_THEME,
  preferredHighlighter: "highlights",
  diffStyle: look.layout === "split" ? "split" : "unified",
  overflow: look.wrap ? "wrap" : "scroll",
  diffIndicators: "bars",
  hunkSeparators: "line-info",
  lineDiffType: "word-alt",
  disableFileHeader: true,
  enableGutterUtility: false,
  enableLineSelection: false,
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

/**
 * Renders `patch`, the unified patch of one file, as `look` asks, or
 * `emptyNotice` when the patch holds no changed line, such as a rename
 * without edits. The file's header is the Changes surface's own, so the
 * library draws none.
 *
 * The patch is parsed with `parsePatchFiles`, never drawn with the
 * library's `PatchDiff`, which fails on a patch it reads as several files.
 */
export function DiffView({
  patch,
  look,
  emptyNotice,
}: {
  readonly patch: string;
  readonly look: DiffLook;
  readonly emptyNotice: ReactNode;
}): ReactNode {
  const file = parsePatchFiles(patch).flatMap((parsed) => parsed.files)[0];
  if (file === undefined || file.hunks.length === 0) return emptyNotice;
  return <FileDiff fileDiff={file} options={buildDiffOptions(look)} disableWorkerPool />;
}

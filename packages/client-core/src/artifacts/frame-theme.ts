/**
 * The theme a frame receives in its `theme` message: the app's own theme
 * variables and font families, under the names the frame's base sheet and
 * the agent guide use, and eight colours for data series. The frame serves
 * the font files, so it draws in the app's fonts.
 */
import type { ThemeMessage } from "./frame-messages";

/** The app's theme variables and font families a frame receives, by the names the base sheet styles with. */
export const FRAME_THEME_VARS = [
  "--ink",
  "--muted",
  "--faint",
  "--accent",
  "--accent-ink",
  "--accent-fg",
  "--surface",
  "--sunken",
  "--raised",
  "--line",
  "--line-soft",
  "--divider",
  "--hover",
  "--selected",
  "--ok",
  "--fail",
  "--control-edge",
  "--font-ui",
  "--font-mono",
] as const;

export type FrameThemeVar = (typeof FRAME_THEME_VARS)[number];

/**
 * The crew wheel, posted as `--series-1` to `--series-8`: sky, peach, mint,
 * grape, lime, orchid, teal and iris, with lightness alternating so that
 * neighbours stay apart for colour-blind readers too. Each mode's colours
 * keep 3:1 contrast against that mode's surface.
 */
const SERIES_COLOURS = {
  dark: ["#3ca2e0", "#a85514", "#2ab186", "#8856a5", "#7aa950", "#a24c80", "#00b0b5", "#6462b7"],
  light: ["#259cde", "#984000", "#00ac7e", "#784196", "#71a342", "#91366f", "#00abb1", "#544fa9"],
} as const;

/**
 * Builds the `theme` message for a frame: each of `FRAME_THEME_VARS` with
 * the value `readVar` returns for it, the series colours of `mode`, and
 * `color-scheme`, which the frame sets on its root like the variables. Both
 * apps set `color-scheme` to the theme's mode, and Chromium paints an opaque
 * backdrop behind a frame whose colour scheme differs from its embedder's,
 * so without it a dark theme draws every artifact on white. An app posts the
 * message when a frame is ready and again on every theme change.
 */
export const buildFrameTheme = (
  readVar: (name: FrameThemeVar) => string,
  mode: "dark" | "light",
): ThemeMessage => ({
  type: "theme",
  vars: Object.fromEntries([
    ...FRAME_THEME_VARS.map((name): [string, string] => [name, readVar(name)]),
    ...SERIES_COLOURS[mode].map((colour, index): [string, string] => [
      `--series-${index + 1}`,
      colour,
    ]),
    ["color-scheme", mode],
  ]),
});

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
 * the value `readVar` returns for it, and the series colours of `mode`. An
 * app posts it when a frame is ready and again on every theme change.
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
  ]),
});

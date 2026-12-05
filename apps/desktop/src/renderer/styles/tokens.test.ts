import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { computeWcagContrast } from "../../../scripts/ui-colour.ts";
import { MOTION_EASE } from "../app/motion/ease";

/**
 * Tests that every token the Work and Inbox pages share (the desk, the card
 * stock, the type roles, the card shape and the motion tokens) is declared for
 * all six themes in styles/tokens.css.
 *
 * A custom property that a theme does not declare is not an error: `var()`
 * resolves to nothing and the card loses its shadow or its colour without a
 * warning. So the test reads the file as text, like motion.test.ts, and checks
 * that each token is declared either in the rule that matches every element
 * with a theme (`:root, [data-theme]`) or in the block of each theme.
 */

/** The theme ids the app ships. Whitehaven is also the page's default, when no theme is set. */
const THEMES = ["whitehaven", "styles", "nile", "end-house", "blue-train", "orient-express"];

/** The selector that matches every element with a theme, so a block with it covers all six themes. */
const SHARED_SELECTOR = "[data-theme]";

/** The tokens of the shared Work and Inbox layer. A new shared token is added here. */
const SHARED_TOKENS = [
  "--desk",
  "--word-press",
  "--paper",
  "--answer",
  "--answer-fg",
  "--plan-l",
  "--plan-c",
  "--plan-soft-a",
  "--stock",
  "--stock-carry",
  "--stock-sheen",
  "--stock-flat",
  "--stock-rim",
  "--stock-rim-flat",
  "--stock-lit",
  "--stock-press",
  "--h-rest",
  "--h-hover",
  "--h-carry",
  "--type-lane",
  "--type-card",
  "--type-summary",
  "--type-meta",
  "--card-r",
  "--card-r-inner",
  "--card-pad-x",
  "--card-pad-y",
  "--card-h",
  "--card-gap",
  "--m-press",
  "--m-quick",
  "--m-base",
  "--m-slow",
  "--m-long",
  "--m-ease",
  "--m-ease-in",
  "--m-ease-both",
  "--m-settle",
  "--mark-l",
  "--mark-c",
  "--attention-ink",
  "--wait-fresh",
  "--wait-recent",
  "--wait-due",
  "--wait-over",
  "--faint-on-stock",
  "--fail-ink-on-stock",
  "--band-share",
];

type Block = { selectors: string[]; declared: Map<string, string> };

/** Splits CSS text into its innermost blocks: the selectors of each, and the custom properties it declares. */
const readBlocks = (css: string): Block[] =>
  [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
    ([, selector, body]) => ({
      selectors: selector!.split(",").map((part) => part.trim()),
      declared: new Map(
        [...body!.matchAll(/(--[\w-]+)\s*:\s*([^;]*)/g)].map(([, name, value]) => [
          name!,
          value!.trim(),
        ]),
      ),
    }),
  );

const blocks = readBlocks(readFileSync(join(import.meta.dirname, "tokens.css"), "utf8"));

/** Returns whether a block applies to the theme: by its id, or for the default theme, by `:root`. */
const appliesToTheme = (block: Block, theme: string) =>
  block.selectors.some(
    (selector) =>
      selector === `[data-theme="${theme}"]` || (theme === "whitehaven" && selector === ":root"),
  );

describe("the shared Work and Inbox tokens", () => {
  it("finds the blocks of tokens.css", () => {
    // Guards the scan itself: a wrong parse would find no block and every check below would fail
    // for the wrong reason, or an empty list of themes would pass.
    expect(blocks.some((block) => block.selectors.includes(`[data-theme="nile"]`))).toBe(true);
  });

  it.each(THEMES)("declares every token for the %s theme", (theme) => {
    const missing = SHARED_TOKENS.filter(
      (token) =>
        !blocks.some(
          (block) =>
            block.declared.has(token) &&
            (block.selectors.includes(SHARED_SELECTOR) || appliesToTheme(block, theme)),
        ),
    );
    expect(missing).toEqual([]);
  });
});

describe("the edge of a control", () => {
  // Each theme sets its own value, in its own hue, at 3:1 against the surfaces a control sits on
  // (WCAG 1.4.11), so the token must sit in the theme's block: a value shared by every theme could
  // not reach 3:1 on both the light and the dark grounds.
  it.each(THEMES)("declares --control-edge in the block of the %s theme", (theme) => {
    expect(
      blocks.some((block) => block.declared.has("--control-edge") && appliesToTheme(block, theme)),
    ).toBe(true);
  });
});

describe("the motion tokens", () => {
  it("keeps the ease of Web Animations equal to --m-ease", () => {
    expect(readFileSync(join(import.meta.dirname, "tokens.css"), "utf8")).toContain(
      `--m-ease: ${MOTION_EASE};`,
    );
  });
});

/** The syntax colours of code blocks and diffs. */
const SYNTAX_TOKENS = [
  "--syn-keyword",
  "--syn-string",
  "--syn-function",
  "--syn-constant",
  "--syn-parameter",
  "--syn-comment",
  "--syn-punctuation",
  "--syn-link",
];

/**
 * Returns the value of a custom property in a theme, with every `var()` in it
 * replaced by its own value, as the cascade gives it: the blocks that apply to
 * the theme (`:root`, the shared `[data-theme]` rules and the theme's own) in
 * file order, a later declaration replacing an earlier one.
 */
const resolveToken = (theme: string, token: string): string => {
  const values = new Map<string, string>();
  for (const block of blocks) {
    if (
      block.selectors.some((selector) => selector === ":root" || selector === SHARED_SELECTOR) ||
      appliesToTheme(block, theme)
    ) {
      for (const [name, value] of block.declared) values.set(name, value);
    }
  }
  const resolve = (value: string): string =>
    value.replace(/var\((--[\w-]+)\)/g, (_, name: string) => resolve(values.get(name)!));
  return resolve(values.get(token)!);
};

/**
 * Converts an `oklch(L C H)` colour to sRGB, channels from 0 to 255, with
 * Bjorn Ottosson's OKLab matrices. A channel outside the gamut is clamped.
 * Fails on any other colour syntax.
 */
const convertOklchToSrgb = (colour: string): readonly [number, number, number, number] => {
  const match = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(colour);
  if (match === null) throw new Error(`Expected oklch(L C H), got ${colour}`);
  const [lightness, chroma, hue] = match.slice(1).map(Number) as [number, number, number];
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const long = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const medium = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const short = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const linear = [
    4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
    -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
    -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
  ];
  const [red, green, blue] = linear.map((channel) => {
    const clamped = Math.min(1, Math.max(0, channel));
    const encoded = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * clamped ** (1 / 2.4) - 0.055;
    return encoded * 255;
  }) as [number, number, number];
  return [red, green, blue, 1];
};

describe("the syntax colours", () => {
  it("converts OKLCH as CSS does", () => {
    // Guards the conversion: white, black, and the sRGB red of CSS Color 4's examples.
    expect(convertOklchToSrgb("oklch(1 0 0)").map(Math.round)).toEqual([255, 255, 255, 1]);
    expect(convertOklchToSrgb("oklch(0 0 0)").map(Math.round)).toEqual([0, 0, 0, 1]);
    expect(convertOklchToSrgb("oklch(0.627955 0.257683 29.2339)").map(Math.round)).toEqual([
      255, 0, 0, 1,
    ]);
  });

  it.each(THEMES)("draws the code text with the ink in the %s theme", (theme) => {
    expect(resolveToken(theme, "--syn-foreground")).toBe(resolveToken(theme, "--ink"));
  });

  // WCAG 1.4.3: code is text, so each colour holds 4.5:1 on both grounds a code block or a diff
  // draws on.
  it.each(THEMES.flatMap((theme) => SYNTAX_TOKENS.map((token) => [theme, token])))(
    "holds 4.5:1 in the %s theme for %s, on --sunken and on --surface",
    (theme, token) => {
      const colour = convertOklchToSrgb(resolveToken(theme, token));
      for (const ground of ["--sunken", "--surface"]) {
        const contrast = computeWcagContrast(
          colour,
          convertOklchToSrgb(resolveToken(theme, ground)),
        );
        expect(contrast, `${token} on ${ground}`).toBeGreaterThanOrEqual(4.5);
      }
    },
  );
});

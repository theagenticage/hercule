/**
 * Tests what the stylesheet must contain, whatever its token values are: every
 * font face is served from a file beside it, and the one Onest file covers
 * every weight the app uses. The token values are not tested, the stylesheet
 * being their only source, with one exception: the syntax colours, which are
 * text and must hold WCAG's contrast for text on the grounds code draws on.
 *
 * The test reads the stylesheet and the font files through the bundler, not
 * the filesystem, because that is how the app reads them. A font face that the
 * stylesheet names but the package does not ship fails here, just as it would
 * fail to load in a browser.
 */
import { describe, expect, it } from "vitest";
import css from "./styles.css?raw";

const faces = new Set(Object.keys(import.meta.glob("./fonts/*.woff2", { eager: true })));

describe("self-hosted faces", () => {
  it("serves every face from a file beside the stylesheet, never from a CDN", () => {
    const urls = [...css.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]!);
    for (const url of urls) {
      expect(url.startsWith("./fonts/")).toBe(true);
      expect(faces.has(url), url).toBe(true);
    }
    expect(css).not.toContain("fonts.googleapis.com");
    expect(css).not.toContain("fonts.gstatic.com");
  });

  it("covers the three Onest weights with one variable face", () => {
    expect(css).toContain("font-weight: 400 600;");
  });
});

/** The innermost blocks of the stylesheet: the selector of each, and the custom properties it declares. */
const blocks = [...css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(
  ([, selector, body]) => ({
    selector: selector!.trim(),
    declared: new Map(
      [...body!.matchAll(/(--[\w-]+)\s*:\s*([^;]*)/g)].map(([, name, value]) => [
        name!,
        value!.trim(),
      ]),
    ),
  }),
);

/** Returns the custom properties of the block with `selector`. */
const declaredBy = (selector: string): ReadonlyMap<string, string> =>
  blocks.find((block) => block.selector === selector)!.declared;

/**
 * The custom properties of each theme, as the cascade gives them on the root:
 * the light base, and for dark the explicit choice over it. The system
 * preference's dark rule must declare the same values as the explicit one,
 * which a test below checks.
 */
const THEMES = {
  light: declaredBy(":root"),
  dark: new Map([...declaredBy(":root"), ...declaredBy(':root[data-theme="dark"]')]),
};

/** Returns the value of `token` in `theme`, with every `var()` in it replaced by its own value. */
const resolveToken = (theme: ReadonlyMap<string, string>, token: string): string =>
  theme.get(token)!.replace(/var\((--[\w-]+)\)/g, (_, name: string) => resolveToken(theme, name));

/**
 * Returns the relative luminance of an `oklch(L% C H)` colour, by Bjorn
 * Ottosson's OKLab matrices and WCAG's formula. A channel outside the sRGB
 * gamut is clamped. Fails on any other colour syntax.
 */
const computeLuminance = (colour: string): number => {
  const match = /^oklch\(([\d.]+)% ([\d.]+) ([\d.]+)\)$/.exec(colour);
  if (match === null) throw new Error(`Expected oklch(L% C H), got ${colour}`);
  const [percent, chroma, hue] = match.slice(1).map(Number) as [number, number, number];
  const lightness = percent / 100;
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const long = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const medium = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const short = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const [red, green, blue] = [
    4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
    -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
    -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
  ].map((channel) => Math.min(1, Math.max(0, channel))) as [number, number, number];
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
};

/** Returns WCAG's contrast ratio of two colours. */
const computeContrast = (first: string, second: string): number => {
  const [lighter, darker] = [computeLuminance(first), computeLuminance(second)].sort(
    (x, y) => y - x,
  ) as [number, number];
  return (lighter + 0.05) / (darker + 0.05);
};

/** The syntax colours, the names the highlighter of `@hercule/client-core/syntax` colours with. */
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

describe("the syntax colours", () => {
  it("measures contrast as WCAG does", () => {
    // Guards the conversion: black on white is 21:1, and a colour on itself 1:1.
    expect(computeContrast("oklch(0% 0 0)", "oklch(100% 0 0)")).toBeCloseTo(21, 1);
    expect(computeContrast("oklch(50% 0.1 120)", "oklch(50% 0.1 120)")).toBe(1);
  });

  it("gives the system preference's dark theme the values of the explicit one", () => {
    const preference = declaredBy(':root:not([data-theme="light"])');
    const explicit = declaredBy(':root[data-theme="dark"]');
    for (const token of SYNTAX_TOKENS.filter((name) => explicit.has(name))) {
      expect(preference.get(token), token).toBe(explicit.get(token));
    }
  });

  it("draws plain code with the ink in both themes", () => {
    for (const [name, theme] of Object.entries(THEMES)) {
      expect(resolveToken(theme, "--syn-foreground"), name).toBe(resolveToken(theme, "--ink"));
    }
  });

  // WCAG 1.4.3: code is text, so each colour holds 4.5:1 on both grounds code draws on: a code
  // block's --surface and the workflow editor's --raised.
  it("holds 4.5:1 contrast in both themes for every syntax token on --surface and --raised", () => {
    for (const [name, theme] of Object.entries(THEMES)) {
      for (const token of SYNTAX_TOKENS) {
        for (const ground of ["--surface", "--raised"]) {
          expect(
            computeContrast(resolveToken(theme, token), resolveToken(theme, ground)),
            `${name}: ${token} on ${ground}`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});

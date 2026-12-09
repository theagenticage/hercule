import { describe, expect, it } from "vitest";
import type {
  ProbeColour,
  ProbeTarget,
  TextFragment,
  TextRole,
} from "../src/renderer/specimens/ui-probe-types.ts";
import { METRICS } from "./ui-ratchet.ts";
import {
  summarizeContrast,
  summarizeDiscipline,
  summarizeGlyphs,
  rankElements,
  summarizeProse,
  summarizeResilience,
  summarizeTargets,
  summarizeText,
  summarizeTokens,
  type MeasuredFragment,
} from "./ui-summary.ts";

const BLACK: ProbeColour = [0, 0, 0, 1];

/** Builds a measured line of text with the given role, size and contrast. */
function buildMeasured(
  role: TextRole,
  apcaLc: number,
  options: {
    fontSize?: number;
    wcagRatio?: number;
    supported?: boolean;
    sourceId?: number;
    dimmed?: boolean;
    partlyCovered?: boolean;
    element?: string;
  } = {},
): MeasuredFragment {
  const fragment: TextFragment = {
    sourceId: options.sourceId ?? 0,
    length: 5,
    box: { left: 0, top: 0, right: 10, bottom: 10 },
    visibleBox: { left: 0, top: 0, right: 10, bottom: 10 },
    fontSize: options.fontSize ?? 13,
    fontWeight: 400,
    colour: BLACK,
    role,
    opacityGroups: options.dimmed === true ? [{ id: 1, opacity: 0.5 }] : [],
    isProse: false,
    partlyCovered: options.partlyCovered ?? false,
    element: options.element ?? "div.row > span.label",
  };
  return {
    fragment,
    contrast: {
      apcaLc,
      wcagRatio: options.wcagRatio ?? 7,
      supported: options.supported ?? true,
    },
  };
}

describe("summarizeContrast", () => {
  it("computes min |Lc| per role, counts below-target and dark-only ink ceiling, and omits empty roles", () => {
    const { values } = summarizeContrast(
      [
        buildMeasured("ink", -97),
        buildMeasured("ink", 80),
        buildMeasured("faint", 50),
        buildMeasured("muted", 50),
      ],
      true,
    );
    expect(values["contrast.ink.minLc"]).toBe(80);
    expect(values["contrast.ink.belowTarget"]).toBe(1);
    expect(values["contrast.ink.aboveCeiling"]).toBe(1);
    expect(METRICS["contrast.faint.minLc"]!.target(50, { dark: false })).toBe(true);
    expect(values["contrast.faint.belowTarget"]).toBe(0);
    expect(values["contrast.muted.belowTarget"]).toBe(1);

    const light = summarizeContrast([buildMeasured("ink", -97)], false).values;
    expect(light["contrast.ink.aboveCeiling"]).toBe(0);
    expect(Object.keys(light).filter((key) => key.includes("muted"))).toEqual([]);
  });

  it("applies WCAG thresholds by size, exempts placeholders/disabled, and fails unsupported or partly covered lines", () => {
    const wcag = summarizeContrast(
      [
        buildMeasured("ink", 80, { wcagRatio: 4 }),
        buildMeasured("ink", 80, { wcagRatio: 4, fontSize: 18 }),
        buildMeasured("ink", 80, { wcagRatio: 2.5, fontSize: 24 }),
        buildMeasured("placeholder", 40, { wcagRatio: 1.5 }),
        buildMeasured("disabled", 40, { wcagRatio: 1.5 }),
      ],
      false,
    ).values;
    expect(wcag["contrast.wcag.failing"]).toBe(2);

    for (const bad of [{ supported: false }, { partlyCovered: true }] as const) {
      const { values } = summarizeContrast(
        [buildMeasured("muted", 70), buildMeasured("muted", 10, bad)],
        false,
      );
      expect(values["contrast.unsupported"]).toBe(1);
      expect(values["contrast.muted.minLc"]).toBe(70);
      expect(values["contrast.muted.belowTarget"]).toBe(1);
      expect(values["contrast.wcag.failing"]).toBe(1);
    }
  });
});

describe("summarizeText, summarizeDiscipline, summarizeTargets, summarizeProse, summarizeTokens, summarizeGlyphs", () => {
  it("summarizes text roles/misuse, discipline counts, and empty spacing grid", () => {
    expect(
      summarizeText([
        buildMeasured("faint", 50, { fontSize: 13, sourceId: 1, dimmed: true }),
        buildMeasured("faint", 50, { fontSize: 12, sourceId: 1 }),
        buildMeasured("muted", 70, { sourceId: 2 }),
      ]).values,
    ).toMatchObject({
      "text.dimmedByOpacity": 1,
      "text.faintMisuse": 1,
      "coverage.texts": 2,
      "coverage.faint": 2,
      "coverage.muted": 1,
      "coverage.other": 0,
    });

    expect(
      summarizeDiscipline({
        fontSizes: [12, 13, 15],
        fontWeights: [400, 600],
        radii: ["6px"],
        offScaleFontSizes: ["a { font-size: 13px }"],
        offTokenRadii: [],
        spacingValues: [4, 8, 12.004, 6],
        fixedSizeSamples: 4,
        pieceTextFragments: 3,
        offGridSpacing: [],
        examples: { fontSizes: {}, fontWeights: {}, radii: {} },
      }).values,
    ).toEqual({
      "type.sizes": 3,
      "type.weights": 2,
      "type.offScale": 1,
      "coverage.fixedSizeSamples": 4,
      "coverage.pieceTextFragments": 3,
      "radius.distinct": 1,
      "radius.offToken": 0,
      "spacing.onGrid": 0.75,
    });

    expect(
      summarizeDiscipline({
        fontSizes: [],
        fontWeights: [],
        radii: [],
        offScaleFontSizes: [],
        offTokenRadii: [],
        spacingValues: [],
        fixedSizeSamples: 0,
        pieceTextFragments: 0,
        offGridSpacing: [],
        examples: { fontSizes: {}, fontWeights: {}, radii: {} },
      }).values["spacing.onGrid"],
    ).toBe(1);
  });

  it("summarizes targets, prose measure, tokens, and confusable glyph pairs", () => {
    const buildTarget = (width: number, height: number, inlineInProse = false): ProbeTarget => ({
      id: 1,
      box: { left: 10, top: 10, right: 10 + width, bottom: 10 + height },
      name: "x",
      inlineInProse,
      inWindow: true,
      element: `button.t${String(width)}x${String(height)}`,
    });
    expect(
      summarizeTargets([
        buildTarget(24, 24),
        buildTarget(23.5, 40),
        buildTarget(40, 26),
        buildTarget(10, 10, true),
        buildTarget(23.995, 24),
      ]).values,
    ).toEqual({ "coverage.controls": 5, "target.under24": 1, "target.under28": 4 });

    expect(summarizeProse({ lines: 3, meanCharactersPerLine: 70, paragraphs: [] }).values).toEqual({
      "reading.proseMeasureOff": 0,
    });
    expect(
      summarizeProse({ lines: 3, meanCharactersPerLine: 87.5, paragraphs: [] }).values,
    ).toEqual({ "reading.proseMeasureOff": 12.5 });
    expect(summarizeProse({ lines: 3, meanCharactersPerLine: 52, paragraphs: [] }).values).toEqual({
      "reading.proseMeasureOff": 8,
    });
    expect(
      summarizeProse({ lines: 0, meanCharactersPerLine: null, paragraphs: [] }).values,
    ).toEqual({});

    const tokens = summarizeTokens({
      bg: [244, 243, 240, 1],
      surface: [252, 252, 249, 1],
      raised: [255, 255, 255, 1],
      line: [216, 218, 213, 1],
      divider: [222, 223, 219, 1],
      ink: BLACK,
      muted: BLACK,
      faint: BLACK,
    }).values;
    expect(tokens["line.minLc"]).toBeGreaterThan(5);
    expect(tokens["divider.minLc"]).toBeLessThan(tokens["line.minLc"] ?? 0);
    expect(tokens["surface.minStep"]).toBeGreaterThan(0);

    expect(
      summarizeGlyphs([
        { pair: "Il", differingPixels: 3 },
        { pair: "I1", differingPixels: 4 },
        { pair: "O0", differingPixels: 0 },
      ]).values,
    ).toEqual({ "glyphs.confusablePairs": 2 });
  });
});

/** A target of the click-target tests; each test sets its element and box. */
const BUTTON: ProbeTarget = {
  id: 1,
  box: { left: 0, top: 0, right: 0, bottom: 0 },
  name: "x",
  inlineInProse: false,
  inWindow: true,
  element: "button",
};

describe("the elements behind the numbers", () => {
  it("merges per-element contributions (sum/smallest/largest) and ranks resilience clipped/overlapping items", () => {
    expect(
      rankElements(
        [
          { element: "a", contribution: 3 },
          { element: "b", contribution: 4 },
          { element: "a", contribution: 2 },
        ],
        "sum",
      ),
    ).toEqual([
      { element: "a", contribution: 5 },
      { element: "b", contribution: 4 },
    ]);
    const lines = [
      { element: "a", contribution: 70 },
      { element: "a", contribution: 20 },
      { element: "b", contribution: 30 },
    ];
    expect(rankElements(lines, "smallest")).toEqual([
      { element: "a", contribution: 20 },
      { element: "b", contribution: 30 },
    ]);
    expect(rankElements(lines, "largest")).toEqual([
      { element: "a", contribution: 70 },
      { element: "b", contribution: 30 },
    ]);

    const { elements } = summarizeResilience("rest", {
      clippedCharacters: 29,
      overlappingPairs: 2,
      clippedTexts: [
        { element: "p.title", characters: 4 },
        { element: "p.title", characters: 5 },
        { element: 'span.sr-only "Skip to content"', characters: 20 },
      ],
      overlaps: [
        { first: "a", second: "b", area: 5 },
        { first: "c", second: "d", area: 50 },
      ],
    });
    expect(elements["resilience.rest.clippedCharacters"]).toEqual([
      { element: 'span.sr-only "Skip to content"', contribution: 20 },
      { element: "p.title", contribution: 9 },
    ]);
    expect(elements["resilience.rest.overlaps"]![0]).toEqual({
      element: "c overlaps d",
      contribution: 50,
    });
  });

  it("lists worst contrast/WCAG/dimmed/faint elements and keeps minLc even when target is met", () => {
    const below = summarizeContrast(
      [
        buildMeasured("muted", 70, { element: "fine" }),
        buildMeasured("muted", 40, { element: "second", wcagRatio: 4 }),
        buildMeasured("muted", 20, { element: "worst", wcagRatio: 2 }),
      ],
      false,
    );
    expect(below.elements["contrast.muted.minLc"]).toEqual([
      { element: "worst", contribution: 20 },
    ]);
    expect(below.elements["contrast.muted.belowTarget"]).toEqual([
      { element: "worst", contribution: 20 },
      { element: "second", contribution: 40 },
    ]);
    expect(below.elements["contrast.wcag.failing"]).toEqual([
      { element: "worst", contribution: 2 },
      { element: "second", contribution: 4 },
    ]);

    const passing = summarizeContrast(
      [buildMeasured("muted", 70, { element: "a" }), buildMeasured("muted", 65, { element: "b" })],
      false,
    );
    expect(passing.elements["contrast.muted.minLc"]).toEqual([{ element: "b", contribution: 65 }]);
    expect(passing.elements["contrast.muted.belowTarget"]).toBeUndefined();

    const text = summarizeText([
      buildMeasured("faint", 50, { fontSize: 13, dimmed: true, element: "small" }),
      buildMeasured("faint", 50, { fontSize: 16, element: "big" }),
    ]);
    expect(text.elements["text.dimmedByOpacity"]).toEqual([
      { element: "small", contribution: 0.5 },
    ]);
    expect(text.elements["text.faintMisuse"]).toEqual([
      { element: "big", contribution: 16 },
      { element: "small", contribution: 13 },
    ]);
  });

  it("ranks undersized targets, counts duplicates by raw list, and names tokens and glyph pairs", () => {
    const { elements } = summarizeTargets([
      { ...BUTTON, element: "wide", box: { left: 0, top: 0, right: 100, bottom: 22 } },
      { ...BUTTON, element: "tiny", box: { left: 0, top: 0, right: 10, bottom: 10 } },
      { ...BUTTON, element: "big", box: { left: 0, top: 0, right: 40, bottom: 40 } },
    ]);
    expect(elements["target.under24"]).toEqual([
      { element: "tiny", contribution: 10 },
      { element: "wide", contribution: 22 },
    ]);

    const small = {
      ...BUTTON,
      element: "button.icon",
      box: { left: 0, top: 0, right: 20, bottom: 20 },
    };
    const dupTargets = summarizeTargets([small, { ...small, id: 2 }]);
    expect(dupTargets.values["target.under24"]).toBe(2);
    expect(dupTargets.elements["target.under24"]).toEqual([
      { element: "button.icon", contribution: 20 },
    ]);

    const dupGlyphs = summarizeGlyphs([
      { pair: "Il", differingPixels: 1 },
      { pair: "Il", differingPixels: 2 },
    ]);
    expect(dupGlyphs.values["glyphs.confusablePairs"]).toBe(2);

    const tokens = summarizeTokens({
      bg: [244, 243, 240, 1],
      surface: [252, 252, 249, 1],
      raised: [255, 255, 255, 1],
      line: [216, 218, 213, 1],
      divider: [222, 223, 219, 1],
      ink: BLACK,
      muted: BLACK,
      faint: BLACK,
    });
    expect(tokens.elements["line.minLc"]![0]!.element).toMatch(/^--line over --/);
    expect(tokens.elements["surface.minStep"]![0]!.element).toBe("--surface to --raised");
  });

  it("names discipline examples, off-grid spacing elements, and outlier prose paragraphs", () => {
    const discipline = summarizeDiscipline({
      fontSizes: [12, 15],
      fontWeights: [400],
      radii: ["6px", "8px 4px"],
      offScaleFontSizes: ["a { font-size: 13px }"],
      offTokenRadii: ["b { border-radius: 5px }"],
      spacingValues: [4, 6, 5],
      fixedSizeSamples: 0,
      pieceTextFragments: 0,
      offGridSpacing: [
        { element: "div.a", values: ["padding-left 6px"] },
        { element: "div.b", values: ["gap 5px", "margin-top 7px"] },
      ],
      examples: {
        fontSizes: { "12": "span.meta", "15": "p.body" },
        fontWeights: { "400": "p.body" },
        radii: { "6px": "div.card", "8px 4px": "div.tab" },
      },
    });
    expect(discipline.elements["type.sizes"]).toEqual([
      { element: "font-size 15px: p.body", contribution: 15 },
      { element: "font-size 12px: span.meta", contribution: 12 },
    ]);
    expect(discipline.elements["radius.distinct"]).toEqual([
      { element: "radius 8px 4px: div.tab", contribution: 8 },
      { element: "radius 6px: div.card", contribution: 6 },
    ]);
    expect(discipline.elements["spacing.onGrid"]).toEqual([
      { element: "div.b: gap 5px, margin-top 7px", contribution: 2 },
      { element: "div.a: padding-left 6px", contribution: 1 },
    ]);

    const mixed = summarizeProse({
      lines: 8,
      meanCharactersPerLine: 78,
      paragraphs: [
        { element: "p.fine", lines: 5, meanCharactersPerLine: 70 },
        { element: "p.long", lines: 3, meanCharactersPerLine: 90 },
      ],
    });
    expect(mixed.elements["reading.proseMeasureOff"]).toEqual([
      { element: "p.long (3 full lines)", contribution: 90 },
    ]);

    const short = summarizeProse({
      lines: 6,
      meanCharactersPerLine: 50,
      paragraphs: [
        { element: "p.few", lines: 1, meanCharactersPerLine: 30 },
        { element: "p.many", lines: 5, meanCharactersPerLine: 52 },
      ],
    });
    expect(short.elements["reading.proseMeasureOff"]!.map(({ element }) => element)).toEqual([
      "p.many (5 full lines)",
      "p.few (1 full lines)",
    ]);
    expect(
      summarizeProse({
        lines: 2,
        meanCharactersPerLine: 70,
        paragraphs: [{ element: "p.a", lines: 2, meanCharactersPerLine: 70 }],
      }).elements,
    ).toEqual({});
  });
});

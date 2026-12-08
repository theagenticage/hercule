import { describe, expect, it } from "vitest";
import {
  checkTargets,
  compareWithBaseline,
  formatBaseline,
  formatReport,
  METRICS,
  parseBaseline,
  readMetricName,
  selectBaselineForRun,
} from "./ui-ratchet.ts";
import { RUN_WIDE_THEME, UI_SCREENS } from "./ui-screens.ts";

// One key per kind of metric, so each test names what it exercises.
const HIGHER = "whitehaven/thread/contrast.ink.minLc"; // tolerance 0.05
const LOWER_COUNT = "whitehaven/thread/text.dimmedByOpacity"; // tolerance 0
const LOWER_MEASURE = "whitehaven/thread/reading.proseMeasureOff"; // tolerance 0.01
const REPORTED = "whitehaven/thread/coverage.texts"; // not ratcheted

describe("readMetricName", () => {
  it("strips theme, screen, and glass suffix, and rejects malformed keys", () => {
    expect(readMetricName("nile/thread-long/contrast.muted.minLc")).toBe("contrast.muted.minLc");
    expect(readMetricName("nile/thread/contrast.muted.minLc@glass0")).toBe("contrast.muted.minLc");
    expect(readMetricName("nile/tokens/line.minLc")).toBe("line.minLc");
    expect(readMetricName("run/glyphs.confusablePairs")).toBe("glyphs.confusablePairs");
    expect(() => readMetricName("thread/contrast.ink.minLc")).toThrow(/not "<theme>/);
  });
});

describe("compareWithBaseline", () => {
  it("evaluates higher-is-better and lower-is-better metrics against tolerances", () => {
    expect(compareWithBaseline({ [HIGHER]: 84.9 }, { [HIGHER]: 85 }).worse).toEqual([
      { key: HIGHER, baseline: 85, current: 84.9 },
    ]);
    expect(compareWithBaseline({ [HIGHER]: 85.1 }, { [HIGHER]: 85 }).better).toEqual([
      { key: HIGHER, baseline: 85, current: 85.1 },
    ]);

    expect(compareWithBaseline({ [LOWER_COUNT]: 3 }, { [LOWER_COUNT]: 2 })).toMatchObject({
      passed: false,
      worse: [{ key: LOWER_COUNT, baseline: 2, current: 3 }],
    });
    expect(compareWithBaseline({ [LOWER_COUNT]: 1 }, { [LOWER_COUNT]: 2 })).toMatchObject({
      passed: true,
      better: [{ key: LOWER_COUNT, baseline: 2, current: 1 }],
    });

    // At exact tolerance: neither worse nor better; just past: worse.
    expect(compareWithBaseline({ [HIGHER]: 60 }, { [HIGHER]: 60.05 })).toMatchObject({
      worse: [],
      better: [],
    });
    expect(compareWithBaseline({ [LOWER_MEASURE]: 3.01 }, { [LOWER_MEASURE]: 3 })).toMatchObject({
      worse: [],
      better: [],
    });
    expect(compareWithBaseline({ [HIGHER]: 59.94 }, { [HIGHER]: 60 }).worse).toHaveLength(1);
    expect(
      compareWithBaseline({ [LOWER_MEASURE]: 3.02 }, { [LOWER_MEASURE]: 3 }).worse,
    ).toHaveLength(1);
  });

  it("ignores reported-only metrics, ratchets composerBoundary, and enforces dark-theme ink floor only", () => {
    expect(compareWithBaseline({ [REPORTED]: 1 }, { [REPORTED]: 100 })).toMatchObject({
      worse: [],
      better: [],
      passed: true,
    });
    expect(
      compareWithBaseline(
        { "whitehaven/thread/target.under28": 1, "orient-express/tokens/divider.minLc": 3 },
        { "whitehaven/thread/target.under28": 0, "orient-express/tokens/divider.minLc": 8 },
      ),
    ).toMatchObject({ worse: [], passed: true });

    const composer = "orient-express/thread/nonText.composerBoundary";
    expect(compareWithBaseline({ [composer]: 2.2 }, { [composer]: 2.3 }).worse).toHaveLength(1);
    expect(compareWithBaseline({ [composer]: 2.296 }, { [composer]: 2.3 }).worse).toEqual([]);
    expect(compareWithBaseline({ [composer]: 2.5 }, { [composer]: 2.3 }).better).toHaveLength(1);

    const dark = "nile/thread/contrast.ink.minLc";
    expect(compareWithBaseline({ [dark]: 90 }, { [dark]: 100 })).toMatchObject({
      worse: [],
      better: [],
    });
    expect(compareWithBaseline({ [dark]: 84 }, { [dark]: 100 }).worse).toHaveLength(1);
    expect(compareWithBaseline({ [dark]: 100 }, { [dark]: 90 }).better).toEqual([]);
    expect(
      compareWithBaseline(
        { "whitehaven/thread/contrast.ink.minLc": 90 },
        { "whitehaven/thread/contrast.ink.minLc": 100 },
      ).worse,
    ).toHaveLength(1);
  });

  it("reports sorted missing keys on either side and rejects unknown metrics", () => {
    const keys = ["nile/thread/text.dimmedByOpacity", "end-house/draft/text.dimmedByOpacity"];
    const missing = compareWithBaseline(
      { [HIGHER]: 90 },
      { [REPORTED]: 1, [keys[0]!]: 1, [keys[1]!]: 1 },
    );
    expect(missing.passed).toBe(false);
    expect(missing.missingFromCurrent).toEqual([keys[1], keys[0], REPORTED]);
    expect(missing.missingFromBaseline).toEqual([HIGHER]);

    expect(() =>
      compareWithBaseline({ "nile/thread/made.up": 1 }, { "nile/thread/made.up": 1 }),
    ).toThrow(/"made.up".*not in METRICS/);
  });
});

describe("METRICS", () => {
  it("gives every metric a label and a tolerance of zero or more", () => {
    for (const [name, definition] of Object.entries(METRICS)) {
      expect(definition.label, name).not.toBe("");
      expect(definition.tolerance, name).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("selectBaselineForRun", () => {
  const first = UI_SCREENS[0]!.name;
  const other = UI_SCREENS[1]!.name;
  const third = UI_SCREENS[2]!.name;
  const baseline = {
    [`whitehaven/${first}/contrast.ink.minLc`]: 85,
    [`whitehaven/${other}/contrast.ink.minLc`]: 86,
    [`whitehaven/${third}/contrast.ink.minLc`]: 87,
    "whitehaven/tokens/line.minLc": 30,
    [`nile/${first}/contrast.ink.minLc`]: 80,
    [`nile/${other}/contrast.ink.minLc`]: 82,
    "nile/tokens/line.minLc": 31,
    "run/glyphs.confusablePairs": 0,
  };
  const all = UI_SCREENS.map(({ name }) => name);

  it("filters by themes and screens, including tokens/run keys only with first screen and run-wide theme", () => {
    expect(Object.keys(selectBaselineForRun(baseline, [RUN_WIDE_THEME, "styles"], all))).toEqual([
      `whitehaven/${first}/contrast.ink.minLc`,
      `whitehaven/${other}/contrast.ink.minLc`,
      `whitehaven/${third}/contrast.ink.minLc`,
      "whitehaven/tokens/line.minLc",
      "run/glyphs.confusablePairs",
    ]);
    expect(Object.keys(selectBaselineForRun(baseline, ["nile"], all))).toEqual([
      `nile/${first}/contrast.ink.minLc`,
      `nile/${other}/contrast.ink.minLc`,
      "nile/tokens/line.minLc",
    ]);
    expect(Object.keys(selectBaselineForRun(baseline, ["whitehaven", "nile"], [other]))).toEqual([
      `whitehaven/${other}/contrast.ink.minLc`,
      `nile/${other}/contrast.ink.minLc`,
    ]);
    expect(Object.keys(selectBaselineForRun(baseline, [RUN_WIDE_THEME, "nile"], [first]))).toEqual([
      `whitehaven/${first}/contrast.ink.minLc`,
      "whitehaven/tokens/line.minLc",
      `nile/${first}/contrast.ink.minLc`,
      "nile/tokens/line.minLc",
      "run/glyphs.confusablePairs",
    ]);
  });

  it("rejects unknown themes/screens and scopes missing-key reporting to the selection", () => {
    expect(() =>
      selectBaselineForRun({ ...baseline, "old-theme/thread/target.under24": 0 }, ["nile"], all),
    ).toThrow(/old-theme\/thread\/target.under24/);
    expect(() =>
      selectBaselineForRun({ ...baseline, "nile/old-screen/target.under24": 0 }, ["nile"], all),
    ).toThrow(/nile\/old-screen\/target.under24/);

    const selected = selectBaselineForRun(baseline, ["nile"], [other]);
    expect(compareWithBaseline({}, selected).missingFromCurrent).toEqual([
      `nile/${other}/contrast.ink.minLc`,
    ]);
  });
});

describe("checkTargets", () => {
  it("checks min/max boundaries, dark-only ink ceiling, and always passes reported metrics", () => {
    const results = checkTargets({
      "whitehaven/thread/contrast.ink.minLc": 85,
      "whitehaven/sidebar/contrast.ink.minLc": 84.99,
      "whitehaven/thread/type.sizes": 7,
      "whitehaven/sidebar/type.sizes": 8,
      "run/glyphs.confusablePairs": 0,
      "nile/thread/contrast.ink.aboveCeiling": 3,
      "whitehaven/thread/contrast.ink.aboveCeiling": 3,
      [REPORTED]: 0,
      "whitehaven/thread/target.under28": 40,
    });
    expect(Object.fromEntries(results.map(({ key, met }) => [key, met]))).toEqual({
      "nile/thread/contrast.ink.aboveCeiling": false,
      "run/glyphs.confusablePairs": true,
      "whitehaven/sidebar/contrast.ink.minLc": false,
      "whitehaven/sidebar/type.sizes": false,
      "whitehaven/thread/contrast.ink.aboveCeiling": true,
      "whitehaven/thread/contrast.ink.minLc": true,
      "whitehaven/thread/coverage.texts": true,
      "whitehaven/thread/target.under28": true,
      "whitehaven/thread/type.sizes": true,
    });
  });
});

describe("formatBaseline and parseBaseline", () => {
  it("writes deterministic sorted 4-decimal JSON, round-trips, and rejects non-finite or malformed inputs", () => {
    const text = formatBaseline({
      "run/glyphs.confusablePairs": 0,
      [HIGHER]: 85.123456,
      "a/b/c.d": -0.00001,
    });
    expect(text).toBe(
      '{\n  "a/b/c.d": 0,\n  "run/glyphs.confusablePairs": 0,\n  "whitehaven/thread/contrast.ink.minLc": 85.1235\n}\n',
    );
    expect(formatBaseline({ b: 1, a: 2 })).toBe(formatBaseline({ a: 2, b: 1 }));
    expect(parseBaseline(formatBaseline({ [HIGHER]: 85.1235, [LOWER_COUNT]: 2 }))).toEqual({
      [HIGHER]: 85.1235,
      [LOWER_COUNT]: 2,
    });

    expect(() => formatBaseline({ [HIGHER]: Number.NaN })).toThrow(
      /"whitehaven\/thread\/contrast.ink.minLc"/,
    );
    expect(() => parseBaseline('{"a/b/c": "3"}')).toThrow(/"a\/b\/c".*finite number/);
    expect(() => parseBaseline('{"a/b/c": null}')).toThrow(/"a\/b\/c"/);
    expect(() => parseBaseline("[1]")).toThrow(/JSON object/);
  });
});

describe("formatReport", () => {
  it("prints the verdict, the targets and one table per theme, tokens and run", () => {
    const current = {
      "whitehaven/thread/contrast.ink.minLc": 84.94,
      "whitehaven/thread/contrast.ink.minLc@glass0": 90,
      "whitehaven/thread/spacing.onGrid": 0.9712,
      "whitehaven/sidebar/spacing.onGrid": 0.99,
      "nile/thread/contrast.ink.aboveCeiling": 2,
      "nile/tokens/line.minLc": 16.04,
      "nile/tokens/surface.minStep": 0.0312,
      "run/glyphs.confusablePairs": 0,
    };
    const baseline = {
      ...current,
      "whitehaven/thread/contrast.ink.minLc": 86,
      "nile/thread/contrast.ink.aboveCeiling": 5,
    };
    const ratchet = compareWithBaseline(current, baseline);
    expect(formatReport(current, ratchet, checkTargets(current))).toMatchInlineSnapshot(`
      "## Ratchet: FAILED

      **Worse than the baseline (1)**
      - \`whitehaven/thread/contrast.ink.minLc\`: 86.0 -> 84.9

      **Better than the baseline (write the baseline to keep it) (1)**
      - \`nile/thread/contrast.ink.aboveCeiling\`: 5 -> 2

      ## Targets: 6 of 8 met

      ## whitehaven

      | metric                    | sidebar | thread |
      | ------------------------- | ------- | ------ |
      | contrast.ink.minLc        | -       | 84.9 ✗ |
      | contrast.ink.minLc@glass0 | -       | 90.0   |
      | spacing.onGrid            | 99.0%   | 97.1%  |

      ## nile

      | metric                    | thread |
      | ------------------------- | ------ |
      | contrast.ink.aboveCeiling | 2 ✗    |

      ## Tokens

      | metric          | nile  |
      | --------------- | ----- |
      | line.minLc      | 16.0  |
      | surface.minStep | 0.031 |

      ## Run

      | metric                 | value |
      | ---------------------- | ----- |
      | glyphs.confusablePairs | 0     |
      "
    `);
  });

  it("lists the first five elements under a worse key, then how many more, and none under a better key", () => {
    const current = {
      "nile/thread/resilience.rest.clippedCharacters": 0,
      "nile/thread/resilience.textSize.clippedCharacters": 112,
      "nile/thread/contrast.ink.aboveCeiling": 1,
    };
    const baseline = {
      "nile/thread/resilience.rest.clippedCharacters": 0,
      "nile/thread/resilience.textSize.clippedCharacters": 100,
      "nile/thread/contrast.ink.aboveCeiling": 3,
    };
    const worseElements = [20, 10, 8, 6, 4, 3, 2].map((characters) => ({
      element: `span.t${String(characters)}`,
      contribution: characters,
    }));
    const report = formatReport(
      current,
      compareWithBaseline(current, baseline),
      checkTargets(current),
      {
        "nile/thread/resilience.textSize.clippedCharacters": worseElements,
        "nile/thread/contrast.ink.aboveCeiling": [{ element: "p.better", contribution: 96 }],
      },
    );
    expect(report).toContain(
      [
        "- `nile/thread/resilience.textSize.clippedCharacters`: 100 -> 112",
        "  - span.t20: 20",
        "  - span.t10: 10",
        "  - span.t8: 8",
        "  - span.t6: 6",
        "  - span.t4: 4",
        "  - and 2 more (out/ui-metrics/elements.json)",
      ].join("\n"),
    );
    expect(report).not.toContain("p.better");
  });

  it("prints a spacing contribution as a count of off-grid values, not as a share", () => {
    const current = { "nile/inbox/spacing.onGrid": 0.5 };
    const baseline = { "nile/inbox/spacing.onGrid": 0.9 };
    const report = formatReport(
      current,
      compareWithBaseline(current, baseline),
      checkTargets(current),
      {
        "nile/inbox/spacing.onGrid": [
          { element: "div.row: margin-left 5px", contribution: 1 },
          { element: "div.card: gap 5px, padding-left 6px", contribution: 2 },
        ],
      },
    );
    expect(report).toContain("  - div.row: margin-left 5px: 1 off-grid value\n");
    expect(report).toContain("  - div.card: gap 5px, padding-left 6px: 2 off-grid values\n");
  });
});

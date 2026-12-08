import { describe, expect, it } from "vitest";
import type {
  ProbeColour,
  ProbeRect,
  TextFragment,
} from "../src/renderer/specimens/ui-probe-types.ts";
import { computeApcaContrast, computeWcagContrast, packColour } from "./ui-colour.ts";
import {
  checkFocusRing,
  checkNonTextPart,
  computePercentile,
  countColours,
  countDifferingPixels,
  findModeColour,
  measureBoundaryContrast,
  measureFragmentContrast,
  type DecodedImage,
} from "./ui-pixels.ts";

const WHITE: ProbeColour = [255, 255, 255, 1];
const BLACK: ProbeColour = [0, 0, 0, 1];

interface MutableImage extends DecodedImage {
  readonly data: Uint8Array;
}

/** Builds an image of one colour, `width` by `height` device pixels. */
function buildImage(width: number, height: number, colour: ProbeColour): MutableImage {
  const data = new Uint8Array(width * height * 4);
  for (let index = 0; index < width * height; index += 1) {
    data.set([colour[0], colour[1], colour[2], Math.round(colour[3] * 255)], index * 4);
  }
  return { width, height, data };
}

/** Paints the device pixels from `left`, `top` up to but not including `right`, `bottom`. */
function paint(
  image: MutableImage,
  [left, top, right, bottom]: readonly [number, number, number, number],
  colour: ProbeColour,
): void {
  for (let y = top; y < bottom; y += 1) {
    for (let x = left; x < right; x += 1) {
      image.data.set([colour[0], colour[1], colour[2], 255], (y * image.width + x) * 4);
    }
  }
}

/** Returns a copy of the image. */
function copyImage(image: DecodedImage): MutableImage {
  return { width: image.width, height: image.height, data: image.data.slice() };
}

/** Returns the part of the image that `clip` (CSS px) covers, as its own image. */
function cropImage(image: DecodedImage, clip: ProbeRect, scale: number): MutableImage {
  const left = clip.left * scale;
  const top = clip.top * scale;
  const width = (clip.right - clip.left) * scale;
  const height = (clip.bottom - clip.top) * scale;
  const cropped = buildImage(width, height, BLACK);
  for (let y = 0; y < height; y += 1) {
    const from = ((top + y) * image.width + left) * 4;
    cropped.data.set(image.data.subarray(from, from + width * 4), y * width * 4);
  }
  return cropped;
}

function buildFragment(overrides: Partial<TextFragment>): TextFragment {
  return {
    sourceId: 1,
    length: 5,
    box: { left: 0, top: 0, right: 20, bottom: 10 },
    visibleBox: { left: 0, top: 0, right: 20, bottom: 10 },
    fontSize: 13,
    fontWeight: 400,
    colour: BLACK,
    role: "ink",
    opacityGroups: [],
    isProse: false,
    partlyCovered: false,
    element: "span",
    ...overrides,
  };
}

describe("countColours, findModeColour, and computePercentile", () => {
  it("counts pixels by colour with scale, clips to image bounds, and returns empty outside", () => {
    const image = buildImage(10, 10, WHITE);
    paint(image, [0, 0, 2, 10], BLACK);
    const counts = countColours(image, { left: 0, top: 0, right: 4, bottom: 10 }, 1);
    expect(counts.get(packColour(BLACK))).toBe(20);
    expect(counts.get(packColour(WHITE))).toBe(20);
    expect(counts.size).toBe(2);

    expect(
      countColours(buildImage(20, 20, WHITE), { left: 1, top: 1, right: 3, bottom: 4 }, 2).get(
        packColour(WHITE),
      ),
    ).toBe(24);
    expect(
      countColours(buildImage(10, 10, WHITE), { left: -5, top: 8, right: 5, bottom: 20 }, 1).get(
        packColour(WHITE),
      ),
    ).toBe(10);
    expect(countColours(image, { left: 10, top: 0, right: 20, bottom: 5 }, 1).size).toBe(0);
    expect(countColours(image, { left: -9, top: -9, right: -1, bottom: -1 }, 1).size).toBe(0);
  });

  it("finds mode colour with deterministic tie-breaking and null for empty map", () => {
    expect(findModeColour(new Map())).toBeNull();
    expect(
      findModeColour(
        new Map([
          [packColour(BLACK), 3],
          [packColour(WHITE), 7],
        ]),
      ),
    ).toEqual(WHITE);
    expect(
      findModeColour(
        new Map([
          [packColour(WHITE), 5],
          [packColour(BLACK), 5],
        ]),
      ),
    ).toEqual(BLACK);
  });

  it("computes weighted percentiles and throws on empty input", () => {
    const values = [
      { value: 30, weight: 5 },
      { value: 10, weight: 1 },
      { value: 20, weight: 4 },
    ];
    expect(computePercentile(values, 0.1)).toBe(10);
    expect(computePercentile(values, 0.11)).toBe(20);
    expect(computePercentile(values, 0.5)).toBe(20);
    expect(computePercentile(values, 0.51)).toBe(30);
    expect(() => computePercentile([], 0.1)).toThrow(/at least one entry/);
  });
});

describe("measureFragmentContrast", () => {
  const darkText: ProbeColour = [60, 60, 60, 1];
  const light: ProbeColour = [240, 240, 240, 1];
  const dark: ProbeColour = [20, 20, 20, 1];

  it("measures solid, inverted, alpha-blended, scaled, and invisible fragments", () => {
    const white = buildImage(20, 10, WHITE);
    const onWhite = measureFragmentContrast(buildFragment({ colour: BLACK }), white, null, 1);
    expect(onWhite).toEqual({
      apcaLc: computeApcaContrast(BLACK, WHITE),
      wcagRatio: 21,
      supported: true,
    });
    expect(onWhite?.apcaLc).toBeGreaterThan(100);

    const onBlack = measureFragmentContrast(
      buildFragment({ colour: WHITE }),
      buildImage(20, 10, BLACK),
      null,
      1,
    );
    expect(onBlack?.apcaLc).toBeLessThan(-100);
    expect(onBlack?.wcagRatio).toBeCloseTo(21, 5);

    const alpha = measureFragmentContrast(
      buildFragment({ colour: [0, 0, 0, 0.5] }),
      white,
      null,
      1,
    );
    const blended: ProbeColour = [127.5, 127.5, 127.5, 1];
    expect(alpha?.wcagRatio).toBeCloseTo(computeWcagContrast(blended, WHITE), 6);
    expect(alpha?.apcaLc).toBeCloseTo(computeApcaContrast(blended, WHITE), 6);

    const scaled = buildImage(40, 20, WHITE);
    paint(scaled, [20, 0, 40, 20], BLACK);
    expect(
      measureFragmentContrast(
        buildFragment({ colour: WHITE, visibleBox: { left: 10, top: 0, right: 20, bottom: 10 } }),
        scaled,
        null,
        2,
      )?.wcagRatio,
    ).toBeCloseTo(21, 5);

    expect(measureFragmentContrast(buildFragment({ visibleBox: null }), white, null, 1)).toBeNull();
    expect(
      measureFragmentContrast(
        buildFragment({ visibleBox: { left: 30, top: 0, right: 40, bottom: 10 } }),
        white,
        null,
        1,
      ),
    ).toBeNull();
  });

  it("uses the 10th-percentile surface over split and gradient backgrounds", () => {
    const over10 = buildImage(20, 10, light);
    paint(over10, [17, 0, 20, 10], dark);
    const over10Result = measureFragmentContrast(
      buildFragment({ colour: darkText }),
      over10,
      null,
      1,
    );
    expect(over10Result?.wcagRatio).toBeCloseTo(computeWcagContrast(darkText, dark), 6);
    expect(over10Result?.apcaLc).toBeCloseTo(computeApcaContrast(darkText, dark), 6);

    const under10 = buildImage(20, 10, light);
    paint(under10, [19, 0, 20, 10], dark);
    expect(
      measureFragmentContrast(buildFragment({ colour: darkText }), under10, null, 1)?.wcagRatio,
    ).toBeCloseTo(computeWcagContrast(darkText, light), 6);

    const gradient = buildImage(20, 10, WHITE);
    for (let x = 0; x < 20; x += 1) {
      const level = 200 + x * 2;
      paint(gradient, [x, 0, x + 1, 10], [level, level, level, 1]);
    }
    expect(
      measureFragmentContrast(buildFragment({ colour: darkText }), gradient, null, 1)?.wcagRatio,
    ).toBeCloseTo(computeWcagContrast(darkText, [202, 202, 202, 1]), 6);
  });

  describe("with an opacity group", () => {
    const backdrop: ProbeColour = [100, 100, 100, 1];
    const surface: ProbeColour = [150, 150, 150, 1];
    const textHidden = buildImage(20, 10, surface);
    const behind = buildImage(20, 10, backdrop);
    const oneGroup = [{ id: 1, opacity: 0.5 }];

    it("composites opaque and alpha text against recovered group surface, and requires behind capture", () => {
      const opaque = measureFragmentContrast(
        buildFragment({ colour: WHITE, opacityGroups: oneGroup }),
        textHidden,
        behind,
        1,
      );
      const shownOpaque: ProbeColour = [177.5, 177.5, 177.5, 1];
      expect(opaque?.supported).toBe(true);
      expect(opaque?.wcagRatio).toBeCloseTo(computeWcagContrast(shownOpaque, surface), 6);
      expect(opaque?.apcaLc).toBeCloseTo(computeApcaContrast(shownOpaque, surface), 6);

      const alpha = measureFragmentContrast(
        buildFragment({ colour: [0, 0, 0, 0.5], opacityGroups: oneGroup }),
        textHidden,
        behind,
        1,
      );
      const shownAlpha: ProbeColour = [100, 100, 100, 1];
      expect(alpha?.wcagRatio).toBeCloseTo(computeWcagContrast(shownAlpha, surface), 6);

      expect(() =>
        measureFragmentContrast(
          buildFragment({ colour: WHITE, opacityGroups: oneGroup }),
          textHidden,
          null,
          1,
        ),
      ).toThrow(/group hidden/);
    });

    it("marks nested groups unsupported and uses the product of their opacities", () => {
      const nested = [
        { id: 1, opacity: 0.5 },
        { id: 2, opacity: 0.5 },
      ];
      const result = measureFragmentContrast(
        buildFragment({ colour: WHITE, opacityGroups: nested }),
        textHidden,
        behind,
        1,
      );
      const shown: ProbeColour = [
        0.25 * 255 + 0.75 * 100,
        0.25 * 255 + 0.75 * 100,
        0.25 * 255 + 0.75 * 100,
        1,
      ];
      expect(result?.supported).toBe(false);
      expect(result?.wcagRatio).toBeCloseTo(computeWcagContrast(shown, surface), 6);
    });
  });
});

describe("checkFocusRing", () => {
  const target: ProbeRect = { left: 20, top: 15, right: 40, bottom: 25 };
  const clip: ProbeRect = { left: 8, top: 3, right: 52, bottom: 37 };

  function focusWithRing(golden: DecodedImage, colour: ProbeColour, scale: number) {
    const focused = copyImage(golden);
    const thickness = 2 * scale;
    const [left, top, right, bottom] = [
      target.left * scale,
      target.top * scale,
      target.right * scale,
      target.bottom * scale,
    ];
    paint(focused, [left - thickness, top - thickness, right + thickness, top], colour);
    paint(focused, [left - thickness, bottom, right + thickness, bottom + thickness], colour);
    paint(focused, [left - thickness, top, left, bottom], colour);
    paint(focused, [right, top, right + thickness, bottom], colour);
    return cropImage(focused, clip, scale);
  }

  it("detects contrasting rings at 1x/2x scale, rejects single-pixel or low-contrast changes, and aligns clips", () => {
    const golden = buildImage(60, 40, WHITE);
    const ring1x = checkFocusRing(
      golden,
      focusWithRing(golden, [0, 0, 255, 1], 1),
      clip,
      target,
      1,
    );
    expect(ring1x).toEqual({
      visible: true,
      requiredPixels: 30,
      qualifyingPixels: 24 * 14 - 20 * 10,
    });

    const golden2x = buildImage(120, 80, WHITE);
    const ring2x = checkFocusRing(
      golden2x,
      focusWithRing(golden2x, [0, 0, 255, 1], 2),
      clip,
      target,
      2,
    );
    expect(ring2x.visible).toBe(true);
    expect(ring2x.requiredPixels).toBe(60);

    const onePx = copyImage(golden);
    paint(onePx, [30, 20, 31, 21], BLACK);
    expect(checkFocusRing(golden, cropImage(onePx, clip, 1), clip, target, 1)).toEqual({
      visible: false,
      qualifyingPixels: 1,
      requiredPixels: 30,
    });

    const lowContrast = checkFocusRing(
      golden,
      focusWithRing(golden, [215, 215, 255, 1], 1),
      clip,
      target,
      1,
    );
    expect(lowContrast.visible).toBe(false);
    expect(lowContrast.qualifyingPixels).toBe(0);

    expect(
      checkFocusRing(buildImage(60, 40, BLACK), buildImage(44, 34, WHITE), clip, target, 1)
        .qualifyingPixels,
    ).toBe(44 * 34);
  });
});

describe("countDifferingPixels", () => {
  const first: ProbeRect = { left: 2, top: 2, right: 6, bottom: 6 };
  const second: ProbeRect = { left: 10, top: 2, right: 14, bottom: 6 };

  it("counts pixels differing by >32 per channel at 1x/2x scale, returns 0 when equal, and rejects invalid cells", () => {
    const image = buildImage(20, 10, WHITE);
    paint(image, [2, 2, 3, 3], BLACK);
    paint(image, [3, 2, 4, 3], [223, 255, 255, 1]);
    paint(image, [4, 2, 5, 3], [222, 255, 255, 1]);
    expect(countDifferingPixels(image, first, second, 1)).toBe(2);

    const identical = buildImage(20, 10, WHITE);
    paint(identical, [2, 2, 4, 6], BLACK);
    paint(identical, [10, 2, 12, 6], BLACK);
    expect(countDifferingPixels(identical, first, second, 1)).toBe(0);

    const scaled = buildImage(40, 20, WHITE);
    paint(scaled, [4, 4, 6, 6], BLACK);
    expect(countDifferingPixels(scaled, first, second, 2)).toBe(4);

    expect(() =>
      countDifferingPixels(image, first, { ...second, right: second.right + 1 }, 1),
    ).toThrow(/different sizes/);
    expect(() =>
      countDifferingPixels(image, first, { left: 18, top: 2, right: 22, bottom: 6 }, 1),
    ).toThrow(/outside the image/);
  });
});

describe("measureBoundaryContrast", () => {
  const box: ProbeRect = { left: 10, top: 10, right: 50, bottom: 30 };
  const grey: ProbeColour = [118, 118, 118, 1];

  it("measures full/thin/scaled borders and returns weaker contrast when strong border covers <50% of perimeter", () => {
    const full = buildImage(60, 40, WHITE);
    paint(full, [10, 10, 50, 30], grey);
    paint(full, [12, 12, 48, 28], WHITE);
    const ratio = measureBoundaryContrast(full, box, 1);
    expect(ratio).toBeCloseTo(computeWcagContrast(grey, WHITE), 6);
    expect(checkNonTextPart(full, box, "boundary", 1).passes).toBe(ratio >= 3);

    const scaled = buildImage(120, 80, WHITE);
    paint(scaled, [20, 20, 100, 60], grey);
    paint(scaled, [21, 21, 99, 59], WHITE);
    expect(measureBoundaryContrast(scaled, box, 2)).toBeCloseTo(
      computeWcagContrast(grey, WHITE),
      6,
    );

    const mixed = buildImage(60, 40, WHITE);
    const pale: ProbeColour = [200, 200, 200, 1];
    paint(mixed, [10, 10, 50, 30], pale);
    paint(mixed, [12, 12, 48, 28], WHITE);
    paint(mixed, [10, 10, 14, 30], grey);
    expect(measureBoundaryContrast(mixed, box, 1)).toBeCloseTo(computeWcagContrast(pale, WHITE), 6);
  });

  it("returns 1 when border is missing or drawn on only one side (even if thick)", () => {
    expect(measureBoundaryContrast(buildImage(60, 40, WHITE), box, 1)).toBe(1);

    const oneShort = buildImage(60, 40, WHITE);
    paint(oneShort, [10, 10, 12, 30], grey);
    expect(measureBoundaryContrast(oneShort, box, 1)).toBe(1);

    const thickTop = buildImage(60, 40, WHITE);
    paint(thickTop, [10, 10, 50, 12], grey);
    expect(measureBoundaryContrast(thickTop, box, 1)).toBe(1);
    expect(checkNonTextPart(thickTop, box, "boundary", 1).passes).toBe(false);
  });
});

describe("checkNonTextPart", () => {
  const box: ProbeRect = { left: 10, top: 10, right: 50, bottom: 30 };
  const grey: ProbeColour = [118, 118, 118, 1];

  it("validates boundaries across 1x/2x scale, missing/partial/low-contrast borders, and edge clipping", () => {
    const full = buildImage(60, 40, WHITE);
    paint(full, [10, 10, 50, 30], grey);
    paint(full, [12, 12, 48, 28], WHITE);
    expect(checkNonTextPart(full, box, "boundary", 1)).toEqual({
      passes: true,
      outsideColour: WHITE,
      requiredPixels: 60,
      qualifyingPixels: 120,
    });

    expect(checkNonTextPart(buildImage(60, 40, WHITE), box, "boundary", 1)).toEqual({
      passes: false,
      qualifyingPixels: 0,
      requiredPixels: 60,
      outsideColour: WHITE,
    });

    const partial = buildImage(60, 40, WHITE);
    paint(partial, [10, 10, 12, 30], grey);
    expect(checkNonTextPart(partial, box, "boundary", 1)).toMatchObject({
      passes: false,
      qualifyingPixels: 24,
    });

    const pale = buildImage(60, 40, WHITE);
    paint(pale, [10, 10, 50, 30], [225, 225, 225, 1]);
    paint(pale, [12, 12, 48, 28], WHITE);
    expect(checkNonTextPart(pale, box, "boundary", 1).passes).toBe(false);

    const scaled = buildImage(120, 80, WHITE);
    paint(scaled, [20, 20, 100, 60], grey);
    paint(scaled, [24, 24, 96, 56], WHITE);
    expect(checkNonTextPart(scaled, box, "boundary", 2)).toMatchObject({
      passes: true,
      requiredPixels: 120,
      qualifyingPixels: 240,
    });

    const clipped = buildImage(60, 40, WHITE);
    paint(clipped, [0, 10, 50, 30], grey);
    paint(clipped, [0, 12, 48, 28], WHITE);
    expect(
      checkNonTextPart(clipped, { left: -4, top: 10, right: 50, bottom: 30 }, "boundary", 1),
    ).toEqual({
      passes: true,
      outsideColour: WHITE,
      qualifyingPixels: 120,
      requiredPixels: 74,
    });
  });

  it("validates marks: passes spanning cross, fails single pixel or off-image box", () => {
    const markBox: ProbeRect = { left: 20, top: 10, right: 30, bottom: 20 };
    const cross = buildImage(60, 40, WHITE);
    paint(cross, [20, 14, 30, 16], BLACK);
    paint(cross, [24, 10, 26, 20], BLACK);
    expect(checkNonTextPart(cross, markBox, "mark", 1)).toMatchObject({
      passes: true,
      requiredPixels: 20,
      qualifyingPixels: 36,
    });

    const dot = buildImage(60, 40, WHITE);
    paint(dot, [25, 15, 26, 16], BLACK);
    expect(checkNonTextPart(dot, markBox, "mark", 1)).toMatchObject({
      passes: false,
      qualifyingPixels: 1,
    });

    expect(
      checkNonTextPart(
        buildImage(60, 40, WHITE),
        { left: 100, top: 100, right: 120, bottom: 110 },
        "mark",
        1,
      ),
    ).toEqual({
      passes: false,
      qualifyingPixels: 0,
      requiredPixels: 30,
      outsideColour: null,
    });
  });
});

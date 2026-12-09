import { describe, expect, it } from "vitest";
import {
  computeCardWordsOpacity,
  computeFallbackOrigin,
  computeSheetProgress,
  computeSheetWords,
  interpolateSheetFrame,
} from "./opening-sheet-geometry";

describe("opening-sheet-geometry", () => {
  it("computes fallback origin and interpolates sheet frame while clamping negative spring dips", () => {
    const open = { left: 687, top: 58, width: 468, height: 828 };
    expect(computeFallbackOrigin(open)).toEqual({ left: 727, top: 98, width: 388, height: 200 });

    const from = { left: 100, top: 300, width: 220, height: 90 };
    const to = { left: 700, top: 58, width: 468, height: 800 };
    expect(interpolateSheetFrame(from, to, 0)).toEqual({ rect: from, corner: 12 });
    expect(interpolateSheetFrame(from, to, 1)).toEqual({ rect: to, corner: 16 });

    const dipped = interpolateSheetFrame(from, to, -0.05);
    expect(dipped.rect.width).toBe(from.width);
    expect(dipped.rect.height).toBe(from.height);
    expect(dipped.corner).toBe(12);
  });

  it("crossfades card and sheet words with overlap and clamps sheet progress to [0, 1]", () => {
    expect(computeCardWordsOpacity(0)).toBe(1);
    expect(computeCardWordsOpacity(0.55)).toBe(0);
    expect(computeSheetWords(0.3)).toEqual({ opacity: 0, rise: 10 });
    expect(computeSheetWords(0.85)).toEqual({ opacity: 1, rise: 0 });
    expect(computeCardWordsOpacity(0.5)).toBeGreaterThan(0);
    expect(computeSheetWords(0.5).opacity).toBeGreaterThan(0);

    expect(computeSheetProgress(-0.04)).toBe(0);
    expect(computeSheetProgress(0.4)).toBe(0.4);
    expect(computeSheetProgress(1.02)).toBe(1);
  });
});

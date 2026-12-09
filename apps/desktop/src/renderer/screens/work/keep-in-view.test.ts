import { describe, expect, it } from "vitest";
import { computeScrollToReveal } from "./keep-in-view";

/** A view from 0 to 800 pixels, scrolled to 300, with 100 covered at the top and 70 at the foot. */
const VIEW = { viewStart: 0, viewEnd: 800, startCovered: 100, endCovered: 70, scroll: 300 };

describe("computeScrollToReveal", () => {
  it("scrolls the minimal distance for visible, top/bottom-clipped, offscreen, and oversized cards", () => {
    const cases: ReadonlyArray<readonly [number, number, number]> = [
      [200, 300, 300],
      [100, 200, 300],
      [600, 730, 300],
      [40, 140, 240],
      [-50, 50, 150],
      [700, 800, 370],
      [900, 1000, 570],
      [150, 900, 350],
    ];
    for (const [cardStart, cardEnd, scroll] of cases) {
      expect(computeScrollToReveal({ ...VIEW, cardStart, cardEnd })).toBe(scroll);
    }
  });
});

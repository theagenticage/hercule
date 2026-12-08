/** Tests the numbers of sliding a bead: how a stage pulls it like a notch. */
import { describe, expect, it } from "vitest";
import { computeNotchPull, computeSlideOffset } from "./bead-slide";

const STAGE_LEFTS = [100, 250, 400];

describe("bead-slide", () => {
  it("computeNotchPull pulls 45% toward the nearest stage start within 26px, and 0 otherwise", () => {
    expect(computeNotchPull(240, STAGE_LEFTS)).toBeCloseTo(4.5);
    expect(computeNotchPull(260, STAGE_LEFTS)).toBeCloseTo(-4.5);
    expect(computeNotchPull(224, STAGE_LEFTS)).toBe(0);
    expect(computeNotchPull(175, STAGE_LEFTS)).toBe(0);
    expect(computeNotchPull(110, [100, 130])).toBeCloseTo(-4.5);
    expect(computeNotchPull(100, [])).toBe(0);
  });

  it("computeSlideOffset follows the pointer 1:1 away from stages and adds notch pull near a stage", () => {
    expect(computeSlideOffset(100, 75, STAGE_LEFTS)).toBe(75);
    expect(computeSlideOffset(100, 140, STAGE_LEFTS)).toBeCloseTo(144.5);
    expect(computeSlideOffset(100, 0, STAGE_LEFTS)).toBe(0);
  });
});

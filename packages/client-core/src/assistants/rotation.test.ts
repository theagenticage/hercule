/**
 * Tests the rotation section's choices and words: the shares of the context
 * and the token limits the selects offer, and how each is written.
 */
import { describe, expect, it } from "vitest";
import {
  formatContextFraction,
  listContextFractionChoices,
  listContextTokenChoices,
} from "./rotation";

describe("rotation choices and formatting", () => {
  it("lists standard and custom context fraction and token choices in ascending order", () => {
    expect(listContextFractionChoices(0.7)).toEqual([0.5, 0.6, 0.7, 0.8, 0.9]);
    expect(listContextFractionChoices(0.75)).toEqual([0.5, 0.6, 0.7, 0.75, 0.8, 0.9]);
    expect(listContextFractionChoices(1)).toEqual([0.5, 0.6, 0.7, 0.8, 0.9, 1]);

    expect(listContextTokenChoices(200_000)).toEqual([100_000, 200_000, 400_000, 1_000_000]);
    expect(listContextTokenChoices(150_000)).toEqual([
      100_000, 150_000, 200_000, 400_000, 1_000_000,
    ]);
    expect(listContextTokenChoices(50_000)).toEqual([50_000, 100_000, 200_000, 400_000, 1_000_000]);
  });

  it("formats context fractions as percentages", () => {
    const cases: Array<[number, string]> = [
      [0.7, "70%"],
      [0.5, "50%"],
      [1, "100%"],
      [0.725, "72.5%"],
      [0.333333, "33.3%"],
    ];
    for (const [fraction, text] of cases) {
      expect(formatContextFraction(fraction), String(fraction)).toBe(text);
    }
  });
});

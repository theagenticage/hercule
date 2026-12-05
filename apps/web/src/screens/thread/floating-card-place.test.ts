import { describe, expect, it } from "vitest";
import { CARD_WIDTH, placeFloatingCard } from "./floating-card-place";

const WINDOW = { width: 1280, height: 800 };

describe("placeFloatingCard", () => {
  it("hangs the card 8px under the toggle, its right edge on the toggle's", () => {
    expect(placeFloatingCard({ top: 22, bottom: 49, right: 1248 }, WINDOW)).toEqual({
      top: 57,
      bottom: undefined,
      right: 32,
      width: CARD_WIDTH,
      maxHeight: 800 - 18 - 57,
    });
  });

  it("narrows the card to the window, and keeps it 8px from both sides", () => {
    const place = placeFloatingCard(
      { top: 22, bottom: 49, right: 250 },
      { width: 240, height: 800 },
    );
    expect(place.width).toBe(224);
    expect(place.right).toBe(8);
    // A toggle near the left edge never pushes the card off the window's left side.
    const left = placeFloatingCard({ top: 22, bottom: 49, right: 40 }, WINDOW);
    expect(WINDOW.width - left.right - left.width).toBeGreaterThanOrEqual(8);
  });

  it("stands the card above a toggle near the window's bottom", () => {
    expect(placeFloatingCard({ top: 700, bottom: 727, right: 1248 }, WINDOW)).toEqual({
      top: undefined,
      bottom: 800 - 700 + 8,
      right: 32,
      width: CARD_WIDTH,
      maxHeight: 700 - 8 - 8,
    });
  });

  it("keeps the card on the window, with a height of its own, for a toggle off the window", () => {
    const above = placeFloatingCard({ top: -60, bottom: -33, right: 1248 }, WINDOW);
    expect(above.top).toBe(8);
    expect(above.maxHeight).toBe(800 - 18 - 8);

    const below = placeFloatingCard({ top: 900, bottom: 927, right: 1400 }, WINDOW);
    expect(below.bottom).toBe(8);
    expect(below.maxHeight).toBe(800 - 16);
    expect(below.right).toBe(8);
  });

  it("never gives the card a negative height in a window too short for it", () => {
    const place = placeFloatingCard(
      { top: 10, bottom: 37, right: 300 },
      { width: 320, height: 40 },
    );
    expect(place.maxHeight).toBeGreaterThanOrEqual(0);
  });
});

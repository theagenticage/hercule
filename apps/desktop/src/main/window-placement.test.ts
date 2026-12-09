import { describe, expect, it } from "vitest";
import { buildDefaultWindowBounds, placeWindowOnDisplays } from "./window-placement";

// A 14" MacBook Pro's built-in display, its work area below the menu bar,
// and a 4K display to its right, its top edge level with the laptop's.
const laptop = { workArea: { x: 0, y: 38, width: 1512, height: 944 } };
const external = { workArea: { x: 1512, y: 25, width: 2560, height: 1415 } };

describe("buildDefaultWindowBounds", () => {
  it("centres 1440x900 when it fits and clamps only the dimensions that exceed the work area", () => {
    expect(buildDefaultWindowBounds(laptop.workArea)).toEqual({
      x: 36,
      y: 60,
      width: 1440,
      height: 900,
    });
    const small = { x: 0, y: 25, width: 1280, height: 775 };
    expect(buildDefaultWindowBounds(small)).toEqual(small);
    expect(buildDefaultWindowBounds({ x: 0, y: 25, width: 1920, height: 800 })).toEqual({
      x: 240,
      y: 25,
      width: 1440,
      height: 800,
    });
  });
});

describe("placeWindowOnDisplays", () => {
  it("keeps a window lying on or partly overhanging a display", () => {
    const inside = { x: 100, y: 80, width: 1200, height: 800 };
    expect(placeWindowOnDisplays(inside, [laptop, external])).toEqual(inside);

    const overhang = { x: 1300, y: 500, width: 1200, height: 800 };
    expect(placeWindowOnDisplays(overhang, [laptop])).toEqual(overhang);
  });

  it("shrinks an oversized window into the most-overlapped display, never below minimum size", () => {
    const workArea = { x: 0, y: 0, width: 1512, height: 982 };
    expect(
      placeWindowOnDisplays({ x: 0, y: 0, width: 2560, height: 1440 }, [{ workArea }]),
    ).toEqual(workArea);
    expect(
      placeWindowOnDisplays({ x: 1000, y: 25, width: 3000, height: 1500 }, [laptop, external]),
    ).toEqual({ ...external.workArea });

    const tiny = { workArea: { x: 0, y: 0, width: 640, height: 400 } };
    expect(placeWindowOnDisplays({ x: 5000, y: 0, width: 1000, height: 700 }, [tiny])).toEqual({
      x: 0,
      y: 0,
      width: 800,
      height: 500,
    });
  });

  it("moves an off-screen window onto the nearest display and shrinks if oversized", () => {
    expect(placeWindowOnDisplays({ x: 2000, y: 300, width: 1200, height: 800 }, [laptop])).toEqual({
      x: 312,
      y: 182,
      width: 1200,
      height: 800,
    });
    expect(placeWindowOnDisplays({ x: 1800, y: 100, width: 2400, height: 1300 }, [laptop])).toEqual(
      { ...laptop.workArea },
    );
    expect(
      placeWindowOnDisplays({ x: -3000, y: 100, width: 1000, height: 700 }, [external, laptop]),
    ).toEqual({ x: 0, y: 100, width: 1000, height: 700 });
    expect(
      placeWindowOnDisplays({ x: 5000, y: 100, width: 1000, height: 700 }, [laptop, external]),
    ).toEqual({ x: 3072, y: 100, width: 1000, height: 700 });
  });

  it("clamps a window touching only an edge or hidden above the menu bar into the work area", () => {
    const edge = { x: -1000, y: 100, width: 1000, height: 700 };
    expect(placeWindowOnDisplays(edge, [laptop])).toEqual({ ...edge, x: 0 });
    const above = { x: 100, y: -900, width: 1000, height: 700 };
    expect(placeWindowOnDisplays(above, [laptop])).toEqual({ ...above, y: 38 });
  });
});

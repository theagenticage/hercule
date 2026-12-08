/**
 * Tests the route of the line from a blocked card to its blocker on a board of
 * cards 200 wide and 100 high, in columns 240 apart and rows 120 apart.
 */
import { describe, expect, it } from "vitest";
import { buildRoundedPath, frameRoute, routeBlockerLine, type Box } from "./blocker-line-geometry";

const card = (column: number, row: number): Box => ({
  left: column * 240,
  top: row * 120,
  right: column * 240 + 200,
  bottom: row * 120 + 100,
});

describe("blocker-line-geometry", () => {
  it("routeBlockerLine routes orthogonally through row gaps and column gutters across relative positions", () => {
    const downRight = routeBlockerLine(card(0, 0), card(1, 1));
    expect(downRight).toEqual([
      [100, 100],
      [100, 111],
      [233, 111],
      [233, 170],
      [240, 170],
    ]);

    expect(routeBlockerLine(card(2, 0), card(0, 1))).toEqual([
      [580, 100],
      [580, 111],
      [207, 111],
      [207, 170],
      [200, 170],
    ]);

    expect(routeBlockerLine(card(0, 1), card(1, 1))).toEqual([
      [100, 120],
      [100, 109],
      [233, 109],
      [233, 170],
      [240, 170],
    ]);

    const sameColumn = routeBlockerLine(card(0, 0), card(0, 2));
    expect(sameColumn.at(-1)).toEqual([0, 290]);
    expect(sameColumn.at(-2)).toEqual([-7, 290]);
  });

  it("buildRoundedPath rounds corners capped at half the shorter run and draws straight two-point lines", () => {
    expect(
      buildRoundedPath(
        [
          [0, 0],
          [0, 20],
          [30, 20],
        ],
        6,
      ),
    ).toBe("M0 0L0 14Q0 20 6 20L30 20");

    expect(
      buildRoundedPath(
        [
          [0, 0],
          [0, 4],
          [30, 4],
        ],
        6,
      ),
    ).toBe("M0 0L0 2Q0 4 6 4L30 4");

    expect(
      buildRoundedPath(
        [
          [1, 2],
          [3, 4],
        ],
        6,
      ),
    ).toBe("M1 2L3 4");
  });

  it("frameRoute pads the bounding box and translates points relative to its corner", () => {
    const frame = frameRoute(routeBlockerLine(card(0, 0), card(1, 1)), 4);
    expect(frame).toMatchObject({ left: 96, top: 96, width: 148, height: 78 });
    expect(frame.points[0]).toEqual([4, 4]);
    expect(frame.points.at(-1)).toEqual([144, 74]);

    const upLeft = frameRoute(routeBlockerLine(card(2, 1), card(0, 0)), 4);
    expect(upLeft.left).toBeLessThan(card(0, 0).right);
    expect(upLeft.points.every(([x, y]) => x >= 4 && y >= 4)).toBe(true);
  });
});

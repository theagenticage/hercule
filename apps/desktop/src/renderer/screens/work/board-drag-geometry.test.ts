/**
 * Tests where a carried card would land for a pointer at a given place, on
 * measurements written out by hand: three stages, two open lanes and a
 * folded one.
 */
import { describe, expect, it } from "vitest";
import type { DropPlace } from "@hercule/client-core/work";
import {
  chooseDropPlace,
  computeEdgeScrollSpeed,
  findMergeCandidate,
  isSameDropPlace,
  toBoardPoint,
  type BoardGeometry,
  type CellBox,
  type LaneBox,
} from "./board-drag-geometry";

const element = (): HTMLElement => document.createElement("div");

/** Returns a cell whose cards have their middles at these heights. */
const cellWithMiddles = (...middles: number[]): CellBox => ({
  element: element(),
  rows: middles.map((middle, index) => ({
    id: `card-${String(index)}`,
    element: element(),
    left: 500,
    right: 640,
    top: middle - 40,
    bottom: middle + 40,
    middle,
  })),
});

const openLane = (
  id: string,
  top: number,
  bottom: number,
  cells: Partial<Record<string, CellBox>>,
): LaneBox => ({
  id,
  element: element(),
  top,
  bottom,
  isFolded: false,
  cells: new Map(
    (["exploring", "planned", "building", "in-review", "landed"] as const).map((stage) => [
      stage,
      cells[stage] ?? cellWithMiddles(),
    ]),
  ),
});

const GEOMETRY: BoardGeometry = {
  stageEdges: [
    { stage: "exploring", left: 200 },
    { stage: "planned", left: 350 },
    { stage: "building", left: 500 },
    { stage: "in-review", left: 650 },
    { stage: "landed", left: 800 },
  ],
  lanes: [
    openLane("storefront", 100, 400, { building: cellWithMiddles(150, 260, 370) }),
    { ...openLane("checkout", 400, 444, {}), isFolded: true, cells: new Map() },
    openLane("no-project", 444, 700, {}),
  ],
};

describe("board-drag-geometry", () => {
  it("chooseDropPlace resolves cell positions, stage gaps/edges, folded lanes, closed long cells, and empty boards", () => {
    const cases: ReadonlyArray<readonly [number, number, DropPlace]> = [
      [520, 120, { kind: "cell", laneId: "storefront", stage: "building", beforeCardId: "card-0" }],
      [520, 300, { kind: "cell", laneId: "storefront", stage: "building", beforeCardId: "card-2" }],
      [520, 395, { kind: "cell", laneId: "storefront", stage: "building", beforeCardId: null }],
      [220, 300, { kind: "cell", laneId: "storefront", stage: "exploring", beforeCardId: null }],
      [345, 300, { kind: "cell", laneId: "storefront", stage: "planned", beforeCardId: null }],
      [20, 300, { kind: "cell", laneId: "storefront", stage: "exploring", beforeCardId: null }],
      [1190, 500, { kind: "cell", laneId: "no-project", stage: "landed", beforeCardId: null }],
      [520, 20, { kind: "cell", laneId: "storefront", stage: "building", beforeCardId: "card-0" }],
      [520, 420, { kind: "folded-lane", laneId: "checkout", stage: "building" }],
      [60, 420, { kind: "folded-lane", laneId: "checkout", stage: null }],
    ];
    for (const [x, y, expected] of cases) {
      expect(chooseDropPlace(GEOMETRY, x, y)).toEqual(expected);
    }

    // Closed long cell caps drop before its last row rather than behind the "more" line.
    const closed: CellBox = { ...cellWithMiddles(150, 200, 250, 300), lastIndex: 3 };
    const closedGeometry: BoardGeometry = {
      ...GEOMETRY,
      lanes: [openLane("storefront", 100, 400, { building: closed })],
    };
    expect(chooseDropPlace(closedGeometry, 520, 395)).toEqual({
      kind: "cell",
      laneId: "storefront",
      stage: "building",
      beforeCardId: "card-3",
    });
    expect(chooseDropPlace(closedGeometry, 520, 210)).toMatchObject({ beforeCardId: "card-2" });

    expect(chooseDropPlace({ ...GEOMETRY, lanes: [] }, 520, 300)).toBeNull();
  });

  it("isSameDropPlace distinguishes lane, stage, row, folded-lane, and null", () => {
    const place: DropPlace = {
      kind: "cell",
      laneId: "storefront",
      stage: "building",
      beforeCardId: "card-1",
    };
    expect(isSameDropPlace(place, { ...place })).toBe(true);
    expect(isSameDropPlace(place, { ...place, beforeCardId: "card-2" })).toBe(false);
    expect(isSameDropPlace(place, { ...place, stage: "planned" })).toBe(false);
    expect(isSameDropPlace(place, { ...place, laneId: "checkout" })).toBe(false);
    expect(
      isSameDropPlace(place, { kind: "folded-lane", laneId: "storefront", stage: "building" }),
    ).toBe(false);
    expect(isSameDropPlace(null, null)).toBe(true);
    expect(isSameDropPlace(place, null)).toBe(false);
  });

  it("toBoardPoint and computeEdgeScrollSpeed convert coordinates and edge speeds", () => {
    const view = { left: 100, top: 50, bottom: 850, scrollLeft: 0, scrollTop: 0 };
    expect(toBoardPoint(view, 300, 250)).toEqual({ x: 200, y: 200 });
    expect(toBoardPoint({ ...view, scrollLeft: 30, scrollTop: 400 }, 300, 250)).toEqual({
      x: 230,
      y: 600,
    });

    expect(computeEdgeScrollSpeed(400, 0, 800)).toBe(0);
    expect(computeEdgeScrollSpeed(100, 0, 800)).toBeLessThan(0);
    expect(computeEdgeScrollSpeed(10, 0, 800)).toBeLessThan(computeEdgeScrollSpeed(100, 0, 800));
    expect(computeEdgeScrollSpeed(760, 0, 800)).toBeGreaterThan(0);
    expect(computeEdgeScrollSpeed(799, 0, 800)).toBeGreaterThan(
      computeEdgeScrollSpeed(760, 0, 800),
    );
    expect(computeEdgeScrollSpeed(300, 200, 900)).toBeLessThan(0);
    expect(computeEdgeScrollSpeed(300, 0, 900)).toBe(0);
  });

  it("findMergeCandidate matches only the middle 40% of open-lane cards", () => {
    // Cards in Building are 80px tall, x 500..640, middles at 150, 260, 370.
    const cases: ReadonlyArray<readonly [number, number, string | null]> = [
      [570, 260, "card-1"],
      [510, 260 + 15, "card-1"],
      [570, 260 - 40 + 23, null],
      [570, 260 + 40 - 23, null],
      [499, 260, null],
      [641, 260, null],
      [570, 205, null],
      [570, 420, null],
    ];
    for (const [x, y, expected] of cases) {
      expect(findMergeCandidate(GEOMETRY, x, y)?.cardId ?? null).toBe(expected);
    }
  });

  it("findMergeCandidate names the drop place after the card, capped by closed cell lastIndex", () => {
    expect(findMergeCandidate(GEOMETRY, 570, 150)?.place).toEqual({
      kind: "cell",
      laneId: "storefront",
      stage: "building",
      beforeCardId: "card-1",
    });
    expect(findMergeCandidate(GEOMETRY, 570, 370)?.place).toEqual({
      kind: "cell",
      laneId: "storefront",
      stage: "building",
      beforeCardId: null,
    });

    const closed: BoardGeometry = {
      ...GEOMETRY,
      lanes: [
        openLane("storefront", 100, 400, {
          building: { ...cellWithMiddles(150, 260, 370), lastIndex: 2 },
        }),
      ],
    };
    expect(findMergeCandidate(closed, 570, 370)?.place).toMatchObject({ beforeCardId: "card-2" });
  });
});

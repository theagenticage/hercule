/**
 * Tests the Work board as the screen draws it: which lanes and rows there
 * are, which a fold hides, what is counted and which words go under a row.
 */
import { describe, expect, it } from "vitest";
import type { WorkBoard } from "@hercule/contract";
import { buildBoardFolds } from "./board-folds";
import { arrangeTestBoard, buildBoard, buildCard, FAILURE, QUESTION } from "./cards.testing";
import { INITIATIVE_FACET_ID, PROJECT_FACET_ID } from "./facets";
import { NO_INITIATIVE_LANE_ID } from "./initiative-lanes";
import { NO_PROJECT_LANE_ID } from "./lanes";

const PROJECTS = [
  { id: "storefront", name: "Storefront" },
  { id: "checkout", name: "Checkout" },
];
const PLATFORM = { id: "platform", name: "Platform", hue: 245 as const, projectId: "storefront" };
const LAUNCH = { id: "launch", name: "Spring launch", hue: 150 as const };
const ORPHAN = { id: "orphan", name: "Old plans", hue: 300 as const, projectId: "deleted" };
const INITIATIVES = [PLATFORM, LAUNCH, ORPHAN];

const BOARD: WorkBoard = {
  ...buildBoard(
    buildCard("loose", { projectId: "storefront", stage: "planned", openQuestion: QUESTION }),
    buildCard("loose-gone", { projectId: "deleted-project" }),
    buildCard("co", { projectId: "checkout" }),
    buildCard("p-a", { projectId: "storefront", initiativeId: "platform", stage: "building" }),
    buildCard("p-broke", {
      projectId: "storefront",
      initiativeId: "platform",
      stage: "planned",
      failure: FAILURE,
    }),
    buildCard("p-landed", { initiativeId: "platform", stage: "landed" }),
    buildCard("l-1", { initiativeId: "launch" }),
  ),
  initiativeDoneCounts: { platform: 1 },
};

/** Returns the ids of the lanes the arrangement draws, each Project lane followed by its rows. */
const listDrawnLaneIds = (board: ReturnType<typeof arrangeTestBoard>): readonly string[] =>
  board.drawnLanes.map((each) => each.lane.id);

const arrange = (
  overrides: Parameters<typeof arrangeTestBoard>[1] = {},
  board: WorkBoard = BOARD,
) => arrangeTestBoard(board, { projects: PROJECTS, initiatives: INITIATIVES, ...overrides });

describe("arrangeBoard", () => {
  it("arranges Initiative rows On top, In lanes, Group by Initiative, and falls back to Project", () => {
    const onTop = arrange({ place: "top" });
    expect(onTop.groupBy).toBe(PROJECT_FACET_ID);
    expect(onTop.block?.rows.map((row) => row.lane.id)).toEqual([
      "initiative-row:platform",
      "initiative-row:launch",
      "initiative-row:orphan",
    ]);
    expect(onTop.lanes.map((each) => each.lane.id)).toEqual([
      "checkout",
      "storefront",
      NO_PROJECT_LANE_ID,
    ]);
    expect(onTop.lanes.flatMap((each) => each.rows)).toEqual([]);

    const inLanes = arrange({ place: "lanes" });
    expect(inLanes.block).toBeNull();
    expect(
      inLanes.lanes.map((each) => [each.lane.id, each.rows.map((row) => row.lane.id)]),
    ).toEqual([
      ["checkout", []],
      ["storefront", ["initiative-row:platform"]],
      [NO_PROJECT_LANE_ID, ["initiative-row:launch", "initiative-row:orphan"]],
    ]);

    const firstRow = inLanes.lanes.flatMap((each) => each.rows)[0];
    expect(firstRow).toBeDefined();
    expect(inLanes.everyLane).toContain(firstRow);
    expect(inLanes.drawnLanes).toContain(firstRow);
    expect(inLanes.findLane("initiative-row:platform")).toBe(firstRow);

    const orphanOnly = arrange({ place: "lanes", initiatives: [ORPHAN] });
    expect(orphanOnly.findLane(NO_PROJECT_LANE_ID)?.rows.map((row) => row.lane.id)).toEqual([
      "initiative-row:orphan",
    ]);
    expect(orphanOnly.lanes.flatMap((each) => each.rows)).toHaveLength(1);

    const byInitiative = arrange({ requestedGroupBy: INITIATIVE_FACET_ID });
    expect(byInitiative.groupBy).toBe(INITIATIVE_FACET_ID);
    expect(byInitiative.block).toBeNull();
    expect(byInitiative.lanes.map((each) => each.lane.id)).toEqual([
      "initiative:platform",
      "initiative:launch",
      "initiative:orphan",
      NO_INITIATIVE_LANE_ID,
    ]);
    expect(byInitiative.lanes.flatMap((each) => each.rows)).toEqual([]);

    expect(arrange({ requestedGroupBy: "acme/project" }).groupBy).toBe(PROJECT_FACET_ID);
    expect(arrange({ requestedGroupBy: INITIATIVE_FACET_ID, initiatives: [] }).groupBy).toBe(
      PROJECT_FACET_ID,
    );
  });

  it("applies default, saved, and filter-scoped folds for lanes, rows, and the top block", () => {
    expect(
      arrange({ place: "lanes" }).everyLane.map((each) => [each.lane.id, each.isFolded]),
    ).toEqual([
      ["checkout", false],
      ["storefront", false],
      ["initiative-row:platform", true],
      [NO_PROJECT_LANE_ID, false],
      ["initiative-row:launch", true],
      ["initiative-row:orphan", true],
    ]);

    const foldedLane = arrange({
      place: "lanes",
      folds: buildBoardFolds({ saved: { foldedLaneIds: ["storefront"] } }),
    });
    expect(listDrawnLaneIds(foldedLane)).toEqual([
      "checkout",
      "storefront",
      NO_PROJECT_LANE_ID,
      "initiative-row:launch",
      "initiative-row:orphan",
    ]);
    expect(foldedLane.findLane("initiative-row:platform")).toBeDefined();
    expect(foldedLane.findLane("storefront")?.heldInitiatives).toEqual([
      { id: "platform", hue: 245, name: "Platform" },
    ]);

    const foldedBlock = arrange({
      place: "top",
      folds: buildBoardFolds({ saved: { isInitiativeBlockFolded: true } }),
    });
    expect(foldedBlock.block?.isFolded).toBe(true);
    expect(foldedBlock.block?.rows).toHaveLength(3);
    expect(listDrawnLaneIds(foldedBlock)).toEqual(["checkout", "storefront", NO_PROJECT_LANE_ID]);

    const filterUnfolds = arrange({
      place: "top",
      folds: buildBoardFolds({
        isFiltering: true,
        saved: { isInitiativeBlockFolded: true, foldedLaneIds: ["storefront"] },
      }),
    });
    expect(filterUnfolds.block?.isFolded).toBe(false);
    expect(filterUnfolds.everyLane.every((each) => !each.isFolded)).toBe(true);

    const foldedSinceFilter = arrange({
      place: "top",
      folds: buildBoardFolds({ isFiltering: true, sinceFilter: { isInitiativeBlockFolded: true } }),
      visibleCards: BOARD.cards.filter((card) => card.initiativeId === "launch"),
    });
    expect(foldedSinceFilter.block?.rows.map((row) => row.lane.id)).toEqual([
      "initiative-row:launch",
    ]);
    expect(foldedSinceFilter.block?.isFolded).toBe(true);
    expect(listDrawnLaneIds(foldedSinceFilter)).toEqual([]);

    const savedMix = buildBoardFolds({
      saved: { openedInitiativeIds: ["platform"], foldedLaneIds: ["initiative:launch"] },
    });
    expect(
      arrange({ place: "top", folds: savedMix }).findLane("initiative-row:platform")?.isFolded,
    ).toBe(false);
    const byInit = arrange({ requestedGroupBy: INITIATIVE_FACET_ID, folds: savedMix });
    expect(byInit.findLane("initiative:launch")?.isFolded).toBe(true);
    expect(byInit.findLane("initiative:platform")?.isFolded).toBe(false);
  });

  it("filters empty lanes and rows, omits Done rings while filtering, and updates stage counts", () => {
    const filtering = buildBoardFolds({ isFiltering: true });

    const singleMatch = arrange({
      place: "lanes",
      folds: filtering,
      visibleCards: BOARD.cards.filter((card) => card.id === "p-a"),
    });
    expect(singleMatch.lanes.map((each) => each.lane.id)).toEqual(["storefront"]);
    expect(singleMatch.lanes[0]?.rows.map((row) => row.lane.id)).toEqual([
      "initiative-row:platform",
    ]);
    expect(singleMatch.lanes[0]?.rows[0]?.line?.cells.at(-1)?.beads).toEqual([]);

    expect(
      arrange({
        folds: filtering,
        visibleCards: BOARD.cards.filter((card) => card.stage === "building"),
      }).stageCounts,
    ).toEqual({ exploring: 0, planned: 0, building: 1, "in-review": 0, landed: 0 });

    const noMatch = arrange({ place: "top", folds: filtering, visibleCards: [] });
    expect(noMatch.block).toBeNull();
    expect(noMatch.lanes).toEqual([]);
    expect(noMatch.drawnLanes).toEqual([]);
    expect(noMatch.isEmpty).toBe(false);
  });

  it("rolls up counts, dots, and beads across lanes and rows without double-counting cards", () => {
    const storefrontInLanes = arrange({ place: "lanes" }).findLane("storefront")!;
    expect(storefrontInLanes.cardCountWithRows).toBe(4);
    expect(storefrontInLanes.failedCount).toBe(1);
    expect(storefrontInLanes.cells.map((cell) => cell.cardCountWithRows)).toEqual([0, 2, 1, 0, 1]);
    expect(storefrontInLanes.cells.map((cell) => cell.dot)).toEqual([
      null,
      "failed",
      null,
      null,
      null,
    ]);
    expect(storefrontInLanes.cells.map((cell) => cell.cardCount)).toEqual([0, 1, 0, 0, 0]);
    expect(
      storefrontInLanes.cells.flatMap((cell) => cell.shownCards.map((card) => card.id)),
    ).toEqual(["loose"]);

    const storefrontOnTop = arrange({ place: "top" }).findLane("storefront")!;
    expect(storefrontOnTop.cardCountWithRows).toBe(1);
    expect(storefrontOnTop.failedCount).toBe(0);
    expect(storefrontOnTop.cells[1]?.dot).toBe("question");

    for (const folds of [
      buildBoardFolds(),
      buildBoardFolds({ saved: { openedInitiativeIds: ["platform"] } }),
    ]) {
      const row = arrange({ place: "top", folds }).findLane("initiative-row:platform")!;
      expect(row.cardCountWithRows).toBe(3);
      expect(row.failedCount).toBe(1);
      expect(row.line?.cells.map((cell) => cell.beads.length)).toEqual([0, 1, 1, 0, 2]);
    }

    const foldedCounts = arrange({
      place: "top",
      folds: buildBoardFolds({
        saved: { foldedLaneIds: ["storefront"], isInitiativeBlockFolded: true },
      }),
    });
    expect(foldedCounts.stageCounts).toEqual({
      exploring: 3,
      planned: 2,
      building: 1,
      "in-review": 0,
      landed: 1,
    });
    expect(arrange({ drawnBoard: undefined }).stageCounts).toBeNull();
  });

  it("derives Initiative facts from the logical board with Project names only On top", () => {
    const filtered = arrange({
      place: "top",
      folds: buildBoardFolds({ isFiltering: true }),
      visibleCards: BOARD.cards.filter((card) => card.id === "p-a"),
    });
    expect(filtered.factsByInitiativeId.get("platform")).toBe("Storefront · 2 of 4 landed");
    expect(filtered.factsByInitiativeId.has("launch")).toBe(false);
    expect(arrange({ place: "top" }).factsByInitiativeId.get("launch")).toBe("0 of 1 landed");

    const logicalBoard = {
      cards: BOARD.cards.filter((card) => card.id !== "p-a"),
      initiativeDoneCounts: { platform: 2 },
    };
    expect(arrange({ logicalBoard }).factsByInitiativeId.get("platform")).toBe(
      "Storefront · 3 of 4 landed",
    );
    expect(arrange({ place: "lanes" }).factsByInitiativeId.get("platform")).toBe("2 of 4 landed");
    expect(arrange({ logicalBoard: undefined }).factsByInitiativeId.size).toBe(0);
  });

  it("computes isEmpty, shownCards walk order, and findLane across hidden rows", () => {
    const empty = buildBoard();
    expect(arrange({ initiatives: [] }, empty).isEmpty).toBe(true);

    const emptyWithInit = arrange({ initiatives: [LAUNCH] }, empty);
    expect(emptyWithInit.isEmpty).toBe(false);
    expect(emptyWithInit.block?.rows.map((row) => row.lane.id)).toEqual(["initiative-row:launch"]);

    const fallbackInit = arrange(
      { initiatives: [LAUNCH], requestedGroupBy: "acme/project" },
      empty,
    );
    expect(fallbackInit.groupBy).toBe(PROJECT_FACET_ID);
    expect(fallbackInit.isEmpty).toBe(false);
    expect(arrange({ drawnBoard: undefined, initiatives: [] }, empty).isEmpty).toBe(false);
    expect(arrange({ initiatives: [], visibleCards: [] }).isEmpty).toBe(false);

    const walked = arrange({
      place: "top",
      folds: buildBoardFolds({ saved: { openedInitiativeIds: ["platform"] } }),
    });
    expect(walked.shownCards.map((card) => card.cardId)).toEqual([
      "p-broke",
      "p-a",
      "p-landed",
      "co",
      "loose",
      "loose-gone",
    ]);

    const hiddenBlock = arrange({
      place: "top",
      folds: buildBoardFolds({ saved: { isInitiativeBlockFolded: true } }),
    });
    expect(hiddenBlock.findLane("initiative-row:launch")?.lane.name).toBe("Spring launch");
    expect(hiddenBlock.findLane("storefront")?.lane.name).toBe("Storefront");
    expect(hiddenBlock.findLane("nowhere")).toBeUndefined();
  });
});

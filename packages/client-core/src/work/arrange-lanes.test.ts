/** Tests the lanes as the board draws them: what each cell shows, the failed count, the dots, and the counts over the stages. */
import { describe, expect, it } from "vitest";
import { arrangeLanes, buildCellId, buildStackId, countCardsByStage } from "./arrange-lanes";
import { buildBoardFolds } from "./board-folds";
import { buildBoard, buildCard, FAILURE, QUESTION } from "./cards.testing";
import { buildLanes } from "./lanes";

const PROJECTS = [{ id: "storefront", name: "Storefront" }];
const CLOSED: Parameters<typeof arrangeLanes>[1] = {
  folds: buildBoardFolds(),
  openedCellIds: new Set<string>(),
  openedStackIds: new Set<string>(),
  stackCandidates: [],
};

const manyCards = Array.from({ length: 8 }, (_, index) =>
  buildCard(`t${String(index)}`, { projectId: "storefront", stage: "building" }),
);
const lanes = buildLanes(
  buildBoard(...manyCards, buildCard("t9", { projectId: "storefront" })),
  PROJECTS,
);

describe("arrangeLanes", () => {
  it("arranges cell folding, opened cells, lane folds, failed counts, and cell dots", () => {
    const [lane] = arrangeLanes(lanes, CLOSED);
    const building = lane!.cells.find((cell) => cell.stage === "building")!;
    expect(building.arrangement.cards).toHaveLength(4);
    expect(building.arrangement.foot).toBe("more");
    expect(building.cardCount).toBe(8);

    for (const count of [3, 8]) {
      const atStage = (stage: "building" | "landed") =>
        arrangeLanes(
          buildLanes(
            buildBoard(
              ...Array.from({ length: count }, (_, index) =>
                buildCard(`${stage}${String(index)}`, { projectId: "storefront", stage }),
              ),
            ),
            PROJECTS,
          ),
          CLOSED,
        )[0]!.cells.find((cell) => cell.stage === stage)!.arrangement;
      const [landed, bld] = [atStage("landed"), atStage("building")];
      expect(landed.cards, `count=${String(count)}`).toHaveLength(bld.cards.length);
      expect(landed.hiddenCards, `count=${String(count)}`).toHaveLength(bld.hiddenCards.length);
      expect(landed.foot, `count=${String(count)}`).toBe(bld.foot);
    }

    const opened = { ...CLOSED, openedCellIds: new Set([buildCellId("storefront", "building")]) };
    const openedBuilding = arrangeLanes(lanes, opened)[0]!.cells.find(
      (cell) => cell.stage === "building",
    )!;
    expect(openedBuilding.arrangement.cards).toHaveLength(8);
    expect(openedBuilding.arrangement.foot).toBe("fewer");

    const folded = arrangeLanes(lanes, {
      ...CLOSED,
      folds: buildBoardFolds({ saved: { foldedLaneIds: ["storefront"] } }),
    });
    expect(folded[0]!.isFolded).toBe(true);
    expect(arrangeLanes(lanes, CLOSED)[0]!.isFolded).toBe(false);

    const [failing] = arrangeLanes(
      buildLanes(
        buildBoard(
          buildCard("a", { projectId: "storefront" }),
          buildCard("d", { projectId: "storefront", stage: "landed", failure: FAILURE }),
          buildCard("e", { projectId: "storefront", stage: "building", failure: FAILURE }),
        ),
        PROJECTS,
      ),
      CLOSED,
    );
    const [asking] = arrangeLanes(
      buildLanes(buildBoard(buildCard("a", { openQuestion: QUESTION })), []),
      CLOSED,
    );
    expect(failing!.failedCount).toBe(2);
    expect(asking!.failedCount).toBe(0);

    for (const [label, cards, expected] of [
      ["no cards", [], null],
      ["cards with nothing to say", [buildCard("a")], null],
      [
        "a card with a question",
        [buildCard("a"), buildCard("b", { openQuestion: QUESTION })],
        "question",
      ],
      ["a card that failed", [buildCard("a", { failure: FAILURE })], "failed"],
      [
        "a failure and a question",
        [buildCard("a", { openQuestion: QUESTION }), buildCard("b", { failure: FAILURE })],
        "failed",
      ],
    ] as const) {
      const board = buildBoard(
        buildCard("z"),
        ...cards.map((card) => ({ ...card, stage: "building" as const })),
      );
      const [arranged] = arrangeLanes(buildLanes(board, []), CLOSED);
      expect(arranged!.cells.find((cell) => cell.stage === "building")!.dot, label).toBe(expected);
    }
  });

  it("manages closed, user-opened, auto-opened, and per-lane stack expansion", () => {
    const stackCandidates = [
      { leadTaskId: "ticket", memberTaskId: "pr1", noun: "pull request" },
      { leadTaskId: "ticket", memberTaskId: "pr2", noun: "pull request" },
    ];
    const withStack = { ...CLOSED, stackCandidates };
    const cards = [
      buildCard("ticket", { projectId: "storefront" }),
      buildCard("pr1", { projectId: "storefront" }),
      buildCard("pr2", { projectId: "storefront" }),
      buildCard("alone", { projectId: "storefront" }),
    ];
    const readCell = (view: typeof CLOSED, among = cards) =>
      arrangeLanes(buildLanes(buildBoard(...among), PROJECTS), view)[0]!.cells.find(
        (cell) => cell.stage === "exploring",
      )!;

    const closedCell = readCell(withStack);
    expect(closedCell.shownCards.map((card) => card.id)).toEqual(["ticket", "alone"]);
    expect(closedCell.openStackLeadIds.size).toBe(0);
    expect(closedCell.cardCount).toBe(4);

    const openedCell = readCell({
      ...withStack,
      openedStackIds: new Set([buildStackId("storefront", "ticket")]),
    });
    expect(openedCell.shownCards.map((card) => card.id)).toEqual(["ticket", "pr1", "pr2", "alone"]);
    expect([...openedCell.openStackLeadIds]).toEqual(["ticket"]);

    const autoOpened = readCell(withStack, [
      cards[0]!,
      buildCard("pr1", { projectId: "storefront", openQuestion: QUESTION }),
      cards[2]!,
      cards[3]!,
    ]);
    expect(autoOpened.shownCards.map((card) => card.id)).toEqual(["ticket", "pr1", "pr2", "alone"]);

    const otherLane = readCell({
      ...withStack,
      openedStackIds: new Set([buildStackId("other", "ticket")]),
    });
    expect(otherLane.openStackLeadIds.size).toBe(0);
  });

  it("counts cards by stage across lanes including hidden cards and zero stages", () => {
    const counts = countCardsByStage(
      arrangeLanes(
        buildLanes(
          buildBoard(
            ...manyCards,
            buildCard("t9", { projectId: "storefront" }),
            buildCard("loose"),
            buildCard("review", { stage: "in-review" }),
          ),
          PROJECTS,
        ),
        CLOSED,
      ),
    );
    expect(counts).toEqual({ exploring: 2, planned: 0, building: 8, "in-review": 1, landed: 0 });
  });
});

/**
 * Tests the move a drop asks for: which stage and Project it names, and which
 * card the dropped card follows in stored order.
 */
import { describe, expect, it } from "vitest";
import type { BoardStage } from "@hercule/contract";
import { arrangeLanes, type ArrangedLane } from "./arrange-lanes";
import { applyCardMove, type CardMove } from "./card-move";
import { buildBoardFolds } from "./board-folds";
import {
  arrangeTestBoard,
  buildBoard,
  buildCard,
  buildPlace,
  FAILURE,
  listIds,
} from "./cards.testing";
import { groupBoardByContext } from "./context-lanes";
import { buildDropMove, buildFollowerMoves, settleGroupDrop } from "./drop-move";
import { NO_INITIATIVE_LANE_ID } from "./initiative-lanes";
import { buildLanes } from "./lanes";
import { INITIATIVE_FACET_ID } from "./facets";

const PROJECTS = [
  { id: "storefront", name: "Storefront" },
  { id: "checkout", name: "Checkout" },
];

const CARDS = [
  buildCard("a", { projectId: "storefront", stage: "exploring" }),
  buildCard("b", { projectId: "storefront", stage: "exploring" }),
  buildCard("c", { projectId: "storefront", stage: "exploring" }),
  buildCard("d", { projectId: "storefront", stage: "building" }),
  buildCard("e", { projectId: "checkout", stage: "exploring" }),
  buildCard("f", { stage: "exploring" }),
];

/**
 * Drops the card `movingCardId` of `cards` on the lane `laneId` at `stage`,
 * in front of the card `beforeCardId` (`null` for last), on the lanes as the
 * board draws them. `foldedLaneId` names a lane the user folded.
 */
const buildDrop = (
  movingCardId: string,
  laneId: string,
  stage: BoardStage | null,
  beforeCardId: string | null,
  {
    cards = CARDS,
    foldedLaneId,
    followerIds,
  }: { cards?: typeof CARDS; foldedLaneId?: string; followerIds?: readonly string[] } = {},
) => {
  const lane = arrangeLanes(buildLanes({ cards }, PROJECTS), {
    folds: buildBoardFolds({
      saved: { foldedLaneIds: foldedLaneId === undefined ? [] : [foldedLaneId] },
    }),
    openedCellIds: new Set(),
    openedStackIds: new Set(),
    stackCandidates: [],
  }).find((each) => each.lane.id === laneId)!;
  return buildDropMove({
    movingCard: cards.find((card) => card.id === movingCardId)!,
    lane,
    stage,
    beforeCardId,
    listedInitiativeIds: new Set(),
    ...(followerIds === undefined ? {} : { followerIds }),
  });
};

/** Returns the move that dropping `movingCardId` on a lane asks for, with the arguments of `buildDrop`. */
const dropOn = (...args: Parameters<typeof buildDrop>) => buildDrop(...args).move;

describe("buildDropMove", () => {
  it("computes stage, project, and afterTaskId for same-lane, cross-lane, folded, crowded, and failed-card drops", () => {
    expect(dropOn("a", "storefront", "building", null)).toEqual({
      taskId: "a",
      stage: "building",
      afterTaskId: "d",
    });
    expect(dropOn("a", "storefront", "building", "d")).toEqual({
      taskId: "a",
      stage: "building",
      afterTaskId: null,
    });
    expect(dropOn("a", "storefront", "exploring", "c")).toEqual({
      taskId: "a",
      afterTaskId: "b",
    });
    expect(dropOn("a", "storefront", "exploring", "c")).not.toHaveProperty("stage");
    expect(dropOn("a", "storefront", "building", "d")).toHaveProperty("stage", "building");
    expect(buildDrop("a", "storefront", "exploring", "c").targetStage).toBe("exploring");

    const samePlace = dropOn("b", "storefront", "exploring", "c");
    expect(listIds(applyCardMove(buildBoard(...CARDS), samePlace).cards)).toEqual(listIds(CARDS));

    expect(buildDrop("a", "storefront", "building", null)).toMatchObject({
      move: { taskId: "a" },
      targetProjectId: "storefront",
    });
    expect(buildDrop("a", "checkout", "exploring", null).targetProjectId).toBe("checkout");
    expect(buildDrop("a", "no-project", "exploring", null).targetProjectId).toBeNull();

    expect(dropOn("a", "checkout", "exploring", null)).toEqual({
      taskId: "a",
      projectId: "checkout",
      afterTaskId: "e",
    });
    expect(dropOn("a", "no-project", "exploring", "f")).toEqual({
      taskId: "a",
      projectId: null,
      afterTaskId: null,
    });
    expect(dropOn("f", "checkout", "planned", null)).toEqual({
      taskId: "f",
      stage: "planned",
      projectId: "checkout",
      afterTaskId: null,
    });

    const orphan = buildCard("orphan", { projectId: "deleted-project", stage: "exploring" });
    expect(dropOn("orphan", "no-project", "planned", null, { cards: [...CARDS, orphan] })).toEqual({
      taskId: "orphan",
      stage: "planned",
      afterTaskId: null,
    });

    expect(dropOn("a", "checkout", null, null, { foldedLaneId: "checkout" })).toEqual({
      taskId: "a",
      projectId: "checkout",
    });
    expect(buildDrop("a", "checkout", null, null, { foldedLaneId: "checkout" }).targetStage).toBe(
      "exploring",
    );
    expect(dropOn("a", "checkout", "in-review", null, { foldedLaneId: "checkout" })).toEqual({
      taskId: "a",
      stage: "in-review",
      projectId: "checkout",
    });

    const crowded = [
      ...["m1", "m2", "m3", "m4", "m5", "m6"].map((id) =>
        buildCard(id, { projectId: "storefront", stage: "planned" }),
      ),
      buildCard("x", { projectId: "storefront", stage: "exploring" }),
    ];
    expect(dropOn("x", "storefront", "planned", null, { cards: crowded })).toEqual({
      taskId: "x",
      stage: "planned",
      afterTaskId: "m4",
    });

    const withFailure = [
      buildCard("p", { projectId: "storefront", stage: "planned" }),
      buildCard("q", { projectId: "storefront", stage: "planned" }),
      buildCard("r", { projectId: "storefront", stage: "planned", failure: FAILURE }),
      buildCard("x", { projectId: "storefront", stage: "exploring" }),
    ];
    expect(dropOn("x", "storefront", "planned", "q", { cards: withFailure })).toEqual({
      taskId: "x",
      stage: "planned",
      afterTaskId: "p",
    });
  });

  it("changes only stage when dropping on outside-place lanes, including folded and multi-card drops", () => {
    const board = {
      ...buildBoard(
        buildCard("a", { projectId: "storefront", contextRefs: ["acme:project:returns"] }),
        buildCard("b", {
          projectId: "storefront",
          stage: "building",
          contextRefs: ["acme:project:returns"],
        }),
        buildCard("c", { projectId: "checkout", stage: "building" }),
        buildCard("d", { projectId: "storefront", stage: "building" }),
      ),
      places: [buildPlace("acme:project:returns", "Returns at the depots")],
      groupings: [{ kind: "acme/project", caption: "Acme project" }],
    };
    const dropOnOutside = (laneId: string, beforeCardId: string | null, folded = false) => {
      const lane = arrangeLanes(groupBoardByContext(board, "acme/project"), {
        folds: buildBoardFolds({ saved: { foldedLaneIds: folded ? [laneId] : [] } }),
        openedCellIds: new Set(),
        openedStackIds: new Set(),
        stackCandidates: [],
      }).find((each) => each.lane.id === laneId)!;
      return buildDropMove({
        movingCard: board.cards[0]!,
        lane,
        stage: "building",
        beforeCardId,
        listedInitiativeIds: new Set(),
      });
    };

    for (const [label, laneId, beforeCardId] of [
      ["a place", "place:acme:project:returns", "b"],
      ["a place, with no slot", "place:acme:project:returns", null],
      ["the lane for Tasks under none", "none:acme/project", null],
    ] as const) {
      expect(dropOnOutside(laneId, beforeCardId), label).toEqual({
        move: { taskId: "a", stage: "building" },
        targetStage: "building",
      });
    }

    expect(dropOnOutside("place:acme:project:returns", null, true).move).toEqual({
      taskId: "a",
      stage: "building",
    });

    const drop = dropOnOutside("place:acme:project:returns", null);
    const settled = settleGroupDrop(board, PROJECTS, drop, [board.cards[1]!, board.cards[2]!]);
    expect(settled).toEqual({
      kind: "send",
      moves: [{ taskId: "a", stage: "building" }, { taskId: "b" }, { taskId: "c" }],
    });
    const movedGroup = (settled as { moves: readonly CardMove[] }).moves.reduce(
      applyCardMove,
      board,
    );
    expect(Object.fromEntries(movedGroup.cards.map((card) => [card.id, card.projectId]))).toEqual({
      a: "storefront",
      b: "storefront",
      c: "checkout",
      d: "storefront",
    });

    const movedSingle = applyCardMove(board, dropOnOutside("place:acme:project:returns", "b").move);
    expect(movedSingle.cards.find((card) => card.id === "a")?.projectId).toBe("storefront");
    expect(listIds(movedSingle.cards)).toEqual(["b", "c", "d", "a"]);
  });
});

describe("dropping several cards and buildFollowerMoves", () => {
  const dropGroup = (
    leadId: string,
    followerIds: readonly string[],
    laneId: string,
    stage: BoardStage,
    beforeCardId: string | null,
    options: { foldedLaneId?: string } = {},
  ) => {
    const drop = buildDrop(leadId, laneId, stage, beforeCardId, { ...options, followerIds });
    const followers = followerIds.map((id) => CARDS.find((card) => card.id === id)!);
    const settled = settleGroupDrop({ cards: CARDS }, PROJECTS, drop, followers);
    if (settled.kind === "refuse") throw new Error(settled.reason);
    const after = settled.moves.reduce(applyCardMove, buildBoard(...CARDS));
    return {
      settled,
      cell: listIds(
        after.cards.filter(
          (card) => card.stage === stage && (card.projectId ?? null) === drop.targetProjectId,
        ),
      ),
    };
  };

  it("chains follower moves across same/cross-project, no-project, and folded lanes", () => {
    expect(dropOn("d", "storefront", "exploring", "c", { followerIds: ["b"] })).toEqual({
      taskId: "d",
      stage: "exploring",
      afterTaskId: "a",
    });

    const { settled: ordered, cell } = dropGroup("a", ["c", "e"], "storefront", "building", null);
    expect(ordered.moves.map((move) => move.afterTaskId)).toEqual(["d", "a", "c"]);
    expect(cell).toEqual(["d", "a", "c", "e"]);

    expect(dropGroup("e", ["a", "f"], "checkout", "planned", null).settled.moves).toEqual([
      { taskId: "e", stage: "planned", afterTaskId: null },
      { taskId: "a", stage: "planned", projectId: "checkout", afterTaskId: "e" },
      { taskId: "f", stage: "planned", projectId: "checkout", afterTaskId: "a" },
    ]);

    expect(dropGroup("d", ["a", "e"], "storefront", "building", null).settled.moves).toEqual([
      { taskId: "d", afterTaskId: null },
      { taskId: "a", stage: "building", afterTaskId: "d" },
      { taskId: "e", stage: "building", projectId: "storefront", afterTaskId: "a" },
    ]);

    expect(dropGroup("f", ["a"], "no-project", "planned", null).settled.moves[1]).toEqual({
      taskId: "a",
      stage: "planned",
      projectId: null,
      afterTaskId: "f",
    });

    const folded = dropGroup("a", ["b", "c"], "checkout", "planned", null, {
      foldedLaneId: "checkout",
    }).settled;
    expect(folded.moves.map((move) => move.afterTaskId)).toEqual([undefined, undefined, undefined]);
    expect(folded.moves.map((move) => move.taskId)).toEqual(["a", "b", "c"]);

    expect(
      buildFollowerMoves({ move: { taskId: "a", stage: "planned" }, targetProjectId: null }, []),
    ).toEqual([]);
    expect(
      buildFollowerMoves({ move: { taskId: "a", stage: "building" } }, [CARDS[3]!, CARDS[1]!]),
    ).toEqual([{ taskId: "d" }, { taskId: "b", stage: "building" }]);
  });

  it("handles vanished followers, vanished lead, and vanished anchor notes when settling group drops", () => {
    const dropWithFollowers = buildDrop("a", "storefront", "building", null, {
      followerIds: ["b", "c"],
    });
    expect(
      settleGroupDrop(
        { cards: CARDS.filter((card) => card.id !== "c") },
        PROJECTS,
        dropWithFollowers,
        [CARDS[1]!, CARDS[2]!],
      ),
    ).toEqual({
      kind: "send",
      moves: [
        { taskId: "a", stage: "building", afterTaskId: "d" },
        { taskId: "b", stage: "building", afterTaskId: "a" },
      ],
      note: "1 of the selected Tasks had left the board, so it was not moved.",
    });

    const singleDrop = buildDrop("a", "storefront", "building", null);
    expect(
      settleGroupDrop({ cards: CARDS.filter((card) => card.id !== "a") }, PROJECTS, singleDrop, [
        CARDS[1]!,
      ]),
    ).toEqual({
      kind: "refuse",
      reason: "The Task has left the board, so it was not moved.",
    });

    expect(
      settleGroupDrop({ cards: CARDS.filter((card) => card.id !== "d") }, PROJECTS, singleDrop, [
        CARDS[1]!,
      ]),
    ).toMatchObject({
      kind: "send",
      moves: [
        { taskId: "a", afterTaskId: null },
        { taskId: "b", afterTaskId: "a" },
      ],
      note: "The card it followed has gone, so it went last in that stage.",
    });
  });
});

describe("buildDropMove with Initiatives", () => {
  const PLATFORM = { id: "platform", name: "Platform", hue: 245 as const, projectId: "storefront" };
  const LAUNCH = { id: "launch", name: "Spring launch", hue: 150 as const };
  const INITIATIVES = [PLATFORM, LAUNCH];
  const LISTED = new Set(INITIATIVES.map((initiative) => initiative.id));

  const cards = [
    buildCard("loose", { projectId: "storefront" }),
    buildCard("other", { projectId: "checkout", stage: "planned" }),
    buildCard("on-platform", { projectId: "storefront", initiativeId: "platform" }),
    buildCard("on-platform-2", { projectId: "storefront", initiativeId: "platform" }),
    buildCard("on-launch", { projectId: "checkout", initiativeId: "launch", stage: "building" }),
    buildCard("on-closed", { projectId: "storefront", initiativeId: "closed-one" }),
  ];
  const board = { ...buildBoard(...cards), initiativeDoneCounts: {} };

  const dropOnLane = (
    lanes: readonly ArrangedLane[],
    movingCardId: string,
    laneId: string,
    stage: BoardStage | null,
    followerIds?: readonly string[],
  ) =>
    buildDropMove({
      movingCard: cards.find((card) => card.id === movingCardId)!,
      lane: lanes.find((each) => each.lane.id === laneId)!,
      stage,
      beforeCardId: null,
      listedInitiativeIds: LISTED,
      ...(followerIds === undefined ? {} : { followerIds }),
    });

  const onTop = arrangeTestBoard(board, { projects: PROJECTS, initiatives: INITIATIVES }).everyLane;
  const byInitiative = arrangeTestBoard(board, {
    projects: PROJECTS,
    initiatives: INITIATIVES,
    requestedGroupBy: INITIATIVE_FACET_ID,
  }).everyLane;

  it("sets Initiative and stage on Initiative rows and lanes without setting project or place", () => {
    const cases = [
      [
        "a row, at a stage",
        onTop,
        "loose",
        "initiative-row:platform",
        "building",
        { taskId: "loose", stage: "building", initiativeId: "platform" },
      ],
      [
        "a row, keeping the stage",
        onTop,
        "loose",
        "initiative-row:platform",
        null,
        { taskId: "loose", initiativeId: "platform" },
      ],
      [
        "another row",
        onTop,
        "on-launch",
        "initiative-row:platform",
        "building",
        { taskId: "on-launch", initiativeId: "platform" },
      ],
      [
        "its own row, at another stage",
        onTop,
        "on-platform",
        "initiative-row:platform",
        "planned",
        { taskId: "on-platform", stage: "planned" },
      ],
      [
        "its own row, at its own stage",
        onTop,
        "on-platform",
        "initiative-row:platform",
        "exploring",
        { taskId: "on-platform" },
      ],
      [
        "a lane of Group by Initiative",
        byInitiative,
        "loose",
        "initiative:launch",
        "planned",
        { taskId: "loose", stage: "planned", initiativeId: "launch" },
      ],
      [
        "a card of a closed Initiative",
        onTop,
        "on-closed",
        "initiative-row:launch",
        null,
        { taskId: "on-closed", initiativeId: "launch" },
      ],
    ] as const;

    for (const [label, lanes, id, laneId, stage, move] of cases) {
      const drop = dropOnLane(lanes, id, laneId, stage);
      expect(drop.move, label).toEqual(move);
      expect(drop.targetProjectId, label).toBeUndefined();
    }
  });

  it("clears listed Initiatives on Project or No-initiative lanes, preserves closed ones, and propagates to followers", () => {
    const clearCases = [
      [
        "a Project lane, from a row",
        onTop,
        "on-launch",
        "storefront",
        {
          taskId: "on-launch",
          stage: "exploring",
          projectId: "storefront",
          initiativeId: null,
          afterTaskId: "on-closed",
        },
      ],
      [
        "Not in an initiative, from a row",
        byInitiative,
        "on-platform",
        NO_INITIATIVE_LANE_ID,
        { taskId: "on-platform", initiativeId: null },
      ],
      [
        "Not in an initiative, from a closed Initiative",
        byInitiative,
        "on-closed",
        NO_INITIATIVE_LANE_ID,
        { taskId: "on-closed" },
      ],
    ] as const;

    for (const [label, lanes, id, laneId, move] of clearCases) {
      const drop = dropOnLane(lanes, id, laneId, "exploring");
      expect(drop.move, label).toMatchObject(move);
      if (laneId === NO_INITIATIVE_LANE_ID) expect(drop.move, label).toEqual(move);
    }

    const closedOnProject = dropOnLane(onTop, "on-closed", "checkout", "exploring");
    expect(closedOnProject.move).not.toHaveProperty("initiativeId");
    expect(closedOnProject.move).toMatchObject({ projectId: "checkout" });

    expect(dropOnLane(onTop, "loose", "checkout", "exploring").move).not.toHaveProperty(
      "initiativeId",
    );
    expect(dropOnLane(onTop, "loose", "storefront", "planned").move).not.toHaveProperty(
      "initiativeId",
    );

    const dropToLaunch = dropOnLane(byInitiative, "loose", "initiative:launch", "building", [
      "on-platform",
      "on-launch",
      "on-closed",
    ]);
    expect(
      buildFollowerMoves(
        dropToLaunch,
        ["on-platform", "on-launch", "on-closed"].map((id) => cards.find((c) => c.id === id)!),
      ),
    ).toEqual([
      { taskId: "on-platform", stage: "building", initiativeId: "launch" },
      { taskId: "on-launch" },
      { taskId: "on-closed", stage: "building", initiativeId: "launch" },
    ]);

    const dropToProject = dropOnLane(onTop, "on-launch", "storefront", "exploring", [
      "on-platform",
      "on-closed",
    ]);
    const [platform, closed] = buildFollowerMoves(
      dropToProject,
      ["on-platform", "on-closed"].map((id) => cards.find((c) => c.id === id)!),
    );
    expect(platform).toMatchObject({ taskId: "on-platform", initiativeId: null });
    expect(closed).not.toHaveProperty("initiativeId");
  });
});

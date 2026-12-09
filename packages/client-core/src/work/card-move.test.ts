/**
 * Tests moving a card before the controller answers: the projection over the
 * board, pending moves applied again, where a card stood, which card a drop
 * follows in stored order, and which stage a key moves a card to, and what a drop becomes on a board
 * that changed under it.
 */
import { describe, expect, it } from "vitest";
import type { WorkBoard } from "@hercule/contract";
import {
  type CardMove,
  applyCardMove,
  buildMoveToPlacement,
  buildRestoreMove,
  isSamePlacement,
  chooseAfterTaskId,
  CARD_NOT_EXACT_NOTE,
  chooseTargetStage,
  readPlacement,
  reapplyCardMoves,
  settleDropMove,
  withoutStageCause,
} from "./card-move";
import { buildBoard, buildCard, FAILURE, listIds } from "./cards.testing";
import { buildLanes } from "./lanes";

const PROJECTS = [
  { id: "depots", name: "Depot returns" },
  { id: "pricing", name: "Pricing rules" },
];

/** Depot returns: Exploring a, b, c; Building d. Pricing rules, Exploring e. One loose card f. */
const BOARD: WorkBoard = buildBoard(
  buildCard("a", { projectId: "depots", boardRank: "1" }),
  buildCard("b", { projectId: "depots", boardRank: "2" }),
  buildCard("c", { projectId: "depots", boardRank: "3" }),
  buildCard("d", { projectId: "depots", stage: "building", boardRank: "1" }),
  buildCard("e", { projectId: "pricing", boardRank: "1" }),
  buildCard("f", { boardRank: "1" }),
);

/** Returns the ids of the cards of one cell of the lanes, as the screen would draw the board. */
const readCell = (board: WorkBoard, laneId: string, stage: string): readonly string[] => {
  const lane = buildLanes(board, PROJECTS).find((other) => other.id === laneId);
  return listIds(lane?.cells.find((cell) => cell.stage === stage)?.cards ?? []);
};

describe("applyCardMove", () => {
  it("reorders a card within its own cell, keeps boardRank, and leaves input unchanged", () => {
    const cases = [
      ["after a card of its own cell", { afterTaskId: "b" }, ["a", "b", "x", "c"]],
      ["first, for null", { afterTaskId: null }, ["x", "a", "b", "c"]],
      ["after the last card", { afterTaskId: "c" }, ["a", "b", "c", "x"]],
    ] as const;
    for (const [label, move, expected] of cases) {
      const board = buildBoard(
        buildCard("a", { projectId: "depots" }),
        buildCard("x", { projectId: "depots" }),
        buildCard("b", { projectId: "depots" }),
        buildCard("c", { projectId: "depots" }),
      );
      expect(
        readCell(applyCardMove(board, { taskId: "x", ...move }), "depots", "exploring"),
        label,
      ).toEqual(expected);
    }

    const before = listIds(BOARD.cards);
    const moved = applyCardMove(BOARD, { taskId: "a", afterTaskId: "c" });
    expect(moved.cards.find((card) => card.id === "a")?.boardRank).toBe("1");
    expect(listIds(BOARD.cards)).toEqual(before);
  });

  it("moves a card across stages and projects, fills empty cells, and drops stageCause only on stage change", () => {
    const after = applyCardMove(BOARD, { taskId: "a", stage: "building", afterTaskId: "d" });
    expect(readCell(after, "depots", "building")).toEqual(["d", "a"]);
    expect(readCell(after, "depots", "exploring")).toEqual(["b", "c"]);
    const first = applyCardMove(BOARD, { taskId: "a", stage: "building", afterTaskId: null });
    expect(readCell(first, "depots", "building")).toEqual(["a", "d"]);
    const last = applyCardMove(BOARD, { taskId: "a", stage: "building" });
    expect(readCell(last, "depots", "building")).toEqual(["d", "a"]);

    const planned = applyCardMove(BOARD, { taskId: "a", stage: "planned" }).cards.find(
      (card) => card.id === "a",
    );
    expect(planned).toEqual({ ...BOARD.cards[0], stage: "planned" });

    const cause = {
      kind: "fact" as const,
      factId: 4,
      ref: "github:pull-request:6221",
      text: "Pull request #6221 merged",
    };
    const withCause = buildBoard(
      buildCard("a", { projectId: "depots", stage: "landed", stageCause: cause }),
      buildCard("b", { projectId: "depots", stage: "landed" }),
    );
    expect(
      applyCardMove(withCause, { taskId: "a", stage: "building" }).cards.find(
        (card) => card.id === "a",
      ),
    ).not.toHaveProperty("stageCause");
    expect(
      applyCardMove(withCause, { taskId: "a", afterTaskId: "b" }).cards.find(
        (card) => card.id === "a",
      )?.stageCause,
    ).toEqual(cause);

    const toPricing = applyCardMove(BOARD, { taskId: "a", projectId: "pricing" });
    expect(readCell(toPricing, "pricing", "exploring")).toEqual(["e", "a"]);
    const toNone = applyCardMove(BOARD, { taskId: "a", projectId: null });
    expect(readCell(toNone, "no-project", "exploring")).toEqual(["f", "a"]);
    expect(toNone.cards.find((card) => card.id === "a")).not.toHaveProperty("projectId");

    const intoEmpty = applyCardMove(BOARD, { taskId: "a", stage: "landed", afterTaskId: null });
    expect(readCell(intoEmpty, "depots", "landed")).toEqual(["a"]);
  });

  it("returns the board unchanged for no-op and invalid moves", () => {
    const cases: ReadonlyArray<readonly [string, CardMove]> = [
      ["the card is gone", { taskId: "gone", stage: "planned" }],
      ["the card it follows is gone", { taskId: "a", afterTaskId: "gone" }],
      ["the card it follows is in another cell", { taskId: "a", afterTaskId: "d" }],
      ["it follows itself", { taskId: "a", afterTaskId: "a" }],
      ["it stays in its cell and names no place", { taskId: "a" }],
      ["it names its own cell and no place", { taskId: "a", stage: "exploring" }],
    ];
    for (const [label, move] of cases) {
      expect(applyCardMove(BOARD, move), label).toBe(BOARD);
    }
  });
});

describe("reapplyCardMoves", () => {
  it("applies pending moves in order, skips stale moves, and returns input for empty moves", () => {
    const chained = reapplyCardMoves(BOARD, [
      { taskId: "a", afterTaskId: "c" },
      { taskId: "b", afterTaskId: null },
    ]);
    expect(readCell(chained, "depots", "exploring")).toEqual(["b", "c", "a"]);

    const fresh = buildBoard(...BOARD.cards.filter((card) => card.id !== "b"));
    const board = reapplyCardMoves(fresh, [
      { taskId: "b", stage: "planned" },
      { taskId: "a", afterTaskId: "c" },
      { taskId: "c", afterTaskId: "gone" },
    ]);
    expect(readCell(board, "depots", "exploring")).toEqual(["c", "a"]);

    expect(reapplyCardMoves(BOARD, [])).toBe(BOARD);
  });
});

describe("readPlacement and buildRestoreMove", () => {
  it("reads placements and builds exact, fallback, first-card, and missing restore moves", () => {
    expect(readPlacement(BOARD, "b")).toEqual({
      taskId: "b",
      stage: "exploring",
      projectId: "depots",
      initiativeId: null,
      afterTaskId: "a",
    });
    expect(readPlacement(BOARD, "a")).toMatchObject({ afterTaskId: null });
    expect(readPlacement(BOARD, "f")).toMatchObject({ projectId: null, afterTaskId: null });
    expect(readPlacement(BOARD, "gone")).toBeUndefined();

    const placementB = readPlacement(BOARD, "b")!;
    const moved = applyCardMove(BOARD, { taskId: "b", stage: "building" });
    const restore = buildRestoreMove(moved, placementB)!;
    expect(restore.exact).toBe(true);
    expect(readCell(applyCardMove(moved, restore.move), "depots", "exploring")).toEqual([
      "a",
      "b",
      "c",
    ]);

    const within = applyCardMove(BOARD, { taskId: "b", afterTaskId: "c" });
    const back = buildRestoreMove(within, placementB)!;
    expect(readCell(applyCardMove(within, back.move), "depots", "exploring")).toEqual([
      "a",
      "b",
      "c",
    ]);

    const anchorLeft = applyCardMove(applyCardMove(BOARD, { taskId: "b", afterTaskId: "c" }), {
      taskId: "a",
      stage: "planned",
    });
    const fallback = buildRestoreMove(anchorLeft, placementB)!;
    expect(fallback.exact).toBe(false);
    expect(fallback.move).toMatchObject({ afterTaskId: "c" });

    const placementA = readPlacement(BOARD, "a")!;
    const movedA = applyCardMove(BOARD, { taskId: "a", afterTaskId: "c" });
    expect(buildRestoreMove(movedA, placementA)).toMatchObject({
      exact: true,
      move: { afterTaskId: null },
    });

    expect(
      buildRestoreMove(buildBoard(...BOARD.cards.filter((card) => card.id !== "a")), placementA),
    ).toBeUndefined();
  });
});

describe("chooseAfterTaskId", () => {
  // Stored order. f1 and f2 have failed, so the screen draws f1, f2, a, b, c.
  const STORED = [
    buildCard("a"),
    buildCard("f1", { failure: FAILURE }),
    buildCard("b"),
    buildCard("f2", { failure: FAILURE }),
    buildCard("c"),
  ];

  it("chooses the stored predecessor for normal, failed, only-failed, empty, and missing targets", () => {
    const normalCases = [
      ["before a card that is not failed", "b", "f1"],
      ["before the first card that is not failed", "a", null],
      ["at the end", null, "c"],
      ["before the last card", "c", "f2"],
      ["dropped on floating failed f1", "f1", null],
      ["dropped on floating failed f2", "f2", null],
      ["missing following card treated as end", "gone", "c"],
    ] as const;
    for (const [label, nextVisibleCardId, expected] of normalCases) {
      expect(
        chooseAfterTaskId({ storedCell: STORED, nextVisibleCardId, movingCardFailed: false }),
        label,
      ).toBe(expected);
    }

    expect(
      chooseAfterTaskId({ storedCell: STORED, nextVisibleCardId: "f2", movingCardFailed: true }),
    ).toBe("b");
    expect(
      chooseAfterTaskId({ storedCell: STORED, nextVisibleCardId: "f1", movingCardFailed: true }),
    ).toBe("a");

    const onlyFailed = [
      buildCard("f1", { failure: FAILURE }),
      buildCard("f2", { failure: FAILURE }),
    ];
    expect(
      chooseAfterTaskId({
        storedCell: onlyFailed,
        nextVisibleCardId: "f1",
        movingCardFailed: false,
      }),
    ).toBe("f2");

    expect(
      chooseAfterTaskId({ storedCell: [], nextVisibleCardId: null, movingCardFailed: false }),
    ).toBeNull();
  });
});

describe("chooseTargetStage", () => {
  it("computes the target stage for shift and pick changes", () => {
    const cases = [
      ["exploring", { kind: "shift-stage", direction: 1 }, "planned"],
      ["building", { kind: "shift-stage", direction: -1 }, "planned"],
      ["exploring", { kind: "shift-stage", direction: -1 }, undefined],
      ["landed", { kind: "shift-stage", direction: 1 }, undefined],
      ["building", { kind: "pick-stage", stage: "landed" }, "landed"],
      ["building", { kind: "pick-stage", stage: "building" }, undefined],
    ] as const;
    for (const [stage, change, expected] of cases) {
      expect(chooseTargetStage({ stage }, change), `${stage} ${JSON.stringify(change)}`).toBe(
        expected,
      );
    }
  });
});

describe("settleDropMove", () => {
  const withoutCard = (id: string): WorkBoard =>
    buildBoard(...BOARD.cards.filter((card) => card.id !== id));

  /** Settles `move`, a drop on the lane of `targetProjectId` (`null` for No project). */
  const settle = (
    board: WorkBoard,
    move: CardMove,
    targetProjectId: string | null,
    projects = PROJECTS,
  ) => settleDropMove(board, projects, { move, targetProjectId });

  it("sends valid drops as-is and falls back with a note when the anchor moved or vanished", () => {
    const direct = { taskId: "a", stage: "building" as const, afterTaskId: "d" };
    expect(settle(BOARD, direct, "depots")).toEqual({ kind: "send", move: direct });

    for (const afterTaskId of [null, undefined]) {
      const move = {
        taskId: "a",
        stage: "building" as const,
        ...(afterTaskId === undefined ? {} : { afterTaskId }),
      };
      expect(settle(BOARD, move, "depots")).toEqual({ kind: "send", move });
    }

    const boardWithoutC = withoutCard("c");
    const anchorLeft = settle(
      boardWithoutC,
      { taskId: "d", stage: "exploring", afterTaskId: "c" },
      "depots",
    );
    expect(anchorLeft).toEqual({
      kind: "send",
      move: { taskId: "d", stage: "exploring", afterTaskId: "b" },
      note: CARD_NOT_EXACT_NOTE,
    });
    if (anchorLeft.kind !== "send") throw new Error("expected a move");
    expect(readCell(applyCardMove(boardWithoutC, anchorLeft.move), "depots", "exploring")).toEqual([
      "a",
      "b",
      "d",
    ]);

    expect(
      settle(BOARD, { taskId: "a", stage: "building", afterTaskId: "b" }, "depots"),
    ).toMatchObject({ move: { afterTaskId: "d" }, note: CARD_NOT_EXACT_NOTE });

    expect(
      settle(withoutCard("d"), { taskId: "a", stage: "building", afterTaskId: "d" }, "depots"),
    ).toMatchObject({ move: { afterTaskId: null }, note: CARD_NOT_EXACT_NOTE });

    // b is in the Depot returns lane, not in Pricing rules.
    expect(
      settle(
        BOARD,
        { taskId: "a", stage: "exploring", projectId: "pricing", afterTaskId: "b" },
        "pricing",
      ),
    ).toMatchObject({ move: { afterTaskId: "e" }, note: CARD_NOT_EXACT_NOTE });
  });

  it("refuses drops when the Task or target Project has left", () => {
    expect(
      settle(withoutCard("a"), { taskId: "a", stage: "building", afterTaskId: "d" }, "depots"),
    ).toEqual({
      kind: "refuse",
      reason: "The Task has left the board, so it was not moved.",
    });

    expect(
      settle(
        BOARD,
        { taskId: "a", stage: "exploring", projectId: "pricing", afterTaskId: null },
        "pricing",
        [PROJECTS[0]!],
      ),
    ).toEqual({
      kind: "refuse",
      reason: "The Project it was dropped on has gone, so the card was not moved.",
    });

    const board = buildBoard(buildCard("x", { projectId: "depots", boardRank: "1" }));
    expect(
      settle(board, { taskId: "x", stage: "exploring", afterTaskId: "y" }, "depots", []),
    ).toEqual({
      kind: "refuse",
      reason: "The Project it was dropped on has gone, so the card was not moved.",
    });
  });
});

describe("withoutStageCause", () => {
  it("takes the cause away and keeps everything else", () => {
    const cause = {
      kind: "fact" as const,
      factId: 4,
      ref: "github:pull-request:6221",
      text: "Pull request #6221 merged",
    };
    const card = buildCard("a", { stage: "landed", stageCause: cause });

    const cleared = withoutStageCause(card);

    expect(cleared).not.toHaveProperty("stageCause");
    expect(cleared).toMatchObject({ id: "a", stage: "landed" });
    expect(withoutStageCause(buildCard("b"))).toEqual(buildCard("b"));
  });
});

describe("moving a card between Initiatives", () => {
  const onPlatform = buildBoard(
    buildCard("a", { projectId: "depots", initiativeId: "platform" }),
    buildCard("b", { projectId: "depots" }),
    buildCard("c", { projectId: "depots" }),
  );
  const find = (board: WorkBoard, id: string) => board.cards.find((card) => card.id === id)!;

  it("applies Initiative moves in place, across stages, and ignores no-ops", () => {
    const cases = [
      ["puts a card on an Initiative", "b", { initiativeId: "launch" }, "launch"],
      ["takes a card off its Initiative with null", "a", { initiativeId: null }, undefined],
      ["moves a card between Initiatives", "a", { initiativeId: "launch" }, "launch"],
      [
        "keeps the Initiative when the move names none",
        "a",
        { stage: "building" as const },
        "platform",
      ],
    ] as const;
    for (const [label, id, move, expected] of cases) {
      expect(find(applyCardMove(onPlatform, { taskId: id, ...move }), id).initiativeId, label).toBe(
        expected,
      );
    }

    const inPlace = applyCardMove(onPlatform, { taskId: "a", initiativeId: "launch" });
    expect(listIds(inPlace.cards)).toEqual(["a", "b", "c"]);
    expect(inPlace).not.toBe(onPlatform);

    expect(applyCardMove(onPlatform, { taskId: "a", initiativeId: "platform" })).toBe(onPlatform);

    const movedStage = applyCardMove(onPlatform, {
      taskId: "a",
      stage: "building",
      initiativeId: "launch",
    });
    expect(find(movedStage, "a")).toMatchObject({ stage: "building", initiativeId: "launch" });
  });

  it("tracks, restores, and compares placements by Initiative", () => {
    const placementA = readPlacement(onPlatform, "a")!;
    expect(placementA.initiativeId).toBe("platform");

    const movedA = applyCardMove(onPlatform, { taskId: "a", initiativeId: "launch" });
    const restoreA = buildRestoreMove(movedA, placementA)!;
    expect(restoreA.move).toMatchObject({ initiativeId: "platform" });
    expect(find(applyCardMove(movedA, restoreA.move), "a").initiativeId).toBe("platform");

    const placementB = readPlacement(onPlatform, "b")!;
    const movedB = applyCardMove(onPlatform, { taskId: "b", initiativeId: "launch" });
    const restoreB = buildRestoreMove(movedB, placementB)!;
    expect(restoreB.move).toMatchObject({ initiativeId: null });
    expect(find(applyCardMove(movedB, restoreB.move), "b").initiativeId).toBeUndefined();

    const movedStage = applyCardMove(onPlatform, { taskId: "a", stage: "building" });
    expect(buildRestoreMove(movedStage, placementA)?.move).not.toHaveProperty("initiativeId");

    const ended = buildBoard(...onPlatform.cards.filter((card) => card.id !== "a"));
    expect(buildMoveToPlacement(ended, placementA).move).not.toHaveProperty("initiativeId");

    expect(isSamePlacement(placementA, { ...placementA })).toBe(true);
    expect(isSamePlacement(placementA, { ...placementA, initiativeId: null })).toBe(false);
    expect(isSamePlacement(placementA, { ...placementA, afterTaskId: "z" })).toBe(false);
  });
});

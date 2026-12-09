/**
 * Tests a card that ends and a card that returns, before the controller
 * answers: the board without the card, the board with it back in its exact
 * place, pending changes applied again in order, and the words of the undo
 * line.
 */
import { describe, expect, it } from "vitest";
import type { WorkBoard } from "@hercule/contract";
import {
  applyCardChange,
  applyCardEnd,
  applyCardReturn,
  describeCardEnd,
  describeCardEndFailure,
  reapplyCardChanges,
} from "./card-change";
import { buildMoveToPlacement, readPlacement } from "./card-move";
import { buildBoard, buildCard, listIds } from "./cards.testing";

/** Depot returns: Exploring a, b, c. Pricing rules: Exploring e. */
const BOARD: WorkBoard = buildBoard(
  buildCard("a", { projectId: "depots", boardRank: "1" }),
  buildCard("b", { projectId: "depots", boardRank: "2" }),
  buildCard("c", { projectId: "depots", boardRank: "3" }),
  buildCard("e", { projectId: "pricing", boardRank: "1" }),
);

/** Returns the ids of the cards of the Depot returns cell, in order. */
const readDepotCell = (board: WorkBoard): readonly string[] =>
  listIds(board.cards.filter((card) => card.projectId === "depots"));

describe("card end, return, and replay", () => {
  it("ends a card and returns it to its exact or fallback place, ignoring no-ops", () => {
    expect(listIds(applyCardEnd(BOARD, "b", "done").cards)).toEqual(["a", "c", "e"]);
    expect(applyCardEnd(BOARD, "gone", "done")).toBe(BOARD);

    for (const [label, id] of [
      ["in the middle of its cell", "b"],
      ["first in its cell", "a"],
      ["last in its cell", "c"],
    ] as const) {
      const card = BOARD.cards.find((each) => each.id === id)!;
      const placement = readPlacement(BOARD, id)!;
      const ended = applyCardEnd(BOARD, id, "done");
      const { move } = buildMoveToPlacement(ended, placement);
      expect(readDepotCell(applyCardReturn(ended, card, "done", move)), label).toEqual([
        "a",
        "b",
        "c",
      ]);
    }

    const cardC = BOARD.cards.find((each) => each.id === "c")!;
    const placementC = readPlacement(BOARD, "c")!;
    const endedBoth = applyCardEnd(applyCardEnd(BOARD, "c", "done"), "b", "done");
    const restore = buildMoveToPlacement(endedBoth, placementC);
    expect(restore.exact).toBe(false);
    expect(restore.move.afterTaskId).toBe("a");
    expect(readDepotCell(applyCardReturn(endedBoth, cardC, "done", restore.move))).toEqual([
      "a",
      "c",
    ]);

    expect(
      applyCardReturn(BOARD, BOARD.cards[0]!, "done", { taskId: "a", afterTaskId: null }),
    ).toBe(BOARD);
  });

  it("reapplies mixed pending changes in order and matches single applyCardChange", () => {
    const b = BOARD.cards.find((each) => each.id === "b")!;
    const result = reapplyCardChanges(BOARD, [
      { kind: "end", card: b, stage: "done" },
      { kind: "move", move: { taskId: "a", afterTaskId: "c" } },
      {
        kind: "return",
        card: b,
        endedAs: "done",
        move: { taskId: "b", stage: "exploring", afterTaskId: "c" },
      },
    ]);
    expect(listIds(result.cards)).toEqual(["c", "b", "a", "e"]);
    expect(reapplyCardChanges(BOARD, [])).toBe(BOARD);

    const change = { kind: "end", card: BOARD.cards[0]!, stage: "dropped" } as const;
    expect(reapplyCardChanges(BOARD, [change])).toEqual(applyCardChange(BOARD, change));
  });

  it("formats end and end-failure wording including title truncation", () => {
    const card = buildCard("a", { title: "Review PR" });
    expect(describeCardEnd(card, "done")).toBe('Marked "Review PR" Done');
    expect(describeCardEnd(card, "dropped")).toBe('Dropped "Review PR"');

    const long = buildCard("a", { title: "Refund emails show the wrong currency for gift cards" });
    expect(describeCardEnd(long, "dropped")).toBe('Dropped "Refund emails show the wrong cu…"');

    expect(describeCardEndFailure(card, "done", "Order is locked.")).toBe(
      'Marking "Review PR" Done did not save, so the card came back: Order is locked. Try again.',
    );
    expect(describeCardEndFailure(card, "dropped", "Could not reach the controller")).toBe(
      'Dropping "Review PR" did not save, so the card came back: Could not reach the controller. Try again.',
    );
  });

  it("updates Initiative Done counts on done end, return, and netting, ignoring dropped or unassigned cards", () => {
    const withInitiatives = {
      ...buildBoard(
        buildCard("on", { initiativeId: "platform", projectId: "depots" }),
        buildCard("off", { projectId: "depots" }),
      ),
      initiativeDoneCounts: { platform: 2 },
    };
    const on = withInitiatives.cards[0]!;

    expect(applyCardEnd(withInitiatives, "on", "done").initiativeDoneCounts).toEqual({
      platform: 3,
    });
    expect(
      applyCardEnd({ ...withInitiatives, initiativeDoneCounts: {} }, "on", "done")
        .initiativeDoneCounts,
    ).toEqual({ platform: 1 });
    expect(applyCardEnd(withInitiatives, "on", "dropped").initiativeDoneCounts).toEqual({
      platform: 2,
    });
    expect(applyCardEnd(withInitiatives, "off", "done").initiativeDoneCounts).toEqual({
      platform: 2,
    });

    const ended = { ...withInitiatives, cards: [withInitiatives.cards[1]!] };
    const move = { taskId: "on", afterTaskId: null };
    expect(applyCardReturn(ended, on, "done", move).initiativeDoneCounts).toEqual({ platform: 1 });
    expect(
      applyCardReturn({ ...ended, initiativeDoneCounts: { platform: 1 } }, on, "done", move)
        .initiativeDoneCounts,
    ).toEqual({});
    expect(applyCardReturn(ended, on, "dropped", move).initiativeDoneCounts).toEqual({
      platform: 2,
    });

    expect(
      reapplyCardChanges(withInitiatives, [
        { kind: "end", card: on, stage: "done" },
        { kind: "return", card: on, endedAs: "done", move },
      ]).initiativeDoneCounts,
    ).toEqual({ platform: 2 });
  });
});

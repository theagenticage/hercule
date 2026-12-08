/**
 * Tests the logical board: how the pending moves, the held answers and the held
 * merges combine over the server board, and that an action which reads it
 * never meets a card that a held merge took off the board.
 */
import { describe, expect, it } from "vitest";
import { buildBoard, buildCard, listIds, QUESTION } from "./cards.testing";
import type { CardChange } from "./card-change";
import { settleGroupDrop } from "./drop-move";
import { buildLogicalBoard, type PendingBoardChanges } from "./logical-board";

const NOTHING_PENDING: PendingBoardChanges = { changes: [], heldAnswers: [], heldMerges: [] };

const A = buildCard("a", { boardRank: "1" });
const B = buildCard("b", { boardRank: "2" });
const C = buildCard("c", { boardRank: "3", openQuestion: QUESTION });
const SERVER = buildBoard(A, B, C);

const MOVE_A_BUILDING: CardChange = { kind: "move", move: { taskId: "a", stage: "building" } };
const ANSWER_C = {
  sessionId: QUESTION.sessionId,
  requestId: QUESTION.requestId,
  answers: { q: "Yes" },
};

describe("buildLogicalBoard", () => {
  it("combines pending moves, ends, held answers, and held merges over the server board", () => {
    const cases: readonly {
      readonly name: string;
      readonly pending: PendingBoardChanges;
      readonly ids: readonly string[];
      readonly hidden: readonly string[];
      readonly check?: (cards: ReturnType<typeof buildLogicalBoard>["board"]["cards"]) => void;
    }[] = [
      { name: "nothing pending", pending: NOTHING_PENDING, ids: ["a", "b", "c"], hidden: [] },
      {
        name: "a pending move",
        pending: { ...NOTHING_PENDING, changes: [MOVE_A_BUILDING] },
        ids: ["b", "c", "a"],
        hidden: [],
        check: (cards) => {
          expect(cards.find((card) => card.id === "a")?.stage).toBe("building");
        },
      },
      {
        name: "a pending end",
        pending: {
          ...NOTHING_PENDING,
          changes: [{ kind: "end", card: B, stage: "done" }],
        },
        ids: ["a", "c"],
        hidden: [],
      },
      {
        name: "a held answer",
        pending: { ...NOTHING_PENDING, heldAnswers: [ANSWER_C] },
        ids: ["a", "b", "c"],
        hidden: [],
        check: (cards) => {
          const answered = cards.find((card) => card.id === "c");
          expect(answered?.openQuestion).toBeUndefined();
          expect(answered).toHaveProperty("heldAnswer");
        },
      },
      {
        name: "a held merge",
        pending: { ...NOTHING_PENDING, heldMerges: [{ taskId: "b" }] },
        ids: ["a", "c"],
        hidden: ["b"],
      },
      {
        name: "a card moved and then merged away",
        pending: { changes: [MOVE_A_BUILDING], heldAnswers: [], heldMerges: [{ taskId: "a" }] },
        ids: ["b", "c"],
        hidden: ["a"],
      },
      {
        name: "a held merge of a Task that is not on the board",
        pending: { ...NOTHING_PENDING, heldMerges: [{ taskId: "gone" }] },
        ids: ["a", "b", "c"],
        hidden: [],
      },
      {
        name: "an answer and a merge together",
        pending: { changes: [], heldAnswers: [ANSWER_C], heldMerges: [{ taskId: "a" }] },
        ids: ["b", "c"],
        hidden: ["a"],
        check: (cards) => {
          expect(cards.find((card) => card.id === "c")?.openQuestion).toBeUndefined();
        },
      },
    ];

    for (const { name, pending, ids, hidden, check } of cases) {
      const logical = buildLogicalBoard(SERVER, pending);
      expect(listIds(logical.board.cards), name).toEqual(ids);
      expect([...logical.hiddenIds], name).toEqual(hidden);
      check?.(logical.board.cards);
    }
  });

  it("preserves untouched references, tracks stage-moved ids, and keeps truncated flag", () => {
    expect(buildLogicalBoard(SERVER, NOTHING_PENDING).board).toBe(SERVER);

    const { board } = buildLogicalBoard(SERVER, {
      changes: [],
      heldAnswers: [ANSWER_C],
      heldMerges: [{ taskId: "a" }],
    });
    expect(board.cards.find((card) => card.id === "b")).toBe(B);

    const reorder: CardChange = { kind: "move", move: { taskId: "b", afterTaskId: null } };
    const { movedIds } = buildLogicalBoard(SERVER, {
      ...NOTHING_PENDING,
      changes: [MOVE_A_BUILDING, reorder],
    });
    expect([...movedIds]).toEqual(["a"]);
    expect(buildLogicalBoard(SERVER, NOTHING_PENDING).movedIds.size).toBe(0);

    const truncated = { ...SERVER, truncated: true };
    expect(
      buildLogicalBoard(truncated, { ...NOTHING_PENDING, heldMerges: [{ taskId: "a" }] }).board
        .truncated,
    ).toBe(true);
  });

  it("settles drops against the logical board without anchoring after a held merge source", () => {
    const cell = (id: string, rank: string) =>
      buildCard(id, { stage: "exploring", boardRank: rank });
    const server = buildBoard(cell("m", "0"), cell("x", "1"), cell("y", "2"), cell("z", "3"));
    const dropAfterWhatLeft = {
      move: { taskId: "m", stage: "exploring" as const, afterTaskId: "w" },
      targetProjectId: null,
    };

    const { board } = buildLogicalBoard(server, {
      ...NOTHING_PENDING,
      heldMerges: [{ taskId: "z" }],
    });
    expect(settleGroupDrop(board, [], dropAfterWhatLeft, [])).toMatchObject({
      kind: "send",
      moves: [{ afterTaskId: "y" }],
    });
    expect(settleGroupDrop(server, [], dropAfterWhatLeft, [])).toMatchObject({
      kind: "send",
      moves: [{ afterTaskId: "z" }],
    });
  });
});

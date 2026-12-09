/** Tests the beads of an Initiative row: their kinds, their order in a cell, tally marks and the rings of Done Tasks. */
import { describe, expect, it } from "vitest";
import type { BoardStage, WorkCard } from "@hercule/contract";
import { buildCard, FAILURE, QUESTION } from "./cards.testing";
import { buildInitiativeLine, MOST_BEADS_BEFORE_TALLY, MOST_TALLY_MARKS } from "./initiative-line";
import { buildLane } from "./lanes";

/** Returns the line of a row holding `cards` and `doneRingCount` rings. */
const lineOf = (cards: readonly WorkCard[], doneRingCount = 0) =>
  buildInitiativeLine(buildLane("row", "Platform", null, cards).cells, doneRingCount);

const beadsAt = (line: ReturnType<typeof lineOf>, stage: BoardStage) =>
  line.cells.find((cell) => cell.stage === stage)!.beads;

describe("buildInitiativeLine", () => {
  it("maps cards to stage beads, orders by severity, and computes reach stage", () => {
    const empty = lineOf([]);
    expect(empty.cells.map((cell) => cell.stage)).toEqual([
      "exploring",
      "planned",
      "building",
      "in-review",
      "landed",
    ]);
    expect(empty.reachStageIndex).toBeNull();

    const kindCases = [
      ["an open card", buildCard("x", { stage: "building" }), "open"],
      ["a card at Landed", buildCard("x", { stage: "landed" }), "landed"],
      [
        "a card at Landed that waits",
        buildCard("x", {
          stage: "landed",
          blockedBy: [{ id: "b", title: "B", stage: "building" }],
          blockedByCount: 1,
        }),
        "blocked",
      ],
      [
        "a blocked card",
        buildCard("x", {
          blockedBy: [{ id: "b", title: "B", stage: "building" }],
          blockedByCount: 1,
        }),
        "blocked",
      ],
      ["a card with a question", buildCard("x", { openQuestion: QUESTION }), "question"],
      ["a failed card", buildCard("x", { failure: FAILURE }), "failed"],
    ] as const;
    for (const [label, card, kind] of kindCases) {
      expect(beadsAt(lineOf([card]), card.stage), label).toEqual([{ taskId: "x", kind }]);
    }

    const blocked = {
      blockedBy: [{ id: "b", title: "B", stage: "building" as const }],
      blockedByCount: 1,
    };
    const ordered = lineOf([
      buildCard("open1"),
      buildCard("blocked", blocked),
      buildCard("question", { openQuestion: QUESTION }),
      buildCard("open2"),
      buildCard("failed", { failure: FAILURE }),
    ]);
    expect(beadsAt(ordered, "exploring").map((bead) => bead.taskId)).toEqual([
      "failed",
      "question",
      "open1",
      "open2",
      "blocked",
    ]);
    expect(lineOf([buildCard("a"), buildCard("b", { stage: "building" })]).reachStageIndex).toBe(2);
  });

  it("switches to tally marks past the threshold, caps drawn marks, and keeps failed beads first", () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, index) => buildCard(`t${String(index)}`));

    expect(lineOf(many(MOST_BEADS_BEFORE_TALLY)).cells[0]?.isTally).toBe(false);
    expect(lineOf(many(MOST_BEADS_BEFORE_TALLY + 1)).cells[0]?.isTally).toBe(true);

    const capped = lineOf(many(MOST_TALLY_MARKS + 7));
    expect(capped.cells[0]?.beads).toHaveLength(MOST_TALLY_MARKS);
    expect(capped.cells[0]?.beadCount).toBe(MOST_TALLY_MARKS + 7);

    const failedInTally = lineOf([...many(12), buildCard("broke", { failure: FAILURE })]);
    expect(failedInTally.cells[0]?.isTally).toBe(true);
    expect(beadsAt(failedInTally, "exploring")[0]).toEqual({ taskId: "broke", kind: "failed" });

    const failedInCapped = lineOf([
      ...many(MOST_TALLY_MARKS + 5),
      buildCard("broke", { failure: FAILURE }),
    ]);
    expect(beadsAt(failedInCapped, "exploring")[0]).toEqual({ taskId: "broke", kind: "failed" });
    expect(beadsAt(failedInCapped, "exploring")).toHaveLength(MOST_TALLY_MARKS);
  });

  it("appends Done Task rings only in Landed, respects tally cap, and keeps failed beads ahead", () => {
    const withRings = lineOf([buildCard("landed", { stage: "landed" })], 2);
    expect(beadsAt(withRings, "landed")).toEqual([
      { taskId: "landed", kind: "landed" },
      { taskId: null, kind: "landed" },
      { taskId: null, kind: "landed" },
    ]);
    expect(withRings.reachStageIndex).toBe(4);

    const onlyRing = lineOf([], 1);
    expect(beadsAt(onlyRing, "landed")).toEqual([{ taskId: null, kind: "landed" }]);
    expect(onlyRing.reachStageIndex).toBe(4);

    const failedWithRings = lineOf([buildCard("broke", { stage: "landed", failure: FAILURE })], 11);
    expect(beadsAt(failedWithRings, "landed")[0]).toEqual({ taskId: "broke", kind: "failed" });
    expect(failedWithRings.cells[4]?.isTally).toBe(true);

    const manyLanded = Array.from({ length: 18 }, (_, index) =>
      buildCard(`l${String(index)}`, { stage: "landed" }),
    );
    const cappedRings = lineOf(manyLanded, 5000);
    expect(beadsAt(cappedRings, "landed")).toHaveLength(MOST_TALLY_MARKS);
    expect(beadsAt(cappedRings, "landed").filter((bead) => bead.taskId === null)).toHaveLength(2);
    expect(cappedRings.cells[4]?.beadCount).toBe(5018);

    expect(beadsAt(lineOf([], 3), "building")).toEqual([]);
  });
});

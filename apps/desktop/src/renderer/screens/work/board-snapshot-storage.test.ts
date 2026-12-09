/** Tests that the board snapshot read back from `localStorage` is trusted only when every part of it is what it should be. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildBoardSnapshot, type BoardSnapshot } from "@hercule/client-core/work";
import { buildBoard, buildCard } from "@hercule/client-core/work/testing";
import {
  buildBoardSnapshotKey,
  readSavedBoardSnapshot,
  writeSavedBoardSnapshot,
} from "./board-snapshot-storage";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

const KEY = buildBoardSnapshotKey("http://controller.test", "noa");

const SNAPSHOT: BoardSnapshot = {
  cards: [
    { id: "a", stage: "in-review", projectId: "depots" },
    {
      id: "b",
      stage: "landed",
      stageCause: {
        kind: "fact",
        factId: 4,
        ref: "github:pull-request:6221",
        text: "Pull request #6221 merged",
      },
    },
  ],
  isTruncated: false,
};

const store = (value: unknown): void => {
  localStorage.setItem(KEY, typeof value === "string" ? value : JSON.stringify(value));
};

describe("the saved board snapshot", () => {
  it("round-trips a valid snapshot, isolates by controller/user key, and ignores storage write failures", () => {
    expect(readSavedBoardSnapshot(KEY)).toBeUndefined();

    writeSavedBoardSnapshot(KEY, SNAPSHOT);
    expect(readSavedBoardSnapshot(KEY)).toEqual(SNAPSHOT);
    expect(
      readSavedBoardSnapshot(buildBoardSnapshotKey("http://controller.test", "river")),
    ).toBeUndefined();
    expect(
      readSavedBoardSnapshot(buildBoardSnapshotKey("http://other.test", "noa")),
    ).toBeUndefined();

    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("The storage is full.");
    });
    expect(() => {
      writeSavedBoardSnapshot(KEY, SNAPSHOT);
    }).not.toThrow();
  });

  it("rejects malformed envelopes, invalid cards/causes, and report causes", () => {
    const invalidValues: readonly unknown[] = [
      "{nope",
      "[1, 2]",
      { isTruncated: false },
      { cards: "a", isTruncated: false },
      { cards: [SNAPSHOT.cards[0], { stage: "landed" }], isTruncated: false },
      { cards: [SNAPSHOT.cards[0], { id: "a", stage: "done" }], isTruncated: false },
      {
        cards: [SNAPSHOT.cards[0], { id: "a", stage: "landed", projectId: 7 }],
        isTruncated: false,
      },
      {
        cards: [
          SNAPSHOT.cards[0],
          { id: "a", stage: "landed", stageCause: { ref: "github:pull-request:6221", text: "m" } },
        ],
        isTruncated: false,
      },
      {
        cards: [
          SNAPSHOT.cards[0],
          {
            id: "a",
            stage: "landed",
            stageCause: { factId: 1.5, ref: "github:pull-request:6221", text: "m" },
          },
        ],
        isTruncated: false,
      },
      {
        cards: [SNAPSHOT.cards[0], { id: "a", stage: "landed", stageCause: "merged" }],
        isTruncated: false,
      },
      {
        cards: [
          {
            id: "b",
            stage: "planned",
            stageCause: { kind: "report", sessionId: "s1", stageRevision: 3, text: "says Planned" },
          },
        ],
        isTruncated: false,
      },
    ];
    for (const value of invalidValues) {
      store(value);
      expect(readSavedBoardSnapshot(KEY)).toBeUndefined();
    }
  });

  it("reads a legacy fact cause stored without a kind as a fact", () => {
    store({
      cards: [
        {
          id: "b",
          stage: "landed",
          stageCause: { factId: 4, ref: "github:pull-request:6221", text: "merged" },
        },
      ],
      isTruncated: false,
    });

    expect(readSavedBoardSnapshot(KEY)?.cards).toEqual([
      {
        id: "b",
        stage: "landed",
        stageCause: { kind: "fact", factId: 4, ref: "github:pull-request:6221", text: "merged" },
      },
    ]);
  });

  it("stores no Thread title for a card placed by a report", () => {
    const board = buildBoard(
      buildCard("b", {
        stage: "planned",
        stageCause: {
          kind: "report",
          sessionId: "s1",
          stageRevision: 3,
          text: "\u201cPricing research\u201d says Planned",
        },
      }),
    );

    writeSavedBoardSnapshot(KEY, buildBoardSnapshot(board));

    expect(localStorage.getItem(KEY)).not.toContain("Pricing research");
    expect(readSavedBoardSnapshot(KEY)?.cards).toEqual([{ id: "b", stage: "planned" }]);
  });

  it("normalizes missing or non-boolean truncation flags to false", () => {
    store({ cards: SNAPSHOT.cards });
    expect(readSavedBoardSnapshot(KEY)?.isTruncated).toBe(false);

    store({ cards: SNAPSHOT.cards, isTruncated: "yes" });
    expect(readSavedBoardSnapshot(KEY)?.isTruncated).toBe(false);

    store({ cards: SNAPSHOT.cards, isTruncated: true });
    expect(readSavedBoardSnapshot(KEY)?.isTruncated).toBe(true);
  });
});

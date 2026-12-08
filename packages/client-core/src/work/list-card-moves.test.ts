/** Tests which cards moved, arrived or left between two reads of the board. */
import { describe, expect, it } from "vitest";
import { buildBoard, buildCard } from "./cards.testing";
import { listCardMoves } from "./list-card-moves";

const MERGED = {
  kind: "fact" as const,
  factId: 4,
  ref: "github:pull-request:6221",
  text: "Pull request #6221 merged",
};

describe("listCardMoves", () => {
  it("reports stage changes with optional cause and ignores reorder or project-only changes", () => {
    expect(
      listCardMoves(
        buildBoard(buildCard("a"), buildCard("b", { stage: "building" })),
        buildBoard(buildCard("b", { stage: "building" }), buildCard("a")),
      ),
    ).toEqual([]);

    for (const [label, card, expected] of [
      [
        "a fact moved it, with its words",
        buildCard("a", { stage: "landed", stageCause: MERGED }),
        { kind: "moved", cardId: "a", cause: MERGED },
      ],
      [
        "a drag from another client moved it, with no words",
        buildCard("a", { stage: "landed" }),
        { kind: "moved", cardId: "a" },
      ],
    ] as const) {
      const previous = buildBoard(buildCard("a", { stage: "in-review", projectId: "depots" }));
      const next = buildBoard({ ...card, projectId: "depots" });
      expect(listCardMoves(previous, next), label).toEqual([
        {
          ...expected,
          from: { stage: "in-review", projectId: "depots" },
          to: { stage: "landed", projectId: "depots" },
        },
      ]);
    }

    expect(
      listCardMoves(buildBoard(buildCard("a")), buildBoard(buildCard("a", { stage: "planned" }))),
    ).toEqual([
      {
        kind: "moved",
        cardId: "a",
        from: { stage: "exploring", projectId: null },
        to: { stage: "planned", projectId: null },
      },
    ]);

    expect(
      listCardMoves(
        buildBoard(buildCard("a", { projectId: "depots" }), buildCard("b")),
        buildBoard(buildCard("b"), buildCard("a", { projectId: "pricing" })),
      ),
    ).toEqual([]);
  });

  it("lists arrivals and moves in new-board order followed by cards that left", () => {
    expect(
      listCardMoves(
        buildBoard(buildCard("gone", { stage: "building", projectId: "depots" })),
        buildBoard(buildCard("new", { stage: "planned" })),
      ),
    ).toEqual([
      { kind: "arrived", cardId: "new", to: { stage: "planned", projectId: null } },
      { kind: "left", cardId: "gone", from: { stage: "building", projectId: "depots" } },
    ]);

    const ordered = listCardMoves(
      buildBoard(buildCard("x", { stage: "building" }), buildCard("y"), buildCard("z")),
      buildBoard(
        buildCard("new"),
        buildCard("z", { stage: "planned" }),
        buildCard("y", { stage: "building" }),
      ),
    );
    expect(ordered.map((change) => `${change.kind}:${change.cardId}`)).toEqual([
      "arrived:new",
      "moved:z",
      "moved:y",
      "left:x",
    ]);
  });
});

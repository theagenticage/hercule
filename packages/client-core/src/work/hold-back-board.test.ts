/**
 * Tests which changes of a read the board holds back for a still hand, and
 * that everything else shows at once.
 */
import { describe, expect, it } from "vitest";
import { applyCardMove } from "./card-move";
import { buildBoard, buildCard, buildPlace, FAILURE, listIds } from "./cards.testing";
import { holdBackBoardChanges, buildArrivalKey, buildStageMoveKey } from "./hold-back-board";

const NOTHING = new Set<string>();

describe("holdBackBoardChanges", () => {
  it("holds arrivals and releases them on arrival key or hiddenBefore, while updating places immediately", () => {
    const unchanged = buildBoard(buildCard("a"), buildCard("b"));
    expect(
      holdBackBoardChanges(unchanged, buildBoard(buildCard("a"), buildCard("b")), {
        released: NOTHING,
        hiddenBefore: NOTHING,
      }),
    ).toEqual({ board: unchanged, held: [] });
    expect(
      holdBackBoardChanges(unchanged, buildBoard(buildCard("a"), buildCard("b")), {
        released: NOTHING,
        hiddenBefore: NOTHING,
      }).board,
    ).toBe(unchanged);

    const shown = buildBoard(buildCard("a"));
    const withNew = buildBoard(buildCard("a"), buildCard("new"));
    const heldArrival = holdBackBoardChanges(shown, withNew, {
      released: NOTHING,
      hiddenBefore: NOTHING,
    });
    expect(listIds(heldArrival.board.cards)).toEqual(["a"]);
    expect(heldArrival.held).toEqual([{ kind: "arrival", cardId: "new", key: "arrival:new" }]);

    const returning = holdBackBoardChanges(shown, buildBoard(buildCard("a"), buildCard("b")), {
      released: NOTHING,
      hiddenBefore: new Set(["b"]),
    });
    expect(listIds(returning.board.cards)).toEqual(["a", "b"]);
    expect(returning.held).toEqual([]);

    const releasedArrival = holdBackBoardChanges(shown, withNew, {
      released: new Set([buildArrivalKey("new")]),
      hiddenBefore: NOTHING,
    });
    expect(listIds(releasedArrival.board.cards)).toEqual(["a", "new"]);
    expect(releasedArrival.held).toEqual([]);

    const placeShown = { ...buildBoard(buildCard("a")), places: [buildPlace("acme:r", "Old")] };
    const placeUpdated = holdBackBoardChanges(
      placeShown,
      {
        ...buildBoard(buildCard("a")),
        places: [buildPlace("acme:r", "New")],
        contextComplete: false,
      },
      { released: NOTHING, hiddenBefore: NOTHING },
    );
    expect(placeUpdated.board.places[0]!.title).toBe("New");
    expect(placeUpdated.board.contextComplete).toBe(false);

    const placeWithArrival = holdBackBoardChanges(
      placeShown,
      { ...buildBoard(buildCard("a"), buildCard("new")), places: [buildPlace("acme:r", "New")] },
      { released: NOTHING, hiddenBefore: NOTHING },
    );
    expect(listIds(placeWithArrival.board.cards)).toEqual(["a"]);
    expect(placeWithArrival.board.places[0]!.title).toBe("New");
    expect(placeWithArrival.held).toHaveLength(1);
  });

  it("holds new failures per runId while showing stage updates, existing failures, and departures", () => {
    const shown = buildBoard(buildCard("a"), buildCard("b"));
    const failedLatest = buildBoard(buildCard("a"), buildCard("b", { failure: FAILURE }));

    const held = holdBackBoardChanges(shown, failedLatest, {
      released: NOTHING,
      hiddenBefore: NOTHING,
    });
    expect(held.board.cards[1]!.failure).toBeUndefined();
    expect(held.held).toEqual([{ kind: "failure", cardId: "b", key: "failure:run-1" }]);

    const released = holdBackBoardChanges(shown, failedLatest, {
      released: new Set(["failure:run-1"]),
      hiddenBefore: NOTHING,
    });
    expect(released.board.cards[1]!.failure).toEqual(FAILURE);
    expect(released.held).toEqual([]);

    const movedAndFailed = holdBackBoardChanges(
      buildBoard(buildCard("a", { stage: "building" }), buildCard("b", { stage: "building" })),
      buildBoard(
        buildCard("a", { stage: "building" }),
        buildCard("b", { stage: "in-review", failure: FAILURE }),
      ),
      { released: NOTHING, hiddenBefore: NOTHING },
    );
    expect(movedAndFailed.board.cards[1]).toMatchObject({ id: "b", stage: "in-review" });
    expect(movedAndFailed.board.cards[1]!.failure).toBeUndefined();
    expect(movedAndFailed.held).toEqual([{ kind: "failure", cardId: "b", key: "failure:run-1" }]);

    expect(
      holdBackBoardChanges(
        buildBoard(buildCard("b")),
        buildBoard(buildCard("b", { failure: { ...FAILURE, runId: "run-2" } })),
        { released: new Set(["failure:run-1"]), hiddenBefore: NOTHING },
      ).held.map((change) => change.key),
    ).toEqual(["failure:run-2"]);

    const mixed = holdBackBoardChanges(
      shown,
      buildBoard(buildCard("a", { stage: "building" }), buildCard("b", { failure: FAILURE })),
      { released: NOTHING, hiddenBefore: NOTHING },
    );
    expect(mixed.board.cards[0]!.stage).toBe("building");
    expect(mixed.board.cards[1]!.failure).toBeUndefined();

    const departed = holdBackBoardChanges(
      buildBoard(buildCard("a", { failure: FAILURE }), buildCard("gone")),
      buildBoard(buildCard("a", { failure: FAILURE })),
      { released: NOTHING, hiddenBefore: NOTHING },
    );
    expect(listIds(departed.board.cards)).toEqual(["a"]);
    expect(departed.held).toEqual([]);
  });

  it("keys report stage moves by stageRevision so consecutive reports stay distinct", () => {
    const report = {
      kind: "report" as const,
      sessionId: "s1",
      stageRevision: 4,
      text: "“Pricing research” says Planned",
    };
    const at = "2026-11-02T12:00:00.000Z";
    const firstCard = buildCard("b", { stage: "planned", stageCause: report, stageChangedAt: at });
    const secondCard = { ...firstCard, stageCause: { ...report, stageRevision: 6 } };

    expect(buildStageMoveKey(firstCard)).toBe("move:b:report-4");
    expect(buildStageMoveKey(secondCard)).not.toBe(buildStageMoveKey(firstCard));

    const building = buildBoard(buildCard("b", { stage: "building", stageChangedAt: at }));
    const reported = buildBoard(firstCard);
    expect(
      holdBackBoardChanges(building, reported, { released: NOTHING, hiddenBefore: NOTHING }).held,
    ).toHaveLength(1);

    const again = buildBoard(
      buildCard("b", {
        stage: "building",
        stageCause: { ...report, stageRevision: 5, text: "says Building" },
        stageChangedAt: at,
      }),
    );
    const second = holdBackBoardChanges(again, buildBoard(secondCard), {
      released: new Set([buildStageMoveKey(firstCard)]),
      hiddenBefore: NOTHING,
    });
    expect(second.held).toHaveLength(1);
    expect(second.board.cards[0]!.stage).toBe("building");
  });

  describe("a card moved by a fact", () => {
    const OPENED = {
      kind: "fact" as const,
      factId: 1,
      ref: "github:pull-request:6221",
      text: "Pull request #6221 opened",
    };
    const MERGED = {
      kind: "fact" as const,
      factId: 2,
      ref: "github:pull-request:6221",
      text: "Pull request #6221 merged",
    };
    const AT_NOON = "2026-11-02T12:00:00.000Z";
    const FACT_KEY = "move:b:fact-2";
    const NO_CAUSE_KEY = `move:b:${AT_NOON}`;
    const listStage = (board: ReturnType<typeof buildBoard>, stage: string): readonly string[] =>
      listIds(board.cards.filter((card) => card.stage === stage));

    it("holds fact-driven stage moves in place while surfacing title, initiative, and non-fact updates", () => {
      const shown = buildBoard(
        buildCard("a", { stage: "in-review" }),
        buildCard("b", { stage: "in-review" }),
        buildCard("c", { stage: "in-review" }),
      );
      const latest = buildBoard(
        buildCard("a", { stage: "in-review" }),
        buildCard("c", { stage: "in-review" }),
        buildCard("b", { stage: "landed", stageCause: MERGED, stageChangedAt: AT_NOON }),
      );
      const held = holdBackBoardChanges(shown, latest, {
        released: NOTHING,
        hiddenBefore: NOTHING,
      });
      expect(held.board).toBe(shown);
      expect(held.held).toEqual([{ kind: "move", cardId: "b", key: FACT_KEY }]);

      const released = holdBackBoardChanges(shown, latest, {
        released: new Set([FACT_KEY]),
        hiddenBefore: NOTHING,
      });
      expect(released.board).toEqual(latest);
      expect(released.held).toEqual([]);

      const renameShown = buildBoard(buildCard("b", { stage: "in-review", stageCause: OPENED }));
      expect(
        holdBackBoardChanges(
          renameShown,
          buildBoard(
            buildCard("b", {
              title: "Renamed",
              stage: "landed",
              stageCause: MERGED,
              stageChangedAt: AT_NOON,
            }),
          ),
          { released: NOTHING, hiddenBefore: NOTHING },
        ).board.cards[0],
      ).toEqual({ ...renameShown.cards[0], title: "Renamed" });

      expect(
        holdBackBoardChanges(
          buildBoard(
            buildCard("b", { stage: "in-review", stageCause: OPENED, initiativeId: "old" }),
          ),
          buildBoard(
            buildCard("b", {
              stage: "landed",
              stageCause: MERGED,
              stageChangedAt: AT_NOON,
              initiativeId: "new",
            }),
          ),
          { released: NOTHING, hiddenBefore: NOTHING },
        ).board.cards[0],
      ).toMatchObject({ stage: "in-review", initiativeId: "new" });

      const cellOrder = holdBackBoardChanges(
        buildBoard(
          buildCard("x", { stage: "building" }),
          buildCard("b", { stage: "building" }),
          buildCard("y", { stage: "building" }),
        ),
        buildBoard(
          buildCard("x", { stage: "building" }),
          buildCard("y", { stage: "building" }),
          buildCard("b", { stage: "landed", stageCause: MERGED, stageChangedAt: AT_NOON }),
        ),
        { released: NOTHING, hiddenBefore: NOTHING },
      );
      expect(listStage(cellOrder.board, "building")).toEqual(["x", "b", "y"]);
      expect(listStage(cellOrder.board, "landed")).toEqual([]);

      const dragged = buildBoard(buildCard("b", { stage: "building", stageCause: OPENED }));
      const cleared = buildBoard(buildCard("b", { stage: "building" }));
      expect(
        holdBackBoardChanges(renameShown, dragged, { released: NOTHING, hiddenBefore: NOTHING }),
      ).toEqual({ board: dragged, held: [] });
      expect(
        holdBackBoardChanges(renameShown, cleared, { released: NOTHING, hiddenBefore: NOTHING }),
      ).toEqual({ board: cleared, held: [] });

      expect(
        holdBackBoardChanges(
          renameShown,
          buildBoard(buildCard("b", { stage: "in-review", stageCause: MERGED })),
          { released: NOTHING, hiddenBefore: NOTHING },
        ).held,
      ).toEqual([]);

      const userOverCause = buildBoard(buildCard("b", { stage: "landed", stageCause: MERGED }));
      const movedByDrag = applyCardMove(userOverCause, { taskId: "b", stage: "building" });
      const userResult = holdBackBoardChanges(userOverCause, movedByDrag, {
        released: NOTHING,
        hiddenBefore: NOTHING,
      });
      expect(userResult.board.cards[0]!.stage).toBe("building");
      expect(userResult.held).toEqual([]);
    });

    it("keys fact, played-key, user-moved, and combined failure+fact holds independently", () => {
      const inReview = buildBoard(buildCard("b", { stage: "in-review" }));
      const merged = buildBoard(
        buildCard("b", { stage: "landed", stageCause: MERGED, stageChangedAt: AT_NOON }),
      );
      expect(
        holdBackBoardChanges(inReview, merged, {
          released: new Set([buildArrivalKey("b"), "failure:run-1", "move:b:other"]),
          hiddenBefore: new Set(["b"]),
        }).held.map((change) => change.key),
      ).toEqual([FACT_KEY]);

      const secondFact = holdBackBoardChanges(
        merged,
        buildBoard(
          buildCard("b", {
            stage: "in-review",
            stageCause: { ...OPENED, factId: 3 },
            stageChangedAt: "2026-11-02T15:00:00.000Z",
          }),
        ),
        { released: new Set([FACT_KEY]), hiddenBefore: NOTHING },
      );
      expect(secondFact.board).toBe(merged);
      expect(secondFact.held).toEqual([{ kind: "move", cardId: "b", key: "move:b:fact-3" }]);

      expect(
        holdBackBoardChanges(
          inReview,
          buildBoard(
            buildCard("b", {
              stage: "landed",
              stageCause: { ...MERGED, factId: 9 },
              stageChangedAt: AT_NOON,
            }),
          ),
          { released: new Set([FACT_KEY]), hiddenBefore: NOTHING },
        ).held,
      ).toEqual([{ kind: "move", cardId: "b", key: "move:b:fact-9" }]);

      const noCauseLatest = buildBoard(
        buildCard("b", { stage: "landed", stageChangedAt: AT_NOON }),
      );
      const asked = new Set([NO_CAUSE_KEY]);
      expect(
        holdBackBoardChanges(inReview, noCauseLatest, {
          released: NOTHING,
          hiddenBefore: NOTHING,
          playedKeys: asked,
        }),
      ).toEqual({ board: inReview, held: [{ kind: "move", cardId: "b", key: NO_CAUSE_KEY }] });
      expect(
        holdBackBoardChanges(inReview, noCauseLatest, {
          released: asked,
          hiddenBefore: NOTHING,
          playedKeys: asked,
        }),
      ).toMatchObject({ board: { cards: [{ stage: "landed" }] }, held: [] });
      expect(
        holdBackBoardChanges(inReview, noCauseLatest, {
          released: NOTHING,
          hiddenBefore: NOTHING,
          playedKeys: new Set(["move:x:y"]),
        }),
      ).toMatchObject({ board: { cards: [{ stage: "landed" }] }, held: [] });

      expect(
        holdBackBoardChanges(
          inReview,
          buildBoard(buildCard("b", { stage: "building", stageChangedAt: AT_NOON })),
          {
            released: NOTHING,
            hiddenBefore: NOTHING,
            playedKeys: asked,
            movedByUser: new Set(["b"]),
          },
        ),
      ).toMatchObject({ board: { cards: [{ stage: "building" }] }, held: [] });

      expect(
        holdBackBoardChanges(
          buildBoard(buildCard("b", { stage: "in-review", stageCause: OPENED })),
          noCauseLatest,
          {
            released: NOTHING,
            hiddenBefore: NOTHING,
            playedKeys: asked,
            movedByUser: new Set(["b"]),
          },
        ),
      ).toMatchObject({ board: { cards: [{ stage: "landed" }] }, held: [] });

      const bothLatest = buildBoard(
        buildCard("b", {
          stage: "landed",
          stageCause: MERGED,
          stageChangedAt: AT_NOON,
          failure: FAILURE,
        }),
      );
      const bothHeld = holdBackBoardChanges(inReview, bothLatest, {
        released: NOTHING,
        hiddenBefore: NOTHING,
      });
      expect(bothHeld.held.map((change) => change.kind)).toEqual(["failure", "move"]);
      expect(bothHeld.board).toBe(inReview);

      const failureReleased = holdBackBoardChanges(inReview, bothLatest, {
        released: new Set(["failure:run-1"]),
        hiddenBefore: NOTHING,
      });
      expect(failureReleased.board.cards[0]).toMatchObject({
        stage: "in-review",
        failure: FAILURE,
      });
      expect(failureReleased.held.map((change) => change.kind)).toEqual(["move"]);
    });
  });
});

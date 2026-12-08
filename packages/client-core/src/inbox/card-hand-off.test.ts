/** Tests the offers of a card, what a click on one ends, the card once handed, and the line after an undo. */
import type { HandOffUndo } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import {
  decideHandMove,
  decideHandOffFit,
  describeHandOffAsks,
  describeHandOffEnds,
  describeHandOffUndo,
  findHandOffs,
  isHandOffTakenBack,
  listAvailableHandOffs,
  listCardOffers,
  NO_OFFERS,
  partitionOffers,
  rankHandOffs,
} from "./card-hand-off";
import { buildInboxAsk, buildInboxThing, buildWorkflowOffer } from "./cards.testing";

const review = buildWorkflowOffer("Review PR", ["github/review-requested"]);
const fix = buildWorkflowOffer("Fix bug", ["github/checks-failed"]);
const sameRepoOnly = buildWorkflowOffer("Ship it", [], {
  reason: "repository",
  message: "Ship it works on acme/web only",
});

describe("listCardOffers and decideHandMove", () => {
  it("partitions offer sets with reference stability and chooses the hand-off move", () => {
    const card = buildInboxThing("1", { offerSetId: "set-a" });
    expect(listCardOffers(card, { "set-a": [review, sameRepoOnly, fix] })).toEqual({
      available: [review, fix],
      unavailable: [sameRepoOnly],
    });
    expect(listCardOffers(buildInboxThing("1", { offerSetId: "gone" }), {})).toEqual(NO_OFFERS);

    const set = [review, fix];
    const first = listCardOffers(buildInboxThing("1", { offerSetId: "set-a" }), { "set-a": set });
    const second = listCardOffers(buildInboxThing("2", { offerSetId: "set-a" }), {
      "set-a": set,
      "set-b": [sameRepoOnly],
    });
    const changed = listCardOffers(buildInboxThing("2", { offerSetId: "set-a" }), {
      "set-a": [review],
    });
    expect(second).toBe(first);
    expect(changed).not.toBe(first);

    const moveCases = [
      ["no offer", NO_OFFERS, { kind: "none" }],
      ["only offers that cannot take it", partitionOffers([sameRepoOnly]), { kind: "none" }],
      ["one offer", partitionOffers([review]), { kind: "one", offer: review }],
      [
        "one that fits and one that does not",
        partitionOffers([review, sameRepoOnly]),
        { kind: "one", offer: review },
      ],
      ["several", partitionOffers([review, fix]), { kind: "several" }],
    ] as const;
    for (const [label, offers, move] of moveCases) {
      expect(decideHandMove(offers), label).toEqual(move);
    }
  });
});

describe("describeHandOffEnds and describeHandOffUndo", () => {
  it("describes which open kinds a hand-off ends or leaves open", () => {
    const answers = ["github/review-requested", "github/team-review-requested"];
    const cases = [
      [
        "ends one kind and leaves another",
        ["github/review-requested", "github/mentioned"],
        "Ends Review requested. Mentioned stays open.",
      ],
      [
        "ends every kind it answers that is open",
        answers,
        "Ends Review requested and Team review requested.",
      ],
      [
        "lists each kind once",
        ["github/review-requested", "github/review-requested"],
        "Ends Review requested.",
      ],
      [
        "ends nothing on a card that holds nothing it answers",
        ["github/mentioned", "github/checks-failed"],
        "Ends nothing. Mentioned and Checks failed stay open.",
      ],
      ["ends nothing on a card with no open signal", [], "Ends nothing."],
    ] as const;
    for (const [label, openKinds, line] of cases) {
      expect(describeHandOffEnds({ answers }, openKinds), label).toBe(line);
    }
  });

  it("describes hand-off undo outcomes and detects taken-back state", () => {
    const base: HandOffUndo = {
      outcome: "undone",
      stopRequested: true,
      taskRemoved: false,
      stageRestored: false,
      failureRestored: false,
    };
    const cases: ReadonlyArray<readonly [string, HandOffUndo, readonly string[], string]> = [
      ["undone", base, [], "Took back Review PR. Nothing had started."],
      [
        "undone, with a signal it ended",
        base,
        ["github/review-requested"],
        "Took back Review PR. Nothing had started. Review requested stays ended.",
      ],
      [
        "undone, with a failure brought back",
        { ...base, failureRestored: true },
        [],
        "Took back Review PR. Nothing had started. The earlier failure is back.",
      ],
      [
        "stopped, with a reason",
        { ...base, outcome: "stopped", reason: "A thread joined the Task" },
        [],
        "Asked Review PR to stop. Anything it already did stays. A thread joined the Task.",
      ],
      [
        "stopped, with two signals it ended",
        { ...base, outcome: "stopped" },
        ["github/review-requested", "github/mentioned"],
        "Asked Review PR to stop. Anything it already did stays. Review requested and Mentioned stay ended.",
      ],
      ["too late", { ...base, outcome: "too-late" }, [], "Review PR already finished."],
    ];
    for (const [label, undo, endedKinds, line] of cases) {
      expect(describeHandOffUndo(undo, "Review PR", endedKinds), label).toBe(line);
    }

    expect(isHandOffTakenBack(base)).toBe(true);
    expect(isHandOffTakenBack({ ...base, outcome: "stopped" })).toBe(false);
    expect(isHandOffTakenBack({ ...base, outcome: "too-late" })).toBe(false);
  });
});

describe("decideHandOffFit and rankHandOffs", () => {
  it("scores fit and ranks workflows by fit, recency, and name without mutating input", () => {
    const reviewKind = "acme/review-requested";
    const mentionKind = "acme/mention";
    const endsBoth = buildWorkflowOffer("Handle both", [reviewKind, mentionKind]);
    const endsReview = buildWorkflowOffer("Review PR", [reviewKind]);
    const endsNone = buildWorkflowOffer("Fix a failing check", ["acme/checks-failed"]);

    expect(decideHandOffFit(endsBoth, [reviewKind, mentionKind])).toBe("all");
    expect(decideHandOffFit(endsReview, [reviewKind, mentionKind])).toBe("some");
    expect(decideHandOffFit(endsNone, [reviewKind, mentionKind])).toBe("none");
    expect(decideHandOffFit(endsNone, [])).toBe("all");

    expect(
      rankHandOffs([endsNone, endsReview, endsBoth], [reviewKind, mentionKind]).map((o) => o.name),
    ).toEqual(["Handle both", "Review PR", "Fix a failing check"]);

    const zed = buildWorkflowOffer("Zed", [reviewKind]);
    const alpha = buildWorkflowOffer("Alpha", [reviewKind]);
    const old = {
      ...buildWorkflowOffer("Old", [reviewKind]),
      lastHandedAt: "2026-11-01T00:00:00.000Z",
    };
    const recent = {
      ...buildWorkflowOffer("Recent", [reviewKind]),
      lastHandedAt: "2026-11-09T00:00:00.000Z",
    };
    const input = [zed, alpha, old, recent];
    expect(rankHandOffs(input, [reviewKind]).map((offer) => offer.name)).toEqual([
      "Recent",
      "Old",
      "Alpha",
      "Zed",
    ]);
    expect(input.map((offer) => offer.name)).toEqual(["Zed", "Alpha", "Old", "Recent"]);

    const usedLast = { ...endsNone, lastHandedAt: "2026-11-09T00:00:00.000Z" };
    expect(rankHandOffs([usedLast, endsReview], [reviewKind]).map((offer) => offer.name)).toEqual([
      "Review PR",
      "Fix a failing check",
    ]);
  });
});

describe("describeHandOffAsks", () => {
  it("names ended and remaining asks, deduplicates, counts overflow, and falls back to open kinds", () => {
    const reviewKind = "acme/review-requested";
    const mentionKind = "acme/mention";
    const mei = buildInboxAsk("a1", "Mei");
    const omar = buildInboxAsk("a2", "Omar", { kind: mentionKind, noun: "mention" });
    const thing = {
      asks: [mei, omar],
      askCount: 2,
      askKinds: [reviewKind, mentionKind],
      openKinds: [reviewKind, mentionKind],
    };
    const reviewers = (count: number) =>
      Array.from({ length: count }, (_, index) =>
        buildInboxAsk(`r${String(index)}`, `P${String(index)}`),
      );

    expect(describeHandOffAsks({ answers: [reviewKind] }, thing)).toBe(
      "Ends Mei’s review request. Leaves Omar’s mention with you.",
    );
    expect(describeHandOffAsks({ answers: [reviewKind, mentionKind] }, thing)).toBe(
      "Ends Mei’s review request and Omar’s mention.",
    );
    expect(describeHandOffAsks({ answers: [] }, thing)).toBe(
      "Ends none of its asks. Leaves Mei’s review request and Omar’s mention with you.",
    );

    const system = buildInboxAsk("a3", null, {
      kind: "acme/checks-failed",
      noun: "failing checks",
    });
    expect(
      describeHandOffAsks(
        { answers: [reviewKind] },
        {
          ...thing,
          asks: [mei, buildInboxAsk("a4", "Mei"), system],
          askCount: 3,
          askKinds: [reviewKind, "acme/checks-failed"],
        },
      ),
    ).toBe("Ends Mei’s review request. Leaves the failing checks with you.");

    const many = {
      asks: reviewers(8),
      askCount: 11,
      askKinds: [reviewKind],
      openKinds: [reviewKind],
    };
    expect(describeHandOffAsks({ answers: [reviewKind] }, many)).toMatch(
      /^Ends P0’s review request, .*, P7’s review request and 3 more\.$/,
    );
    expect(describeHandOffAsks({ answers: [] }, many)).toMatch(
      /^Ends none of its asks\. Leaves P0’s review request, .*, P7’s review request and 3 more with you\.$/,
    );

    const partialOverflow = describeHandOffAsks(
      { answers: [reviewKind] },
      {
        asks: reviewers(8),
        askCount: 10,
        askKinds: [reviewKind, mentionKind],
        openKinds: [reviewKind, mentionKind],
      },
    );
    expect(partialOverflow.endsWith("2 more asks are not named.")).toBe(true);

    expect(
      describeHandOffAsks(
        { answers: [reviewKind] },
        { asks: [], askCount: 0, askKinds: [], openKinds: [reviewKind, "acme/fyi"] },
      ),
    ).toBe("Ends Review requested. Fyi stays open.");
  });
});

describe("listAvailableHandOffs and findHandOffs", () => {
  it("lists ranked available workflows and filters by name or ended-ask text without splitting names", () => {
    const reviewKind = "acme/review-requested";
    const thing = {
      asks: [buildInboxAsk("a1", "Mei")],
      askCount: 1,
      askKinds: [reviewKind],
      openKinds: [reviewKind],
    };
    const choices = listAvailableHandOffs(
      partitionOffers([
        buildWorkflowOffer("Split the pull request", []),
        buildWorkflowOffer("Security review", [reviewKind]),
        sameRepoOnly,
      ]),
      thing,
    );

    expect(choices.map(({ offer, line }) => [offer.name, line])).toEqual([
      ["Security review", "Ends Mei’s review request."],
      ["Split the pull request", "Ends none of its asks. Leaves Mei’s review request with you."],
    ]);

    expect(findHandOffs(choices, " SEC ").map(({ offer }) => offer.name)).toEqual([
      "Security review",
    ]);
    expect(findHandOffs(choices, "ends mei").map(({ offer }) => offer.name)).toEqual([
      "Security review",
    ]);
    // What a workflow leaves with the user is not what it does.
    expect(findHandOffs(choices, "leaves")).toEqual([]);
    expect(findHandOffs(choices, "")).toBe(choices);
    expect(findHandOffs(choices, "nothing like it")).toEqual([]);

    const odd = listAvailableHandOffs(
      partitionOffers([buildWorkflowOffer("Security review", [reviewKind])]),
      { ...thing, asks: [buildInboxAsk("a1", "Leaves Smith")] },
    );
    expect(findHandOffs(odd, "smith").map(({ offer }) => offer.name)).toEqual(["Security review"]);
  });
});

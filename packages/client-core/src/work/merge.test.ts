/** Tests the words of a merge and the board change that shows a held merge as done. */
import { describe, expect, it } from "vitest";
import { buildCard } from "./cards.testing";
import {
  decideMerge,
  describeMerge,
  describeMergeFailure,
  describeMergeKeeps,
  describeMergeNote,
  describeMergedInto,
  describeMergedWithoutCheck,
  describeMergeRefused,
  describeMergeTarget,
  hideHeldMergeSources,
  readMergeCheck,
} from "./merge";

describe("merge target labels, notes, and check parsing", () => {
  it("formats target labels across title lengths, check states, and truncated refusals", () => {
    const titleCases = [
      ["a short title", "Serve smaller", "Merge into Serve smaller"],
      [
        "a title of exactly 22 characters",
        "1234567890123456789012",
        "Merge into 1234567890123456789012",
      ],
      [
        "a long title, cut with an ellipsis",
        "Serve smaller checkout pages",
        "Merge into Serve smaller checkou…",
      ],
      [
        "a cut that would end on a space",
        "Serve smaller things now please",
        "Merge into Serve smaller things…",
      ],
    ] as const;
    for (const [label, title, expected] of titleCases) {
      expect(describeMergeTarget(title, { kind: "allowed" }), label).toBe(expected);
    }

    expect(describeMergeTarget("Serve smaller", { kind: "checking" })).toBe(
      "Checking merge into Serve smaller",
    );
    expect(describeMergeTarget("Serve smaller", { kind: "unchecked" })).toBe(
      "Merge into Serve smaller",
    );
    expect(
      describeMergeTarget("Serve smaller", {
        kind: "refused",
        refusal: "Plan the launch already waits on this Task.",
      }),
    ).toBe("Cannot merge: Plan the launch already waits on this Task");
    const longRefusal = describeMergeTarget("Serve smaller", {
      kind: "refused",
      refusal: "x".repeat(80),
    });
    expect(longRefusal).toHaveLength(56);
    expect(longRefusal.endsWith("…")).toBe(true);
  });

  it("formats bottom-edge notes, parses check answers, and decides merge outcomes", () => {
    const keeps = "Keeps its title, stage and place";
    const noteCases = [
      ["allowed", { kind: "allowed" }, keeps],
      ["checking", { kind: "checking" }, undefined],
      ["unchecked", { kind: "unchecked" }, "Could not check this merge first"],
      ["refused", { kind: "refused", refusal: "No." }, "Nothing will be merged"],
    ] as const;
    for (const [label, check, note] of noteCases) {
      expect(describeMergeNote(check, keeps), label).toBe(note);
    }

    expect(readMergeCheck({})).toEqual({ kind: "allowed" });
    expect(readMergeCheck({ refusal: "Loop." })).toEqual({ kind: "refused", refusal: "Loop." });

    expect(decideMerge({ kind: "allowed" }, "Refund emails")).toEqual({ kind: "accepted" });
    expect(
      decideMerge(
        { kind: "refused", refusal: "Plan already waits on this Task." },
        "Refund emails",
      ),
    ).toEqual({
      kind: "refused",
      words: '"Refund emails" was not merged: Plan already waits on this Task.',
    });
    expect(decideMerge({ kind: "unchecked" }, "Refund emails")).toEqual({ kind: "unchecked" });
  });
});

describe("describeMergeKeeps", () => {
  it("describes what stays and what initiative is kept or taken across all combinations", () => {
    const initiatives = [
      { id: "checkout", name: "Checkout" },
      { id: "billing", name: "Billing and a very long name indeed" },
    ];
    const base = "Keeps its title, stage and place";
    const cases = [
      ["neither card is in an initiative", {}, {}, base],
      [
        "both cards are in the same initiative",
        { initiativeId: "checkout" },
        { initiativeId: "checkout" },
        base,
      ],
      ["only the card merged into is in one", { initiativeId: "checkout" }, {}, base],
      [
        "the two are in different initiatives: the card merged into keeps its own",
        { initiativeId: "checkout" },
        { initiativeId: "billing" },
        "Keeps its title, stage, place and initiative Checkout",
      ],
      [
        "the card merged into has none: it takes the other card's",
        {},
        { initiativeId: "checkout" },
        "Keeps its title, stage and place, and takes the initiative Checkout",
      ],
      [
        "the name of the initiative taken is long",
        {},
        { initiativeId: "billing" },
        "Keeps its title, stage and place, and takes the initiative Billing and a very lo…",
      ],
      [
        "the card merged into is in an initiative that is not listed (closed)",
        { initiativeId: "closed" },
        { initiativeId: "billing" },
        "Keeps its title, stage, place and initiative",
      ],
      [
        "the card merged away is in a closed initiative and the other has none",
        {},
        { initiativeId: "closed" },
        "Keeps its title, stage and place, and takes the other card's initiative",
      ],
    ] as const;
    for (const [label, into, away, words] of cases) {
      expect(describeMergeKeeps(into, away, initiatives), label).toBe(words);
    }
  });
});

describe("post-merge messages and held merge hiding", () => {
  it("formats refusal, completion, unchecked, undo, and failure wording", () => {
    expect(describeMergeRefused("Refund emails", "Plan already waits on this Task.")).toBe(
      '"Refund emails" was not merged: Plan already waits on this Task.',
    );
    expect(describeMergedInto("Refund emails")).toBe('Merged into "Refund emails".');
    expect(describeMergedWithoutCheck("Refund emails")).toBe(
      'Merged into "Refund emails". It could not be checked first.',
    );
    expect(describeMergedInto("x".repeat(40))).toBe(`Merged into "${"x".repeat(31)}…".`);
    expect(describeMerge("Refund emails", "x".repeat(40))).toBe(
      `Merged "Refund emails" into "${"x".repeat(31)}…"`,
    );
    expect(
      describeMergeFailure(
        "Refund emails",
        "Those Tasks have 20 labels together. Remove some first.",
      ),
    ).toBe(
      'The merge did not happen, so "Refund emails" is back on the board: Those Tasks have 20 labels together. Remove some first.',
    );
    expect(describeMergeFailure("Refund emails", "The app closed before this was sent.")).toBe(
      'The merge did not happen, so "Refund emails" is back on the board: The app closed before this was sent.',
    );
  });

  it("hides held merge sources and preserves array identity when nothing matches", () => {
    const source = buildCard("t1");
    const target = buildCard("t2");
    const other = buildCard("t3");

    const shown = hideHeldMergeSources([source, target, other], [{ taskId: "t1" }]);
    expect(shown).toEqual([target, other]);
    expect(shown[0]).toBe(target);

    expect(
      hideHeldMergeSources([source, target, other], [{ taskId: "t1" }, { taskId: "t3" }]),
    ).toEqual([target]);

    const cards = [source, target];
    expect(hideHeldMergeSources(cards, [])).toBe(cards);
    expect(hideHeldMergeSources(cards, [{ taskId: "gone" }])).toBe(cards);
  });
});

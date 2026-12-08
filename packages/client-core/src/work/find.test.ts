/** Tests Find: narrowing by title and summary, and the list of top matches. */
import { describe, expect, it } from "vitest";
import { buildCard, buildSummary, listIds } from "./cards.testing";
import { findCards } from "./find";

const CARDS = [
  buildCard("a", { title: "Add a refund button" }),
  buildCard("b", { title: "Refund emails show the wrong currency", stage: "landed" }),
  buildCard("c", { title: "Basket sync drops items" }),
  buildCard("d", { title: "REFUND window for depots", stage: "building" }),
];

describe("findCards", () => {
  it("matches cards by title and summary fields case-insensitively including stale summaries", () => {
    const cards = [
      buildCard("a", { title: "Add a refund button" }),
      buildCard("e", {
        title: "Plan the depot move",
        summary: buildSummary("Three designs, depots worried.", {
          standing: "Stuck on the carrier quote.",
        }),
      }),
      buildCard("f", {
        title: "Tidy labels",
        summary: buildSummary("Labels done.", { left: "Sign the carrier contract." }),
      }),
      buildCard("g", {
        title: "Basket sync",
        summary: buildSummary("Some stale words.", { stale: true }),
      }),
    ];
    for (const [label, text, ids] of [
      ["the title", "refund button", ["a"]],
      ["the card line of a summary", "depots worried", ["e"]],
      ["where a summary says it stands, ignoring case", "STUCK ON THE CARRIER", ["e"]],
      ["what a summary says is left", "carrier contract", ["f"]],
      ["a stale summary", "stale words", ["g"]],
    ] as const) {
      expect(listIds(findCards(cards, text).matches), label).toEqual(ids);
    }
  });

  it("orders matches, puts Landed last in topMatches, caps at 8, and handles blank or unmatched queries", () => {
    expect(listIds(findCards(CARDS, "refund").matches)).toEqual(["a", "b", "d"]);
    expect(listIds(findCards(CARDS, "  basket ").matches)).toEqual(["c"]);
    expect(listIds(findCards(CARDS, "refund").topMatches)).toEqual(["a", "d", "b"]);

    const many = Array.from({ length: 12 }, (_, index) =>
      buildCard(`m${String(index)}`, { title: `Refund ${String(index)}` }),
    );
    const found = findCards(many, "refund");
    expect(found.matches).toHaveLength(12);
    expect(found.topMatches).toHaveLength(8);

    expect(findCards(CARDS, "zzz")).toEqual({ matches: [], topMatches: [] });
    expect(findCards(CARDS, "  ")).toEqual({ matches: CARDS, topMatches: [] });
  });
});

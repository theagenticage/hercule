/** Tests which words of a transcript excerpt the palette marks, and where it clips the excerpt. */
import { assert, describe, it } from "vitest";
import { buildExcerptMarks } from "./index";

const readMarked = (excerpt: string, query: string): readonly string[] => {
  const { text, ranges } = buildExcerptMarks(excerpt, query);
  return ranges.map(([start, end]) => text.slice(start, end));
};

describe("buildExcerptMarks", () => {
  it("marks word-start prefixes ignoring case, accents, combining marks, and punctuation, with whole-word rules for single letters", () => {
    const excerpt = "We rotated the billing webhooks and then billed twice.";
    assert.deepEqual(readMarked(excerpt, "bill web"), ["bill", "web", "bill"]);
    assert.equal(buildExcerptMarks(excerpt, "bill web").text, excerpt);

    assert.deepEqual(readMarked("Meet at the Café near the station", "cafe"), ["Café"]);
    assert.deepEqual(readMarked("Meet at the cafe near the station", "CAFÉ"), ["cafe"]);
    const decomposed = "Meet at the café near the station";
    assert.deepEqual(readMarked(decomposed, "cafe"), ["café"]);
    assert.deepEqual(readMarked(decomposed, "café"), ["café"]);

    assert.deepEqual(readMarked('See (billing), then "billing-run" and billing.', "billing"), [
      "billing",
      "billing",
      "billing",
    ]);

    assert.deepEqual(readMarked("The catalog of lost keys", "log"), []);
    assert.deepEqual(readMarked("The catalog of lost keys", "tclk"), []);
    assert.deepEqual(readMarked("The catalog of lost keys", "ctlg"), []);
    assert.deepEqual(readMarked("call getUserName first", "user"), []);
    assert.deepEqual(readMarked("call getUserName first", "get"), ["get"]);

    assert.deepEqual(readMarked("Plan a trip, then add an apple and a b", "a"), ["a", "a"]);
    assert.deepEqual(readMarked("Plan A trip, then add an apple", "a"), ["A"]);
    assert.deepEqual(readMarked("run 7 jobs, then 70 more", "7"), ["7"]);
    assert.deepEqual(readMarked("가나다 가 라마", "가"), ["가"]);
    assert.deepEqual(readMarked("가나다 가 라마", "가나"), ["가나"]);

    const miss = "…the retry runbook says to wait…";
    assert.deepEqual(buildExcerptMarks(miss, "billing"), { text: miss, ranges: [] });
    assert.deepEqual(buildExcerptMarks("Some text", "  "), { text: "Some text", ranges: [] });
    assert.deepEqual(buildExcerptMarks("Some text", ">"), { text: "Some text", ranges: [] });
    assert.deepEqual(readMarked("the billing run failed", "billing zebra"), ["billing"]);
  });

  it("clips long excerpts before the first mark, respecting word count, character budget, accents, and leading punctuation", () => {
    const long =
      "…started by looking at the nightly export job, which sends the invoices to the accountant, " +
      "and the billing webhooks fail at the end…";
    const clippedLong = buildExcerptMarks(long, "billing");
    assert.equal(clippedLong.text, "…accountant, and the billing webhooks fail at the end…");
    assert.deepEqual(
      clippedLong.ranges.map(([s, e]) => clippedLong.text.slice(s, e)),
      ["billing"],
    );

    const early = "…the billing webhooks fail at the end of the month, every month…";
    assert.deepEqual(buildExcerptMarks(early, "billing"), { text: early, ranges: [[5, 12]] });

    const twoMarks = buildExcerptMarks(
      "one two three four five billing six seven eight nine ten eleven zebra",
      "billing zebra",
    );
    assert.equal(twoMarks.text, "…three four five billing six seven eight nine ten eleven zebra");
    assert.deepEqual(
      twoMarks.ranges.map(([s, e]) => twoMarks.text.slice(s, e)),
      ["billing", "zebra"],
    );

    const accented = buildExcerptMarks("un deux trois quatre cinq café six sept", "café");
    assert.equal(accented.text, "…trois quatre cinq café six sept");
    assert.deepEqual(
      accented.ranges.map(([s, e]) => accented.text.slice(s, e)),
      ["café"],
    );

    const longLeadWord = buildExcerptMarks(
      "see ConnectionRefusedErrorHandlerFactoryImplementation and then billing webhooks failed",
      "billing",
    );
    assert.equal(longLeadWord.text, "…and then billing webhooks failed");
    assert.deepEqual(
      longLeadWord.ranges.map(([s, e]) => longLeadWord.text.slice(s, e)),
      ["billing"],
    );

    const firstWordLong = buildExcerptMarks(
      "ConnectionRefusedErrorHandlerFactoryImplementationBean billing webhooks",
      "billing",
    );
    assert.equal(firstWordLong.text, "…billing webhooks");
    assert.deepEqual(
      firstWordLong.ranges.map(([s, e]) => firstWordLong.text.slice(s, e)),
      ["billing"],
    );

    assert.equal(
      buildExcerptMarks("one two three " + "x".repeat(60) + " billing webhooks", "billing").text,
      "…billing webhooks",
    );

    const longPunct = buildExcerptMarks("-".repeat(60) + " billing webhooks", "billing");
    assert.equal(longPunct.text, "…billing webhooks");
    assert.deepEqual(
      longPunct.ranges.map(([s, e]) => longPunct.text.slice(s, e)),
      ["billing"],
    );

    const shortPunct = "-".repeat(20) + " billing webhooks";
    assert.deepEqual(buildExcerptMarks(shortPunct, "billing"), {
      text: shortPunct,
      ranges: [[21, 28]],
    });
  });
});

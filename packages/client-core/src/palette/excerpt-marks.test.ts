/** Tests which words of a transcript excerpt the palette marks, and where it clips the excerpt. */
import { assert, describe, it } from "vitest";
import { buildExcerptMarks } from "./index";

/** Returns the marked pieces of the text a row would draw, in order. */
function readMarked(excerpt: string, query: string): readonly string[] {
  const { text, ranges } = buildExcerptMarks(excerpt, query);
  return ranges.map(([start, end]) => text.slice(start, end));
}

describe("marking words", () => {
  it("marks the start of each word that starts with a query word, as long as the query word", () => {
    const excerpt = "We rotated the billing webhooks and then billed twice.";

    assert.deepEqual(readMarked(excerpt, "bill web"), ["bill", "web", "bill"]);
    assert.equal(buildExcerptMarks(excerpt, "bill web").text, excerpt);
  });

  it("ignores case and accents in both the query and the excerpt", () => {
    assert.deepEqual(readMarked("Meet at the Café near the station", "cafe"), ["Café"]);
    assert.deepEqual(readMarked("Meet at the cafe near the station", "CAFÉ"), ["cafe"]);
  });

  it("marks a word whose accent is a separate combining mark, covering the mark", () => {
    const decomposed = "Meet at the café near the station";

    assert.deepEqual(readMarked(decomposed, "cafe"), ["café"]);
    assert.deepEqual(readMarked(decomposed, "café"), ["café"]);
  });

  it("marks words next to punctuation without the punctuation", () => {
    assert.deepEqual(readMarked('See (billing), then "billing-run" and billing.', "billing"), [
      "billing",
      "billing",
      "billing",
    ]);
  });

  it("marks only the starts of words: no letters in the middle, no initials, no gaps", () => {
    assert.deepEqual(readMarked("The catalog of lost keys", "log"), []);
    assert.deepEqual(readMarked("The catalog of lost keys", "tclk"), []);
    assert.deepEqual(readMarked("The catalog of lost keys", "ctlg"), []);
  });

  it("does not split a word at a capital letter, as the controller's search does not", () => {
    assert.deepEqual(readMarked("call getUserName first", "user"), []);
    assert.deepEqual(readMarked("call getUserName first", "get"), ["get"]);
  });

  it("marks a query word of one letter only as a whole word", () => {
    assert.deepEqual(readMarked("Plan a trip, then add an apple and a b", "a"), ["a", "a"]);
    assert.deepEqual(readMarked("Plan A trip, then add an apple", "a"), ["A"]);
    assert.deepEqual(readMarked("run 7 jobs, then 70 more", "7"), ["7"]);
  });

  it("counts a Hangul syllable as one letter, so a one-syllable query marks only a whole word", () => {
    assert.deepEqual(readMarked("가나다 가 라마", "가"), ["가"]);
    assert.deepEqual(readMarked("가나다 가 라마", "가나"), ["가나"]);
  });

  it("returns the excerpt unmarked when no word of it starts with a query word", () => {
    const excerpt = "…the retry runbook says to wait…";

    assert.deepEqual(buildExcerptMarks(excerpt, "billing"), { text: excerpt, ranges: [] });
  });

  it("returns the excerpt unmarked for a query with no word", () => {
    assert.deepEqual(buildExcerptMarks("Some text", "  "), { text: "Some text", ranges: [] });
    assert.deepEqual(buildExcerptMarks("Some text", ">"), { text: "Some text", ranges: [] });
  });

  it("marks only the words the excerpt holds, when the query has more", () => {
    assert.deepEqual(readMarked("the billing run failed", "billing zebra"), ["billing"]);
  });
});

describe("clipping", () => {
  const LONG =
    "…started by looking at the nightly export job, which sends the invoices to the accountant, " +
    "and the billing webhooks fail at the end…";

  it("starts three words before the first mark, with a leading ellipsis", () => {
    const { text, ranges } = buildExcerptMarks(LONG, "billing");

    assert.equal(text, "…accountant, and the billing webhooks fail at the end…");
    assert.deepEqual(
      ranges.map(([start, end]) => text.slice(start, end)),
      ["billing"],
    );
  });

  it("keeps the excerpt as it is when the first mark is within the first words", () => {
    const excerpt = "…the billing webhooks fail at the end of the month, every month…";

    assert.deepEqual(buildExcerptMarks(excerpt, "billing"), {
      text: excerpt,
      ranges: [[5, 12]],
    });
  });

  it("clips at the first mark and keeps a mark that lies far after it", () => {
    const text = "one two three four five billing six seven eight nine ten eleven zebra";
    const clipped = buildExcerptMarks(text, "billing zebra");

    assert.equal(clipped.text, "…three four five billing six seven eight nine ten eleven zebra");
    assert.deepEqual(
      clipped.ranges.map(([start, end]) => clipped.text.slice(start, end)),
      ["billing", "zebra"],
    );
  });

  it("clips an excerpt with accents and decomposed marks before the first mark", () => {
    const text = "un deux trois quatre cinq café six sept";
    const clipped = buildExcerptMarks(text, "café");

    assert.equal(clipped.text, "…trois quatre cinq café six sept");
    assert.deepEqual(
      clipped.ranges.map(([start, end]) => clipped.text.slice(start, end)),
      ["café"],
    );
  });

  it("starts later than three words before the mark when those words are too long to leave it in view", () => {
    const text =
      "see ConnectionRefusedErrorHandlerFactoryImplementation and then billing webhooks failed";
    const clipped = buildExcerptMarks(text, "billing");

    assert.equal(clipped.text, "…and then billing webhooks failed");
    assert.deepEqual(
      clipped.ranges.map(([start, end]) => clipped.text.slice(start, end)),
      ["billing"],
    );
  });

  it("clips a mark that is among the first three words when a long word stands before it", () => {
    const text = "ConnectionRefusedErrorHandlerFactoryImplementationBean billing webhooks";
    const clipped = buildExcerptMarks(text, "billing");

    assert.equal(clipped.text, "…billing webhooks");
    assert.deepEqual(
      clipped.ranges.map(([start, end]) => clipped.text.slice(start, end)),
      ["billing"],
    );
  });

  it("starts at the marked word when the word before it alone is too long", () => {
    const text = "one two three " + "x".repeat(60) + " billing webhooks";
    const clipped = buildExcerptMarks(text, "billing");

    assert.equal(clipped.text, "…billing webhooks");
  });

  it("counts the characters before the mark from the start of the text, leading punctuation included", () => {
    const clipped = buildExcerptMarks("-".repeat(60) + " billing webhooks", "billing");

    assert.equal(clipped.text, "…billing webhooks");
    assert.deepEqual(
      clipped.ranges.map(([start, end]) => clipped.text.slice(start, end)),
      ["billing"],
    );
  });

  it("keeps leading punctuation that leaves the mark in view", () => {
    const excerpt = "-".repeat(20) + " billing webhooks";

    assert.deepEqual(buildExcerptMarks(excerpt, "billing"), { text: excerpt, ranges: [[21, 28]] });
  });
});

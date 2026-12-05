import { MAX_SEARCH_WORDS, SearchText } from "@hercule/contract";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";
import { buildMatchExpression, buildPrefixMatchExpression } from "./full-text";

describe("buildMatchExpression", () => {
  it("quotes every word and joins them with AND", () => {
    expect(buildMatchExpression("run test")).toBe('"run" AND "test"');
  });

  it("splits on anything that is not a letter, a digit or a combining mark", () => {
    expect(buildMatchExpression('say "hi" (now)')).toBe('"say" AND "hi" AND "now"');
  });

  it("keeps a combining mark inside its word", () => {
    expect(buildMatchExpression("café")).toBe('"café"');
  });

  it("drops a word made only of combining marks, which the index reads as nothing", () => {
    expect(buildMatchExpression("run ́ test")).toBe('"run" AND "test"');
    expect(buildMatchExpression("́̂")).toBeUndefined();
  });

  it("returns undefined for a text with no word", () => {
    expect(buildMatchExpression("  ... --- ")).toBeUndefined();
  });
});

describe("buildPrefixMatchExpression", () => {
  it("matches every word of two letters or more as a prefix", () => {
    expect(buildPrefixMatchExpression("run test")).toBe('"run"* AND "test"*');
    expect(buildPrefixMatchExpression("fi")).toBe('"fi"*');
  });

  it("matches a word of one letter whole, because no index holds a one-letter prefix", () => {
    expect(buildPrefixMatchExpression("fix a bug")).toBe('"fix"* AND "a" AND "bug"*');
    expect(buildPrefixMatchExpression("t")).toBe('"t"');
  });

  it("counts a letter with its combining mark as one letter", () => {
    expect(buildPrefixMatchExpression("é")).toBe('"é"');
  });

  it("drops a word made only of combining marks", () => {
    expect(buildPrefixMatchExpression("run ́ test")).toBe('"run"* AND "test"*');
    expect(buildPrefixMatchExpression("́")).toBeUndefined();
  });

  it("returns undefined for a text with no word", () => {
    expect(buildPrefixMatchExpression("?!")).toBeUndefined();
  });
});

describe("SearchText", () => {
  const decode = Schema.decodeUnknownExit(SearchText);

  it("accepts as many words as a search takes", () => {
    const words = Array.from({ length: MAX_SEARCH_WORDS }, (_, index) => `word${index}`);
    expect(decode(words.join(" "))._tag).toBe("Success");
  });

  it("refuses more words than a search takes", () => {
    const words = Array.from({ length: MAX_SEARCH_WORDS + 1 }, (_, index) => `word${index}`);
    expect(decode(words.join(" "))._tag).toBe("Failure");
  });

  it("counts words the way the match expression does", () => {
    // Thirteen pieces, but only twelve words: one is a combining mark alone.
    const words = [...Array.from({ length: MAX_SEARCH_WORDS }, (_, index) => `w${index}`), "́"];
    expect(decode(words.join(" "))._tag).toBe("Success");
  });

  it("still refuses an empty text", () => {
    expect(decode("")._tag).toBe("Failure");
  });
});

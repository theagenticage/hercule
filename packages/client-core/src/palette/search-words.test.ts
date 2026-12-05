/** Tests which words count for the palette's gates on its server searches. */
import { assert, describe, it } from "vitest";
import { hasSearchWordOfLength } from "./search-words";

describe("hasSearchWordOfLength", () => {
  it("is true when some word has enough letters or digits, however short the others are", () => {
    assert.isTrue(hasSearchWordOfLength("fix a bug", 3));
    assert.isTrue(hasSearchWordOfLength("a 404", 3));
    assert.isFalse(hasSearchWordOfLength("go to it", 3));
    assert.isTrue(hasSearchWordOfLength("go to it", 2));
  });

  it("is false for text with no word", () => {
    assert.isFalse(hasSearchWordOfLength("", 1));
    assert.isFalse(hasSearchWordOfLength(" - / ", 1));
  });

  it("counts a letter once whether its accent is one character or a separate combining mark", () => {
    const composed = "été";
    const decomposed = "été";

    assert.equal(decomposed.length, 5);
    assert.isTrue(hasSearchWordOfLength(composed, 3));
    assert.isTrue(hasSearchWordOfLength(decomposed, 3));
    assert.isFalse(hasSearchWordOfLength("ét", 3));
  });

  it("counts a letter outside the Basic Multilingual Plane once", () => {
    assert.isFalse(hasSearchWordOfLength("\u{1D504}\u{1D505}", 3));
    assert.isTrue(hasSearchWordOfLength("\u{1D504}\u{1D505}\u{1D507}", 3));
  });
});

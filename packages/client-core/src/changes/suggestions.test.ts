/** Tests how a review comment's body splits into prose and suggested changes. */
import { describe, expect, it } from "vitest";
import { splitSuggestions } from "./suggestions";

describe("splitSuggestions", () => {
  it("keeps a body with no suggestion as one Markdown part", () => {
    expect(splitSuggestions("Use **const** here.")).toEqual([
      { type: "markdown", text: "Use **const** here." },
    ]);
  });

  it("splits prose around a suggestion, in order", () => {
    const body = "Try this:\n```suggestion\nconst a = 1;\nconst b = 2;\n```\nThanks!";
    expect(splitSuggestions(body)).toEqual([
      { type: "markdown", text: "Try this:" },
      { type: "suggestion", lines: ["const a = 1;", "const b = 2;"] },
      { type: "markdown", text: "Thanks!" },
    ]);
  });

  it("reads an empty suggestion as deleting the lines", () => {
    expect(splitSuggestions("```suggestion\n```")).toEqual([{ type: "suggestion", lines: [] }]);
  });

  it("keeps a longer fence's inner text and a suggestion inside another fence as Markdown", () => {
    const inner = "```md\n```suggestion\nx\n```";
    expect(splitSuggestions(inner)).toEqual([{ type: "markdown", text: inner }]);
    const longer = "````suggestion\na\n```\nb\n````";
    expect(splitSuggestions(longer)).toEqual([{ type: "suggestion", lines: ["a", "```", "b"] }]);
  });

  it("keeps an unclosed suggestion as Markdown", () => {
    const body = "Hm\n```suggestion\nx = 1";
    expect(splitSuggestions(body)).toEqual([{ type: "markdown", text: body }]);
  });

  it("keeps other fences as Markdown", () => {
    const body = "```ts\nlet a;\n```";
    expect(splitSuggestions(body)).toEqual([{ type: "markdown", text: body }]);
  });
});

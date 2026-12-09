/**
 * Tests `splitStreamingText`, which splits the text of an open message into
 * its finished paragraphs and the paragraph being written.
 */
import { describe, expect, it } from "vitest";
import { splitStreamingText } from "./streaming-text";

describe("splitStreamingText", () => {
  it("splits paragraphs on blank lines and supports incremental scanning from prior settled text", () => {
    expect(splitStreamingText("The configu")).toEqual({ settled: "", open: "The configu" });
    expect(splitStreamingText("One.\n\nTwo.\n\nThe configu")).toEqual({
      settled: "One.\n\nTwo.\n\n",
      open: "The configu",
    });
    expect(splitStreamingText("One.\n\n")).toEqual({ settled: "One.\n\n", open: "" });
    expect(splitStreamingText("One.\n  \nTwo")).toEqual({ settled: "One.\n  \n", open: "Two" });

    expect(splitStreamingText("One.\n\nTwo.\n\nThree", "One.\n\n")).toEqual({
      settled: "One.\n\nTwo.\n\n",
      open: "Three",
    });
    expect(splitStreamingText("One.\n\nTw", "One.\n\n")).toEqual({
      settled: "One.\n\n",
      open: "Tw",
    });
    expect(splitStreamingText("One.\n\nTw", "One.\n\nTwo.\n\n")).toEqual({
      settled: "One.\n\n",
      open: "Tw",
    });
  });

  it("keeps open fenced code blocks and block-quoted fences in the open part until properly closed", () => {
    expect(splitStreamingText("Run:\n\n```sh\nmake\n\nmake te")).toEqual({
      settled: "Run:\n\n",
      open: "```sh\nmake\n\nmake te",
    });
    expect(splitStreamingText("```sh\nmake\n\n```\n\nThen")).toEqual({
      settled: "```sh\nmake\n\n```\n\n",
      open: "Then",
    });
    expect(splitStreamingText("> ```ts\n> const a = 1;\n>\n> const b")).toEqual({
      settled: "",
      open: "> ```ts\n> const a = 1;\n>\n> const b",
    });
    expect(splitStreamingText("> ```ts\n> const a = 1;\n\nThen")).toEqual({
      settled: "> ```ts\n> const a = 1;\n\n",
      open: "Then",
    });
    const longerFence = "````md\n```\n\n~~~~\n\n```ts\n\n````\n\nDone";
    expect(splitStreamingText(longerFence)).toEqual({
      settled: longerFence.slice(0, -4),
      open: "Done",
    });
    expect(splitStreamingText("```\ncode\n\n``")).toEqual({ settled: "", open: "```\ncode\n\n``" });
  });
});

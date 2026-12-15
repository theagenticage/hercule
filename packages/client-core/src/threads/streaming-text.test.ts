/**
 * Tests `splitStreamingText`, which splits the text of an open message into
 * its finished paragraphs and the paragraph being written, and
 * `splitTurnProse`, which does the same for a running turn's stored text and
 * the tail streamed after it.
 */
import { describe, expect, it } from "vitest";
import { splitStreamingText, splitTurnProse } from "./streaming-text";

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

describe("splitTurnProse", () => {
  it("joins a word the 4 KB cut split between the stored text and the tail", () => {
    expect(splitTurnProse("Intro.\n\nHel", true, "lo world")).toEqual({
      settled: "Intro.\n\n",
      open: "Hello world",
    });
  });

  it("starts a message the rows hold nothing of yet on a paragraph of its own", () => {
    expect(splitTurnProse("First message.", false, "Second")).toEqual({
      settled: "First message.\n\n",
      open: "Second",
    });
    expect(splitTurnProse("", false, "First")).toEqual({ settled: "", open: "First" });
  });

  it("settles the whole text when no message is being written", () => {
    expect(splitTurnProse("One.\n\nTwo, finished", false, "")).toEqual({
      settled: "One.\n\nTwo, finished",
      open: "",
    });
  });

  it("keeps the last paragraph of a message still open open, even when its tail was dropped", () => {
    expect(splitTurnProse("One.\n\nTwo, still go", true, "")).toEqual({
      settled: "One.\n\n",
      open: "Two, still go",
    });
  });
});

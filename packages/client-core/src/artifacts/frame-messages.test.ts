/**
 * Tests that a host reads only well-formed frame messages, and bounds what an
 * artifact's page can make it do: a height within reach, a short error, a
 * send of some text within a prompt's length, and links that open outside.
 */
import { MAX_PROMPT_LENGTH } from "@hercule/contract";
import { describe, expect, it } from "vitest";
import {
  formatArtifactFixRequest,
  MAX_FRAME_ERROR_LENGTH,
  MAX_FRAME_HEIGHT,
  readFrameMessage,
} from "./frame-messages";

describe("readFrameMessage", () => {
  it("reads each message a frame sends", () => {
    expect(readFrameMessage({ type: "ready" })).toEqual({ type: "ready" });
    expect(readFrameMessage({ type: "height", height: 312 })).toEqual({
      type: "height",
      height: 312,
    });
    expect(readFrameMessage({ type: "send", text: "Go with B" })).toEqual({
      type: "send",
      text: "Go with B",
    });
    expect(readFrameMessage({ type: "open", url: "https://example.com/a" })).toEqual({
      type: "open",
      url: "https://example.com/a",
    });
  });

  it("ignores what is not a frame message", () => {
    expect(readFrameMessage("ready")).toBeUndefined();
    expect(readFrameMessage({ type: "theme", vars: {} })).toBeUndefined();
    expect(readFrameMessage({ type: "height", height: "312" })).toBeUndefined();
  });

  it("keeps a height within reach and cuts a long error", () => {
    expect(readFrameMessage({ type: "height", height: -4 })).toEqual({ type: "height", height: 0 });
    expect(readFrameMessage({ type: "height", height: 1e9 })).toEqual({
      type: "height",
      height: MAX_FRAME_HEIGHT,
    });
    const error = readFrameMessage({ type: "error", message: "x".repeat(10_000) });
    expect(error).toEqual({ type: "error", message: "x".repeat(MAX_FRAME_ERROR_LENGTH) });
  });

  it("refuses an empty send and one longer than a prompt", () => {
    expect(readFrameMessage({ type: "send", text: "" })).toBeUndefined();
    expect(
      readFrameMessage({ type: "send", text: "x".repeat(MAX_PROMPT_LENGTH + 1) }),
    ).toBeUndefined();
  });

  it("opens only web and mail links", () => {
    expect(readFrameMessage({ type: "open", url: "mailto:a@example.com" })).toBeDefined();
    expect(readFrameMessage({ type: "open", url: "javascript:alert(1)" })).toBeUndefined();
    expect(readFrameMessage({ type: "open", url: "file:///etc/passwd" })).toBeUndefined();
    expect(readFrameMessage({ type: "open", url: "hercule://session/x" })).toBeUndefined();
  });
});

describe("formatArtifactFixRequest", () => {
  it("names the revision by its reference and quotes the error as a code block", () => {
    expect(
      formatArtifactFixRequest({
        artifactId: "0193f3a9-2e5c-7b41-9a6d-1f3a9c2e77b0",
        revision: 2,
        title: 'Review "time"',
        error: "TypeError: rows is null (line 2)",
      }),
    ).toBe(
      'The artifact "Review \\"time\\"" (artifact:0193f3a9-2e5c-7b41-9a6d-1f3a9c2e77b0@2) shows this error. Please fix it.\n\n```\nTypeError: rows is null (line 2)\n```',
    );
  });
});

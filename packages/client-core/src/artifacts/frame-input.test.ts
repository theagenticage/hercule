/**
 * Tests that a frame may send only for a revision that takes input, shown in
 * the artifact's own thread.
 */
import { describe, expect, it } from "vitest";
import { canFrameSend } from "./frame-input";

const own = "019b0a4e-7c3d-7a11-8f00-3c2b1a000001";
const other = "019b0a4e-7c3d-7a11-8f00-3c2b1a000002";

describe("canFrameSend", () => {
  it("lets a revision that takes input send from its own thread only", () => {
    const artifact = { sessionId: own };
    expect(canFrameSend(artifact, { takesInput: true }, own)).toBe(true);
    expect(canFrameSend(artifact, { takesInput: true }, other)).toBe(false);
    expect(canFrameSend(artifact, { takesInput: true }, undefined)).toBe(false);
    expect(canFrameSend(artifact, { takesInput: false }, own)).toBe(false);
  });
});

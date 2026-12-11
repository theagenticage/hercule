/**
 * Tests that a frame's height is kept per revision and per 40 px of width.
 */
import { describe, expect, it } from "vitest";
import { createFrameHeights } from "./frame-heights";

const id = "019b0a4e-7c3d-7a11-8f00-3c2b1a000001";

describe("createFrameHeights", () => {
  it("reads a height back within the same 40 px of width, for the same revision", () => {
    const heights = createFrameHeights();
    heights.keep({ artifactId: id, revision: 2 }, 600, 312);
    expect(heights.read({ artifactId: id, revision: 2 }, 600)).toBe(312);
    expect(heights.read({ artifactId: id, revision: 2 }, 639)).toBe(312);
    expect(heights.read({ artifactId: id, revision: 2 }, 640)).toBeUndefined();
    expect(heights.read({ artifactId: id, revision: 2 }, 599)).toBeUndefined();
    expect(heights.read({ artifactId: id, revision: 1 }, 600)).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import { isDiskBelowLimit } from "./disk-limit";

describe("whether free disk is below the disk limit", () => {
  it("compares diskFreeBytes strictly below the limit and returns false when metrics are absent", () => {
    for (const { name, free, below } of [
      { name: "one byte under the limit", free: 99, below: true },
      { name: "exactly at the limit", free: 100, below: false },
      { name: "one byte over the limit", free: 101, below: false },
      { name: "no free disk at all", free: 0, below: true },
    ]) {
      expect(isDiskBelowLimit({ diskFreeBytes: free }, 100), name).toBe(below);
    }
    expect(isDiskBelowLimit(null, 100), "no metrics yet").toBe(false);
  });
});

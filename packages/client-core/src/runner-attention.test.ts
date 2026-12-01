import { describe, expect, it } from "vitest";
import { runnerNeedsAttention } from "./runner-attention";

const FOLDER_PROBLEM = {
  kind: "folderNotRemoved",
  since: "2026-11-02T09:12:00.000Z",
  path: "/srv/hercule/scratch/01a1c4f9",
  reason: "It holds folders owned by root, such as bin/Debug.",
  fix: null,
} as const;

describe("runnerNeedsAttention", () => {
  it("is true for a machine with a Runner Problem", () => {
    expect(runnerNeedsAttention({ lifecycle: "active", problems: [FOLDER_PROBLEM] })).toBe(true);
    expect(runnerNeedsAttention({ lifecycle: "draining", problems: [FOLDER_PROBLEM] })).toBe(true);
  });

  it("is false for a machine with none", () => {
    expect(runnerNeedsAttention({ lifecycle: "active", problems: [] })).toBe(false);
  });

  it("is false for a retired machine, which is shown nowhere", () => {
    expect(runnerNeedsAttention({ lifecycle: "retired", problems: [FOLDER_PROBLEM] })).toBe(false);
  });
});

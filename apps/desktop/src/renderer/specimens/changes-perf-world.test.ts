import { describe, expect, it } from "vitest";
import {
  ADDED_FILE_PATH,
  CHANGES_PERF_DIFFS,
  LARGE_FILE_PATH,
  REMOVED_FILE_PATH,
  RENAMED_FILE_PATH,
} from "./changes-perf-world";

const countChangedLines = (diff: { additions: number; deletions: number }): number =>
  diff.additions + diff.deletions;

describe("the Changes benchmark's world", () => {
  it("holds the change the benchmark's numbers are about", () => {
    const total = CHANGES_PERF_DIFFS.reduce((sum, diff) => sum + countChangedLines(diff), 0);
    expect(CHANGES_PERF_DIFFS).toHaveLength(60);
    expect(new Set(CHANGES_PERF_DIFFS.map((diff) => diff.path)).size).toBe(60);
    expect(total).toBeGreaterThan(4500);
    expect(total).toBeLessThan(5500);
    const findDiff = (path: string) => CHANGES_PERF_DIFFS.find((diff) => diff.path === path)!;
    expect(countChangedLines(findDiff(LARGE_FILE_PATH))).toBeGreaterThan(2900);
    expect(findDiff(RENAMED_FILE_PATH).change).toBe("renamed");
    expect(findDiff(ADDED_FILE_PATH).change).toBe("added");
    expect(findDiff(REMOVED_FILE_PATH).change).toBe("removed");
  });
});

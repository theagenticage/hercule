/**
 * Tests the Viewed marks: `keyViewedFile`, `parseViewedFiles`,
 * `markViewedFile` and `pruneViewedFiles`.
 */
import { describe, expect, it } from "vitest";
import {
  MAX_VIEWED_FILES,
  keyViewedFile,
  markViewedFile,
  parseViewedFiles,
  pruneViewedFiles,
  type ChangedFilePlace,
} from "./viewed-files";

const PLACE: ChangedFilePlace = {
  workspaceId: "ws-1",
  checkoutId: "co-1",
  scopeKey: "branch",
  path: "src/a.ts",
};

describe("keyViewedFile", () => {
  it("keys a mark on the file's place and revision, so a new revision is a new key", () => {
    const first = keyViewedFile(PLACE, "rev-1");
    expect(first).toBeDefined();
    expect(keyViewedFile(PLACE, "rev-2")).not.toBe(first);
    expect(keyViewedFile({ ...PLACE, scopeKey: "uncommitted" }, "rev-1")).not.toBe(first);
    expect(keyViewedFile({ ...PLACE, checkoutId: "co-2" }, "rev-1")).not.toBe(first);
  });

  it("keys nothing for a null or absent revision, which can never be kept", () => {
    expect(keyViewedFile(PLACE, null)).toBeUndefined();
    expect(keyViewedFile(PLACE, undefined)).toBeUndefined();
  });
});

describe("parseViewedFiles", () => {
  it("reads a stored list and forgets anything else", () => {
    expect(parseViewedFiles(null)).toEqual([]);
    expect(parseViewedFiles("not json")).toEqual([]);
    expect(parseViewedFiles('{"a":1}')).toEqual([]);
    expect(parseViewedFiles('["a",2,"b"]')).toEqual(["a", "b"]);
  });
});

describe("markViewedFile", () => {
  it("adds a mark as the most recently used, moves one marked again, and removes one unmarked", () => {
    const marks = markViewedFile(markViewedFile([], "a", true), "b", true);
    expect(marks).toEqual(["a", "b"]);
    expect(markViewedFile(marks, "a", true)).toEqual(["b", "a"]);
    expect(markViewedFile(marks, "a", false)).toEqual(["b"]);
  });

  it("drops the least recently used marks past the cap", () => {
    const full = Array.from({ length: MAX_VIEWED_FILES }, (_, index) => `k${String(index)}`);
    const next = markViewedFile(full, "new", true);
    expect(next).toHaveLength(MAX_VIEWED_FILES);
    expect(next[0]).toBe("k1");
    expect(next.at(-1)).toBe("new");
  });
});

describe("pruneViewedFiles", () => {
  it("keeps only the marks of workspaces the workspace read still holds", () => {
    const kept = keyViewedFile(PLACE, "rev-1")!;
    const gone = keyViewedFile({ ...PLACE, workspaceId: "ws-gone" }, "rev-1")!;
    expect(pruneViewedFiles([kept, gone, "broken"], new Set(["ws-1"]))).toEqual([kept]);
  });
});

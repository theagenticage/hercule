import { describe, expect, it } from "vitest";
import { pickReadAhead, type ReadAheadFile } from "./use-file-diffs";

const buildFile = (
  name: string,
  { open = true, binary = false }: { open?: boolean; binary?: boolean } = {},
): ReadAheadFile => ({
  file: {
    path: name,
    previousPath: null,
    change: "modified",
    additions: 1,
    deletions: 1,
    binary,
  },
  open,
});

const NOTHING_HELD = (): boolean => false;

describe("pickReadAhead", () => {
  const files = Array.from({ length: 10 }, (_, index) => buildFile(`f${String(index)}`));

  it("takes the next 2 files after the drawn ones, then 1 before them", () => {
    expect(pickReadAhead(files, 4, 5, NOTHING_HELD)).toEqual(["f6", "f7", "f3"]);
  });

  it("stops at the ends of the list", () => {
    expect(pickReadAhead(files, 0, 8, NOTHING_HELD)).toEqual(["f9"]);
  });

  it("passes over folded files, binary files and diffs already held, to the next that counts", () => {
    const list = [
      buildFile("before-held"),
      buildFile("drawn"),
      buildFile("folded", { open: false }),
      buildFile("binary", { binary: true }),
      buildFile("held"),
      buildFile("one"),
      buildFile("two"),
      buildFile("three"),
    ];
    expect(pickReadAhead(list, 1, 1, (path) => path === "held" || path === "before-held")).toEqual([
      "one",
      "two",
    ]);
  });
});

import { describe, expect, it } from "vitest";
import { pickObservedPaths, pickReadAheadPaths, type ReadAheadFile } from "./read-ahead";

const buildFile = (
  name: string,
  { open = true, binary = false }: { open?: boolean; binary?: boolean } = {},
): ReadAheadFile => ({
  file: { path: name, binary },
  open,
});

describe("pickReadAheadPaths", () => {
  const files = Array.from({ length: 10 }, (_, index) => buildFile(`f${String(index)}`));

  it("takes the next 2 files after the drawn ones, then 1 before them", () => {
    expect(pickReadAheadPaths(files, 4, 5)).toEqual(["f6", "f7", "f3"]);
  });

  it("stops at the ends of the list", () => {
    expect(pickReadAheadPaths(files, 0, 8)).toEqual(["f9"]);
    expect(pickReadAheadPaths(files, 1, 9)).toEqual(["f0"]);
    expect(pickReadAheadPaths(files, 0, 9)).toEqual([]);
  });

  it("gives a folded file and a binary file a place of the window, and reads neither", () => {
    const list = [
      buildFile("before-folded", { open: false }),
      buildFile("drawn"),
      buildFile("folded", { open: false }),
      buildFile("binary", { binary: true }),
      buildFile("one"),
      buildFile("two"),
    ];
    // The window of "drawn" is "folded" and "binary" after it and "before-folded" before it.
    expect(pickReadAheadPaths(list, 1, 1)).toEqual([]);
    // The window of "binary" is "one" and "two" after it, and "folded" before it.
    expect(pickReadAheadPaths(list, 3, 3)).toEqual(["one", "two"]);
  });
});

describe("pickObservedPaths", () => {
  it("holds the drawn files that are read, then the read-ahead window", () => {
    const list = [
      buildFile("before"),
      buildFile("folded", { open: false }),
      buildFile("drawn"),
      buildFile("binary", { binary: true }),
      buildFile("after"),
    ];
    expect(pickObservedPaths(list, 1, 3)).toEqual(["drawn", "after", "before"]);
  });
});

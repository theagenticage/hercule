import { describe, expect, it } from "vitest";
import { pickObservedPaths, type ReadAheadFile } from "./read-ahead";

const buildFile = (
  name: string,
  { open = true, binary = false }: { open?: boolean; binary?: boolean } = {},
): ReadAheadFile => ({
  file: { path: name, binary },
  open,
});

describe("pickObservedPaths", () => {
  const files = Array.from({ length: 10 }, (_, index) => buildFile(`f${String(index)}`));

  it("takes the drawn files, then the next 2 files after them, then 1 before them", () => {
    expect(pickObservedPaths(files, 4, 5)).toEqual(["f4", "f5", "f6", "f7", "f3"]);
  });

  it("stops at the ends of the list", () => {
    expect(pickObservedPaths(files, 0, 8)).toEqual(files.map(({ file }) => file.path));
    expect(pickObservedPaths(files, 1, 9)).toEqual([
      "f1",
      "f2",
      "f3",
      "f4",
      "f5",
      "f6",
      "f7",
      "f8",
      "f9",
      "f0",
    ]);
    expect(pickObservedPaths(files, 0, 0)).toEqual(["f0", "f1", "f2"]);
  });

  it("gives a folded file and a binary file a place, and reads neither", () => {
    const list = [
      buildFile("before-folded", { open: false }),
      buildFile("drawn"),
      buildFile("folded", { open: false }),
      buildFile("binary", { binary: true }),
      buildFile("one"),
      buildFile("two"),
    ];
    // Drawn "drawn": the window is "folded" and "binary" after it and "before-folded" before it.
    expect(pickObservedPaths(list, 1, 1)).toEqual(["drawn"]);
    // Drawn "binary": the window is "one" and "two" after it, and "folded" before it.
    expect(pickObservedPaths(list, 3, 3)).toEqual(["one", "two"]);
    // A drawn folded or binary file is not read either.
    expect(pickObservedPaths(list, 1, 3)).toEqual(["drawn", "one", "two"]);
  });
});

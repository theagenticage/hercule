import { describe, expect, it } from "vitest";
import { attributeChangedFiles, type CommandWindow } from "./edit-attribution";

const file = (name: string, ctimeNs: bigint | null) => ({ name, ctimeNs });
const window = (
  sessionId: string,
  startNs: bigint,
  endNs: bigint | undefined,
  mayImportContent = false,
): CommandWindow => ({ sessionId, startNs, endNs, mayImportContent });

/** Attributes the files and returns the result by name: `session:file` for a credited file. */
const attributeNamedFiles = (
  files: ReadonlyArray<ReturnType<typeof file>>,
  windows: ReadonlyArray<CommandWindow>,
  previousListingStartedAtNs = 0n,
  scannedAtNs = 1_000_000_000n,
) => {
  const result = attributeChangedFiles(files, windows, { previousListingStartedAtNs, scannedAtNs });
  return {
    credited: result.credited.map(({ file: { name }, sessionId }) => `${sessionId}:${name}`),
    ambiguous: result.ambiguous.map(({ file: { name }, sessionIds }) => [
      name,
      [...sessionIds].sort(),
    ]),
    unattributed: result.unattributed.map(({ name }) => name),
  };
};

describe("a file with a ctime", () => {
  it("attributes by inclusive window bounds, open/unknown starts, same-session overlaps, and ambiguity", () => {
    expect(attributeNamedFiles([file("a", 15n)], [window("A", 10n, 20n)]), "single").toEqual({
      credited: ["A:a"],
      ambiguous: [],
      unattributed: [],
    });

    const overlapping = [window("A", 10n, 30n), window("B", 20n, 40n)];
    expect(
      attributeNamedFiles([file("a", 15n), file("b", 35n)], overlapping).credited,
      "non-overlapping ctimes in overlapping windows",
    ).toEqual(["A:a", "B:b"]);
    expect(attributeNamedFiles([file("both", 25n)], overlapping), "two sessions hold").toEqual({
      credited: [],
      ambiguous: [["both", ["A", "B"]]],
      unattributed: [],
    });

    expect(
      attributeNamedFiles([file("a", 5n), file("b", 21n)], [window("A", 10n, 20n)]),
      "outside window",
    ).toEqual({
      credited: [],
      ambiguous: [],
      unattributed: ["a", "b"],
    });

    expect(
      attributeNamedFiles([file("start", 10n), file("end", 20n)], [window("A", 10n, 20n)]).credited,
      "inclusive endpoints",
    ).toEqual(["A:start", "A:end"]);
    expect(
      attributeNamedFiles([file("tie", 20n)], [window("A", 10n, 20n), window("B", 20n, 30n)])
        .ambiguous,
      "boundary tie between sessions",
    ).toEqual([["tie", ["A", "B"]]]);
    expect(
      attributeNamedFiles([file("a", 25n)], [window("A", 10n, 30n), window("A", 20n, 40n)])
        .credited,
      "two windows of same session",
    ).toEqual(["A:a"]);

    expect(
      attributeNamedFiles(
        [file("later", 1_000_000n), file("earlier", 9n)],
        [window("A", 10n, undefined)],
      ),
      "open window",
    ).toEqual({
      credited: ["A:later"],
      ambiguous: [],
      unattributed: ["earlier"],
    });
    expect(
      attributeNamedFiles([file("x", 25n)], [window("A", 10n, undefined), window("B", 20n, 30n)])
        .ambiguous,
      "open vs closed overlap",
    ).toEqual([["x", ["A", "B"]]]);

    expect(
      attributeNamedFiles([file("early", 1n), file("late", 21n)], [window("A", 0n, 20n)]),
      "unknown start",
    ).toEqual({
      credited: ["A:early"],
      ambiguous: [],
      unattributed: ["late"],
    });
    expect(
      attributeNamedFiles(
        [file("x", 25n), file("y", 40n)],
        [window("A", 0n, 50n), window("B", 20n, 30n)],
      ),
      "unknown start overlap",
    ).toEqual({
      credited: ["A:y"],
      ambiguous: [["x", ["A", "B"]]],
      unattributed: [],
    });
  });
});

describe("a deleted file", () => {
  const deleted = file("gone", null);

  it("attributes to sessions overlapping [previousListingStartedAtNs, scannedAtNs] inclusively", () => {
    expect(
      attributeNamedFiles([deleted], [window("A", 50n, 60n), window("B", 10n, 20n)], 40n).credited,
      "single overlapping window",
    ).toEqual(["A:gone"]);
    expect(
      attributeNamedFiles([deleted], [window("A", 10n, 40n)], 40n).credited,
      "ends at previous listing start",
    ).toEqual(["A:gone"]);
    expect(
      attributeNamedFiles([deleted], [window("A", 10n, undefined)], 40n).credited,
      "open window",
    ).toEqual(["A:gone"]);
    expect(
      attributeNamedFiles([deleted], [window("A", 50n, 60n), window("B", 55n, undefined)], 40n)
        .ambiguous,
      "two sessions",
    ).toEqual([["gone", ["A", "B"]]]);
    expect(
      attributeNamedFiles([deleted], [window("A", 10n, 39n)], 40n).unattributed,
      "ended before previous listing",
    ).toEqual(["gone"]);
    expect(
      attributeNamedFiles([deleted], [window("A", 50n, 60n), window("A", 70n, undefined)], 40n)
        .credited,
      "multiple windows same session",
    ).toEqual(["A:gone"]);
    expect(
      attributeNamedFiles([deleted], [window("A", 50n, 60n), window("B", 90n, undefined)], 40n, 80n)
        .credited,
      "excludes window started after scan",
    ).toEqual(["A:gone"]);
    expect(
      attributeNamedFiles([deleted], [window("A", 80n, undefined)], 40n, 80n).credited,
      "starts exactly at scan",
    ).toEqual(["A:gone"]);
  });
});

describe("a file with a ctime from before the previous listing started", () => {
  const moved = file("new-dir/f.txt", 15n);

  it("falls back to listing-interval attribution for older ctimes while preserving ctime attribution at/after boundary", () => {
    expect(
      attributeNamedFiles([moved], [window("B", 10n, 20n), window("A", 50n, 60n)], 40n).credited,
      "single session since previous listing",
    ).toEqual(["A:new-dir/f.txt"]);
    expect(
      attributeNamedFiles([moved], [window("B", 10n, undefined), window("A", 50n, 60n)], 40n)
        .ambiguous,
      "two sessions since previous listing",
    ).toEqual([["new-dir/f.txt", ["A", "B"]]]);
    expect(
      attributeNamedFiles([file("f", 40n)], [window("B", 10n, 40n), window("A", 50n, 60n)], 40n)
        .credited,
      "ctime ties previous listing start",
    ).toEqual(["B:f"]);
    expect(
      attributeNamedFiles(
        [file("new-dir/f.txt", 45n)],
        [window("B", 42n, undefined), window("A", 50n, 60n)],
        40n,
      ).credited,
      "written after previous listing start",
    ).toEqual(["B:new-dir/f.txt"]);
  });
});

describe("a window of a command that may import content", () => {
  it("credits nobody for what changed in it, a deletion included, whoever else ran then", () => {
    const windows = [window("A", 10n, 20n, true), window("B", 15n, 40n), window("A", 50n, 60n)];
    const result = attributeChangedFiles(
      [file("merged", 12n), file("shared", 18n), file("deleted", null), file("later", 55n)],
      windows,
      { previousListingStartedAtNs: 5n, scannedAtNs: 70n },
    );
    expect(result.credited.map(({ file: { name }, sessionId }) => `${sessionId}:${name}`)).toEqual([
      "A:later",
    ]);
    expect(result.ambiguous).toEqual([]);
    expect(
      result.unknownOrigin.map(({ file: { name }, sessionIds }) => [name, [...sessionIds]]),
    ).toEqual([
      ["merged", ["A"]],
      ["shared", ["A"]],
      ["deleted", ["A"]],
    ]);
  });
});

import { describe, expect, it } from "vitest";
import type { SkillFile, SkillFileMode } from "@hercule/protocol";
import { computeSkillFileChanges } from "./diff";

const utf8 = new TextEncoder();

const file = (
  path: string,
  content: string | Uint8Array,
  mode: SkillFileMode = "644",
): SkillFile => ({
  path,
  mode,
  content: typeof content === "string" ? utf8.encode(content) : content,
});

/** Returns a text of `count` numbered lines, each ending in a newline. */
const numberedLines = (count: number): string =>
  Array.from({ length: count }, (_, index) => `line ${index + 1}\n`).join("");

/** Returns the patch of the only change between one file and another at the same path. */
const patchBetween = (before: string, after: string): string | null =>
  computeSkillFileChanges([file("a.md", before)], [file("a.md", after)])[0]!.patch;

const MIB = 1024 * 1024;

describe("computeSkillFileChanges", () => {
  it("reports each kind of change, sorted by path, and leaves out unchanged files", () => {
    const current = [
      file("SKILL.md", "same\n"),
      file("notes.md", "old\n"),
      file("run.sh", "echo hi\n"),
      file("gone.md", "bye\n"),
    ];
    const revision = [
      file("run.sh", "echo hi\n", "755"),
      file("notes.md", "new\n", "755"),
      file("SKILL.md", "same\n"),
      file("added.md", "hello\nworld\n"),
    ];

    expect(computeSkillFileChanges(current, revision)).toEqual([
      {
        path: "added.md",
        change: "added",
        mode: "644",
        patch: "@@ -0,0 +1,2 @@\n+hello\n+world\n",
        patchOmitted: null,
      },
      {
        path: "gone.md",
        change: "removed",
        mode: null,
        patch: "@@ -1,1 +0,0 @@\n-bye\n",
        patchOmitted: null,
      },
      {
        path: "notes.md",
        change: "modified",
        mode: "755",
        patch: "@@ -1,1 +1,1 @@\n-old\n+new\n",
        patchOmitted: null,
      },
      { path: "run.sh", change: "modeChanged", mode: "755", patch: "", patchOmitted: null },
    ]);
  });

  it("handles null current revision, UTF-8 byte path sorting, context lines, EOF newlines, CRLF, and BOM", () => {
    const addedOnly = computeSkillFileChanges(null, [file("b.md", "b\n"), file("a.md", "")]);
    expect(addedOnly).toEqual([
      { path: "a.md", change: "added", mode: "644", patch: "", patchOmitted: null },
      {
        path: "b.md",
        change: "added",
        mode: "644",
        patch: "@@ -0,0 +1,1 @@\n+b\n",
        patchOmitted: null,
      },
    ]);

    const paths = computeSkillFileChanges(null, [
      file("！.md", "x"),
      file("\u{1F600}.md", "x"),
      file("Z.md", "x"),
    ]).map((change) => change.path);
    expect(paths).toEqual(["Z.md", "！.md", "\u{1F600}.md"]);

    const before = numberedLines(20);
    const after = before.replace("line 10\n", "line ten\n");
    expect(patchBetween(before, after)).toBe(
      "@@ -7,7 +7,7 @@\n line 7\n line 8\n line 9\n-line 10\n+line ten\n line 11\n line 12\n line 13\n",
    );
    expect(patchBetween("a\nb", "a\nb\n")).toBe(
      "@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n",
    );
    expect(patchBetween("a\r\nb\r\n", "a\r\nc\r\n")).toBe("@@ -1,2 +1,2 @@\n a\r\n-b\r\n+c\r\n");
    expect(patchBetween("a\n", "﻿a\n")).toBe("@@ -1,1 +1,1 @@\n-a\n+﻿a\n");
  });

  it("omits binary and oversized patches and enforces the 1 MiB total patch budget in path order", () => {
    for (const [label, binary] of [
      ["a NUL byte", new Uint8Array([0x61, 0x00, 0x62])],
      ["invalid UTF-8", new Uint8Array([0x61, 0xff, 0x62])],
    ] as const) {
      const [modified, added] = computeSkillFileChanges(
        [file("a.bin", "text\n")],
        [file("a.bin", binary), file("b.bin", binary)],
      );
      expect(modified, label).toMatchObject({
        change: "modified",
        patch: null,
        patchOmitted: "binary",
      });
      expect(added, label).toMatchObject({ change: "added", patch: null, patchOmitted: "binary" });
    }

    const large = "x".repeat(MIB + 1);
    const oversized = computeSkillFileChanges(
      [file("grew.md", "small\n"), file("shrank.md", large)],
      [file("grew.md", large), file("shrank.md", "small\n")],
    );
    expect(oversized.map((change) => change.patchOmitted)).toEqual(["tooLarge", "tooLarge"]);

    const third = `${"x".repeat(MIB / 3)}\n`;
    const budgeted = computeSkillFileChanges(null, [
      file("c.md", third),
      file("a.md", third),
      file("d.md", "small\n"),
      file("b.md", third),
    ]);
    expect(budgeted.map((change) => [change.path, change.patchOmitted])).toEqual([
      ["a.md", null],
      ["b.md", null],
      ["c.md", "tooLarge"],
      ["d.md", null],
    ]);
  });

  it("replaces every line in one hunk past the line budget, keeps full added files, and shares the budget across files", () => {
    const before600 = numberedLines(600);
    const after600 = `${before600.replaceAll("line", "row")}end`;
    const removed = before600.replaceAll(/^/gm, "-").slice(0, -1);
    const added = after600.replaceAll(/^/gm, "+");
    expect(patchBetween(before600, after600)).toBe(
      `@@ -1,600 +1,601 @@\n${removed}${added}\n\\ No newline at end of file\n`,
    );

    const bigText = numberedLines(1500);
    const [bigAdded] = computeSkillFileChanges(null, [file("big.md", bigText)]);
    expect(bigAdded!.patch).toBe(
      `@@ -0,0 +1,1500 @@\n${bigText.replaceAll(/^/gm, "+").slice(0, -1)}`,
    );

    const paths = Array.from({ length: 50 }, (_, index) => `${String(index).padStart(2, "0")}.md`);
    const afterShared = before600.replaceAll(/^line (\d+)$/gm, (line, number: string) =>
      Number(number) % 3 === 0 ? `LINE ${number}` : line,
    );
    const sharedChanges = computeSkillFileChanges(
      paths.map((path) => file(path, before600)),
      paths.map((path) => file(path, afterShared)),
    );
    const diffed = sharedChanges.filter((change) => change.patch?.includes("\n line 1\n"));
    const replaced = sharedChanges.filter((change) =>
      change.patch?.startsWith("@@ -1,600 +1,600 @@\n-line 1\n-line 2\n"),
    );
    expect(diffed.map((change) => change.path)).toEqual(paths.slice(0, 10));
    expect(replaced).toHaveLength(40);
  });
});

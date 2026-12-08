/**
 * Tests `buildApprovalCard(openRequest)`, which builds all the text of the
 * permission card: its title, what the request is about, and one row per
 * offered decision.
 * No code in `apps/web` writes any of this text.
 *
 * The fixtures are the five kinds of `OpenRequest` a session can have, typed
 * with the contract's `OpenRequest` so no type is repeated here.
 */
import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_LENGTH, type OpenRequest } from "@hercule/contract";
import { formatDescribeLine } from "../notifications";
import { buildApprovalCard, MAX_PROPOSED_LINES } from "./approval";

const IDENTITY = { requestId: "req-1", itemId: "tool-1" };

const COMMAND: OpenRequest = {
  ...IDENTITY,
  kind: "command_approval",
  decisions: ["allow", "allow_always", "deny", "cancel"],
  detail: { command: "ls -la" },
};

describe("buildApprovalCard", () => {
  it("builds decision rows, titles, and subjects for command, file_change, file_read, and tool approvals", () => {
    const card = buildApprovalCard(COMMAND);
    expect(card.rows.map((row) => row.id)).toEqual(["allow", "allow_always", "deny", "cancel"]);
    expect(card.title.trim()).not.toBe("");
    for (const row of card.rows) {
      expect(row.label.trim(), `${row.id} has no label`).not.toBe("");
      expect(
        formatDescribeLine(row.describeLine).trim(),
        `${row.id} has no describe line`,
      ).not.toBe("");
    }
    expect(new Set(card.rows.map((row) => row.label)).size).toBe(4);
    expect(new Set(card.rows.map((row) => formatDescribeLine(row.describeLine))).size).toBe(4);
    expect(card.rows.every((row) => !row.primary)).toBe(true);
    expect(card.subject).toEqual(["ls -la"]);
    expect(card.code).toBe(true);
    expect(card.questions).toEqual([]);
    expect(card).not.toHaveProperty("note");

    expect(
      buildApprovalCard({ ...COMMAND, decisions: ["allow", "deny", "cancel"] }).rows.map(
        (r) => r.id,
      ),
    ).toEqual(["allow", "deny", "cancel"]);

    const fileChange = buildApprovalCard({
      ...COMMAND,
      kind: "file_change_approval",
      detail: { paths: ["src/auth.ts", "src/auth.test.ts"] },
    });
    expect(fileChange.subject).toEqual(["src/auth.ts", "src/auth.test.ts"]);
    expect(fileChange.code).toBe(true);
    expect(fileChange.changes).toEqual([]);

    const fileRead = buildApprovalCard({
      ...COMMAND,
      kind: "file_read_approval",
      detail: { paths: ["docs/"] },
    });
    expect(fileRead.subject).toEqual(["docs/"]);
    expect(fileRead.code).toBe(true);

    const tool = buildApprovalCard({
      ...COMMAND,
      kind: "tool_approval",
      detail: { toolName: "WebFetch" },
    });
    expect(tool.title).toContain("WebFetch");
    expect(tool.subject).toEqual([]);
  });

  it("diffs proposed file changes: context/added/removed lines, newlines, CR markers, no-op/empty/replaceAll notes", () => {
    type Change = { path: string; oldText?: string; newText: string; replaceAll?: true };
    const buildChanges = (
      paths: readonly string[],
      changes: readonly Change[],
      changesTruncated?: true,
    ) =>
      buildApprovalCard({
        ...COMMAND,
        kind: "file_change_approval",
        detail: { paths, changes, ...(changesTruncated ? { changesTruncated } : {}) },
      });
    const readLines = (change: Change): readonly string[] =>
      buildChanges([change.path], [change]).changes[0]!.hunks[0]!.lines.map(
        (line) => `${line.kind} ${line.text}`,
      );

    const edit = buildChanges(
      ["src/a.ts"],
      [{ path: "src/a.ts", oldText: "one\ntwo\nthree\n", newText: "one\nTWO\n2b\nthree\n" }],
    );
    expect(edit.changes).toEqual([
      {
        path: "src/a.ts",
        hunks: [
          {
            note: null,
            lines: [
              { kind: "context", text: "one", carriageReturn: false, sign: null, label: null },
              {
                kind: "removed",
                text: "two",
                carriageReturn: false,
                sign: "-",
                label: "Removed",
              },
              { kind: "added", text: "TWO", carriageReturn: false, sign: "+", label: "Added" },
              { kind: "added", text: "2b", carriageReturn: false, sign: "+", label: "Added" },
              { kind: "context", text: "three", carriageReturn: false, sign: null, label: null },
            ],
          },
        ],
      },
    ]);
    expect(edit.changesNote).toBeNull();
    expect(edit.subject).toEqual([]);

    expect(readLines({ path: "new.txt", newText: "hi\nthere" })).toEqual([
      "added hi",
      "added there",
    ]);
    expect(readLines({ path: "old.txt", oldText: "gone", newText: "" })).toEqual(["removed gone"]);

    expect(readLines({ path: "a", oldText: "one\ntwo", newText: "one\ntwo\n" })).toEqual([
      "context one",
      "removed two",
      "note No newline at end of the shown text",
      "added two",
    ]);
    expect(readLines({ path: "a", oldText: "two\n", newText: "two" })).toEqual([
      "removed two",
      "added two",
      "note No newline at end of the shown text",
    ]);

    const cut = `${"x".repeat(MAX_MESSAGE_LENGTH - 2)}\ud83d`;
    expect(
      buildChanges(
        ["a"],
        [{ path: "a", oldText: cut, newText: "new\n" }],
        true,
      ).changes[0]!.hunks[0]!.lines.map((l) => `${l.kind} ${l.text}`),
    ).toEqual([`removed ${cut}`, "added new"]);
    expect(
      buildChanges(
        ["a"],
        [{ path: "a", oldText: "same", newText: "same\n" }],
        true,
      ).changes[0]!.hunks[0]!.lines.map((l) => `${l.kind} ${l.text}`),
    ).toEqual(["removed same", "added same"]);

    expect(
      buildChanges(
        ["a"],
        [{ path: "a", oldText: "x\r\n", newText: "x\n" }],
      ).changes[0]!.hunks[0]!.lines.map(({ kind, text, carriageReturn }) => ({
        kind,
        text,
        carriageReturn,
      })),
    ).toEqual([
      { kind: "removed", text: "x", carriageReturn: true },
      { kind: "added", text: "x", carriageReturn: false },
    ]);
    expect(
      buildChanges(
        ["a"],
        [{ path: "a", oldText: "x\r\n", newText: "x␍\n" }],
      ).changes[0]!.hunks[0]!.lines.map(({ kind, text, carriageReturn }) => ({
        kind,
        text,
        carriageReturn,
      })),
    ).toEqual([
      { kind: "removed", text: "x", carriageReturn: true },
      { kind: "added", text: "x␍", carriageReturn: false },
    ]);

    expect(readLines({ path: "a", oldText: "same\n", newText: "same\n" })).toEqual([
      "context same",
      "note The shown text does not change.",
    ]);
    expect(readLines({ path: "a", oldText: "", newText: "" })).toEqual([
      "note The shown text does not change.",
    ]);
    expect(readLines({ path: "a", newText: "" })).toEqual(["note Empty file."]);
    expect(
      buildChanges(["a"], [{ path: "a", oldText: "x", newText: "y", replaceAll: true }]).changes[0]!
        .hunks[0]!.note,
    ).toBe("Replaces every match in the file.");
  });

  it("bounds proposed change lines, notes truncation, groups hunks by file, and keeps unshown paths in subject", () => {
    const buildChanges = (
      paths: readonly string[],
      changes: readonly { path: string; oldText?: string; newText: string }[],
      changesTruncated?: true,
    ) =>
      buildApprovalCard({
        ...COMMAND,
        kind: "file_change_approval",
        detail: { paths, changes, ...(changesTruncated ? { changesTruncated } : {}) },
      });

    expect(buildChanges(["a"], [{ path: "a", newText: "x" }], true).changesNote).toBe(
      "Only part of the change is shown.",
    );

    const bounded = buildChanges(
      ["a", "b"],
      [
        { path: "a", newText: "x\n".repeat(MAX_PROPOSED_LINES - 1) },
        { path: "b", oldText: "1\n2", newText: "3\n4" },
      ],
    );
    expect(bounded.changes.flatMap((f) => f.hunks.flatMap((h) => h.lines))).toHaveLength(
      MAX_PROPOSED_LINES,
    );
    expect(bounded.changes[1]!.hunks[0]!.lines.map((l) => l.text)).toEqual(["1"]);
    expect(bounded.changesNote).toBe("Only part of the change is shown.");

    const overflow = buildChanges(
      ["a", "b"],
      [
        { path: "a", newText: "x\n".repeat(MAX_PROPOSED_LINES + 1) },
        { path: "b", oldText: "1", newText: "2" },
        { path: "c", oldText: "3", newText: "4" },
      ],
    );
    expect(overflow.changes.map((f) => f.path)).toEqual(["a"]);
    expect(overflow.subject).toEqual(["b", "c"]);
    expect(overflow.changesNote).toBe("Only part of the change is shown.");

    const grouped = buildChanges(
      ["a.ts", "b.ts", "c.ts"],
      [
        { path: "a.ts", oldText: "1", newText: "x" },
        { path: "b.ts", oldText: "2", newText: "y" },
        { path: "a.ts", oldText: "3", newText: "z" },
      ],
    );
    expect(grouped.changes.map((f) => [f.path, f.hunks.length])).toEqual([
      ["a.ts", 2],
      ["b.ts", 1],
    ]);
    expect(grouped.subject).toEqual(["c.ts"]);
  });

  it("builds question cards with singular/plural titles, multiSelect notes, and secret warnings", () => {
    const single = buildApprovalCard({
      ...IDENTITY,
      kind: "question",
      detail: {
        questions: [
          {
            question: "Which database should it use?",
            header: "Database",
            options: [
              { label: "SQLite", description: "the one Hercule ships" },
              { label: "Postgres", description: "somebody else's server" },
            ],
            multiSelect: false,
          },
        ],
      },
    });
    expect(single.rows).toEqual([]);
    expect(single.title).toBe("The agent needs an answer.");
    expect(single.subject).toEqual([]);
    expect(single.code).toBe(false);
    expect(single).not.toHaveProperty("note");
    expect(single.questions).toHaveLength(1);
    expect(single.questions[0]).toMatchObject({
      header: "Database",
      question: "Which database should it use?",
      options: [
        { label: "SQLite", description: "the one Hercule ships" },
        { label: "Postgres", description: "somebody else's server" },
      ],
      multiSelect: false,
      secretWarning: null,
    });

    const multi = buildApprovalCard({
      ...IDENTITY,
      kind: "question",
      detail: {
        questions: [
          {
            question: "Which features?",
            header: "Features",
            options: [{ label: "Rules", description: "" }],
            multiSelect: true,
          },
          {
            question: "Which branch?",
            header: "Branch",
            options: [],
            multiSelect: false,
          },
        ],
      },
    });
    expect(multi.title).toBe("The agent needs answers.");
    expect(multi.questions.map((q) => q.header)).toEqual(["Features", "Branch"]);
    expect(multi.questions.map((q) => q.multiSelect)).toEqual([true, false]);
    expect(multi.questions[0]?.options).toEqual([{ label: "Rules", description: "" }]);
    expect(multi.questions[0]?.note).toMatch(/more than one/i);
    expect(multi.questions[1]?.note).toBeNull();

    const secret = buildApprovalCard({
      ...IDENTITY,
      kind: "question",
      detail: {
        questions: [
          {
            question: "Which token?",
            header: "Token",
            options: [],
            multiSelect: false,
            secret: true,
          },
        ],
      },
    });
    expect(secret.questions[0]?.secretWarning).toBe(
      "The agent asked to keep this answer secret. It is stored in the thread like any other answer.",
    );
  });
});

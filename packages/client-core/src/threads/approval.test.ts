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
  it("offers one row per decision the request lists, in order, each with its own label and describe line", () => {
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
    // The user cannot choose between answers that read the same, so every
    // label and every describe line must be different.
    expect(new Set(card.rows.map((row) => row.label)).size).toBe(4);
    expect(new Set(card.rows.map((row) => formatDescribeLine(row.describeLine))).size).toBe(4);
    // No answer to an approval carries more weight than the others.
    expect(card.rows.every((row) => !row.primary)).toBe(true);
  });

  it("offers no allow-always row when the request does not list that decision", () => {
    const card = buildApprovalCard({ ...COMMAND, decisions: ["allow", "deny", "cancel"] });

    expect(card.rows.map((row) => row.id)).toEqual(["allow", "deny", "cancel"]);
  });

  it("uses a command_approval's command as its subject, and marks it as code", () => {
    const card = buildApprovalCard(COMMAND);

    expect(card.subject).toEqual(["ls -la"]);
    expect(card.code).toBe(true);
    expect(card).not.toHaveProperty("note");
  });

  it("uses every path of a file_change_approval as its subject, in order, as code", () => {
    const request: OpenRequest = {
      ...COMMAND,
      kind: "file_change_approval",
      detail: { paths: ["src/auth.ts", "src/auth.test.ts"] },
    };
    const card = buildApprovalCard(request);

    expect(card.subject).toEqual(["src/auth.ts", "src/auth.test.ts"]);
    expect(card.code).toBe(true);
    expect(card.changes).toEqual([]);
  });

  describe("the changes a file_change_approval proposes", () => {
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
    /** Returns each line of the card's first hunk as `<kind> <text>`. */
    const readLines = (change: Change): readonly string[] =>
      buildChanges([change.path], [change]).changes[0]!.hunks[0]!.lines.map(
        (line) => `${line.kind} ${line.text}`,
      );

    it("shows the lines an edit replaces and the lines it writes, keeping the lines both share as context", () => {
      const card = buildChanges(
        ["src/a.ts"],
        [{ path: "src/a.ts", oldText: "one\ntwo\nthree\n", newText: "one\nTWO\n2b\nthree\n" }],
      );

      expect(card.changes).toEqual([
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
      expect(card.changesNote).toBeNull();
      // The path names itself above its change, so the subject does not repeat it.
      expect(card.subject).toEqual([]);
    });

    it("shows a write with no old text as added lines only, and a removal as removed lines only", () => {
      expect(readLines({ path: "new.txt", newText: "hi\nthere" })).toEqual([
        "added hi",
        "added there",
      ]);
      expect(readLines({ path: "old.txt", oldText: "gone", newText: "" })).toEqual([
        "removed gone",
      ]);
    });

    it("shows a final newline added or removed as a change, never as kept lines", () => {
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
    });

    it("says nothing about a final newline when the runner says it cut the changes", () => {
      // Cut inside a surrogate pair, the text shows no sign of the cut.
      const cut = `${"x".repeat(MAX_MESSAGE_LENGTH - 2)}\ud83d`;
      const card = buildChanges(["a"], [{ path: "a", oldText: cut, newText: "new\n" }], true);

      expect(card.changes[0]!.hunks[0]!.lines.map((line) => `${line.kind} ${line.text}`)).toEqual([
        `removed ${cut}`,
        "added new",
      ]);
    });

    it("still draws a final newline added as a change when the runner cut another text", () => {
      const card = buildChanges(["a"], [{ path: "a", oldText: "same", newText: "same\n" }], true);

      expect(card.changes[0]!.hunks[0]!.lines.map((line) => `${line.kind} ${line.text}`)).toEqual([
        "removed same",
        "added same",
      ]);
    });

    it("keeps a line's carriage return out of its text and marks it apart, so a change of line endings shows", () => {
      const lines = buildChanges(["a"], [{ path: "a", oldText: "x\r\n", newText: "x\n" }])
        .changes[0]!.hunks[0]!.lines;

      expect(
        lines.map(({ kind, text, carriageReturn }) => ({ kind, text, carriageReturn })),
      ).toEqual([
        { kind: "removed", text: "x", carriageReturn: true },
        { kind: "added", text: "x", carriageReturn: false },
      ]);
    });

    it("keeps a literal ␍ in the text as text, never as the carriage return mark", () => {
      const lines = buildChanges(["a"], [{ path: "a", oldText: "x\r\n", newText: "x␍\n" }])
        .changes[0]!.hunks[0]!.lines;

      expect(
        lines.map(({ kind, text, carriageReturn }) => ({ kind, text, carriageReturn })),
      ).toEqual([
        { kind: "removed", text: "x", carriageReturn: true },
        { kind: "added", text: "x␍", carriageReturn: false },
      ]);
    });

    it("says when the shown text does not change", () => {
      expect(readLines({ path: "a", oldText: "same\n", newText: "same\n" })).toEqual([
        "context same",
        "note The shown text does not change.",
      ]);
      expect(readLines({ path: "a", oldText: "", newText: "" })).toEqual([
        "note The shown text does not change.",
      ]);
    });

    it("says a new file is empty rather than drawing an empty box", () => {
      expect(readLines({ path: "a", newText: "" })).toEqual(["note Empty file."]);
    });

    it("says an edit replaces every match when the harness says so", () => {
      const card = buildChanges(
        ["a"],
        [{ path: "a", oldText: "x", newText: "y", replaceAll: true }],
      );

      expect(card.changes[0]!.hunks[0]!.note).toBe("Replaces every match in the file.");
    });

    it("says only part of the change is shown when the runner cut it", () => {
      const card = buildChanges(["a"], [{ path: "a", newText: "x" }], true);

      expect(card.changesNote).toBe("Only part of the change is shown.");
    });

    it("draws at most MAX_PROPOSED_LINES lines, and says the rest is not shown", () => {
      const long = { path: "a", newText: "x\n".repeat(MAX_PROPOSED_LINES - 1) };
      const card = buildChanges(
        ["a", "b"],
        [long, { path: "b", oldText: "1\n2", newText: "3\n4" }],
      );

      expect(card.changes.flatMap((file) => file.hunks.flatMap((hunk) => hunk.lines))).toHaveLength(
        MAX_PROPOSED_LINES,
      );
      expect(card.changes[1]!.hunks[0]!.lines.map((line) => line.text)).toEqual(["1"]);
      expect(card.changesNote).toBe("Only part of the change is shown.");
    });

    it("keeps naming a file in the subject when the line bound leaves out its every change", () => {
      const card = buildChanges(
        ["a", "b"],
        [
          { path: "a", newText: "x\n".repeat(MAX_PROPOSED_LINES + 1) },
          { path: "b", oldText: "1", newText: "2" },
          // A path only a left-out change names is named too.
          { path: "c", oldText: "3", newText: "4" },
        ],
      );

      expect(card.changes.map((file) => file.path)).toEqual(["a"]);
      expect(card.subject).toEqual(["b", "c"]);
      expect(card.changesNote).toBe("Only part of the change is shown.");
    });

    it("groups the changes to one file in the order they come, and keeps a path with no change in the subject", () => {
      const card = buildChanges(
        ["a.ts", "b.ts", "c.ts"],
        [
          { path: "a.ts", oldText: "1", newText: "x" },
          { path: "b.ts", oldText: "2", newText: "y" },
          { path: "a.ts", oldText: "3", newText: "z" },
        ],
      );

      expect(card.changes.map((file) => [file.path, file.hunks.length])).toEqual([
        ["a.ts", 2],
        ["b.ts", 1],
      ]);
      expect(card.subject).toEqual(["c.ts"]);
    });
  });

  it("uses a file_read_approval's path as its subject", () => {
    const card = buildApprovalCard({
      ...COMMAND,
      kind: "file_read_approval",
      detail: { paths: ["docs/"] },
    });

    expect(card.subject).toEqual(["docs/"]);
    expect(card.code).toBe(true);
  });

  it("names a tool_approval's tool in its title", () => {
    const card = buildApprovalCard({
      ...COMMAND,
      kind: "tool_approval",
      detail: { toolName: "WebFetch" },
    });

    // The title already names the tool, so there is no subject to repeat.
    expect(card.title).toContain("WebFetch");
    expect(card.subject).toEqual([]);
  });

  it("says answers, plural, when a request asks more than one question", () => {
    const ask = (question: string) => ({
      question,
      header: "Ask",
      options: [{ label: "Yes", description: "" }],
      multiSelect: false,
    });
    const card = buildApprovalCard({
      ...IDENTITY,
      kind: "question",
      detail: { questions: [ask("First?"), ask("Second?")] },
    });

    expect(card.title).toBe("The agent needs answers.");
  });

  it("shows a question request's questions with no decisions, and no note", () => {
    const request: OpenRequest = {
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
    };
    const card = buildApprovalCard(request);

    // A question takes answers only. The user turns it down by stopping the
    // turn, not with a decision.
    expect(card.rows).toEqual([]);
    // A question asks for answers rather than permission, so its title says
    // that instead of using an approval's "Run this?".
    expect(card.title).toBe("The agent needs an answer.");
    // The questions hold all the content, so the subject has nothing to
    // repeat, and a question is the agent's prose rather than code.
    expect(card.subject).toEqual([]);
    expect(card.code).toBe(false);
    expect(card.questions).toHaveLength(1);
    expect(card.questions[0]).toMatchObject({
      header: "Database",
      question: "Which database should it use?",
      options: [
        { label: "SQLite", description: "the one Hercule ships" },
        { label: "Postgres", description: "somebody else's server" },
      ],
      multiSelect: false,
      secretWarning: null,
    });
    // The questions are answered in the dock itself, so nothing is missing
    // that a note would have to explain.
    expect(card).not.toHaveProperty("note");
  });

  it("keeps every question of a multi-question request, and notes which allow more than one answer", () => {
    const request: OpenRequest = {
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
    };
    const card = buildApprovalCard(request);

    expect(card.questions.map((one) => one.header)).toEqual(["Features", "Branch"]);
    // The dock offers several choices or one, so each question says which.
    expect(card.questions.map((one) => one.multiSelect)).toEqual([true, false]);
    // No description to show: the label is the whole option.
    expect(card.questions[0]?.options).toEqual([{ label: "Rules", description: "" }]);
    expect(card.questions[0]?.note).toMatch(/more than one/i);
    // One answer is the usual case, so a note saying so on every question
    // would be noise.
    expect(card.questions[1]?.note).toBeNull();
  });

  it("warns that the answer to a question the harness marked secret is stored like any other", () => {
    const card = buildApprovalCard({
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

    expect(card.questions[0]?.secretWarning).toBe(
      "The agent asked to keep this answer secret. It is stored in the thread like any other answer.",
    );
  });

  it("gives the other kinds no questions", () => {
    expect(buildApprovalCard(COMMAND).questions).toEqual([]);
  });
});

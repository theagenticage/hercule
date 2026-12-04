/**
 * Tests `buildWorkRows(items)`, which turns a work stretch's items into the
 * rows the desktop draws when the stretch's divider is open: one row per
 * step, with consecutive steps of a kind that folds grouped into one row.
 */
import { describe, expect, it } from "vitest";
import type { WorkItem } from "./blocks";
import { buildWorkRows } from "./work-rows";

let itemSeq = 0;

/** Builds a completed item of `kind` that started at 09:00 and returned nothing. */
const buildItem = (kind: WorkItem["kind"], fields: Partial<WorkItem> = {}): WorkItem => ({
  itemId: `i${itemSeq++}`,
  kind,
  verb: "verb",
  target: "",
  targetIsCode: false,
  result: "completed",
  paths: [],
  startedAt: "2026-09-30T09:00:00.000Z",
  toolName: "",
  isPageFetch: false,
  todoSteps: [],
  fallbackLabel: "",
  resultContent: undefined,
  reasoningText: "",
  ...fields,
});

const STORED_IMAGE = {
  type: "image",
  attachment: {
    id: "01a06d02-7700-7000-8000-0000000000b1",
    mimeType: "image/png",
    sizeBytes: 2048,
  },
} as const;

const UNAVAILABLE_IMAGE = {
  type: "image",
  unavailable: "The image is larger than 10 MB, so it was not kept.",
} as const;

describe("buildWorkRows", () => {
  it.each([
    ["reasoning", "sparkle", "Thought"],
    ["command_execution", "terminal", "Ran"],
    ["file_change", "file", "Edited"],
    ["file_read", "eye", "Read"],
    ["file_search", "search", "Searched"],
    ["web_search", "globe", "Searched the web"],
    ["tool_call", "puzzle", "Used a tool"],
    ["subagent", "crew", "Subagent"],
    ["plan", "list", "Planned"],
    ["context_compaction", "compress", "Compacted the context"],
    ["image_generation", "palette", "Generated an image"],
    ["error", "close", "Error"],
    ["unknown", "more", "Step"],
  ] as const)("draws a single %s step with the %s icon and the label %s", (kind, icon, label) => {
    const [row] = buildWorkRows([buildItem(kind)]);

    expect(row).toMatchObject({ icon, label, steps: [] });
  });

  it("draws a single step with its key, target, start, result and output", () => {
    const item = buildItem("command_execution", {
      itemId: "c1",
      target: "pnpm test",
      targetIsCode: true,
      startedAt: "2026-09-30T09:00:05.000Z",
      result: "failed",
      resultContent: "1 test failed",
    });

    expect(buildWorkRows([item])).toEqual([
      {
        key: "row:c1",
        icon: "terminal",
        label: "Ran",
        target: "pnpm test",
        targetIsCode: true,
        startedAt: "2026-09-30T09:00:05.000Z",
        result: "failed",
        output: "1 test failed",
        outputIsCode: true,
        images: [],
        reasoningText: "",
        steps: [],
        todoSteps: null,
        canOpen: true,
      },
    ]);
  });

  it("names no target for reasoning, whose detail is the thought itself", () => {
    const [row] = buildWorkRows([buildItem("reasoning", { target: "Let me look at the tests" })]);

    expect(row!.target).toBe("");
  });

  it("opens a reasoning step to what it thought, as Markdown, and to no output", () => {
    const [row] = buildWorkRows([
      buildItem("reasoning", { reasoningText: "**Plan**\n\nRead `a.ts`.", resultContent: "x" }),
    ]);

    expect(row).toMatchObject({
      label: "Thought",
      reasoningText: "**Plan**\n\nRead `a.ts`.",
      output: "",
      canOpen: true,
    });
  });

  it("gives reasoning with no text nothing to open", () => {
    const [row] = buildWorkRows([buildItem("reasoning", { resultContent: "x" })]);

    expect(row).toMatchObject({ reasoningText: "", output: "", canOpen: false });
  });

  it("gives every row but reasoning an empty reasoning text", () => {
    const rows = buildWorkRows([buildItem("command_execution"), buildItem("command_execution")]);

    expect(rows[0]!.reasoningText).toBe("");
    expect(rows[0]!.steps.map((step) => step.reasoningText)).toEqual(["", ""]);
  });

  it("uses a tool's name as a tool call's label", () => {
    const rows = buildWorkRows([
      buildItem("tool_call", { toolName: "WebFetch", target: "https://example.com" }),
      buildItem("tool_call", { target: "something" }),
    ]);

    expect(rows.map((row) => [row.label, row.target])).toEqual([
      ["WebFetch", "https://example.com"],
      ["Used a tool", "something"],
    ]);
  });

  it("takes whether a step's target is code from the step", () => {
    const rows = buildWorkRows([
      buildItem("command_execution", { target: "ls", targetIsCode: true }),
      buildItem("web_search", { target: "stripe 3ds" }),
    ]);

    expect(rows.map((row) => row.targetIsCode)).toEqual([true, false]);
  });

  it("gives only a todo list row todo steps, and none to a group or any other step", () => {
    const rows = buildWorkRows([
      buildItem("command_execution"),
      buildItem("command_execution"),
      buildItem("todo_list", { todoSteps: [{ text: "Read", status: "pending" }] }),
      buildItem("todo_list"),
    ]);

    expect(rows.map((row) => row.todoSteps)).toEqual([
      null,
      [{ text: "Read", status: "pending" }],
      [],
    ]);
  });

  it("lets a step be opened only when it returned text or a well-formed image", () => {
    const rows = buildWorkRows([
      buildItem("command_execution", { resultContent: "ok" }),
      buildItem("file_change", { resultContent: [{ type: "image" }] }),
      buildItem("tool_call", { resultContent: [UNAVAILABLE_IMAGE] }),
      buildItem("plan"),
    ]);

    expect(rows.map((row) => row.canOpen)).toEqual([true, false, true, false]);
  });

  it("reads a step's images, in order, beside its text", () => {
    const [row] = buildWorkRows([
      buildItem("tool_call", {
        resultContent: [
          STORED_IMAGE,
          { type: "text", text: "Took a screenshot." },
          UNAVAILABLE_IMAGE,
        ],
      }),
    ]);

    expect(row).toMatchObject({
      output: "Took a screenshot.",
      images: [STORED_IMAGE, UNAVAILABLE_IMAGE],
    });
  });

  it.each([
    ["a string as it is", "a.ts\nb.ts", "a.ts\nb.ts"],
    [
      "the text blocks of a list, joined by line breaks",
      [
        { type: "text", text: "first" },
        { type: "image", source: {} },
        { type: "text", text: "second" },
      ],
      "first\nsecond",
    ],
    [
      "nothing from blocks that are null, have no text, or are not objects",
      [null, { type: "text" }, { type: "text", text: 7 }, "loose", { type: "text", text: "kept" }],
      "kept",
    ],
    [
      "nothing from text blocks that are empty",
      [
        { type: "text", text: "" },
        { type: "text", text: "" },
      ],
      "",
    ],
    ["nothing from any other value", 42, ""],
    ["nothing when the step returned nothing", undefined, ""],
  ] as const)("reads %s as a step's output", (_name, resultContent, output) => {
    const [row] = buildWorkRows([buildItem("command_execution", { resultContent })]);

    expect(row!.output).toBe(output);
  });

  it("cuts the output to 4096 characters, across text blocks", () => {
    const [row] = buildWorkRows([
      buildItem("command_execution", {
        resultContent: [
          { type: "text", text: "x".repeat(3000) },
          { type: "text", text: "y".repeat(3000) },
          { type: "text", text: "z" },
        ],
      }),
    ]);

    expect(row!.output).toBe(`${"x".repeat(3000)}\n${"y".repeat(1095)}`);
  });

  it("never cuts the output between the two halves of a character", () => {
    const [row] = buildWorkRows([
      buildItem("command_execution", { resultContent: `${"x".repeat(4095)}😀` }),
    ]);

    expect(row!.output).toBe("x".repeat(4095));
  });

  it("drops the broken half of a character the adapter's cut left at the end", () => {
    // The adapter cuts a string result to 4096 characters, which can split
    // the last character in two: here the emoji's second half is gone.
    const cutByAdapter = `${"x".repeat(4095)}😀`.slice(0, 4096);
    const [row] = buildWorkRows([buildItem("command_execution", { resultContent: cutByAdapter })]);

    expect(row!.output).toBe("x".repeat(4095));
  });

  it("reads no text block once the output is full", () => {
    // Reading a block past the cut would mean the whole result is joined
    // before it is cut, which builds a huge string for a huge result.
    const blockPastTheCut = {
      type: "text",
      get text(): string {
        throw new Error("The block after a full output was read.");
      },
    };
    const [row] = buildWorkRows([
      buildItem("command_execution", {
        resultContent: [{ type: "text", text: "x".repeat(5000) }, blockPastTheCut],
      }),
    ]);

    expect(row!.output).toBe("x".repeat(4096));
  });

  it.each([
    ["command_execution", 3, "Ran 3 commands"],
    ["web_search", 2, "Searched the web 2 times"],
    ["file_read", 6, "Read 6 files"],
    ["file_search", 2, "Searched 2 times"],
  ] as const)("folds %s steps, %i in a row, into the group %s", (kind, count, label) => {
    const items = Array.from({ length: count }, () => buildItem(kind));

    const rows = buildWorkRows(items);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ label, target: "", output: "", images: [], canOpen: true });
    expect(rows[0]!.steps.map((step) => step.key)).toEqual(
      items.map((item) => `step:${item.itemId}`),
    );
  });

  it("keys a group by its first step, and starts it when its first step started", () => {
    const rows = buildWorkRows([
      buildItem("command_execution", { itemId: "c1", startedAt: "2026-09-30T09:00:01.000Z" }),
      buildItem("command_execution", { itemId: "c2", startedAt: "2026-09-30T09:00:02.000Z" }),
    ]);

    expect(rows[0]).toMatchObject({ key: "row:c1", startedAt: "2026-09-30T09:00:01.000Z" });
  });

  it("keeps a row's key when a second step folds onto it, so an open row stays open", () => {
    const first = buildItem("command_execution", { itemId: "c1", resultContent: "ok" });
    const second = buildItem("command_execution", { itemId: "c2" });

    const [alone] = buildWorkRows([first]);
    const [group] = buildWorkRows([first, second]);

    expect(alone!.key).toBe("row:c1");
    expect(group!.key).toBe("row:c1");
    expect(group!.steps.map((step) => step.key)).toEqual(["step:c1", "step:c2"]);
  });

  it("counts the distinct files of a group of edits, plus one per edit that names none", () => {
    const rows = buildWorkRows([
      buildItem("file_change", { paths: ["src/a.ts"] }),
      buildItem("file_change", { paths: ["src/a.ts"] }),
      buildItem("file_change"),
    ]);

    expect(rows.map((row) => row.label)).toEqual(["Edited 2 files"]);
  });

  it("counts the distinct files of a group of reads", () => {
    const rows = buildWorkRows([
      buildItem("file_read", { paths: ["src/a.ts"], target: "src/a.ts" }),
      buildItem("file_read", { paths: ["src/a.ts"], target: "src/a.ts" }),
      buildItem("file_read", { paths: ["src/b.ts"], target: "src/b.ts" }),
    ]);

    expect(rows.map((row) => row.label)).toEqual(["Read 2 files"]);
    expect(rows[0]!.steps.map((step) => [step.label, step.target])).toEqual([
      ["Read", "src/a.ts"],
      ["Read", "src/a.ts"],
      ["Read", "src/b.ts"],
    ]);
  });

  it("folds tool calls only with calls of the same tool", () => {
    const rows = buildWorkRows([
      buildItem("tool_call", { toolName: "WebFetch" }),
      buildItem("tool_call", { toolName: "WebFetch" }),
      buildItem("tool_call", { toolName: "TodoWrite" }),
      buildItem("tool_call"),
      buildItem("tool_call"),
    ]);

    expect(rows.map((row) => row.label)).toEqual([
      "Used WebFetch 2 times",
      "TodoWrite",
      "Used a tool 2 times",
    ]);
  });

  it.each([
    "reasoning",
    "subagent",
    "plan",
    "wait",
    "image_generation",
    "context_compaction",
    "error",
    "unknown",
  ] as const)("never folds consecutive %s steps", (kind) => {
    const rows = buildWorkRows([buildItem(kind), buildItem(kind)]);

    expect(rows.map((row) => row.steps.length)).toEqual([0, 0]);
  });

  it("ends a run where a step of another kind starts", () => {
    const rows = buildWorkRows([
      buildItem("command_execution"),
      buildItem("command_execution"),
      buildItem("file_change"),
      buildItem("command_execution"),
    ]);

    expect(rows.map((row) => row.label)).toEqual(["Ran 2 commands", "Edited", "Ran"]);
  });

  it.each([
    [["completed", "running", "awaiting approval"], "awaiting approval"],
    [["failed", "running"], "running"],
    [["declined", "failed"], "failed"],
    [["completed", "declined"], "declined"],
    [["completed", "completed"], "completed"],
  ] as const)("gives a group of %j the result %s", (results, result) => {
    const rows = buildWorkRows(
      results.map((stepResult) => buildItem("command_execution", { result: stepResult })),
    );

    expect(rows[0]!.result).toBe(result);
  });

  it("draws an unknown step that has a label as the label with the question icon and no target", () => {
    const [row] = buildWorkRows([
      buildItem("unknown", {
        fallbackLabel: "claude: system/foo_bar",
        target: "claude: system/foo_bar",
      }),
    ]);

    expect(row).toMatchObject({
      icon: "question",
      label: "claude: system/foo_bar",
      target: "",
      canOpen: false,
    });
  });

  it("draws an unknown step with no label as a bare Step, as rows written before the label did", () => {
    const [row] = buildWorkRows([buildItem("unknown")]);

    expect(row).toMatchObject({ icon: "more", label: "Step", target: "" });
  });

  it("draws a compaction with its counts as the target and opens it to its summary", () => {
    const [row] = buildWorkRows([
      buildItem("context_compaction", {
        target: "182k → 31k tokens (auto)",
        resultContent: "The user asked for a login fix.",
      }),
    ]);

    expect(row).toMatchObject({
      icon: "compress",
      label: "Compacted the context",
      target: "182k → 31k tokens (auto)",
      targetIsCode: false,
      output: "The user asked for a login fix.",
      outputIsCode: false,
      canOpen: true,
    });
  });

  it("draws a wait as Waited, with how long as its target in words", () => {
    const [row] = buildWorkRows([buildItem("wait", { target: "30s" })]);

    expect(row).toMatchObject({
      icon: "clock",
      label: "Waited",
      target: "30s",
      targetIsCode: false,
    });
  });

  it("draws a wait whose duration is unknown as a bare Waited", () => {
    const [row] = buildWorkRows([buildItem("wait")]);

    expect(row).toMatchObject({ icon: "clock", label: "Waited", target: "" });
  });

  it.each([
    ["running", "Generating an image"],
    ["awaiting approval", "Generating an image"],
    ["completed", "Generated an image"],
    ["failed", "Could not generate an image"],
    ["declined", "Could not generate an image"],
  ] as const)("words an image generation that is %s as %s", (result, label) => {
    const [row] = buildWorkRows([buildItem("image_generation", { result })]);

    expect(row).toMatchObject({ icon: "palette", label });
  });

  it("draws an image generation with its saved path as a code target", () => {
    const [row] = buildWorkRows([
      buildItem("image_generation", { target: "/tmp/logo.png", targetIsCode: true }),
    ]);

    expect(row).toMatchObject({
      icon: "palette",
      label: "Generated an image",
      target: "/tmp/logo.png",
      targetIsCode: true,
    });
  });

  it("draws a plan's text as prose, and a command's output as code", () => {
    const rows = buildWorkRows([
      buildItem("plan", { resultContent: "1. Fix the test\n2. Push" }),
      buildItem("command_execution", { resultContent: "ok" }),
    ]);

    expect(rows.map((row) => [row.output, row.outputIsCode])).toEqual([
      ["1. Fix the test\n2. Push", false],
      ["ok", true],
    ]);
  });

  it("draws a running compaction with nothing to open", () => {
    const [row] = buildWorkRows([buildItem("context_compaction", { result: "running" })]);

    expect(row).toMatchObject({
      label: "Compacted the context",
      target: "",
      result: "running",
      output: "",
      canOpen: false,
    });
  });
});

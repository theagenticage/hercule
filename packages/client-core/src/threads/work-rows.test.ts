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
  it("maps each step kind to its icon and label, and populates single-step fields", () => {
    const kinds = [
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
    ] as const;
    for (const [kind, icon, label] of kinds) {
      const [row] = buildWorkRows([buildItem(kind)]);
      expect(row, kind).toMatchObject({ icon, label, steps: [] });
    }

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

  it("handles reasoning rows: suppresses target and output, opens only when reasoning text exists", () => {
    const [withTarget] = buildWorkRows([
      buildItem("reasoning", { target: "Let me look at the tests" }),
    ]);
    expect(withTarget!.target).toBe("");

    const [withText] = buildWorkRows([
      buildItem("reasoning", { reasoningText: "**Plan**\n\nRead `a.ts`.", resultContent: "x" }),
    ]);
    expect(withText).toMatchObject({
      label: "Thought",
      reasoningText: "**Plan**\n\nRead `a.ts`.",
      output: "",
      canOpen: true,
    });

    const [empty] = buildWorkRows([buildItem("reasoning", { resultContent: "x" })]);
    expect(empty).toMatchObject({ reasoningText: "", output: "", canOpen: false });
  });

  it("formats tool call labels, targetIsCode, todoSteps, and prose vs code output", () => {
    const toolRows = buildWorkRows([
      buildItem("tool_call", { toolName: "WebFetch", target: "https://example.com" }),
      buildItem("tool_call", { target: "something" }),
    ]);
    expect(toolRows.map((row) => [row.label, row.target])).toEqual([
      ["WebFetch", "https://example.com"],
      ["Used a tool", "something"],
    ]);

    const codeRows = buildWorkRows([
      buildItem("command_execution", { target: "ls", targetIsCode: true }),
      buildItem("web_search", { target: "stripe 3ds" }),
    ]);
    expect(codeRows.map((row) => row.targetIsCode)).toEqual([true, false]);

    const todoRows = buildWorkRows([
      buildItem("command_execution"),
      buildItem("command_execution"),
      buildItem("todo_list", { todoSteps: [{ text: "Read", status: "pending" }] }),
      buildItem("todo_list"),
    ]);
    expect(todoRows.map((row) => row.todoSteps)).toEqual([
      null,
      [{ text: "Read", status: "pending" }],
      [],
    ]);

    const outputKindRows = buildWorkRows([
      buildItem("plan", { resultContent: "1. Fix the test\n2. Push" }),
      buildItem("command_execution", { resultContent: "ok" }),
    ]);
    expect(outputKindRows.map((row) => [row.output, row.outputIsCode])).toEqual([
      ["1. Fix the test\n2. Push", false],
      ["ok", true],
    ]);
  });

  it("extracts text output and images, and sets canOpen only when text or a well-formed image exists", () => {
    const openRows = buildWorkRows([
      buildItem("command_execution", { resultContent: "ok" }),
      buildItem("file_change", { resultContent: [{ type: "image" }] }),
      buildItem("tool_call", { resultContent: [UNAVAILABLE_IMAGE] }),
      buildItem("plan"),
    ]);
    expect(openRows.map((row) => row.canOpen)).toEqual([true, false, true, false]);

    const [mixed] = buildWorkRows([
      buildItem("tool_call", {
        resultContent: [
          STORED_IMAGE,
          { type: "text", text: "Took a screenshot." },
          UNAVAILABLE_IMAGE,
        ],
      }),
    ]);
    expect(mixed).toMatchObject({
      output: "Took a screenshot.",
      images: [
        { kind: "stored", attachmentId: STORED_IMAGE.attachment.id, name: "Image 1" },
        { kind: "unavailable", reason: UNAVAILABLE_IMAGE.unavailable },
      ],
    });

    const [read] = buildWorkRows([
      buildItem("file_read", { target: "/tmp/shots/declined.png", resultContent: [STORED_IMAGE] }),
    ]);
    expect(read!.images).toEqual([
      { kind: "stored", attachmentId: STORED_IMAGE.attachment.id, name: "declined.png" },
    ]);

    const outputCases = [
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
        [
          null,
          { type: "text" },
          { type: "text", text: 7 },
          "loose",
          { type: "text", text: "kept" },
        ],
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
    ] as const;
    for (const [name, resultContent, output] of outputCases) {
      const [row] = buildWorkRows([buildItem("command_execution", { resultContent })]);
      expect(row!.output, name).toBe(output);
    }
  });

  it("truncates output at 4096 characters without splitting surrogate pairs or reading past the cut", () => {
    const [acrossBlocks] = buildWorkRows([
      buildItem("command_execution", {
        resultContent: [
          { type: "text", text: "x".repeat(3000) },
          { type: "text", text: "y".repeat(3000) },
          { type: "text", text: "z" },
        ],
      }),
    ]);
    expect(acrossBlocks!.output).toBe(`${"x".repeat(3000)}\n${"y".repeat(1095)}`);

    const [surrogate] = buildWorkRows([
      buildItem("command_execution", { resultContent: `${"x".repeat(4095)}😀` }),
    ]);
    expect(surrogate!.output).toBe("x".repeat(4095));

    // The adapter cuts a string result to 4096 characters, which can split
    // the last character in two: here the emoji's second half is gone.
    const cutByAdapter = `${"x".repeat(4095)}😀`.slice(0, 4096);
    const [danglingHalf] = buildWorkRows([
      buildItem("command_execution", { resultContent: cutByAdapter }),
    ]);
    expect(danglingHalf!.output).toBe("x".repeat(4095));

    // Reading a block past the cut would mean the whole result is joined
    // before it is cut, which builds a huge string for a huge result.
    const blockPastTheCut = {
      type: "text",
      get text(): string {
        throw new Error("The block after a full output was read.");
      },
    };
    const [lazy] = buildWorkRows([
      buildItem("command_execution", {
        resultContent: [{ type: "text", text: "x".repeat(5000) }, blockPastTheCut],
      }),
    ]);
    expect(lazy!.output).toBe("x".repeat(4096));
  });

  it("folds consecutive foldable steps into groups, keeps stable keys, and leaves non-foldable kinds separate", () => {
    const foldable = [
      ["command_execution", 3, "Ran 3 commands"],
      ["web_search", 2, "Searched the web 2 times"],
      ["file_read", 6, "Read 6 files"],
      ["file_search", 2, "Searched 2 times"],
    ] as const;
    for (const [kind, count, label] of foldable) {
      const items = Array.from({ length: count }, () => buildItem(kind));
      const rows = buildWorkRows(items);
      expect(rows, kind).toHaveLength(1);
      expect(rows[0], kind).toMatchObject({
        label,
        target: "",
        output: "",
        images: [],
        canOpen: true,
      });
      expect(
        rows[0]!.steps.map((step) => step.key),
        kind,
      ).toEqual(items.map((item) => `step:${item.itemId}`));
    }

    const first = buildItem("command_execution", {
      itemId: "c1",
      startedAt: "2026-09-30T09:00:01.000Z",
      resultContent: "ok",
    });
    const second = buildItem("command_execution", {
      itemId: "c2",
      startedAt: "2026-09-30T09:00:02.000Z",
    });
    const [alone] = buildWorkRows([first]);
    const [group] = buildWorkRows([first, second]);
    expect(alone!.key).toBe("row:c1");
    expect(group).toMatchObject({ key: "row:c1", startedAt: "2026-09-30T09:00:01.000Z" });
    expect(group!.steps.map((step) => step.key)).toEqual(["step:c1", "step:c2"]);

    const nonFoldable = [
      "reasoning",
      "subagent",
      "plan",
      "wait",
      "image_generation",
      "context_compaction",
      "error",
      "unknown",
    ] as const;
    for (const kind of nonFoldable) {
      const rows = buildWorkRows([buildItem(kind), buildItem(kind)]);
      expect(
        rows.map((row) => row.steps.length),
        kind,
      ).toEqual([0, 0]);
    }

    const interleaved = buildWorkRows([
      buildItem("command_execution"),
      buildItem("command_execution"),
      buildItem("file_change"),
      buildItem("command_execution"),
    ]);
    expect(interleaved.map((row) => row.label)).toEqual(["Ran 2 commands", "Edited", "Ran"]);
  });

  it("counts distinct files in edit/read groups, folds matching tool calls, and rolls up group results", () => {
    const edits = buildWorkRows([
      buildItem("file_change", { paths: ["src/a.ts"] }),
      buildItem("file_change", { paths: ["src/a.ts"] }),
      buildItem("file_change"),
    ]);
    expect(edits.map((row) => row.label)).toEqual(["Edited 2 files"]);

    const reads = buildWorkRows([
      buildItem("file_read", { paths: ["src/a.ts"], target: "src/a.ts" }),
      buildItem("file_read", { paths: ["src/a.ts"], target: "src/a.ts" }),
      buildItem("file_read", { paths: ["src/b.ts"], target: "src/b.ts" }),
    ]);
    expect(reads.map((row) => row.label)).toEqual(["Read 2 files"]);
    expect(reads[0]!.steps.map((step) => [step.label, step.target])).toEqual([
      ["Read", "src/a.ts"],
      ["Read", "src/a.ts"],
      ["Read", "src/b.ts"],
    ]);

    const tools = buildWorkRows([
      buildItem("tool_call", { toolName: "WebFetch" }),
      buildItem("tool_call", { toolName: "WebFetch" }),
      buildItem("tool_call", { toolName: "TodoWrite" }),
      buildItem("tool_call"),
      buildItem("tool_call"),
    ]);
    expect(tools.map((row) => row.label)).toEqual([
      "Used WebFetch 2 times",
      "TodoWrite",
      "Used a tool 2 times",
    ]);

    const resultCases = [
      [["completed", "running", "awaiting approval"], "awaiting approval"],
      [["failed", "running"], "running"],
      [["declined", "failed"], "failed"],
      [["completed", "declined"], "declined"],
      [["completed", "completed"], "completed"],
    ] as const;
    for (const [results, expected] of resultCases) {
      const rows = buildWorkRows(
        results.map((stepResult) => buildItem("command_execution", { result: stepResult })),
      );
      expect(rows[0]!.result, results.join(",")).toBe(expected);
    }
  });

  it("formats unknown, compaction, wait, and image generation steps across their states", () => {
    const [labeledUnknown] = buildWorkRows([
      buildItem("unknown", {
        fallbackLabel: "claude: system/foo_bar",
        target: "claude: system/foo_bar",
      }),
    ]);
    expect(labeledUnknown).toMatchObject({
      icon: "question",
      label: "claude: system/foo_bar",
      target: "",
      canOpen: false,
    });

    const [bareUnknown] = buildWorkRows([buildItem("unknown")]);
    expect(bareUnknown).toMatchObject({ icon: "more", label: "Step", target: "" });

    const [compaction] = buildWorkRows([
      buildItem("context_compaction", {
        target: "182k → 31k tokens (auto)",
        resultContent: "The user asked for a login fix.",
      }),
    ]);
    expect(compaction).toMatchObject({
      icon: "compress",
      label: "Compacted the context",
      target: "182k → 31k tokens (auto)",
      targetIsCode: false,
      output: "The user asked for a login fix.",
      outputIsCode: false,
      canOpen: true,
    });

    const [runningCompaction] = buildWorkRows([
      buildItem("context_compaction", { result: "running" }),
    ]);
    expect(runningCompaction).toMatchObject({
      label: "Compacted the context",
      target: "",
      result: "running",
      output: "",
      canOpen: false,
    });

    const [waitWithDuration] = buildWorkRows([buildItem("wait", { target: "30s" })]);
    expect(waitWithDuration).toMatchObject({
      icon: "clock",
      label: "Waited",
      target: "30s",
      targetIsCode: false,
    });

    const [bareWait] = buildWorkRows([buildItem("wait")]);
    expect(bareWait).toMatchObject({ icon: "clock", label: "Waited", target: "" });

    const imageStates = [
      ["running", "Generating an image"],
      ["awaiting approval", "Generating an image"],
      ["completed", "Generated an image"],
      ["failed", "Could not generate an image"],
      ["declined", "Could not generate an image"],
    ] as const;
    for (const [result, label] of imageStates) {
      const [row] = buildWorkRows([buildItem("image_generation", { result })]);
      expect(row, result).toMatchObject({ icon: "palette", label });
    }

    const [imageWithPath] = buildWorkRows([
      buildItem("image_generation", { target: "/tmp/logo.png", targetIsCode: true }),
    ]);
    expect(imageWithPath).toMatchObject({
      icon: "palette",
      label: "Generated an image",
      target: "/tmp/logo.png",
      targetIsCode: true,
    });
  });
});

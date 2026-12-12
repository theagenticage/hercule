/**
 * Tests the words on a work stretch's divider:
 *
 * - `summarizeWork(items)` counts the stretch's items by kind;
 * - `describeWorkStretch(block, now)` returns "Working for", "Worked for" or
 *   "Thought for";
 * - `describePending(since, now)` returns "Working for" or "Starting…".
 */
import { describe, expect, it } from "vitest";
import type { WorkBlock, WorkItem } from "./blocks";
import { describePending, describeWorkStretch, summarizeWork } from "./work-summary";

let itemSeq = 0;

/** Builds a completed item of `kind` that names `paths`, as a file change or a file read does. */
const buildItem = (
  kind: WorkItem["kind"],
  paths: readonly string[] = [],
  fields: Partial<WorkItem> = {},
): WorkItem => ({
  itemId: `i${itemSeq++}`,
  kind,
  paths,
  verb: "verb",
  target: "",
  targetIsCode: false,
  result: "completed",
  startedAt: "2026-09-30T09:00:00.000Z",
  toolName: "",
  isPageFetch: false,
  todoSteps: [],
  fallbackLabel: "",
  resultContent: undefined,
  reasoningText: "",
  ...fields,
});

/** Builds `count` items of `kind`. */
const buildItems = (kind: WorkItem["kind"], count: number): WorkItem[] =>
  Array.from({ length: count }, () => buildItem(kind));

describe("work-summary", () => {
  it("pluralizes every work item kind and distinguishes page fetches from web searches", () => {
    const cases = [
      ["command_execution", 1, "ran 1 command"],
      ["command_execution", 2, "ran 2 commands"],
      ["file_change", 1, "edited 1 file"],
      ["file_change", 3, "edited 3 files"],
      ["file_read", 1, "read 1 file"],
      ["file_read", 6, "read 6 files"],
      ["file_search", 1, "searched once"],
      ["file_search", 3, "searched 3 times"],
      ["web_search", 1, "searched the web"],
      ["web_search", 2, "searched the web 2 times"],
      ["tool_call", 1, "used 1 tool"],
      ["tool_call", 6, "used 6 tools"],
      ["subagent", 1, "ran 1 subagent"],
      ["subagent", 2, "ran 2 subagents"],
      ["plan", 1, "made a plan"],
      ["plan", 2, "made 2 plans"],
      ["wait", 1, "waited once"],
      ["wait", 3, "waited 3 times"],
      ["image_generation", 1, "generated an image"],
      ["image_generation", 2, "generated 2 images"],
      ["context_compaction", 1, "compacted the context"],
      ["context_compaction", 2, "compacted the context 2 times"],
      ["error", 1, "hit 1 error"],
      ["error", 2, "hit 2 errors"],
      ["unknown", 1, "did 1 other step"],
      ["unknown", 2, "did 2 other steps"],
    ] as const;
    for (const [kind, count, phrase] of cases) {
      expect(summarizeWork(buildItems(kind, count)), `${kind} x${count}`).toEqual([phrase]);
    }

    const fetches = (count: number) =>
      Array.from({ length: count }, () => buildItem("web_search", [], { isPageFetch: true }));
    expect(summarizeWork(fetches(1))).toEqual(["fetched 1 page"]);
    expect(summarizeWork(fetches(2))).toEqual(["fetched 2 pages"]);
    expect(summarizeWork([...fetches(2), buildItem("web_search")])).toEqual([
      "fetched 2 pages",
      "searched the web",
    ]);
  });

  it("filters image generations, todo lists, and reasoning, preserves first-seen order, and deduplicates file paths", () => {
    const image = (result: WorkItem["result"]) => buildItem("image_generation", [], { result });
    expect(summarizeWork([image("running")])).toEqual([]);
    expect(summarizeWork([image("awaiting approval"), image("failed"), image("declined")])).toEqual(
      [],
    );
    expect(summarizeWork([image("completed"), image("running"), image("failed")])).toEqual([
      "generated an image",
    ]);
    expect(summarizeWork([image("completed"), image("completed"), image("failed")])).toEqual([
      "generated 2 images",
    ]);

    expect(summarizeWork([buildItem("todo_list"), buildItem("command_execution")])).toEqual([
      "ran 1 command",
    ]);
    expect(summarizeWork([buildItem("todo_list")])).toEqual([]);

    expect(
      summarizeWork([
        buildItem("tool_call"),
        buildItem("command_execution"),
        buildItem("tool_call"),
        buildItem("file_change"),
        buildItem("command_execution"),
      ]),
    ).toEqual(["used 2 tools", "ran 2 commands", "edited 1 file"]);

    expect(
      summarizeWork([
        buildItem("reasoning"),
        buildItem("command_execution"),
        buildItem("reasoning"),
      ]),
    ).toEqual(["ran 1 command"]);

    expect(
      summarizeWork([
        buildItem("file_change", ["src/a.ts"]),
        buildItem("file_change", ["src/a.ts"]),
        buildItem("file_change", ["src/b.ts", "src/c.ts"]),
        buildItem("file_change"),
      ]),
    ).toEqual(["edited 4 files"]);

    expect(
      summarizeWork([
        buildItem("file_read", ["src/a.ts"]),
        buildItem("file_read", ["src/a.ts"]),
        buildItem("file_change", ["src/a.ts"]),
        buildItem("file_read", ["src/b.ts"]),
      ]),
    ).toEqual(["read 2 files", "edited 1 file"]);
  });

  it("describes running and closed work stretches, reasoning-only stretches, and pending waits", () => {
    const STARTED_AT = "2026-09-30T09:00:00.000Z";
    const buildBlock = (endedAt: string | null): WorkBlock => ({
      kind: "work",
      key: "work:c1",
      turnId: "t1",
      items: [buildItem("command_execution")],
      reasoningOnly: false,
      startedAt: STARTED_AT,
      endedAt,
      waits: [],
    });
    const buildThinkingBlock = (endedAt: string | null): WorkBlock => ({
      ...buildBlock(endedAt),
      items: [buildItem("reasoning", [], { reasoningText: "Look at the tests." })],
      reasoningOnly: true,
    });

    expect(describeWorkStretch(buildBlock(null), Date.parse(STARTED_AT) + 12_000)).toBe(
      "Working for 12s",
    );
    expect(
      describeWorkStretch(
        buildBlock("2026-09-30T09:02:14.000Z"),
        Date.parse(STARTED_AT) + 3_600_000,
      ),
    ).toBe("Worked for 2m 14s");
    expect(
      describeWorkStretch(
        buildThinkingBlock("2026-09-30T09:00:04.000Z"),
        Date.parse(STARTED_AT) + 60_000,
      ),
    ).toBe("Thought for 4s");
    expect(describeWorkStretch(buildThinkingBlock(null), Date.parse(STARTED_AT) + 14_000)).toBe(
      "Working for 14s",
    );
    // Parked on a Request from 4s to 94s: the stretch's time leaves the wait out.
    const start = Date.parse(STARTED_AT);
    const parked = { from: start + 4_000, to: start + 94_000 };
    expect(
      describeWorkStretch(
        { ...buildBlock("2026-09-30T09:01:40.000Z"), waits: [parked] },
        start + 200_000,
      ),
    ).toBe("Worked for 10s");

    expect(describePending(STARTED_AT, Date.parse(STARTED_AT) + 12_000)).toBe("Working for 12s");
    expect(describePending(null, Date.parse(STARTED_AT))).toBe("Starting…");
  });
});

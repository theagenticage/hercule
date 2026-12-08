/**
 * Tests for the Codex normalizer, which takes one decoded app-server
 * notification and a per-thread state, and returns normalized events.
 * Nothing here starts a process.
 *
 * The frames are trimmed from the generated types of codex 0.154.0 under
 * `generated/v2/`: `TurnStartedNotification`, `ItemCompletedNotification`,
 * `ThreadItem`, the four delta notifications,
 * `ThreadTokenUsageUpdatedNotification` and `ErrorNotification`. They keep the
 * fields a normalizer could read and drop the rest; no field is reshaped.
 *
 * Event ids and the `at` timestamp are not checked here.
 */
import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import { HarnessEvent } from "@hercule/protocol";
import {
  normalize,
  buildNormalizingState,
  restoreUsageReport,
  markUsageIncomplete,
  requireUsageBaseline,
} from "./normalize";

const SESSION = "0199e0e7-0000-7000-8000-0000000000ff";
const THREAD = "0199e0e7-0000-7000-8000-0000000000fe";
const TURN = "0199e0e7-0000-7000-8000-0000000000fd";
const ITEM = "item_0";

/** The channel name every raw payload from this adapter is filed under. */
const SOURCE = "codex.app-server.notification";

/** A notification as the codec passes it on: the method, and the params unchanged. */
interface Note {
  readonly method: string;
  readonly params: unknown;
}

const buildNote = (method: string, params: Record<string, unknown>): Note => ({ method, params });

/** Ignores what the normalizer reports to the runner's log. */
const IGNORE_REPORT = {
  reportUnknownMessage: (): void => undefined,
  reportIgnoredMessage: (): void => undefined,
};

const buildTestState = () => buildNormalizingState(SESSION, THREAD, undefined, IGNORE_REPORT);

const normalizeNotes = (
  running: ReturnType<typeof buildNormalizingState>,
  notes: ReadonlyArray<Note>,
): ReadonlyArray<HarnessEvent> => notes.flatMap((frame) => normalize(running, frame));

/** Normalizes a sequence of notifications against a fresh state, which is the common case. */
const normalizeFromStart = (notes: ReadonlyArray<Note>): ReadonlyArray<HarnessEvent> =>
  normalizeNotes(buildTestState(), notes);

/** Normalizes notifications against a fresh state of a thread that was given the MCP Gateway. */
const normalizeWithGateway = (notes: ReadonlyArray<Note>): ReadonlyArray<HarnessEvent> => {
  const state = buildTestState();
  state.hasMcpGateway = true;
  return normalizeNotes(state, notes);
};

const listEventTags = (events: ReadonlyArray<HarnessEvent>): ReadonlyArray<string> =>
  events.map((event) => event._tag);

const filterByTag = <Tag extends HarnessEvent["_tag"]>(
  events: ReadonlyArray<HarnessEvent>,
  tag: Tag,
): ReadonlyArray<Extract<HarnessEvent, { _tag: Tag }>> =>
  events.filter((event): event is Extract<HarnessEvent, { _tag: Tag }> => event._tag === tag);

/** Builds a `Turn`, trimmed to the fields a normalizer could read. */
const buildTurn = (status: string) => ({
  id: TURN,
  items: [],
  itemsView: "full",
  status,
  error: null,
  startedAt: null,
  completedAt: null,
  durationMs: null,
});

const MESSAGE = {
  type: "agentMessage",
  id: ITEM,
  text: "Hello",
  phase: null,
  memoryCitation: null,
  delivery: null,
  questions: null,
};

const TURN_STARTED = buildNote("turn/started", { threadId: THREAD, turn: buildTurn("inProgress") });

const ITEM_STARTED = buildNote("item/started", {
  item: { ...MESSAGE, text: "" },
  threadId: THREAD,
  turnId: TURN,
  startedAtMs: 1789373122124,
});

const buildDeltaNote = (method: string, extra: Record<string, unknown>): Note =>
  buildNote(method, { threadId: THREAD, turnId: TURN, itemId: ITEM, ...extra });

const ITEM_COMPLETED = buildNote("item/completed", {
  item: MESSAGE,
  threadId: THREAD,
  turnId: TURN,
  completedAtMs: 1789373123124,
});

const buildTurnCompleted = (status: string): Note =>
  buildNote("turn/completed", { threadId: THREAD, turn: buildTurn(status) });

describe("what a whole Codex turn normalizes to", () => {
  it("normalizes a full turn in order, tags channel and threadId, maps end statuses, and ignores inProgress completion", () => {
    const events = normalizeFromStart([
      TURN_STARTED,
      ITEM_STARTED,
      buildDeltaNote("item/agentMessage/delta", { delta: "Hel" }),
      buildDeltaNote("item/agentMessage/delta", { delta: "lo" }),
      ITEM_COMPLETED,
      buildTurnCompleted("completed"),
    ]);

    expect(listEventTags(events)).toEqual([
      "turn.started",
      "item.started",
      "content.delta",
      "content.delta",
      "item.completed",
      "turn.completed",
    ]);
    expect(filterByTag(events, "turn.started")[0]).toMatchObject({ turnId: TURN });
    expect(filterByTag(events, "item.started")[0]).toMatchObject({
      turnId: TURN,
      itemId: ITEM,
      kind: "assistant_message",
    });
    expect(filterByTag(events, "content.delta").map((event) => event.delta)).toEqual(["Hel", "lo"]);
    expect(filterByTag(events, "item.completed")[0]).toMatchObject({
      itemId: ITEM,
      status: "completed",
    });
    expect(filterByTag(events, "turn.completed")[0]).toMatchObject({
      turnId: TURN,
      state: "completed",
    });

    for (const event of events) {
      expect(event.harnessRefs?.["threadId"], event._tag).toBe(THREAD);
      expect(event.raw?.source, event._tag).toBe(
        event._tag === "content.delta" ? undefined : SOURCE,
      );
    }

    const ends: ReadonlyArray<readonly [string, string]> = [
      ["completed", "completed"],
      ["failed", "failed"],
      ["interrupted", "interrupted"],
    ];
    for (const [status, ended] of ends) {
      const endedEvents = normalizeFromStart([TURN_STARTED, buildTurnCompleted(status)]);
      expect(filterByTag(endedEvents, "turn.completed")[0]?.state, status).toBe(ended);
    }

    const stillRunning = normalizeFromStart([TURN_STARTED, buildTurnCompleted("inProgress")]);
    expect(filterByTag(stillRunning, "turn.completed"), "inProgress").toEqual([]);
  });
});

/**
 * One trimmed `ThreadItem` per union member, with the kind it maps to, or
 * `null` when it is not reported at all.
 */
const ITEMS: ReadonlyArray<readonly [Record<string, unknown>, string | null]> = [
  // `userMessage` is Codex echoing back what Hercule sent. The adapter reports
  // that input itself, including whether it steered the turn, which the echo
  // does not include. So the echo is dropped rather than reported twice.
  [{ type: "userMessage", id: "i1", clientId: null, content: [] }, null],
  [{ type: "agentMessage", id: "i2", text: "hi" }, "assistant_message"],
  [{ type: "reasoning", id: "i3", summary: ["thought"], content: [] }, "reasoning"],
  [
    {
      type: "commandExecution",
      id: "i4",
      command: "echo hi",
      cwd: "/tmp/work",
      status: "completed",
      commandActions: [],
      aggregatedOutput: "hi\n",
      exitCode: 0,
    },
    "command_execution",
  ],
  [{ type: "fileChange", id: "i5", changes: [], status: "completed" }, "file_change"],
  [
    { type: "mcpToolCall", id: "i6", server: "files", tool: "read", status: "completed" },
    "tool_call",
  ],
  [{ type: "dynamicToolCall", id: "i7", tool: "lookup", status: "completed" }, "tool_call"],
  [{ type: "functionCallOutput", id: "i8", name: "lookup", output: { content: "" } }, "tool_call"],
  [{ type: "webSearch", id: "i9", query: "codex" }, "web_search"],
  [
    {
      type: "collabAgentToolCall",
      id: "i10",
      tool: "spawn",
      status: "completed",
      senderThreadId: THREAD,
      receiverThreadIds: [],
    },
    "subagent",
  ],
  [
    {
      type: "subAgentActivity",
      id: "i11",
      kind: "started",
      agentThreadId: THREAD,
      agentPath: "/tmp/a",
    },
    "subagent",
  ],
  [{ type: "plan", id: "i12", text: "1. look" }, "plan"],
  [{ type: "contextCompaction", id: "i13" }, "context_compaction"],
  // Hooks are trimmed on purpose (spec 06 section 6.7).
  [{ type: "hookPrompt", id: "i14", fragments: [] }, null],
  [{ type: "imageView", id: "i15", path: "/tmp/a.png" }, "file_read"],
  [{ type: "sleep", id: "i16", durationMs: 10 }, "wait"],
  [{ type: "imageGeneration", id: "i17", status: "completed", result: "" }, "image_generation"],
  // Review mode is shown as a notice and not as an item.
  [{ type: "enteredReviewMode", id: "i18", review: "r" }, null],
  [{ type: "exitedReviewMode", id: "i19", review: "r" }, null],
  // Not in the union of Codex 0.171.0: stands for an item type a later release adds.
  [{ type: "somethingCodexGrew", id: "i20" }, "unknown"],
];

const buildItemCompleted = (item: Record<string, unknown>): Note =>
  buildNote("item/completed", {
    item,
    threadId: THREAD,
    turnId: TURN,
    completedAtMs: 1789373123124,
  });

describe("the text of an assistant message", () => {
  const ASYNC_MESSAGE = {
    type: "agentMessage",
    id: "call_7c2a59c7b036446aaf0aaa6df4e3200f",
    text: "Tool test: Did this structured question reach you?\n- Yes\n- No",
    phase: "final_answer",
    delivery: "async",
    questions: [
      { title: "Tool test: Did this structured question reach you?", options: ["Yes", "No"] },
    ],
  };

  it("emits one delta for unstreamed messages, avoids duplicates on repeat or streamed messages, and skips empty text", () => {
    const unstreamed = normalizeFromStart([
      TURN_STARTED,
      buildNote("item/started", { item: ASYNC_MESSAGE, threadId: THREAD, turnId: TURN }),
      buildItemCompleted(ASYNC_MESSAGE),
    ]);
    expect(listEventTags(unstreamed), "unstreamed order").toEqual([
      "turn.started",
      "item.started",
      "content.delta",
      "item.completed",
    ]);
    expect(filterByTag(unstreamed, "content.delta")[0], "unstreamed delta").toMatchObject({
      itemId: ASYNC_MESSAGE.id,
      streamKind: "assistant_text",
      delta: ASYNC_MESSAGE.text,
    });

    const repeated = normalizeNotes(buildTestState(), [
      TURN_STARTED,
      buildItemCompleted(ASYNC_MESSAGE),
      buildItemCompleted(ASYNC_MESSAGE),
    ]);
    expect(filterByTag(repeated, "content.delta"), "repeated completion delta").toHaveLength(1);
    expect(filterByTag(repeated, "item.completed"), "repeated completion items").toHaveLength(2);

    const streamed = normalizeFromStart([
      TURN_STARTED,
      ITEM_STARTED,
      buildDeltaNote("item/agentMessage/delta", { delta: "Hel" }),
      buildDeltaNote("item/agentMessage/delta", { delta: "lo" }),
      ITEM_COMPLETED,
      ITEM_COMPLETED,
    ]);
    expect(
      filterByTag(streamed, "content.delta").map((event) => event.delta),
      "streamed not repeated",
    ).toEqual(["Hel", "lo"]);

    const empty = normalizeFromStart([buildItemCompleted({ ...MESSAGE, text: "" })]);
    expect(filterByTag(empty, "content.delta"), "empty text").toEqual([]);
  });
});

describe("the kind each Codex item is reported as", () => {
  it("maps every item type, preserves raw payload for unknown types, and preserves declined status", () => {
    for (const [item, kind] of ITEMS) {
      const events = normalizeFromStart([buildItemCompleted(item)]);
      expect(
        filterByTag(events, "item.completed").map((event) => event.kind),
        item["type"] as string,
      ).toEqual(kind === null ? [] : [kind]);
    }

    const unknownEvents = normalizeFromStart([
      buildItemCompleted({ type: "somethingCodexGrew", id: "i20", note: "kept" }),
    ]);
    const reported = filterByTag(unknownEvents, "item.completed")[0];
    expect(reported?.kind, "unknown kind").toBe("unknown");
    expect(reported?.raw, "unknown raw source").toMatchObject({ source: SOURCE });
    expect(JSON.stringify(reported?.raw?.payload), "unknown raw payload").toContain(
      "somethingCodexGrew",
    );

    const declinedCommand = normalizeFromStart([
      buildItemCompleted({
        type: "commandExecution",
        id: "i4",
        command: "rm -rf /",
        cwd: "/tmp/work",
        status: "declined",
        commandActions: [],
      }),
    ]);
    const declinedPatch = normalizeFromStart([
      buildItemCompleted({ type: "fileChange", id: "i5", changes: [], status: "declined" }),
    ]);
    expect(filterByTag(declinedCommand, "item.completed")[0]?.status, "declined command").toBe(
      "declined",
    );
    expect(filterByTag(declinedPatch, "item.completed")[0]?.status, "declined patch").toBe(
      "declined",
    );
  });
});

const REASONING = "reason_0";

const buildReasoningNote = (method: string, extra: Record<string, unknown>): Note =>
  buildNote(method, { threadId: THREAD, turnId: TURN, itemId: REASONING, ...extra });

const buildSummaryDelta = (text: string, summaryIndex = 0): Note =>
  buildReasoningNote("item/reasoning/summaryTextDelta", { delta: text, summaryIndex });

const buildRawDelta = (text: string, contentIndex = 0): Note =>
  buildReasoningNote("item/reasoning/textDelta", { delta: text, contentIndex });

const listStreamedDeltas = (
  events: ReadonlyArray<HarnessEvent>,
): ReadonlyArray<readonly [string, string]> =>
  filterByTag(events, "content.delta").map((event) => [event.streamKind, event.delta] as const);

describe("which reasoning channel a session streams", () => {
  it("streams summary or raw reasoning without duplicating, separates parts with blank lines, and maps text/command deltas", () => {
    const summaryOnly = normalizeFromStart([
      TURN_STARTED,
      buildSummaryDelta("Weighing "),
      buildSummaryDelta("the options"),
    ]);
    expect(listStreamedDeltas(summaryOnly), "summary only").toEqual([
      ["reasoning_text", "Weighing "],
      ["reasoning_text", "the options"],
    ]);

    const rawFirst = buildTestState();
    normalizeNotes(rawFirst, [TURN_STARTED]);
    expect(
      listStreamedDeltas(normalizeNotes(rawFirst, [buildRawDelta("Because ")])),
      "raw first",
    ).toEqual([["reasoning_text", "Because "]]);
    expect(
      listStreamedDeltas(normalizeNotes(rawFirst, [buildSummaryDelta("Weighing the options")])),
      "summary after raw dropped",
    ).toEqual([]);

    const switchToRaw = buildTestState();
    normalizeNotes(switchToRaw, [TURN_STARTED]);
    expect(
      listStreamedDeltas(normalizeNotes(switchToRaw, [buildSummaryDelta("Weighing ")])),
      "summary open",
    ).toEqual([["reasoning_text", "Weighing "]]);
    expect(
      listStreamedDeltas(normalizeNotes(switchToRaw, [buildRawDelta("Because ")])),
      "switch to raw",
    ).toEqual([["reasoning_text", "Because "]]);
    expect(
      listStreamedDeltas(
        normalizeNotes(switchToRaw, [
          buildSummaryDelta("the options"),
          buildRawDelta("it is faster"),
        ]),
      ),
      "summary dropped after switch",
    ).toEqual([["reasoning_text", "it is faster"]]);

    const summaryParts = normalizeFromStart([
      TURN_STARTED,
      buildSummaryDelta("**Reading the tests**\n\nI will "),
      buildSummaryDelta("run the tests."),
      buildSummaryDelta("**Checking config**", 1),
      buildSummaryDelta(" next.", 1),
    ]);
    const rawParts = normalizeFromStart([
      TURN_STARTED,
      buildRawDelta("First."),
      buildRawDelta("Second.", 1),
    ]);
    expect(
      listStreamedDeltas(summaryParts).map(([, delta]) => delta),
      "summary parts",
    ).toEqual([
      "**Reading the tests**\n\nI will ",
      "run the tests.",
      "\n\n**Checking config**",
      " next.",
    ]);
    expect(
      listStreamedDeltas(rawParts).map(([, delta]) => delta),
      "raw parts",
    ).toEqual(["First.", "\n\nSecond."]);

    const message = normalizeFromStart([
      TURN_STARTED,
      buildDeltaNote("item/agentMessage/delta", { delta: "Hello" }),
    ]);
    const output = normalizeFromStart([
      TURN_STARTED,
      buildDeltaNote("item/commandExecution/outputDelta", { delta: "hi\n" }),
    ]);
    expect(listStreamedDeltas(message), "assistant_text").toEqual([["assistant_text", "Hello"]]);
    expect(listStreamedDeltas(output), "command_output").toEqual([["command_output", "hi\n"]]);
  });
});

const buildTokenBreakdown = (input: number, cached: number, output: number) => ({
  totalTokens: input + output,
  inputTokens: input,
  cachedInputTokens: cached,
  cacheWriteInputTokens: 0,
  outputTokens: output,
  reasoningOutputTokens: 0,
});

/**
 * Builds a token usage notification. `total` is the thread's whole history,
 * which on a resumed or forked thread includes tokens an earlier process
 * spent; `last` is the most recent model call.
 */
const buildUsageNote = (
  total: ReturnType<typeof buildTokenBreakdown>,
  last: ReturnType<typeof buildTokenBreakdown>,
): Note =>
  buildNote("thread/tokenUsage/updated", {
    threadId: THREAD,
    turnId: TURN,
    tokenUsage: { total, last, modelContextWindow: 272000 },
  });

const buildErrorNote = (
  codexErrorInfo: unknown,
  options: { readonly willRetry?: boolean } = {},
): Note =>
  buildNote("error", {
    error: {
      message: "the model provider rejected the request",
      codexErrorInfo,
      additionalDetails: null,
      misalignment: null,
    },
    willRetry: options.willRetry ?? false,
    threadId: THREAD,
    turnId: TURN,
  });

describe("what a session reports about its usage and its errors", () => {
  it("tracks cumulative, resumed, forked, repeated, compacted, reset, and cached token usage", () => {
    const fresh = normalizeFromStart([
      TURN_STARTED,
      buildUsageNote(buildTokenBreakdown(1000, 0, 300), buildTokenBreakdown(1000, 0, 300)),
      buildUsageNote(buildTokenBreakdown(1500, 0, 400), buildTokenBreakdown(500, 0, 100)),
    ]);
    expect(
      filterByTag(fresh, "session.usage.updated").map((event) => event.usage),
      "fresh",
    ).toEqual([
      { inputTokens: 1000, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { inputTokens: 1500, outputTokens: 400, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ]);

    const history = buildTokenBreakdown(50_000, 0, 5_000);
    const resumed = normalizeFromStart([
      buildUsageNote(history, buildTokenBreakdown(8_000, 0, 1_000)),
      TURN_STARTED,
      buildUsageNote(buildTokenBreakdown(62_000, 0, 6_000), buildTokenBreakdown(12_000, 0, 1_000)),
      buildUsageNote(buildTokenBreakdown(70_000, 0, 7_000), buildTokenBreakdown(8_000, 0, 1_000)),
    ]);
    expect(
      filterByTag(resumed, "session.usage.updated").map((event) => event.usage),
      "resumed",
    ).toEqual([
      { inputTokens: 12_000, outputTokens: 1_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { inputTokens: 20_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ]);

    const forkedDirect = normalizeFromStart([
      TURN_STARTED,
      buildUsageNote(buildTokenBreakdown(40_000, 0, 4_000), buildTokenBreakdown(3_000, 0, 200)),
    ]);
    expect(
      filterByTag(forkedDirect, "session.usage.updated")[0]?.usage,
      "forked without restored",
    ).toEqual({
      inputTokens: 3_000,
      outputTokens: 200,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    const forkedRestored = normalizeFromStart([
      buildUsageNote(buildTokenBreakdown(37_000, 0, 3_800), buildTokenBreakdown(5_000, 0, 300)),
      TURN_STARTED,
      buildUsageNote(buildTokenBreakdown(40_000, 0, 4_000), buildTokenBreakdown(3_000, 0, 200)),
    ]);
    expect(
      filterByTag(forkedRestored, "session.usage.updated").map((event) => event.usage),
      "forked with restored",
    ).toEqual([{ inputTokens: 3_000, outputTokens: 200, cacheReadTokens: 0, cacheWriteTokens: 0 }]);

    const restored = buildUsageNote(history, buildTokenBreakdown(8_000, 0, 1_000));
    const cancelledFirst = normalizeFromStart([
      restored,
      TURN_STARTED,
      restored,
      buildUsageNote(buildTokenBreakdown(70_000, 0, 7_000), buildTokenBreakdown(20_000, 0, 2_000)),
    ]);
    expect(
      filterByTag(cancelledFirst, "session.usage.updated").map((event) => event.usage),
      "repeated restored total after cancelled call",
    ).toEqual([
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { inputTokens: 20_000, outputTokens: 2_000, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ]);

    const compacted = normalizeFromStart([
      TURN_STARTED,
      buildUsageNote(buildTokenBreakdown(1_000, 0, 300), buildTokenBreakdown(1_000, 0, 300)),
      buildUsageNote(buildTokenBreakdown(1_000, 0, 300), buildTokenBreakdown(200, 0, 0)),
    ]);
    expect(
      filterByTag(compacted, "session.usage.updated").map((event) => event.usage),
      "compaction",
    ).toEqual([
      { inputTokens: 1_000, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { inputTokens: 1_000, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
    ]);

    const reset = buildTokenBreakdown(0, 0, 0);
    const overflowed = normalizeFromStart([
      TURN_STARTED,
      buildUsageNote(buildTokenBreakdown(1_000, 0, 300), buildTokenBreakdown(1_000, 0, 300)),
      buildUsageNote(reset, buildTokenBreakdown(1_000, 0, 300)),
      buildUsageNote(buildTokenBreakdown(400, 100, 50), buildTokenBreakdown(400, 100, 50)),
    ]);
    expect(
      filterByTag(overflowed, "session.usage.updated").map((event) => event.usage),
      "overflow reset",
    ).toEqual([
      { inputTokens: 1_000, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { inputTokens: 1_000, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { inputTokens: 1_300, outputTokens: 350, cacheReadTokens: 100, cacheWriteTokens: 0 },
    ]);

    const cachedCall = buildTokenBreakdown(100_000, 90_000, 2_000);
    const cached = normalizeFromStart([TURN_STARTED, buildUsageNote(cachedCall, cachedCall)]);
    expect(
      filterByTag(cached, "session.usage.updated")[0]?.usage,
      "cached not double-counted",
    ).toEqual({
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 90_000,
      cacheWriteTokens: 0,
    });
  });

  it("maps string, object, and absent error classes, and emits runtime.warning when willRetry is true", () => {
    const stringErr = normalizeFromStart([buildErrorNote("usageLimitExceeded")]);
    const objectErr = normalizeFromStart([
      buildErrorNote({ httpConnectionFailed: { httpStatusCode: 503 } }),
    ]);
    const absentErr = normalizeFromStart([buildErrorNote(null)]);

    expect(filterByTag(stringErr, "runtime.error")[0]?.class, "string class").toBe(
      "usageLimitExceeded",
    );
    expect(filterByTag(objectErr, "runtime.error")[0]?.class, "object class").toBe(
      "httpConnectionFailed",
    );
    expect(filterByTag(absentErr, "runtime.error")[0]?.class, "absent class").toBe("unknown");

    const retrying = normalizeFromStart([buildErrorNote("serverOverloaded", { willRetry: true })]);
    expect(listEventTags(retrying), "willRetry tag").toEqual(["runtime.warning"]);
    expect(filterByTag(retrying, "runtime.warning")[0]?.message, "willRetry message").not.toBe("");
  });
});

const readItemDetail = (events: ReadonlyArray<HarnessEvent>): unknown =>
  filterByTag(events, "item.completed")[0]?.detail;

describe("the detail a surface shows for an item without opening it", () => {
  it("extracts details for commands, patches, renames, image views, web searches, collab tools, and item.started, omitting text-only items and overlong paths", () => {
    expect(
      readItemDetail(
        normalizeFromStart([
          buildItemCompleted({
            type: "commandExecution",
            id: "i4",
            command: "pnpm test",
            cwd: "/tmp/work",
            status: "completed",
            commandActions: [],
          }),
        ]),
      ),
      "command",
    ).toEqual({ command: "pnpm test" });

    expect(
      readItemDetail(
        normalizeFromStart([
          buildItemCompleted({
            type: "fileChange",
            id: "i5",
            status: "completed",
            changes: [{ path: "/tmp/work/a.ts", kind: "update", diff: "" }],
          }),
        ]),
      ),
      "single path",
    ).toEqual({ path: "/tmp/work/a.ts" });

    expect(
      readItemDetail(
        normalizeFromStart([
          buildItemCompleted({
            type: "fileChange",
            id: "i6",
            status: "completed",
            changes: [
              { path: "/tmp/work/a.ts", kind: "update", diff: "" },
              { path: "/tmp/work/b.ts", kind: "add", diff: "" },
            ],
          }),
        ]),
      ),
      "multiple paths",
    ).toEqual({ paths: ["/tmp/work/a.ts", "/tmp/work/b.ts"] });

    expect(
      readItemDetail(
        normalizeFromStart([
          buildItemCompleted({
            type: "fileChange",
            id: "i10",
            status: "completed",
            changes: [
              {
                path: "/tmp/work/old.ts",
                kind: { type: "update", move_path: "/tmp/work/new.ts" },
                diff: "",
              },
            ],
          }),
        ]),
      ),
      "rename move_path",
    ).toEqual({ paths: ["/tmp/work/old.ts", "/tmp/work/new.ts"] });

    const whole = `/work/${"d/".repeat(200)}a.ts`;
    const tooLong = `/${"a".repeat(512)}`;
    const detailOf = (paths: ReadonlyArray<string>) =>
      readItemDetail(
        normalizeFromStart([
          buildItemCompleted({
            type: "fileChange",
            id: "i11",
            status: "completed",
            changes: paths.map((path) => ({ path, kind: { type: "add" }, diff: "" })),
          }),
        ]),
      );
    expect(whole.length).toBeGreaterThan(400);
    expect(detailOf([whole, tooLong]), "long path kept, >512 omitted").toEqual({ path: whole });
    expect(detailOf([tooLong]), "only >512 omitted").toBeUndefined();

    expect(
      readItemDetail(
        normalizeFromStart([
          buildItemCompleted({ type: "imageView", id: "i15", path: "/tmp/shot.png" }),
        ]),
      ),
      "imageView path",
    ).toEqual({ path: "/tmp/shot.png" });
    expect(
      readItemDetail(
        normalizeFromStart([buildItemCompleted({ type: "imageView", id: "i16", path: "" })]),
      ),
      "imageView empty path",
    ).toBeUndefined();

    expect(
      readItemDetail(
        normalizeFromStart([
          buildItemCompleted({ type: "webSearch", id: "i10", query: "codex app-server" }),
        ]),
      ),
      "webSearch query",
    ).toEqual({ description: "codex app-server" });
    expect(
      readItemDetail(
        normalizeFromStart([
          buildItemCompleted({
            type: "collabAgentToolCall",
            id: "i11",
            tool: "spawnAgent",
            status: "completed",
            senderThreadId: THREAD,
            receiverThreadIds: [],
          }),
        ]),
      ),
      "collabAgentToolCall tool",
    ).toEqual({ name: "spawnAgent" });

    for (const item of [
      { type: "agentMessage", id: "i13", text: "hi" },
      { type: "reasoning", id: "i14", summary: [], content: [] },
      { type: "contextCompaction", id: "i15" },
    ]) {
      expect(
        readItemDetail(normalizeFromStart([buildItemCompleted(item)])),
        item.type,
      ).toBeUndefined();
    }

    const opened = normalizeFromStart([
      TURN_STARTED,
      buildNote("item/started", {
        item: {
          type: "commandExecution",
          id: "i4",
          command: "pnpm test",
          cwd: "/tmp/work",
          status: "inProgress",
          commandActions: [],
        },
        threadId: THREAD,
        turnId: TURN,
        startedAtMs: 1789373122124,
      }),
    ]);
    expect(filterByTag(opened, "item.started")[0]?.detail, "item.started detail").toEqual({
      command: "pnpm test",
    });
  });

  it("formats native, regular MCP, and MCP Gateway tool call details", () => {
    expect(
      readItemDetail(
        normalizeFromStart([
          buildItemCompleted({
            type: "mcpToolCall",
            id: "i7",
            server: "files",
            tool: "read",
            status: "completed",
          }),
        ]),
      ),
      "regular MCP",
    ).toEqual({ name: "files/read", kind: "mcp" });

    expect(
      readItemDetail(
        normalizeFromStart([
          buildItemCompleted({
            type: "dynamicToolCall",
            id: "i8",
            tool: "lookup",
            status: "completed",
          }),
        ]),
      ),
      "dynamicToolCall",
    ).toEqual({ name: "lookup", kind: "native" });

    expect(
      readItemDetail(
        normalizeFromStart([
          buildItemCompleted({
            type: "functionCallOutput",
            id: "i9",
            name: "lookup",
            output: { content: "" },
          }),
        ]),
      ),
      "functionCallOutput",
    ).toEqual({ name: "lookup", kind: "native" });

    expect(
      readItemDetail(
        normalizeWithGateway([
          buildItemCompleted({
            type: "mcpToolCall",
            id: "i7",
            server: "tools",
            tool: "sentry__search_issues",
            status: "completed",
          }),
        ]),
      ),
      "gateway server__tool",
    ).toEqual({ name: "search_issues", server: "sentry", kind: "mcp" });

    expect(
      readItemDetail(
        normalizeWithGateway([
          buildItemCompleted({
            type: "mcpToolCall",
            id: "i7",
            server: "tools",
            tool: "sentry__search__issues",
            status: "completed",
          }),
        ]),
      ),
      "gateway tool with double underscore",
    ).toEqual({ name: "search__issues", server: "sentry", kind: "mcp" });

    expect(
      readItemDetail(
        normalizeWithGateway([
          buildItemCompleted({
            type: "mcpToolCall",
            id: "i7",
            server: "tools",
            tool: "search",
            status: "completed",
          }),
        ]),
      ),
      "gateway tool without server prefix",
    ).toEqual({ name: "tools/search", kind: "mcp" });
  });
});

const CHILD = "0199e0e7-0000-7000-8000-0000000000fc";
const OTHER_CHILD = "0199e0e7-0000-7000-8000-0000000000fb";

/** Copies a notification onto another native thread without changing its turn or item ids. */
const assignThread = (note: Note, threadId: string): Note => ({
  ...note,
  params: { ...(note.params as Record<string, unknown>), threadId },
});

describe("a subagent's native thread", () => {
  it("attributes every event to its subagent and keeps the native thread id", () => {
    const state = buildNormalizingState(SESSION, CHILD, undefined, IGNORE_REPORT, {
      subagentId: CHILD,
      rootThreadId: THREAD,
    });
    const call = buildTokenBreakdown(100, 80, 20);
    const events = normalizeNotes(
      state,
      [
        TURN_STARTED,
        ITEM_STARTED,
        buildDeltaNote("item/agentMessage/delta", { delta: "Hello" }),
        ITEM_COMPLETED,
        buildUsageNote(call, call),
        buildErrorNote("serverOverloaded", { willRetry: true }),
        buildErrorNote("usageLimitExceeded"),
        buildTurnCompleted("completed"),
      ].map((note) => assignThread(note, CHILD)),
    );

    expect(events).toHaveLength(8);
    for (const event of events) {
      expect(event).toMatchObject({
        sessionId: SESSION,
        subagentId: CHILD,
        harnessRefs: { threadId: CHILD },
      });
      expect(Schema.is(HarnessEvent)(event), event._tag).toBe(true);
    }
  });

  it("retains a child's native input and ignores the root's echo of already reported input", () => {
    const input = buildItemCompleted({
      type: "userMessage",
      id: "brief",
      clientId: null,
      content: [
        { type: "text", text: "Inspect the parser.", text_elements: [] },
        { type: "localImage", path: "/tmp/context.png" },
        { type: "text", text: "Report the result.", text_elements: [] },
      ],
    });
    expect(normalize(buildTestState(), input)).toEqual([]);
    const child = buildNormalizingState(SESSION, CHILD, undefined, IGNORE_REPORT, {
      subagentId: CHILD,
      rootThreadId: THREAD,
    });
    const started = assignThread(
      buildNote("item/started", input.params as Record<string, unknown>),
      CHILD,
    );
    const events = normalizeNotes(child, [
      assignThread(TURN_STARTED, CHILD),
      started,
      assignThread(input, CHILD),
    ]);
    expect(listEventTags(events)).toEqual(["turn.started", "item.started", "item.completed"]);
    for (const event of events.slice(1)) {
      expect(event).toMatchObject({
        subagentId: CHILD,
        itemId: "brief",
        kind: "user_message",
        detail: { text: "Inspect the parser.\nReport the result." },
      });
    }
  });

  it("keeps reasoning channels, models and structured answers independent when frames interleave", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["result"],
      properties: { result: { type: "string" } },
    } as const;
    const root = buildNormalizingState(SESSION, THREAD, schema, IGNORE_REPORT);
    const child = buildNormalizingState(SESSION, CHILD, schema, IGNORE_REPORT, {
      subagentId: CHILD,
      rootThreadId: THREAD,
    });
    root.model = "root-model";
    child.model = "child-model";
    expect(normalize(root, TURN_STARTED)[0]).toMatchObject({ model: "root-model" });
    expect(normalize(child, assignThread(TURN_STARTED, CHILD))[0]).toMatchObject({
      model: "child-model",
      subagentId: CHILD,
    });
    normalize(root, buildRawDelta("root raw"));
    expect(
      listStreamedDeltas(normalize(child, assignThread(buildSummaryDelta("child summary"), CHILD))),
    ).toEqual([["reasoning_text", "child summary"]]);
    normalize(root, buildItemCompleted({ ...MESSAGE, text: '{"result":"root answer"}' }));
    normalize(child, assignThread(buildItemCompleted({ ...MESSAGE, text: "child prose" }), CHILD));
    expect(
      normalize(child, assignThread(buildTurnCompleted("completed"), CHILD))[0],
    ).not.toHaveProperty("structuredResult");
    expect(normalize(root, buildSummaryDelta("duplicate root summary"))).toEqual([]);
    expect(normalize(root, buildTurnCompleted("completed"))[0]).toMatchObject({
      structuredResult: { outcome: "ok", value: { result: "root answer" } },
    });
  });

  it("counts cached usage, repeated reports and resets independently for concurrent threads", () => {
    const root = buildTestState();
    const child = buildNormalizingState(SESSION, CHILD, undefined, IGNORE_REPORT, {
      subagentId: CHILD,
      rootThreadId: THREAD,
    });
    normalize(root, TURN_STARTED);
    normalize(child, assignThread(TURN_STARTED, CHILD));
    const rootCall = buildTokenBreakdown(1_000, 900, 100);
    const childCall = buildTokenBreakdown(400, 100, 50);
    normalize(root, buildUsageNote(rootCall, rootCall));
    normalize(child, assignThread(buildUsageNote(childCall, childCall), CHILD));
    expect(
      filterByTag(normalize(root, buildUsageNote(rootCall, rootCall)), "session.usage.updated")[0]
        ?.usage,
    ).toEqual({ inputTokens: 100, outputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 0 });
    normalize(child, assignThread(buildUsageNote(buildTokenBreakdown(0, 0, 0), childCall), CHILD));
    const nextCall = buildTokenBreakdown(200, 50, 20);
    expect(
      filterByTag(
        normalize(child, assignThread(buildUsageNote(nextCall, nextCall), CHILD)),
        "session.usage.updated",
      )[0]?.usage,
    ).toEqual({ inputTokens: 450, outputTokens: 70, cacheReadTokens: 150, cacheWriteTokens: 0 });
    expect(root.counted).toMatchObject({
      inputTokens: 1_000,
      cachedInputTokens: 900,
      outputTokens: 100,
    });
  });
});

describe("the subagents named by a native item", () => {
  it("links V1 collabAgentToolCall receivers and V2 subAgentActivity agents, omits root, and preserves failed/interrupted status", () => {
    const child = buildNormalizingState(SESSION, CHILD, undefined, IGNORE_REPORT, {
      subagentId: CHILD,
      rootThreadId: THREAD,
    });
    const events = normalizeNotes(child, [
      assignThread(
        buildItemCompleted({
          type: "collabAgentToolCall",
          id: ITEM,
          tool: "sendMessage",
          status: "completed",
          senderThreadId: CHILD,
          receiverThreadIds: [THREAD, OTHER_CHILD],
          prompt: "The parser is valid.",
          agentsStates: {},
        }),
        CHILD,
      ),
    ]);
    expect(readItemDetail(events), "omits root from V1 receivers").toEqual({
      name: "sendMessage",
      subagentIds: [OTHER_CHILD],
      description: "The parser is valid.",
    });

    const activity = normalize(
      child,
      assignThread(
        buildItemCompleted({
          type: "subAgentActivity",
          id: ITEM,
          kind: "interacted",
          agentThreadId: THREAD,
          agentPath: "root",
        }),
        CHILD,
      ),
    );
    expect(readItemDetail(activity), "omits root from V2 activity").toEqual({
      name: "interacted",
    });

    for (const tool of [
      "spawnAgent",
      "sendInput",
      "resumeAgent",
      "wait",
      "closeAgent",
      "sendMessage",
      "followupTask",
      "interruptAgent",
    ]) {
      const toolEvents = normalizeFromStart([
        buildItemCompleted({
          type: "collabAgentToolCall",
          id: ITEM,
          tool,
          status: "completed",
          senderThreadId: THREAD,
          receiverThreadIds: [CHILD, OTHER_CHILD],
          prompt: "Check the parser.",
          agentsStates: {},
        }),
      ]);
      expect(readItemDetail(toolEvents), `V1 ${tool}`).toMatchObject({
        name: tool,
        subagentIds: [CHILD, OTHER_CHILD],
      });
    }

    for (const kind of ["started", "interacted", "completed", "interrupted"]) {
      const kindEvents = normalizeFromStart([
        buildItemCompleted({
          type: "subAgentActivity",
          id: ITEM,
          kind,
          agentThreadId: CHILD,
          agentPath: "root/parser",
        }),
      ]);
      expect(readItemDetail(kindEvents), `V2 ${kind}`).toMatchObject({
        name: kind,
        subagentIds: [CHILD],
      });
      expect(filterByTag(kindEvents, "item.completed")[0]?.status, `V2 ${kind} status`).toBe(
        kind === "interrupted" ? "failed" : "completed",
      );
    }

    for (const status of ["failed", "interrupted"]) {
      const failedEvents = normalizeFromStart([
        buildItemCompleted({
          type: "collabAgentToolCall",
          id: ITEM,
          tool: "wait",
          status,
          senderThreadId: THREAD,
          receiverThreadIds: [CHILD],
          prompt: null,
          agentsStates: {},
        }),
      ]);
      expect(listEventTags(failedEvents), `V1 ${status} tags`).toEqual(["item.completed"]);
      expect(filterByTag(failedEvents, "item.completed")[0], `V1 ${status}`).toMatchObject({
        kind: "subagent",
        status: "failed",
        detail: { subagentIds: [CHILD] },
      });
    }
  });
});

describe("restoring a saved Codex counter report and incomplete accounting", () => {
  it("restores a valid saved report and rejects unusable reports without seeding state", () => {
    const state = buildTestState();
    const history = buildTokenBreakdown(50000, 10000, 5000);
    expect(
      restoreUsageReport(state, {
        source: SOURCE,
        payload: buildUsageNote(history, buildTokenBreakdown(8000, 1000, 1000)).params,
      }),
    ).toBe(true);
    const events = normalizeNotes(state, [
      TURN_STARTED,
      buildUsageNote(history, buildTokenBreakdown(8000, 1000, 1000)),
      buildUsageNote(
        buildTokenBreakdown(62000, 13000, 6000),
        buildTokenBreakdown(12000, 3000, 1000),
      ),
    ]);
    expect(filterByTag(events, "session.usage.updated").map((event) => event.usage)).toEqual([
      { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      { inputTokens: 9000, outputTokens: 1000, cacheReadTokens: 3000, cacheWriteTokens: 0 },
    ]);

    const badReports: ReadonlyArray<unknown> = [
      undefined,
      null,
      { source: "other-harness", payload: {} },
      {
        source: SOURCE,
        payload: {
          threadId: "different-thread",
          tokenUsage: { total: buildTokenBreakdown(100, 0, 10) },
        },
      },
      { source: SOURCE, payload: { threadId: THREAD, tokenUsage: { total: {} } } },
      ...[-1, NaN, Infinity, 1.5, "100"].map((inputTokens) => ({
        source: SOURCE,
        payload: {
          threadId: THREAD,
          tokenUsage: { total: { ...buildTokenBreakdown(100, 0, 10), inputTokens } },
        },
      })),
    ];
    for (const report of badReports) {
      const fresh = buildTestState();
      const label = JSON.stringify(report);
      expect(restoreUsageReport(fresh, report), label).toBe(false);
      expect(fresh.previousTotal, label).toBeUndefined();
      expect(fresh.counted, label).toEqual({
        inputTokens: 0,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 0,
      });
    }
  });

  it("baselines after failed restoration and preserves existing baseline when marked incomplete", () => {
    const state = buildTestState();
    requireUsageBaseline(state);
    const history = buildTokenBreakdown(50000, 10000, 5000);
    const events = normalizeNotes(state, [
      TURN_STARTED,
      buildUsageNote(history, buildTokenBreakdown(8000, 1000, 1000)),
      buildUsageNote(
        buildTokenBreakdown(62000, 13000, 6000),
        buildTokenBreakdown(12000, 3000, 1000),
      ),
      buildUsageNote(
        buildTokenBreakdown(62000, 13000, 6000),
        buildTokenBreakdown(12000, 3000, 1000),
      ),
    ]);
    const reports = filterByTag(events, "session.usage.updated");
    expect(
      reports.map((event) => event.usageReport),
      "baselined incomplete",
    ).toEqual([
      {
        status: "incomplete",
        counts: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
      {
        status: "incomplete",
        counts: {
          inputTokens: 9000,
          outputTokens: 1000,
          cacheReadTokens: 3000,
          cacheWriteTokens: 0,
        },
      },
      {
        status: "incomplete",
        counts: {
          inputTokens: 9000,
          outputTokens: 1000,
          cacheReadTokens: 3000,
          cacheWriteTokens: 0,
        },
      },
    ]);
    for (const report of reports) expect(report).not.toHaveProperty("usage");
    expect(state.usageBaselineRequired).toBe(false);

    const preserved = buildTestState();
    const initial = buildTokenBreakdown(100, 0, 10);
    restoreUsageReport(preserved, {
      source: SOURCE,
      payload: buildUsageNote(initial, initial).params,
    });
    markUsageIncomplete(preserved);
    const afterDrop = normalizeNotes(preserved, [
      TURN_STARTED,
      buildUsageNote(buildTokenBreakdown(150, 0, 20), buildTokenBreakdown(50, 0, 10)),
    ]);
    expect(
      filterByTag(afterDrop, "session.usage.updated")[0]?.usageReport,
      "preserved baseline",
    ).toEqual({
      status: "incomplete",
      counts: { inputTokens: 50, outputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
  });
});

/** Encodes every event with the protocol schema, which is what the runner does before it sends one. */
const encodeAll = (events: ReadonlyArray<HarnessEvent>): void => {
  const encode = Schema.encodeUnknownSync(HarnessEvent);
  for (const event of events) expect(() => encode(event), event._tag).not.toThrow();
};

/** Builds a state whose reports about unknown messages are collected in `reports`. */
const buildReportingState = (reports: Array<string>, ignored: Array<string> = []) =>
  buildNormalizingState(SESSION, THREAD, undefined, {
    reportUnknownMessage: (label) => {
      reports.push(label);
    },
    reportIgnoredMessage: (key) => {
      ignored.push(key);
    },
  });

const buildPlanNote = (
  plan: ReadonlyArray<{ readonly step: string; readonly status: string }>,
  turnId: string = TURN,
): Note => buildNote("turn/plan/updated", { threadId: THREAD, turnId, explanation: "why", plan });

describe("plans and todo lists", () => {
  const FIRST = [
    { step: "Read the code", status: "completed" },
    { step: "Write the fix", status: "inProgress" },
    { step: "Run the tests", status: "pending" },
  ];
  const FIRST_STEPS = [
    { text: "Read the code", status: "completed" },
    { text: "Write the fix", status: "in_progress" },
    { text: "Run the tests", status: "pending" },
  ];
  const SECOND = [
    { step: "Read the code", status: "completed" },
    { step: "Write the fix", status: "completed" },
    { step: "Run the tests", status: "inProgress" },
  ];

  it("normalizes plan text and todo list lifecycle across updates, turn completions, next turns, late completions, and per-agent state", () => {
    const planItem = { type: "plan", id: "plan_0", text: "1. look\n2. fix" };
    const planEvents = normalizeFromStart([
      TURN_STARTED,
      buildNote("item/started", {
        item: { ...planItem, text: "" },
        threadId: THREAD,
        turnId: TURN,
        startedAtMs: 1,
      }),
      buildDeltaNote("item/plan/delta", { itemId: "plan_0", delta: "1. lo" }),
      buildDeltaNote("item/plan/delta", { itemId: "plan_0", delta: "ok" }),
      buildNote("item/completed", {
        item: planItem,
        threadId: THREAD,
        turnId: TURN,
        completedAtMs: 2,
      }),
    ]);
    expect(listEventTags(planEvents), "plan text tags").toEqual([
      "turn.started",
      "item.started",
      "item.completed",
    ]);
    expect(
      filterByTag(planEvents, "item.started")[0]?.detail,
      "plan started detail",
    ).toBeUndefined();
    expect(filterByTag(planEvents, "item.completed")[0], "plan completed detail").toMatchObject({
      kind: "plan",
      detail: { content: "1. look\n2. fix" },
    });
    encodeAll(planEvents);

    const lifecycle = normalizeFromStart([
      TURN_STARTED,
      buildPlanNote(FIRST),
      buildPlanNote(FIRST),
      buildPlanNote(SECOND),
      buildTurnCompleted("completed"),
    ]);
    expect(listEventTags(lifecycle), "todo lifecycle tags (dedupes identical update)").toEqual([
      "turn.started",
      "item.started",
      "item.updated",
      "item.completed",
      "turn.completed",
    ]);
    const todo = lifecycle.filter((event) => "kind" in event && event.kind === "todo_list");
    expect(new Set(todo.map((event) => "itemId" in event && event.itemId)).size).toBe(1);
    expect(todo[0]).toMatchObject({ turnId: TURN, detail: { steps: FIRST_STEPS } });
    expect(todo[1]).toMatchObject({
      detail: {
        steps: [
          FIRST_STEPS[0],
          { text: "Write the fix", status: "completed" },
          { text: "Run the tests", status: "in_progress" },
        ],
      },
    });
    expect(todo[2]).toMatchObject({
      status: "completed",
      detail: todo[1] && "detail" in todo[1] ? todo[1].detail : undefined,
    });
    encodeAll(lifecycle);

    for (const status of ["failed", "interrupted"]) {
      const ended = normalizeFromStart([
        TURN_STARTED,
        buildPlanNote(FIRST),
        buildTurnCompleted(status),
      ]);
      expect(listEventTags(ended), `completes before ${status}`).toEqual([
        "turn.started",
        "item.started",
        "item.completed",
        "turn.completed",
      ]);
      expect(filterByTag(ended, "item.completed")[0], status).toMatchObject({
        status: "completed",
      });
    }

    const nextTurn = normalizeFromStart([
      TURN_STARTED,
      buildPlanNote(FIRST),
      buildTurnCompleted("completed"),
      {
        ...TURN_STARTED,
        params: { threadId: THREAD, turn: { ...buildTurn("inProgress"), id: "turn_2" } },
      },
      buildPlanNote(FIRST, "turn_2"),
    ]);
    const startedItems = filterByTag(nextTurn, "item.started");
    expect(startedItems, "new item in next turn").toHaveLength(2);
    expect(startedItems[0]?.itemId).not.toBe(startedItems[1]?.itemId);

    const unclosedTurn = normalizeFromStart([
      TURN_STARTED,
      buildPlanNote(FIRST),
      {
        ...TURN_STARTED,
        params: { threadId: THREAD, turn: { ...buildTurn("inProgress"), id: "turn_2" } },
      },
    ]);
    expect(listEventTags(unclosedTurn), "completes unclosed list on next turn").toEqual([
      "turn.started",
      "item.started",
      "item.completed",
      "turn.started",
    ]);

    const mismatchState = buildTestState();
    expect(normalizeNotes(mismatchState, [buildPlanNote(FIRST)]), "idle plan ignored").toEqual([]);
    expect(
      normalizeNotes(mismatchState, [TURN_STARTED, buildPlanNote(FIRST, "turn_old")]),
      "other turnId ignored",
    ).toHaveLength(1);

    const lateState = buildTestState();
    normalizeNotes(lateState, [TURN_STARTED, buildPlanNote(FIRST)]);
    const late = normalizeNotes(lateState, [
      buildNote("turn/completed", {
        threadId: THREAD,
        turn: { ...buildTurn("interrupted"), id: "turn_old" },
      }),
    ]);
    const afterLate = normalizeNotes(lateState, [
      buildPlanNote(SECOND),
      buildTurnCompleted("completed"),
    ]);
    expect(listEventTags(late), "late completion of old turn").toEqual(["turn.completed"]);
    expect(listEventTags(afterLate), "active todo unaffected by late completion").toEqual([
      "item.updated",
      "item.completed",
      "turn.completed",
    ]);

    const root = buildTestState();
    const child = buildNormalizingState(SESSION, CHILD, undefined, IGNORE_REPORT, {
      subagentId: CHILD,
      rootThreadId: THREAD,
    });
    const childTurn = { ...buildTurn("inProgress"), id: "turn_child" };
    normalizeNotes(root, [TURN_STARTED, buildPlanNote(FIRST)]);
    const childEvents = normalizeNotes(child, [
      buildNote("turn/started", { threadId: CHILD, turn: childTurn }),
      buildPlanNote(SECOND, "turn_child"),
      buildNote("turn/completed", { threadId: CHILD, turn: { ...childTurn, status: "completed" } }),
    ]);
    const rootEnd = normalizeNotes(root, [buildTurnCompleted("completed")]);
    expect(
      childEvents.map((event) => event._tag),
      "child list tags",
    ).toEqual(["turn.started", "item.started", "item.completed", "turn.completed"]);
    expect(
      childEvents.every((event) => "subagentId" in event && event.subagentId === CHILD),
      "child subagentId",
    ).toBe(true);
    expect(listEventTags(rootEnd), "root list independent").toEqual([
      "item.completed",
      "turn.completed",
    ]);
    encodeAll([...childEvents, ...rootEnd]);
  });

  it("warns once for >128 steps without cutting and reports invalid steps or statuses as unknown", () => {
    const long = Array.from({ length: 129 }, (_, index) => ({
      step: `Step ${index}`,
      status: "pending",
    }));
    const oversized = normalizeFromStart([
      TURN_STARTED,
      buildPlanNote(FIRST),
      buildPlanNote(long),
      buildPlanNote(long),
    ]);
    expect(listEventTags(oversized), "warns once for oversized plan").toEqual([
      "turn.started",
      "item.started",
      "runtime.warning",
    ]);
    expect(filterByTag(oversized, "runtime.warning")[0]).toMatchObject({
      turnId: TURN,
      message: "Codex's plan has 129 steps, more than the 128 a todo list can show",
    });
    encodeAll(oversized);

    const invalidPlans: ReadonlyArray<
      readonly [string, ReadonlyArray<{ readonly step: string; readonly status: string }>]
    > = [
      ["a step with no text", [{ step: "", status: "pending" }]],
      ["a status this build does not know", [{ step: "Think", status: "blocked" }]],
    ];
    for (const [label, plan] of invalidPlans) {
      const events = normalizeFromStart([TURN_STARTED, buildPlanNote(plan)]);
      expect(
        filterByTag(events, "item.completed").map((event) => event.detail),
        label,
      ).toEqual([{ label: "codex: turn/plan/updated" }]);
      encodeAll(events);
    }
  });
});

describe("the notices and warnings Codex sends", () => {
  it("routes model reroutes, thread-scoped warnings, and session-wide warnings/notices with proper turn attribution", () => {
    const rerouted = buildNote("model/rerouted", {
      threadId: THREAD,
      turnId: TURN,
      fromModel: "gpt-a",
      toModel: "gpt-b",
      reason: "highRiskCyberActivity",
    });
    const state = buildTestState();
    const inTurn = normalizeNotes(state, [TURN_STARTED, rerouted]);
    const late = normalizeNotes(state, [
      buildNote("model/rerouted", { ...(rerouted.params as object), turnId: "turn_old" }),
    ]);
    expect(filterByTag(inTurn, "runtime.notice"), "in-turn reroute").toMatchObject([
      { turnId: TURN, message: "Codex switched model from gpt-a to gpt-b" },
    ]);
    expect(filterByTag(late, "runtime.notice")[0]?.turnId, "late reroute").toBeUndefined();
    encodeAll([...inTurn, ...late]);

    const threadScoped: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
      ["warning", { threadId: THREAD, message: "Disk is almost full" }, "Disk is almost full"],
      [
        "guardianWarning",
        { threadId: THREAD, message: "Command was blocked" },
        "Command was blocked",
      ],
    ];
    for (const [method, params, message] of threadScoped) {
      const running = normalizeFromStart([TURN_STARTED, buildNote(method, params)]);
      const idle = normalizeFromStart([buildNote(method, params)]);
      expect(filterByTag(running, "runtime.warning"), `${method} running`).toMatchObject([
        { turnId: TURN, message },
      ]);
      expect(listEventTags(idle), `${method} idle tags`).toEqual(["runtime.warning"]);
      expect(
        filterByTag(idle, "runtime.warning")[0]?.turnId,
        `${method} idle turnId`,
      ).toBeUndefined();
      encodeAll([...running, ...idle]);
    }

    const sessionWide: ReadonlyArray<readonly [string, Record<string, unknown>, string]> = [
      ["warning", { threadId: null, message: "Disk is almost full" }, "Disk is almost full"],
      ["deprecationNotice", { summary: "Flag x is old", details: "Use y" }, "Flag x is old\nUse y"],
      ["deprecationNotice", { summary: "Flag x is old", details: null }, "Flag x is old"],
      [
        "configWarning",
        { summary: "Bad key", details: "Line 3", path: "/home/u/.codex/config.toml" },
        "Bad key\nLine 3\nConfig file: /home/u/.codex/config.toml",
      ],
      ["configWarning", { summary: "Bad key", details: null }, "Bad key"],
    ];
    for (const [method, params, message] of sessionWide) {
      const events = normalizeFromStart([TURN_STARTED, buildNote(method, params)]);
      const warnings = filterByTag(events, "runtime.warning");
      expect(warnings, `${method}: ${message}`).toHaveLength(1);
      expect(warnings[0]?.message, `${method}: ${message}`).toBe(message);
      expect(warnings[0]?.turnId, `${method}: ${message}`).toBeUndefined();
      encodeAll(events);
    }

    expect(
      listEventTags(
        normalizeFromStart([buildNote("warning", { threadId: null, message: "Heads up" })]),
      ),
      "warning outside turn opens no turn",
    ).toEqual(["runtime.warning"]);
  });
});

describe("the items Codex has no tool kind for", () => {
  const buildImage = (extra: Record<string, unknown>) => ({
    type: "imageGeneration",
    id: "img_0",
    status: "completed",
    revisedPrompt: "a cat",
    result: "",
    failure: null,
    ...extra,
  });

  it("normalizes sleep, imageGeneration (saved and failed), review mode notices, and drops hookPrompt", () => {
    const sleepEvents = normalizeFromStart([
      buildItemCompleted({ type: "sleep", id: "s_0", durationMs: 30000 }),
    ]);
    expect(filterByTag(sleepEvents, "item.completed")[0], "sleep").toMatchObject({
      kind: "wait",
      detail: { durationMs: 30000 },
    });
    encodeAll(sleepEvents);

    const imageEvents = normalizeFromStart([
      TURN_STARTED,
      buildNote("item/started", {
        item: buildImage({ status: "inProgress" }),
        threadId: THREAD,
        turnId: TURN,
        startedAtMs: 1,
      }),
      buildItemCompleted(buildImage({ savedPath: "/tmp/cat.png" })),
    ]);
    expect(listEventTags(imageEvents), "imageGeneration tags").toEqual([
      "turn.started",
      "item.started",
      "item.updated",
      "item.completed",
    ]);
    expect(filterByTag(imageEvents, "item.started")[0]?.detail).toBeUndefined();
    expect(imageEvents.filter((event) => event._tag === "item.updated")[0]).toMatchObject({
      kind: "image_generation",
      itemId: "img_0",
      detail: { path: "/tmp/cat.png" },
    });
    expect(filterByTag(imageEvents, "item.completed")[0]).toMatchObject({
      kind: "image_generation",
      status: "completed",
      detail: { path: "/tmp/cat.png" },
    });
    encodeAll(imageEvents);

    const failedImage = normalizeFromStart([
      buildItemCompleted(
        buildImage({ status: "failed", failure: { message: "no" }, savedPath: "" }),
      ),
    ]);
    const completedFailed = filterByTag(failedImage, "item.completed")[0];
    expect(completedFailed, "failed image").toMatchObject({
      kind: "image_generation",
      status: "failed",
    });
    expect(completedFailed?.detail).toBeUndefined();
    expect(listEventTags(failedImage)).not.toContain("item.updated");

    const entered = { type: "enteredReviewMode", id: "r_0", review: "current changes" };
    const exited = { type: "exitedReviewMode", id: "r_1", review: "Found 2 problems ..." };
    expect(
      listEventTags(
        normalizeFromStart([
          TURN_STARTED,
          buildNote("item/started", {
            item: entered,
            threadId: THREAD,
            turnId: TURN,
            startedAtMs: 1,
          }),
        ]),
      ),
      "review started emits nothing",
    ).toEqual(["turn.started"]);
    const reviewEvents = normalizeFromStart([
      TURN_STARTED,
      buildItemCompleted(entered),
      buildItemCompleted(exited),
    ]);
    expect(filterByTag(reviewEvents, "runtime.notice"), "review notices").toMatchObject([
      { turnId: TURN, message: "Codex started a review: current changes" },
      { turnId: TURN, message: "Codex finished the review" },
    ]);
    encodeAll(reviewEvents);

    expect(
      normalizeFromStart([
        TURN_STARTED,
        buildItemCompleted({ type: "hookPrompt", id: "h_0", fragments: [] }),
      ]),
      "hookPrompt dropped",
    ).toHaveLength(1);
  });
});

describe("what Codex sends that this build has no decision for", () => {
  const FUTURE = buildNote("future/thing", { threadId: THREAD, turnId: TURN, detail: "x" });

  it("handles unknown methods in running, idle, other-turn, pending-turn, and Object-prototype-named states", () => {
    const reports: Array<string> = [];
    const runningEvents = normalizeNotes(buildReportingState(reports), [
      TURN_STARTED,
      FUTURE,
      FUTURE,
    ]);
    expect(listEventTags(runningEvents), "running turn tags").toEqual([
      "turn.started",
      "item.started",
      "item.completed",
      "item.started",
      "item.completed",
    ]);
    expect(filterByTag(runningEvents, "item.started")[0]).toMatchObject({
      kind: "unknown",
      turnId: TURN,
      detail: { label: "codex: future/thing" },
      raw: { source: SOURCE, payload: { method: "future/thing" } },
    });
    expect(filterByTag(runningEvents, "item.completed")[0]?.raw).toBeUndefined();
    expect(reports).toEqual(["codex: future/thing", "codex: future/thing"]);
    encodeAll(runningEvents);

    const idleEvents = normalizeFromStart([buildNote("future/thing", { threadId: THREAD })]);
    expect(listEventTags(idleEvents), "synthetic turn when idle").toEqual([
      "turn.started",
      "item.started",
      "item.completed",
      "turn.completed",
    ]);
    expect(new Set(idleEvents.map((event) => "turnId" in event && event.turnId)).size).toBe(1);
    expect(filterByTag(idleEvents, "turn.completed")[0]?.state).toBe("completed");
    encodeAll(idleEvents);

    const otherTurnEvents = normalizeFromStart([
      TURN_STARTED,
      buildNote("future/thing", { threadId: THREAD, turnId: "turn_old" }),
    ]);
    expect(listEventTags(otherTurnEvents), "other turn stays in running turn").toEqual([
      "turn.started",
      "item.started",
      "item.completed",
    ]);
    expect(filterByTag(otherTurnEvents, "item.completed")[0]?.turnId).toBe(TURN);
    expect(filterByTag(otherTurnEvents, "item.started")[0]?.raw).toMatchObject({
      payload: { params: { turnId: "turn_old" } },
    });

    const pendingReports: Array<string> = [];
    const pendingState = buildReportingState(pendingReports);
    pendingState.isTurnPending = () => true;
    expect(normalizeNotes(pendingState, [FUTURE]), "suppressed while turn pending").toEqual([]);
    expect(pendingReports).toEqual(["codex: future/thing"]);

    const ctorMethod = normalizeFromStart([buildDeltaNote("constructor", { delta: "x" })]);
    expect(
      filterByTag(ctorMethod, "item.completed").map((event) => event.detail),
      "constructor method",
    ).toEqual([{ label: "codex: constructor" }]);
    const ctorStatus = normalizeFromStart([TURN_STARTED, buildTurnCompleted("constructor")]);
    expect(listEventTags(ctorStatus), "constructor turn status").not.toContain("turn.completed");
  });

  it("falls back to unknown for unreadable params/items, closes started rows as failed, and throws on unreadable usage", () => {
    const reports: Array<string> = [];
    const badCompleted = normalizeNotes(buildReportingState(reports), [
      TURN_STARTED,
      buildNote("item/completed", {}),
    ]);
    expect(filterByTag(badCompleted, "item.completed")[0], "empty item/completed").toMatchObject({
      kind: "unknown",
      detail: { label: "codex: item/completed" },
    });
    expect(reports).toEqual(["codex: item/completed"]);
    encodeAll(badCompleted);

    const badParams: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
      ["model/rerouted without model names", "model/rerouted", { threadId: THREAD, turnId: TURN }],
      ["a warning whose message is not text", "warning", { threadId: THREAD, message: 5 }],
      [
        "a config warning whose summary is not text",
        "configWarning",
        { summary: {}, details: null },
      ],
      [
        "a deprecation notice whose details are not text",
        "deprecationNotice",
        { summary: "x", details: 7 },
      ],
    ];
    for (const [label, method, params] of badParams) {
      const events = normalizeFromStart([TURN_STARTED, buildNote(method, params)]);
      expect(filterByTag(events, "runtime.warning"), label).toEqual([]);
      expect(filterByTag(events, "runtime.notice"), label).toEqual([]);
      expect(filterByTag(events, "item.completed")[0], label).toMatchObject({
        kind: "unknown",
        detail: { label: `codex: ${method}` },
      });
      encodeAll(events);
    }

    const badSleep = normalizeFromStart([
      TURN_STARTED,
      buildItemCompleted({ type: "sleep", id: "s_0", durationMs: "soon" }),
    ]);
    expect(
      filterByTag(badSleep, "item.completed").find((event) => event.kind === "unknown"),
      "bad sleep",
    ).toMatchObject({ detail: { label: "codex: item/sleep" } });

    const startedThenBad = normalizeFromStart([
      TURN_STARTED,
      buildNote("item/started", {
        item: { type: "sleep", id: "w", durationMs: 5 },
        threadId: THREAD,
        turnId: TURN,
        startedAtMs: 1,
      }),
      buildItemCompleted({ type: "sleep", id: "w", durationMs: "bad" }),
      buildTurnCompleted("completed"),
    ]);
    const completed = filterByTag(startedThenBad, "item.completed");
    expect(completed[0], "started row closed as failed").toMatchObject({
      itemId: "w",
      kind: "wait",
      status: "failed",
      turnId: TURN,
    });
    expect(completed.filter((event) => event.kind === "unknown")).toHaveLength(1);
    expect(listEventTags(startedThenBad).at(-1)).toBe("turn.completed");
    encodeAll(startedThenBad);

    const futureReports: Array<string> = [];
    const futureItem = normalizeNotes(buildReportingState(futureReports), [
      buildItemCompleted({ type: "somethingCodexGrew", id: "i20" }),
    ]);
    expect(filterByTag(futureItem, "item.completed")[0], "future item type").toMatchObject({
      kind: "unknown",
      detail: { label: "codex: item/somethingCodexGrew" },
    });
    expect(futureReports).toEqual(["codex: item/somethingCodexGrew"]);

    expect(
      () =>
        normalize(
          buildTestState(),
          buildNote("thread/tokenUsage/updated", { threadId: THREAD, tokenUsage: {} }),
        ),
      "unreadable usage throws",
    ).toThrow();
  });
});

describe("late frames and unreadable messages or deltas", () => {
  const TURN_2 = "turn_2";
  const START_TURN_2 = buildNote("turn/started", {
    threadId: THREAD,
    turn: { ...buildTurn("inProgress"), id: TURN_2 },
  });
  const buildAnswer = (turnId: string, text: string): Note =>
    buildNote("item/completed", {
      item: { ...MESSAGE, id: `answer_${turnId}`, text },
      threadId: THREAD,
      turnId,
      completedAtMs: 1,
    });

  it("ignores late item/started and deltas for superseded or ended turns while completing prior items without overwriting current answers", () => {
    const ignoredStart: Array<string> = [];
    const startEvents = normalizeNotes(buildReportingState([], ignoredStart), [
      TURN_STARTED,
      START_TURN_2,
      buildNote("item/started", {
        item: { type: "sleep", id: "s_0", durationMs: 5 },
        threadId: THREAD,
        turnId: TURN,
        startedAtMs: 1,
      }),
    ]);
    expect(listEventTags(startEvents), "superseded item/started").toEqual([
      "turn.started",
      "turn.started",
    ]);
    expect(ignoredStart).toEqual(["late item/started"]);

    const ignoredDelta: Array<string> = [];
    const deltaState = buildReportingState([], ignoredDelta);
    const lateDelta = normalizeNotes(deltaState, [
      TURN_STARTED,
      START_TURN_2,
      buildDeltaNote("item/agentMessage/delta", { delta: "late" }),
    ]);
    const currentDelta = normalizeNotes(deltaState, [
      buildNote("item/agentMessage/delta", {
        threadId: THREAD,
        turnId: TURN_2,
        itemId: "answer_turn_2",
        delta: "now",
      }),
    ]);
    expect(listEventTags(lateDelta), "superseded delta").toEqual(["turn.started", "turn.started"]);
    expect(ignoredDelta).toEqual(["late item/agentMessage/delta"]);
    expect(listStreamedDeltas(currentDelta)).toEqual([["assistant_text", "now"]]);

    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["result"],
      properties: { result: { type: "string" } },
    } as const;
    const schemaEvents = normalizeNotes(
      buildNormalizingState(SESSION, THREAD, schema, IGNORE_REPORT),
      [
        TURN_STARTED,
        START_TURN_2,
        buildAnswer(TURN_2, '{"result":"right"}'),
        buildAnswer(TURN, "late prose"),
        buildNote("turn/completed", {
          threadId: THREAD,
          turn: { ...buildTurn("completed"), id: TURN_2 },
        }),
      ],
    );
    expect(
      filterByTag(schemaEvents, "item.completed").map((event) => event.turnId),
      "late completion preserves current answer",
    ).toEqual([TURN_2, TURN]);
    expect(filterByTag(schemaEvents, "turn.completed")[0]).toMatchObject({
      structuredResult: { outcome: "ok", value: { result: "right" } },
    });

    const SLEEP = { type: "sleep", id: "s_0", durationMs: 5 };
    const ignoredEnded: Array<string> = [];
    const endedState = buildReportingState([], ignoredEnded);
    normalizeNotes(endedState, [
      TURN_STARTED,
      buildNote("item/started", { item: SLEEP, threadId: THREAD, turnId: TURN, startedAtMs: 1 }),
      buildTurnCompleted("completed"),
    ]);
    const afterEnd = normalizeNotes(endedState, [
      buildNote("item/started", {
        item: { ...SLEEP, id: "s_1" },
        threadId: THREAD,
        turnId: TURN,
        startedAtMs: 2,
      }),
      buildDeltaNote("item/agentMessage/delta", { delta: "late" }),
      buildItemCompleted(SLEEP),
    ]);
    expect(listEventTags(afterEnd), "after ended turn").toEqual(["item.completed"]);
    expect(filterByTag(afterEnd, "item.completed")[0]).toMatchObject({
      itemId: "s_0",
      kind: "wait",
    });
    expect(ignoredEnded).toEqual(["late item/started", "late item/agentMessage/delta"]);
  });

  it("recovers cleanly when a completed message text or a delta cannot be read", () => {
    const badCompleted = normalizeFromStart([
      TURN_STARTED,
      buildItemCompleted({ ...MESSAGE, text: 42 }),
      ITEM_COMPLETED,
    ]);
    expect(
      filterByTag(badCompleted, "item.completed").map((event) => event.kind),
      "unreadable message completion",
    ).toEqual(["assistant_message", "unknown", "assistant_message"]);
    expect(listStreamedDeltas(badCompleted)).toEqual([["assistant_text", "Hello"]]);
    encodeAll(badCompleted);

    const badDelta = normalizeFromStart([
      TURN_STARTED,
      buildDeltaNote("item/agentMessage/delta", { delta: 42 }),
      ITEM_COMPLETED,
    ]);
    expect(
      filterByTag(badDelta, "item.completed").map((event) => event.kind),
      "unreadable delta",
    ).toEqual(["unknown", "assistant_message"]);
    expect(listStreamedDeltas(badDelta)).toEqual([["assistant_text", "Hello"]]);
    encodeAll(badDelta);
  });
});

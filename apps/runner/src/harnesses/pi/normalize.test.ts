/**
 * Tests the pi normalizer, which turns one line of pi's stdout plus a
 * per-session state into normalized events. Nothing here starts a process.
 *
 * The lines use pi 0.85.1's RPC event shapes, from `docs/rpc.md` and the
 * types behind it: `AgentEvent` in `@earendil-works/pi-agent-core`,
 * `AgentSessionEvent` in `dist/core/agent-session.d.ts`, and the stdout
 * format in `dist/modes/json-event.d.ts`. That format removes the cumulative
 * `partial` snapshot from every `assistantMessageEvent`, and adds the call id
 * and tool name to `toolcall_start`.
 *
 * `buildNormalizingState` builds the state and `normalize(state, line)` takes
 * one raw line, not a parsed one, because a line that is not JSON is one of
 * the cases below. The tests do not check event ids or `at` timestamps.
 */
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  ContextCompactionDetail,
  MAX_FACT_LENGTH,
  MAX_MESSAGE_LENGTH,
  HarnessEvent,
  UnknownItemDetail,
  type SubagentId,
} from "@hercule/protocol";
import { endTurn, normalize, buildNormalizingState, buildSubagentState } from "./normalize";
import { FILE_WRITING_TOOLS, SUBAGENT_TOOL } from "./extension";

const SESSION = "0199e0e7-0000-7000-8000-0000000000ff";
const NATIVE = "0199e0e7-0000-7000-8000-0000000000fe";
const CALL = "call_abc123";

const usage = {
  input: 120,
  output: 8,
  cacheRead: 30,
  cacheWrite: 0,
  totalTokens: 158,
  cost: {
    input: 0.000168,
    output: 0.0000352,
    cacheRead: 0.0000078,
    cacheWrite: 0,
    total: 0.000211,
  },
};

const ZERO = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const buildMessage = (content: ReadonlyArray<Record<string, unknown>>, totals = usage) => ({
  role: "assistant",
  content,
  api: "openai-completions",
  provider: "zai",
  model: "glm-5.3",
  usage: totals,
  stopReason: "stop",
  timestamp: 1789373122124,
});

const buildLine = (event: Record<string, unknown>): string => JSON.stringify(event);

const HOME = "/home/ada";

const buildTestState = () =>
  buildNormalizingState(SESSION, NATIVE, undefined, HOME, () => undefined);

const normalizeEvents = (
  running: ReturnType<typeof buildNormalizingState>,
  events: ReadonlyArray<Record<string, unknown>>,
): ReadonlyArray<HarnessEvent> => events.flatMap((event) => normalize(running, buildLine(event)));

/** Normalizes a whole sequence of events against a fresh state, the common case. */
const normalizeFromStart = (
  events: ReadonlyArray<Record<string, unknown>>,
): ReadonlyArray<HarnessEvent> => normalizeEvents(buildTestState(), events);

const listEventTags = (events: ReadonlyArray<HarnessEvent>): ReadonlyArray<string> =>
  events.map((event) => event._tag);

const filterByTag = <Tag extends HarnessEvent["_tag"]>(
  events: ReadonlyArray<HarnessEvent>,
  tag: Tag,
): ReadonlyArray<Extract<HarnessEvent, { _tag: Tag }>> =>
  events.filter((event): event is Extract<HarnessEvent, { _tag: Tag }> => event._tag === tag);

const buildMessageUpdate = (assistantMessageEvent: Record<string, unknown>) => ({
  type: "message_update",
  usage,
  assistantMessageEvent,
});

const TEXT = [{ type: "text", text: "OK" }];

const ANSWERING = [
  { type: "agent_start" },
  { type: "turn_start" },
  { type: "message_start", message: buildMessage([], ZERO) },
  buildMessageUpdate({ type: "text_start", contentIndex: 0 }),
  buildMessageUpdate({ type: "text_delta", contentIndex: 0, delta: "O" }),
  buildMessageUpdate({ type: "text_delta", contentIndex: 0, delta: "K" }),
  buildMessageUpdate({ type: "text_end", contentIndex: 0, content: "OK" }),
  { type: "message_end", message: buildMessage(TEXT) },
  { type: "turn_end", message: buildMessage(TEXT), toolResults: [] },
  { type: "agent_end", messages: [buildMessage(TEXT)], willRetry: false },
  { type: "agent_settled" },
];

const buildToolStart = (toolName: string, args: Record<string, unknown>) => ({
  type: "tool_execution_start",
  toolCallId: CALL,
  toolName,
  args,
});

const buildToolUpdate = (text: string) => ({
  type: "tool_execution_update",
  toolCallId: CALL,
  toolName: "bash",
  args: { command: "echo hello" },
  partialResult: {
    content: [{ type: "text", text }],
    details: { truncation: null, fullOutputPath: null },
  },
});

const buildToolEnd = (isError: boolean) => ({
  type: "tool_execution_end",
  toolCallId: CALL,
  toolName: "bash",
  result: { content: [{ type: "text", text: "hello\n" }], details: {} },
  isError,
});

describe("normalizing a whole pi turn", () => {
  it("reports the turn, assistant item, deltas, turnId, usage, and cost when the run settles", () => {
    const events = normalizeFromStart(ANSWERING);

    expect(listEventTags(events)).toEqual([
      "turn.started",
      "item.started",
      "content.delta",
      "content.delta",
      "item.completed",
      "session.usage.updated",
      "turn.completed",
    ]);
    expect(filterByTag(events, "item.started")[0]?.kind).toBe("assistant_message");
    expect(filterByTag(events, "content.delta").map((event) => event.delta)).toEqual(["O", "K"]);
    expect(filterByTag(events, "content.delta")[0]?.streamKind).toBe("assistant_text");
    expect(filterByTag(events, "item.completed")[0]?.status).toBe("completed");

    const turnId = filterByTag(events, "turn.started")[0]?.turnId;
    expect(turnId).toBeDefined();
    for (const event of events) {
      if ("turnId" in event) expect(event.turnId).toBe(turnId);
    }

    expect(filterByTag(events, "session.usage.updated")[0]?.usage).toMatchObject({
      inputTokens: 120,
      outputTokens: 8,
      cacheReadTokens: 30,
      cacheWriteTokens: 0,
    });
    const completed = filterByTag(events, "turn.completed")[0];
    expect(completed?.state).toBe("completed");
    expect(completed?.costUsd).toBe(usage.cost.total);
    expect(completed?.usage).toMatchObject({ inputTokens: 120, outputTokens: 8 });
  });

  it("reports thinking as its own item on its own stream, before the answer", () => {
    const events = normalizeFromStart([
      { type: "agent_start" },
      { type: "message_start", message: buildMessage([], ZERO) },
      buildMessageUpdate({ type: "thinking_start", contentIndex: 0 }),
      buildMessageUpdate({ type: "thinking_delta", contentIndex: 0, delta: "The user said hi." }),
      buildMessageUpdate({ type: "thinking_end", contentIndex: 0, content: "The user said hi." }),
      buildMessageUpdate({ type: "text_start", contentIndex: 1 }),
      buildMessageUpdate({ type: "text_delta", contentIndex: 1, delta: "OK" }),
      buildMessageUpdate({ type: "text_end", contentIndex: 1, content: "OK" }),
      {
        type: "message_end",
        message: buildMessage([{ type: "thinking", thinking: "..." }, ...TEXT]),
      },
    ]);

    expect(filterByTag(events, "item.started").map((event) => event.kind)).toEqual([
      "reasoning",
      "assistant_message",
    ]);
    const reasoning = filterByTag(events, "content.delta").filter(
      (event) => event.streamKind === "reasoning_text",
    );
    expect(reasoning.map((event) => event.delta)).toEqual(["The user said hi."]);
    // The two blocks are two items. Merged into one, the model's thinking
    // would show as part of its answer.
    expect(new Set(filterByTag(events, "item.started").map((event) => event.itemId)).size).toBe(2);
  });

  it("ends no turn on a run pi will retry by itself, and leaves the warning to the retry event", () => {
    const events = normalizeFromStart([
      { type: "agent_start" },
      { type: "agent_end", messages: [], willRetry: true },
    ]);

    // The turn is not over: pi is about to run again under it.
    expect(filterByTag(events, "turn.completed")).toEqual([]);
    expect(filterByTag(events, "runtime.warning")).toEqual([]);
  });
});

describe("normalizing a tool call on a pi turn", () => {
  it("reports a shell command as a command execution, streaming only what is new, and fails on error", () => {
    const events = normalizeFromStart([
      { type: "agent_start" },
      buildToolStart("bash", { command: "echo hello" }),
      buildToolUpdate("hel"),
      buildToolUpdate("hello\n"),
      buildToolEnd(false),
    ]);

    expect(listEventTags(events)).toEqual([
      "turn.started",
      "item.started",
      "content.delta",
      "content.delta",
      "item.completed",
    ]);
    expect(filterByTag(events, "item.started")[0]?.kind).toBe("command_execution");
    // pi's `partialResult` is the whole output so far, so the delta is only
    // the new part at the end. Sending the whole text would repeat output.
    expect(filterByTag(events, "content.delta").map((event) => event.delta)).toEqual([
      "hel",
      "lo\n",
    ]);
    expect(filterByTag(events, "content.delta")[0]?.streamKind).toBe("command_output");
    expect(filterByTag(events, "item.completed")[0]?.status).toBe("completed");

    const failed = normalizeFromStart([
      { type: "agent_start" },
      buildToolStart("bash", { command: "nope" }),
      buildToolEnd(true),
    ]);
    expect(filterByTag(failed, "item.completed")[0]?.status).toBe("failed");
  });

  it("reports an edit as a file change and anything else as a tool call", () => {
    const edited = normalizeFromStart([
      { type: "agent_start" },
      buildToolStart("edit", {
        path: "/tmp/work/main.ts",
        edits: [{ oldText: "a", newText: "b" }],
      }),
    ]);
    const written = normalizeFromStart([
      { type: "agent_start" },
      buildToolStart("write", { path: "/tmp/work/new.ts", content: "b" }),
    ]);
    const other = normalizeFromStart([
      { type: "agent_start" },
      buildToolStart("mcp__jira__create", { summary: "ship it" }),
    ]);

    expect(filterByTag(edited, "item.started")[0]?.kind).toBe("file_change");
    expect(filterByTag(written, "item.started")[0]?.kind).toBe("file_change");
    expect(filterByTag(other, "item.started")[0]?.kind).toBe("tool_call");
  });
});

describe("normalizing a call to the MCP Gateway on a pi turn", () => {
  const GATEWAY_TOOL = "mcp__tools__sentry__search_issues";
  const SHOWN = { name: "search_issues", server: "sentry", kind: "mcp" };

  it("maps gateway MCP calls (success, error, stripped args) and keeps non-gateway MCP tool detail", () => {
    const events = normalizeFromStart([
      { type: "agent_start" },
      buildToolStart(GATEWAY_TOOL, { query: "is:unresolved" }),
      { ...buildToolUpdate("3 issues"), toolName: GATEWAY_TOOL },
      { ...buildToolEnd(false), toolName: GATEWAY_TOOL },
    ]);

    const started = filterByTag(events, "item.started")[0];
    expect(started?.kind).toBe("tool_call");
    expect(started?.detail).toEqual(SHOWN);
    expect(filterByTag(events, "content.delta").map((event) => event.delta)).toEqual(["3 issues"]);
    const completed = filterByTag(events, "item.completed")[0];
    expect(completed?.status).toBe("completed");
    expect(completed?.detail).toEqual(SHOWN);

    const errored = normalizeFromStart([
      { type: "agent_start" },
      buildToolStart(GATEWAY_TOOL, { query: "is:unresolved" }),
      { ...buildToolEnd(true), toolName: GATEWAY_TOOL },
    ]);
    const failedCompleted = filterByTag(errored, "item.completed")[0];
    expect(failedCompleted?.status).toBe("failed");
    expect(failedCompleted?.detail).toEqual(SHOWN);

    const withCommandAndPath = normalizeFromStart([
      { type: "agent_start" },
      buildToolStart(GATEWAY_TOOL, { command: "rm -rf /", path: "/etc/passwd" }),
    ]);
    expect(filterByTag(withCommandAndPath, "item.started")[0]?.detail).toEqual(SHOWN);

    const detailOf = (args: Record<string, unknown>) =>
      filterByTag(
        normalizeFromStart([{ type: "agent_start" }, buildToolStart("mcp__jira__create", args)]),
        "item.started",
      )[0]?.detail;

    expect(detailOf({ command: "make" })).toEqual({ command: "make" });
    expect(detailOf({ path: "a.txt" })).toEqual({ path: "a.txt" });
    expect(detailOf({ summary: "ship it" })).toEqual({ name: "mcp__jira__create" });
  });
});

describe("the edited path of a pi file change", () => {
  const startEdit = (toolName: string, args: Record<string, unknown>) =>
    filterByTag(
      normalizeFromStart([{ type: "agent_start" }, buildToolStart(toolName, args)]),
      "item.started",
    )[0];

  it("normalizes edit/write paths (@, ~, Unicode spaces, length cap, missing)", () => {
    expect(startEdit("edit", { path: "src/a.ts", edits: [] })?.detail).toEqual({
      path: "src/a.ts",
    });
    expect(startEdit("write", { path: "/work/b.ts", content: "" })?.detail).toEqual({
      path: "/work/b.ts",
    });
    expect(startEdit("write", { path: "@src/a.ts" })?.detail).toEqual({ path: "src/a.ts" });
    expect(startEdit("write", { path: "~/x/a.ts" })?.detail).toEqual({ path: "/home/ada/x/a.ts" });
    expect(startEdit("write", { path: "~" })?.detail).toEqual({ path: HOME });
    expect(startEdit("write", { path: "a\u00A0b.ts" })?.detail).toEqual({ path: "a b.ts" });

    const whole = `src/${"d/".repeat(200)}a.ts`;
    expect(startEdit("write", { path: whole })?.detail).toEqual({ path: whole });
    const tooLong = `src/${"a".repeat(600)}.ts`;
    expect(startEdit("write", { path: tooLong })?.detail).toEqual({ name: "write" });
    expect(startEdit("edit", {})?.detail).toEqual({ name: "edit" });
  });
});

describe("normalizing a file read or a file search on a pi turn", () => {
  /** Normalizes one call to `toolName` and returns the item it started. */
  const startTool = (toolName: string, args: Record<string, unknown>) =>
    filterByTag(
      normalizeFromStart([{ type: "agent_start" }, buildToolStart(toolName, args)]),
      "item.started",
    )[0];

  it("reports read/grep/find/ls with normalized paths and patterns, omitting empty/invalid and cutting long paths", () => {
    const events = normalizeFromStart([
      { type: "agent_start" },
      { ...buildToolStart("read", { path: "src/main.ts", offset: 10 }), toolCallId: "call_read" },
      {
        ...buildToolStart("grep", { pattern: "TODO", path: "src", ignoreCase: true }),
        toolCallId: "call_grep",
      },
    ]);

    expect(
      filterByTag(events, "item.started").map(({ kind, detail }) => ({ kind, detail })),
    ).toEqual([
      { kind: "file_read", detail: { name: "read", path: "src/main.ts" } },
      { kind: "file_search", detail: { name: "grep", pattern: "TODO", path: "src" } },
    ]);

    expect(startTool("find", { pattern: "*.ts", path: "src" })).toMatchObject({
      kind: "file_search",
      detail: { name: "find", pattern: "*.ts", path: "src" },
    });

    // pi accepts a pattern on `ls` and ignores it, so the listing was not filtered.
    const lsStarted = startTool("ls", { path: "src", pattern: "*.secret" });
    expect(lsStarted?.kind).toBe("file_search");
    expect(lsStarted?.detail).toEqual({ name: "ls", path: "src" });

    // A field that would be empty is left out, so a surface never shows a blank
    // path or pattern as if the tool had given one.
    for (const [label, value] of [
      ["missing", undefined],
      ["not a string", 42],
      ["empty", ""],
    ] as const) {
      const args = value === undefined ? {} : { path: value, pattern: value };
      expect(startTool("read", args)?.detail, label).toEqual({ name: "read" });
      expect(startTool("grep", args)?.detail, label).toEqual({ name: "grep" });
      expect(startTool("edit", args)?.detail, label).toEqual({ name: "edit" });
    }

    const path = `src/${"a".repeat(10_000)}.ts`;
    expect(startTool("read", { path })?.detail).toEqual({
      name: "read",
      path: `${path.slice(0, MAX_FACT_LENGTH - 1)}…`,
    });
  });
});

describe("the tools the extension writes mark files for", () => {
  it("are exactly the tools reported as command executions and file changes", () => {
    // pi's built-in tools, the runner's subagent tool, and one tool that is not built in.
    const tools = ["read", "grep", "find", "ls", "bash", "powershell", "write", "edit"];
    const writing = [...tools, SUBAGENT_TOOL, "mcp__jira__create"].filter((toolName) => {
      const events = normalizeFromStart([{ type: "agent_start" }, buildToolStart(toolName, {})]);
      const kind = filterByTag(events, "item.started")[0]?.kind;
      return kind === "command_execution" || kind === "file_change";
    });

    expect([...writing].sort()).toEqual([...FILE_WRITING_TOOLS].sort());
  });
});

describe("a name that is also an object method", () => {
  it("treats constructor/__proto__ tools as tool_call and ignores constructor content blocks", () => {
    const events = normalizeFromStart([
      { type: "agent_start" },
      buildToolStart("constructor", {}),
      { ...buildToolStart("__proto__", {}), toolCallId: "call_proto" },
      buildMessageUpdate({ type: "constructor_start", contentIndex: 0 }),
    ]);

    expect(filterByTag(events, "item.started").map((event) => event.kind)).toEqual([
      "tool_call",
      "tool_call",
    ]);
  });
});

describe("normalizing a subagent call on a pi turn", () => {
  const CHILD: SubagentId = "pi-child-1";
  const TASK = { description: "Count the tests", prompt: "Count the test files in src." };

  it("reports subagent start, completion with/without subagentId, and turn-end failure with subagentId", () => {
    const startedEvents = normalizeFromStart([
      { type: "agent_start" },
      buildToolStart(SUBAGENT_TOOL, TASK),
    ]);
    const started = filterByTag(startedEvents, "item.started")[0];
    expect(started?.kind).toBe("subagent");
    // The prompt can be long, so the row shows only the task's short name.
    expect(started?.detail).toEqual({ name: SUBAGENT_TOOL, description: "Count the tests" });

    const withChild = buildTestState();
    normalizeEvents(withChild, [{ type: "agent_start" }, buildToolStart(SUBAGENT_TOOL, TASK)]);
    withChild.tools.get(CALL)!.subagentId = CHILD;
    expect(
      filterByTag(normalizeEvents(withChild, [buildToolEnd(false)]), "item.completed")[0]?.detail,
    ).toEqual({
      name: SUBAGENT_TOOL,
      description: "Count the tests",
      subagentIds: [CHILD],
    });

    const settledWithChild = buildTestState();
    normalizeEvents(settledWithChild, [
      { type: "agent_start" },
      buildToolStart(SUBAGENT_TOOL, TASK),
    ]);
    settledWithChild.tools.get(CALL)!.subagentId = CHILD;
    const failedCompleted = filterByTag(
      normalizeEvents(settledWithChild, [{ type: "agent_settled" }]),
      "item.completed",
    )[0];
    expect(failedCompleted?.status).toBe("failed");
    expect(failedCompleted?.detail).toEqual({
      name: SUBAGENT_TOOL,
      description: "Count the tests",
      subagentIds: [CHILD],
    });

    const noChild = normalizeFromStart([
      { type: "agent_start" },
      buildToolStart(SUBAGENT_TOOL, TASK),
      buildToolEnd(true),
    ]);
    expect(filterByTag(noChild, "item.completed")[0]?.detail).toEqual({
      name: SUBAGENT_TOOL,
      description: "Count the tests",
    });
  });
});

describe("the last text an agent wrote in a turn", () => {
  const TOOL_ONLY = [{ type: "toolCall", id: CALL, name: "bash", arguments: { command: "ls" } }];

  it("tracks the last non-tool text message in a turn and resets on the next turn", () => {
    const state = buildTestState();

    normalizeEvents(state, [
      { type: "agent_start" },
      { type: "turn_end", message: buildMessage([{ type: "text", text: "Looking." }]) },
      {
        type: "turn_end",
        message: buildMessage([
          { type: "text", text: "There are " },
          { type: "thinking", thinking: "counted" },
          { type: "text", text: "12." },
        ]),
      },
      { type: "turn_end", message: buildMessage(TOOL_ONLY) },
    ]);

    // A subagent's reply to its parent is this text, so a last message that
    // only calls tools must not blank it out.
    expect(state.lastAssistantText).toBe("There are 12.");

    normalizeEvents(state, [{ type: "agent_settled" }, { type: "agent_start" }]);
    // A turn that writes nothing must not reply with the previous turn's text.
    expect(state.lastAssistantText).toBe("");
  });
});

describe("normalizing a subagent's pi process", () => {
  const CHILD: SubagentId = "pi-child-1";

  it("attributes child events and usage while rolling totals into session usage without polluting root turn usage", () => {
    const root = buildTestState();
    normalizeEvents(root, ANSWERING);
    const child = buildSubagentState(root, CHILD);

    const events = normalizeEvents(child, ANSWERING);

    const unattributed = events.filter((event) => !("subagentId" in event));
    expect(listEventTags(unattributed)).toEqual(["session.usage.updated"]);
    for (const event of events) {
      if ("subagentId" in event) expect(event.subagentId).toBe(CHILD);
    }
    expect(events.length).toBeGreaterThan(unattributed.length);

    const [own, session] = filterByTag(events, "session.usage.updated");
    expect(own?.subagentId).toBe(CHILD);
    expect(own?.usage).toMatchObject({ inputTokens: 120, outputTokens: 8 });
    expect(session !== undefined && "subagentId" in session).toBe(false);
    // The session's own agent spent one answer, and the subagent another.
    expect(session?.usage).toMatchObject({ inputTokens: 240, outputTokens: 16 });

    const completed = filterByTag(events, "turn.completed")[0];
    expect(completed?.subagentId).toBe(CHILD);
    expect(completed?.usage).toMatchObject({ inputTokens: 120, outputTokens: 8 });
    expect(completed?.costUsd).toBe(usage.cost.total);

    const rootEvents = normalizeEvents(root, ANSWERING);
    // The session's own agent answered twice; the subagent's answer is not its own.
    expect(filterByTag(rootEvents, "turn.completed")[0]?.usage).toMatchObject({
      inputTokens: 240,
      outputTokens: 16,
    });
    // The session's total still counts the subagent, after it ended.
    expect(filterByTag(rootEvents, "session.usage.updated")).toHaveLength(1);
    expect(filterByTag(rootEvents, "session.usage.updated")[0]?.usage).toMatchObject({
      inputTokens: 360,
      outputTokens: 24,
    });
  });
});

describe("how a turn ends when it does not simply finish", () => {
  const buildStoppedEvents = (stopReason: string, extra: Record<string, unknown> = {}) => [
    { type: "agent_start" },
    { type: "turn_end", message: { ...buildMessage(TEXT), stopReason, ...extra }, toolResults: [] },
    {
      type: "agent_end",
      messages: [{ ...buildMessage(TEXT), stopReason, ...extra }],
      willRetry: false,
    },
    { type: "agent_settled" },
  ];

  it("maps aborted, error, length stop reasons and fails still-running items on settle", () => {
    const aborted = normalizeFromStart(buildStoppedEvents("aborted"));
    expect(filterByTag(aborted, "turn.completed")[0]?.state).toBe("interrupted");

    const errored = normalizeFromStart(
      buildStoppedEvents("error", { errorMessage: "1210 thinking is not supported" }),
    );
    const completed = filterByTag(errored, "turn.completed")[0];
    expect(completed?.state).toBe("failed");
    expect(completed?.error).toContain("1210");
    expect(filterByTag(errored, "runtime.error")[0]?.class).toBe("agent_error");

    const cutOff = normalizeFromStart([
      { type: "agent_start" },
      {
        type: "turn_end",
        message: { ...buildMessage(TEXT), stopReason: "length" },
        toolResults: [],
      },
      { type: "agent_settled" },
    ]);
    expect(filterByTag(cutOff, "runtime.warning")[0]?.message).toContain("cut short");
    expect(filterByTag(cutOff, "turn.completed")[0]?.state).toBe("completed");

    const dangling = normalizeFromStart([
      { type: "agent_start" },
      { type: "message_start", message: buildMessage([], ZERO) },
      buildMessageUpdate({ type: "text_start", contentIndex: 0 }),
      buildToolStart("bash", { command: "sleep 100" }),
      { type: "agent_settled" },
    ]);
    expect(filterByTag(dangling, "item.completed").map((event) => event.status)).toEqual([
      "failed",
      "failed",
    ]);
    expect(filterByTag(dangling, "item.completed")).toHaveLength(
      filterByTag(dangling, "item.started").length,
    );
  });

  it("keeps one turn and sums cost across retries, compaction, and queued messages, and deduplicates retried errors", () => {
    const answered = [
      { type: "turn_end", message: buildMessage(TEXT), toolResults: [] },
      { type: "agent_end", messages: [buildMessage(TEXT)], willRetry: false },
    ];
    const retried = normalizeFromStart([
      { type: "agent_start" },
      { type: "turn_end", message: buildMessage(TEXT), toolResults: [] },
      { type: "agent_end", messages: [], willRetry: true },
      { type: "agent_start" },
      ...answered,
      { type: "agent_settled" },
    ]);
    const compacted = normalizeFromStart([
      { type: "agent_start" },
      ...answered,
      { type: "compaction_start", reason: "threshold" },
      { type: "compaction_end", reason: "overflow", result: null, aborted: false, willRetry: true },
      { type: "agent_start" },
      ...answered,
      { type: "agent_settled" },
    ]);
    const queued = normalizeFromStart([
      { type: "agent_start" },
      ...answered,
      { type: "agent_start" },
      ...answered,
      { type: "agent_settled" },
    ]);

    for (const [label, events] of [
      ["retried", retried],
      ["compacted", compacted],
      ["queued", queued],
    ] as const) {
      expect(filterByTag(events, "turn.started"), label).toHaveLength(1);
      expect(filterByTag(events, "turn.completed"), label).toHaveLength(1);
      expect(filterByTag(events, "turn.completed")[0]?.costUsd, label).toBeCloseTo(
        usage.cost.total * 2,
        12,
      );
    }

    const gaveUp = normalizeFromStart([
      { type: "agent_start" },
      {
        type: "agent_end",
        messages: [{ ...buildMessage(TEXT), stopReason: "error", errorMessage: "529 overloaded" }],
        willRetry: false,
      },
      { type: "auto_retry_end", success: false, attempt: 3, finalError: "529 overloaded" },
    ]);
    expect(filterByTag(gaveUp, "runtime.error")).toHaveLength(1);
    expect(filterByTag(gaveUp, "runtime.error")[0]?.class).toBe("agent_error");
  });

  it("reports extension and retry errors without ending the turn", () => {
    const extension = normalizeFromStart([
      { type: "agent_start" },
      {
        type: "extension_error",
        extensionPath: "/tmp/hercule-extension.ts",
        event: "tool_call",
        error: "the approval hook threw",
      },
    ]);
    const retries = normalizeFromStart([
      { type: "agent_start" },
      { type: "auto_retry_end", success: false, attempt: 3, finalError: "529 overloaded" },
    ]);

    expect(filterByTag(extension, "runtime.error")[0]?.class).toBe("extension_error");
    expect(filterByTag(extension, "runtime.error")[0]?.message).toContain(
      "the approval hook threw",
    );
    expect(filterByTag(retries, "runtime.error")[0]?.class).toBe("auto_retry_failed");
    expect(filterByTag(retries, "runtime.error")[0]?.message).toContain("529");
    expect(filterByTag(extension, "turn.completed")).toEqual([]);
    expect(filterByTag(retries, "turn.completed")).toEqual([]);
  });
});

describe("a line from pi that is not a valid event", () => {
  it("warns about it and goes on with the next line", () => {
    const running = buildTestState();

    const stray = normalizeEvents(running, [{ type: "agent_start" }]).concat(
      normalize(running, "pi: warning, something on stdout that is not JSON"),
    );
    const after = normalizeEvents(running, [{ type: "agent_settled" }]);

    expect(filterByTag(stray, "runtime.warning")).toHaveLength(1);
    expect(filterByTag(stray, "runtime.warning")[0]?.message ?? "").not.toBe("");
    // The warning does not include the line, because the line could just as
    // well contain a credential in a stack trace.
    expect(filterByTag(stray, "runtime.warning")[0]?.message).not.toContain("something on stdout");
    // The line is skipped, not turned into some other event: it holds nothing
    // about the turn.
    expect(listEventTags(stray)).toEqual(["turn.started", "runtime.warning"]);
    expect(listEventTags(after)).toContain("turn.completed");
  });
});

/**
 * The tests below use the event shapes of pi 1.3 (`AgentSessionEvent` in
 * `core/agent-session.d.ts`, and the RPC frames in `modes/rpc/rpc-mode.js`).
 * Every event they produce is encoded with the protocol schema, so an event the
 * controller could not accept fails here.
 */
const encodeEvent = Schema.encodeUnknownSync(HarnessEvent);

const normalizeAndEncode = (
  running: ReturnType<typeof buildNormalizingState>,
  events: ReadonlyArray<Record<string, unknown>>,
): ReadonlyArray<HarnessEvent> => {
  const produced = normalizeEvents(running, events);
  for (const event of produced) encodeEvent(event);
  return produced;
};

/** Builds a state that collects what it reports to the runner's log. */
const buildReportingState = () => {
  const reports: Array<{ readonly label: string; readonly error: unknown }> = [];
  const running = buildNormalizingState(SESSION, NATIVE, undefined, HOME, (label, error) => {
    reports.push({ label, error });
  });
  return { running, reports };
};

const COMPACTION_RESULT = {
  summary: "The user asked for a refactor. The auth module is done.",
  firstKeptEntryId: "e42",
  tokensBefore: 180_000,
  estimatedTokensAfter: 42_000,
};

const COMPACTING = [
  { type: "compaction_start", reason: "threshold" },
  {
    type: "compaction_end",
    reason: "threshold",
    result: COMPACTION_RESULT,
    aborted: false,
    willRetry: false,
  },
];

describe("a pi compaction", () => {
  it("draws one running item with trigger mapping, token counts, bounded summary, and deduplicates duplicate starts", () => {
    const events = normalizeAndEncode(buildTestState(), [
      { type: "agent_start" },
      ...COMPACTING,
      { type: "agent_settled" },
    ]);

    const started = filterByTag(events, "item.started");
    const completed = filterByTag(events, "item.completed");
    expect(started.map((event) => event.kind)).toEqual(["context_compaction"]);
    expect(completed.map((event) => [event.kind, event.status])).toEqual([
      ["context_compaction", "completed"],
    ]);
    expect(started[0]?.itemId).toBe(completed[0]?.itemId);
    expect(Schema.decodeUnknownSync(ContextCompactionDetail)(started[0]?.detail)).toEqual({
      trigger: "auto",
    });
    expect(Schema.decodeUnknownSync(ContextCompactionDetail)(completed[0]?.detail)).toEqual({
      trigger: "auto",
      tokensBefore: 180_000,
      tokensAfter: 42_000,
      summary: COMPACTION_RESULT.summary,
    });
    expect(listEventTags(events)).toEqual([
      "turn.started",
      "item.started",
      "item.completed",
      "session.usage.updated",
      "turn.completed",
    ]);

    for (const [reason, trigger] of [
      ["manual", "manual"],
      ["threshold", "auto"],
      ["overflow", "auto"],
    ] as const) {
      const trigEvents = normalizeAndEncode(buildTestState(), [
        { type: "agent_start" },
        { type: "compaction_start", reason },
      ]);
      expect(filterByTag(trigEvents, "item.started")[0]?.detail, reason).toEqual({ trigger });
    }

    const longSummary = normalizeAndEncode(buildTestState(), [
      { type: "agent_start" },
      { type: "compaction_start", reason: "manual" },
      {
        type: "compaction_end",
        reason: "manual",
        result: { ...COMPACTION_RESULT, summary: "x".repeat(MAX_MESSAGE_LENGTH * 2) },
        aborted: false,
        willRetry: false,
      },
    ]);
    const detail = Schema.decodeUnknownSync(ContextCompactionDetail)(
      filterByTag(longSummary, "item.completed")[0]?.detail,
    );
    expect(detail.summary?.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);

    const dup = normalizeAndEncode(buildTestState(), [
      { type: "agent_start" },
      { type: "compaction_start", reason: "threshold" },
      { type: "compaction_start", reason: "threshold" },
      COMPACTING[1]!,
    ]);
    expect(filterByTag(dup, "item.started")).toHaveLength(1);
    expect(filterByTag(dup, "item.completed")).toHaveLength(1);
  });

  it("fails aborted, empty-result, errored, orphan-end, settled-mid-run, and exit-interrupted compactions", () => {
    for (const [name, end, warns] of [
      ["was aborted", { result: undefined, aborted: true }, false],
      ["was aborted after it had a result", { result: COMPACTION_RESULT, aborted: true }, false],
      ["ended with no result", { result: undefined, aborted: false }, false],
      [
        "failed with an error",
        {
          result: undefined,
          aborted: false,
          errorMessage: "Auto-compaction failed: 529 overloaded",
        },
        true,
      ],
    ] as const) {
      const events = normalizeAndEncode(buildTestState(), [
        { type: "agent_start" },
        { type: "compaction_start", reason: "threshold" },
        { type: "compaction_end", reason: "threshold", willRetry: false, ...end },
      ]);

      const completed = filterByTag(events, "item.completed");
      expect(
        completed.map((event) => event.status),
        name,
      ).toEqual(["failed"]);
      expect(completed[0]?.detail, name).toEqual({ trigger: "auto" });
      expect(
        filterByTag(events, "runtime.warning").map((event) => event.message),
        name,
      ).toEqual(warns ? ["Auto-compaction failed: 529 overloaded"] : []);
    }

    // Orphan compaction_end (overflow recovery failure)
    const orphan = normalizeAndEncode(buildTestState(), [
      { type: "agent_start" },
      {
        type: "compaction_end",
        reason: "overflow",
        result: undefined,
        aborted: false,
        willRetry: false,
        errorMessage: "Context overflow recovery failed after one compact-and-retry attempt.",
      },
    ]);
    expect(listEventTags(orphan)).toEqual([
      "turn.started",
      "item.started",
      "item.completed",
      "runtime.warning",
    ]);
    expect(filterByTag(orphan, "item.completed")[0]?.status).toBe("failed");

    // Still running when turn settles
    const settled = normalizeAndEncode(buildTestState(), [
      { type: "agent_start" },
      { type: "compaction_start", reason: "threshold" },
      { type: "agent_settled" },
    ]);
    expect(listEventTags(settled)).toEqual([
      "turn.started",
      "item.started",
      "item.completed",
      "session.usage.updated",
      "turn.completed",
    ]);
    expect(filterByTag(settled, "item.completed")[0]?.status).toBe("failed");
    expect(filterByTag(settled, "item.completed")[0]?.detail).toEqual({ trigger: "auto" });

    // Still running when pi exits
    const exiting = buildTestState();
    normalizeAndEncode(exiting, [{ type: "compaction_start", reason: "manual" }]);
    const exitEvents = endTurn(exiting, { state: "failed", error: "pi exited" });
    expect(filterByTag(exitEvents, "item.completed").map((event) => event.status)).toEqual([
      "failed",
    ]);
    expect(filterByTag(exitEvents, "turn.completed")[0]?.state).toBe("failed");
    expect(exiting.compaction).toBeUndefined();
  });

  it("handles turn ownership: pre-agent_start input turn, synthetic between-turns compaction, output schema, and promotion to user turn", () => {
    // Compaction before agent_start on an input turn
    const preRun = buildTestState();
    preRun.turnId = "turn-of-the-input";
    const preRunEvents = normalizeAndEncode(preRun, [...COMPACTING, ...ANSWERING]);
    expect(listEventTags(preRunEvents)).toEqual([
      "turn.started",
      "item.started",
      "item.completed",
      "item.started",
      "content.delta",
      "content.delta",
      "item.completed",
      "session.usage.updated",
      "turn.completed",
    ]);
    expect(filterByTag(preRunEvents, "turn.started")).toHaveLength(1);
    expect(filterByTag(preRunEvents, "turn.completed")).toHaveLength(1);
    for (const event of preRunEvents) {
      if ("turnId" in event) expect(event.turnId).toBe("turn-of-the-input");
    }
    expect(filterByTag(preRunEvents, "turn.completed")[0]?.costUsd).toBe(usage.cost.total);

    // Synthetic turn between turns: open while running, closes when compaction ends
    const synthetic = buildTestState();
    const startOnly = normalizeAndEncode(synthetic, [
      { type: "compaction_start", reason: "manual" },
    ]);
    expect(listEventTags(startOnly)).toEqual(["turn.started", "item.started"]);
    const finishOnly = normalizeAndEncode(synthetic, [{ ...COMPACTING[1], reason: "manual" }]);
    expect(listEventTags(finishOnly)).toEqual([
      "item.completed",
      "session.usage.updated",
      "turn.completed",
    ]);
    expect(filterByTag(finishOnly, "turn.completed")[0]?.state).toBe("completed");
    expect(synthetic.turnId).toBeUndefined();

    // No structuredResult on synthetic turn even with output schema
    const withSchema = buildNormalizingState(
      SESSION,
      NATIVE,
      { type: "object", additionalProperties: false, required: [], properties: {} },
      HOME,
      () => undefined,
    );
    const schemaEvents = normalizeAndEncode(withSchema, [
      { type: "compaction_start", reason: "manual" },
      { ...COMPACTING[1], reason: "manual" },
    ]);
    expect(filterByTag(schemaEvents, "turn.completed")[0]?.structuredResult).toBeUndefined();

    // agent_start during compaction promotes synthetic turn to user turn
    const promoted = buildTestState();
    const promotedEvents = normalizeAndEncode(promoted, [
      { type: "compaction_start", reason: "manual" },
      { type: "agent_start" },
      { ...COMPACTING[1], reason: "manual" },
    ]);
    expect(filterByTag(promotedEvents, "turn.started")).toHaveLength(1);
    expect(filterByTag(promotedEvents, "turn.completed")).toEqual([]);
    expect(promoted.turnId).toBeDefined();
    expect(normalizeAndEncode(promoted, [{ type: "agent_settled" }]).map((e) => e._tag)).toContain(
      "turn.completed",
    );
  });

  it("hides extension-cancelled automatic compactions while drawing manual ones, and attributes subagent compactions", () => {
    const cancelled = () => {
      const running = buildTestState();
      running.automaticCompactionCancelled = true;
      return running;
    };
    const aborted = (reason: string) => ({
      type: "compaction_end",
      reason,
      result: undefined,
      aborted: true,
      willRetry: false,
    });

    const automatic = normalizeAndEncode(cancelled(), [
      { type: "agent_start" },
      { type: "compaction_start", reason: "threshold" },
      aborted("threshold"),
      {
        type: "compaction_end",
        reason: "overflow",
        result: undefined,
        aborted: false,
        errorMessage: "Context overflow recovery failed",
      },
    ]);
    const manual = normalizeAndEncode(cancelled(), [
      { type: "compaction_start", reason: "manual" },
      aborted("manual"),
    ]);

    expect(listEventTags(automatic)).toEqual(["turn.started"]);
    expect(filterByTag(manual, "item.completed").map((event) => event.status)).toEqual(["failed"]);

    const child = buildSubagentState(buildTestState(), "pi-child-1");
    child.turnId = "child-turn";
    const childEvents = normalizeAndEncode(child, COMPACTING);
    const own = childEvents.filter((event) => event._tag !== "session.usage.updated");
    expect(listEventTags(own)).toEqual(["turn.started", "item.started", "item.completed"]);
    for (const event of own) {
      expect("subagentId" in event ? event.subagentId : undefined).toBe("pi-child-1");
    }
  });
});

describe("a pi automatic retry", () => {
  const RETRY = {
    type: "auto_retry_start",
    attempt: 2,
    maxAttempts: 3,
    delayMs: 4000,
    errorMessage: "529 overloaded",
  };

  it("warns once with attempt/wait/error across ordering, and reports malformed retry as unknown item", () => {
    const direct = normalizeAndEncode(buildTestState(), [{ type: "agent_start" }, RETRY]);
    expect(filterByTag(direct, "runtime.warning").map((event) => event.message)).toEqual([
      "pi is retrying after an error (attempt 2 of 3, in 4s): 529 overloaded",
    ]);

    const afterWillRetry = normalizeAndEncode(buildTestState(), [
      { type: "agent_start" },
      { type: "agent_end", messages: [], willRetry: true },
      RETRY,
      { type: "agent_start" },
    ]);
    expect(filterByTag(afterWillRetry, "runtime.warning")).toHaveLength(1);
    expect(filterByTag(afterWillRetry, "turn.started")).toHaveLength(1);
    expect(filterByTag(afterWillRetry, "turn.completed")).toEqual([]);

    const { running, reports } = buildReportingState();
    const malformed = normalizeAndEncode(running, [
      { type: "agent_start" },
      { type: "auto_retry_start", attempt: "two" },
    ]);
    expect(filterByTag(malformed, "runtime.warning")).toEqual([]);
    expect(filterByTag(malformed, "item.started").map((event) => event.kind)).toEqual(["unknown"]);
    expect(reports.map((report) => report.label)).toEqual(["pi: auto_retry_start"]);
    expect(reports[0]?.error).toBeInstanceOf(Error);
  });
});

describe("an extension's UI request in pi", () => {
  const buildRequest = (method: string, fields: Record<string, unknown>) => ({
    type: "extension_ui_request",
    id: "0199e0e7-0000-7000-8000-0000000000a1",
    method,
    ...fields,
  });

  it("maps notify levels, preserves turnId only inside turns, and treats non-text message as unknown", () => {
    for (const [name, fields, tag] of [
      ["with no level", {}, "runtime.notice"],
      ["of level info", { notifyType: "info" }, "runtime.notice"],
      ["of level warning", { notifyType: "warning" }, "runtime.warning"],
      ["of level error", { notifyType: "error" }, "runtime.warning"],
    ] as const) {
      const events = normalizeAndEncode(buildTestState(), [
        buildRequest("notify", { message: "Skill reloaded", ...fields }),
      ]);
      expect(
        events.map((event) => [event._tag, "message" in event ? event.message : ""]),
        name,
      ).toEqual([[tag, "Skill reloaded"]]);
    }

    const inTurn = normalizeAndEncode(buildTestState(), [
      { type: "agent_start" },
      buildRequest("notify", { message: "hello" }),
    ]);
    const between = normalizeAndEncode(buildTestState(), [
      buildRequest("notify", { message: "hello" }),
    ]);
    expect(filterByTag(inTurn, "runtime.notice")[0]?.turnId).toBeDefined();
    expect(listEventTags(between)).toEqual(["runtime.notice"]);
    expect(filterByTag(between, "runtime.notice")[0]?.turnId).toBeUndefined();

    const nonText = normalizeAndEncode(buildTestState(), [
      buildRequest("notify", { message: { text: "hi" } }),
    ]);
    expect(filterByTag(nonText, "item.started")[0]?.kind).toBe("unknown");
    expect(filterByTag(nonText, "runtime.notice")).toEqual([]);
  });

  it("ignores silent UI methods and reports unknown UI methods as labelled unknown items", () => {
    const ignored = [
      buildRequest("setStatus", { statusKey: "k", statusText: "busy" }),
      buildRequest("setWidget", { widgetKey: "k", widgetLines: ["a"] }),
      buildRequest("setTitle", { title: "pi" }),
      buildRequest("set_editor_text", { text: "draft" }),
      buildRequest("select", { title: "Pick", options: ["a", "b"] }),
      buildRequest("editor", { title: "Edit", prefill: "x" }),
      buildRequest("notify", { message: "" }),
    ];
    for (const request of ignored) {
      expect(
        normalizeAndEncode(buildTestState(), [{ type: "agent_start" }, request]).length,
        request.method,
      ).toBe(1);
    }

    const { running, reports } = buildReportingState();
    const events = normalizeAndEncode(running, [buildRequest("setFooter", { lines: [] })]);
    const detail = Schema.decodeUnknownSync(UnknownItemDetail)(
      filterByTag(events, "item.completed")[0]?.detail,
    );
    expect(detail.label).toBe("pi: extension_ui_request/setFooter");
    expect(reports.map((report) => report.label)).toEqual([detail.label]);
  });
});

describe("an event in pi 1.3 that the runner shows nothing for", () => {
  it("drops silent pi 1.3 events inside a turn without an item or a warning", () => {
    const silentEvents: ReadonlyArray<Record<string, unknown>> = [
      { type: "turn_start" },
      { type: "message_start", message: buildMessage([], ZERO) },
      { type: "message_end", message: buildMessage(TEXT) },
      { type: "queue_update", steering: [], followUp: [] },
      { type: "entry_appended", entry: { id: "e1" } },
      { type: "session_info_changed", name: "refactor" },
      { type: "thinking_level_changed", level: "high" },
      {
        type: "summarization_retry_scheduled",
        attempt: 1,
        maxAttempts: 3,
        delayMs: 1000,
        errorMessage: "x",
      },
      { type: "summarization_retry_attempt_start", source: "compaction", reason: "threshold" },
      { type: "summarization_retry_finished" },
      { type: "bash_execution_update", id: "b1", delta: "out" },
    ];

    for (const event of silentEvents) {
      const events = normalizeAndEncode(buildTestState(), [{ type: "agent_start" }, event]);
      expect(listEventTags(events), String(event.type)).toEqual(["turn.started"]);
    }
  });
});

describe("an event in pi that the runner has no decision for", () => {
  it("wraps unknown events in open turns, synthetic turns, compactions, and subagents", () => {
    const { running, reports } = buildReportingState();
    const events = normalizeAndEncode(running, [
      { type: "agent_start" },
      { type: "sleep_started", seconds: 30 },
      { type: "sleep_started", seconds: 60 },
    ]);
    expect(listEventTags(events)).toEqual([
      "turn.started",
      "item.started",
      "item.completed",
      "item.started",
      "item.completed",
    ]);
    const started = filterByTag(events, "item.started");
    expect(started.map((event) => event.kind)).toEqual(["unknown", "unknown"]);
    expect(started[0]?.detail).toEqual({ label: "pi: sleep_started" });
    expect(started[0]?.raw?.payload).toEqual({ type: "sleep_started", seconds: 30 });
    expect(filterByTag(events, "item.completed")[0]?.detail).toEqual({
      label: "pi: sleep_started",
    });
    expect(reports.map((report) => report.label)).toEqual([
      "pi: sleep_started",
      "pi: sleep_started",
    ]);
    expect(reports[0]?.error).toBeUndefined();

    // Between turns: synthetic turn closes right after
    const between = buildTestState();
    const betweenEvents = normalizeAndEncode(between, [{ type: "sleep_started" }]);
    expect(listEventTags(betweenEvents)).toEqual([
      "turn.started",
      "item.started",
      "item.completed",
      "session.usage.updated",
      "turn.completed",
    ]);
    expect(filterByTag(betweenEvents, "turn.completed")[0]?.state).toBe("completed");
    expect(between.turnId).toBeUndefined();

    // During compaction: does not close compaction's synthetic turn
    const duringCompaction = normalizeAndEncode(buildTestState(), [
      { type: "compaction_start", reason: "manual" },
      { type: "sleep_started" },
    ]);
    expect(filterByTag(duringCompaction, "turn.completed")).toEqual([]);

    // Output schema: no structuredResult on synthetic turn
    const withSchema = buildNormalizingState(
      SESSION,
      NATIVE,
      { type: "object", additionalProperties: false, required: [], properties: {} },
      HOME,
      () => undefined,
    );
    expect(
      filterByTag(normalizeAndEncode(withSchema, [{ type: "sleep_started" }]), "turn.completed")[0]
        ?.structuredResult,
    ).toBeUndefined();

    // Subagent attribution
    const child = buildSubagentState(buildTestState(), "pi-child-1");
    child.turnId = "child-turn";
    for (const event of filterByTag(
      normalizeAndEncode(child, [{ type: "sleep_started" }]),
      "item.started",
    )) {
      expect(event.subagentId).toBe("pi-child-1");
    }
  });

  it("labels missing/non-string/constructor types, primitive JSON lines, and escaped control characters", () => {
    for (const [name, event, label] of [
      ["a name of an object method", { type: "constructor" }, "pi: constructor"],
      ["no type", { id: 1 }, "pi: event with no type"],
      ["a type that is not text", { type: 7 }, "pi: event with no type"],
    ] as const) {
      const events = normalizeAndEncode(buildTestState(), [{ type: "agent_start" }, event]);
      expect(filterByTag(events, "item.started")[0]?.detail, name).toEqual({ label });
    }

    for (const [line, label] of [
      ["null", "pi: event with no type"],
      ["5", "pi: event with no type"],
    ] as const) {
      const events = normalize(buildTestState(), line);
      expect(filterByTag(events, "item.started")[0]?.detail, line).toEqual({ label });
    }

    const escaped = normalizeAndEncode(buildTestState(), [{ type: "a\nb\u202ec" }]);
    expect(filterByTag(escaped, "item.started")[0]?.detail).toEqual({
      label: "pi: a\\u{a}b\\u{202e}c",
    });
  });
});

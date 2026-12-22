/**
 * The SDK messages below were captured from the real CLI, version 2.1.263,
 * during one turn in which the model thought, ran `echo hi` with `Bash`, and
 * replied. Long signatures and unused fields were removed; nothing else was
 * changed.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Schema } from "effect";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  ContextCompactionDetail,
  MAX_FRAME_BYTES,
  MAX_MESSAGE_LENGTH,
  HarnessEvent,
  UnknownItemDetail,
  type ContinuedSubagent,
  type OutputSchema,
} from "@hercule/protocol";
import {
  CLAUDE_SDK_MESSAGE,
  normalize,
  buildNormalizingState,
  completeCompactionAtEnd,
  isAnyAgentWorking,
  openTurn,
  type Normalizing,
} from "./claude-code-normalize";
import { measureFrameBytes } from "../frame-size";
import { deferUntilTurnOpens, type RequestOpened } from "./claude-code-subagents";
import {
  BRIEF,
  NATIVE,
  SUBAGENT_MODEL,
  buildAgentCall,
  buildSubagentText,
  buildTaskNotification,
  buildTaskStarted,
} from "./claude-code.testing";

const SESSION = "0199e0e7-0000-7000-8000-0000000000ff";
const MESSAGE = "msg_011CeoxAoRk4jaxYB956uTmL";
const TOOL = "toolu_016JZjZUP3FNEkwxFk3eJZao";

/**
 * Builds a state with readable ids, numbered in the order they are created: the
 * tenth is `id-10`. `reportUnknownMessage` is what the runner's log would
 * get; most tests do not look at it.
 */
const buildTestState = (
  outputSchema?: OutputSchema,
  seeded?: ReadonlyArray<ContinuedSubagent>,
  reportUnknownMessage: Normalizing["reportUnknownMessage"] = () => {},
  resumed = false,
) => {
  let minted = 0;
  return buildNormalizingState(
    SESSION,
    () => `id-${(minted += 1)}`,
    () => "2026-09-07T10:51:47.000Z",
    // No schema means the session replies in free text, as most turns in this
    // file do. Tests that need structured output pass a schema.
    outputSchema,
    reportUnknownMessage,
    seeded,
    resumed,
  );
};

/** Builds a state whose reports to the runner's log are collected in `reports`. */
const buildReportingState = () => {
  const reports: Array<{ readonly label: string; readonly error: unknown }> = [];
  const running = buildTestState(undefined, undefined, (label, error) => {
    reports.push({ label, error });
  });
  return { running, reports };
};

/** An output schema, like the one a session started for an Agent gets on every turn. */
const OUTPUT_SCHEMA: OutputSchema = {
  type: "object",
  additionalProperties: false,
  required: ["verdict"],
  properties: { verdict: { type: "string", enum: ["accept", "dismiss"] } },
};

/**
 * A harness event. `formatEvent` turns each one into a short line, so a whole
 * turn reads as a list.
 */
type Event = Schema.Schema.Type<typeof HarnessEvent>;

const formatEvent = (event: Event): string => {
  const line = formatEventBody(event);
  // A subagent's event ends with `@<its id>`, so a list shows which agent each
  // event belongs to. `subagent.started` names its subagent in its body.
  return event._tag !== "subagent.started" &&
    "subagentId" in event &&
    event.subagentId !== undefined
    ? `${line} @${event.subagentId}`
    : line;
};

const formatEventBody = (event: Event): string => {
  switch (event._tag) {
    case "subagent.started":
      return `subagent.started ${event.subagentId} parent=${event.parentSubagentId ?? "main"} item=${event.itemId ?? "-"}`;
    case "turn.started":
      return event.model === undefined ? "turn.started" : `turn.started ${event.model}`;
    case "item.started":
      return `item.started ${event.kind} ${event.itemId}`;
    case "item.completed":
      return `item.completed ${event.kind} ${event.itemId} ${event.status}`;
    case "content.delta":
      return `content.delta ${event.streamKind} ${JSON.stringify(event.delta)}`;
    case "turn.completed":
      return `turn.completed ${event.state}`;
    case "session.exited":
      return `session.exited ${event.reason}`;
    default:
      return event._tag;
  }
};

const normalizeMessages = (
  messages: ReadonlyArray<unknown>,
  running = buildTestState(),
): ReadonlyArray<string> =>
  messages.flatMap((message) => normalize(running, message as SDKMessage).map(formatEvent));

const INIT = {
  type: "system",
  subtype: "init",
  session_id: NATIVE,
  model: "claude-haiku-4-5",
  cwd: "/tmp/work",
  permissionMode: "bypassPermissions",
};

const MESSAGE_START = {
  type: "stream_event",
  session_id: NATIVE,
  parent_tool_use_id: null,
  event: {
    type: "message_start",
    message: { id: MESSAGE, model: "claude-haiku-4-5-20251001", role: "assistant" },
  },
};

const MESSAGE_AFTER_TOOL = "msg_011CeoxAw86VZLxeZK3hZpRd";

/** The model call after a tool result is a new call, so it starts a new message. */
const MESSAGE_START_AFTER_TOOL = {
  type: "stream_event",
  session_id: NATIVE,
  parent_tool_use_id: null,
  event: {
    type: "message_start",
    message: { id: MESSAGE_AFTER_TOOL, model: "claude-haiku-4-5-20251001", role: "assistant" },
  },
};

const buildStreamEvent = (event: unknown) => ({
  type: "stream_event",
  session_id: NATIVE,
  parent_tool_use_id: null,
  event,
});

const THINKING_START = buildStreamEvent({
  type: "content_block_start",
  index: 0,
  content_block: { type: "thinking", thinking: "", signature: "" },
});

const THINKING_DELTA = buildStreamEvent({
  type: "content_block_delta",
  index: 0,
  delta: { type: "thinking_delta", thinking: "The user wants an echo." },
});

const SIGNATURE_DELTA = buildStreamEvent({
  type: "content_block_delta",
  index: 0,
  delta: { type: "signature_delta", signature: "EoMDCrIBCBEYAipAdq0YOrgkNZI" },
});

const THINKING_STOP = buildStreamEvent({ type: "content_block_stop", index: 0 });

const TOOL_START = buildStreamEvent({
  type: "content_block_start",
  index: 1,
  content_block: {
    type: "tool_use",
    id: TOOL,
    name: "Bash",
    input: {},
    caller: { type: "direct" },
  },
});

const TOOL_ARGUMENT_DELTA = buildStreamEvent({
  type: "content_block_delta",
  index: 1,
  delta: { type: "input_json_delta", partial_json: '{"command": "echo hi' },
});

const TEXT_START = buildStreamEvent({
  type: "content_block_start",
  index: 1,
  content_block: { type: "text", text: "" },
});

const TEXT_DELTA = buildStreamEvent({
  type: "content_block_delta",
  index: 1,
  delta: { type: "text_delta", text: "ready" },
});

const TEXT_STOP = buildStreamEvent({ type: "content_block_stop", index: 1 });

const ASSISTANT_TOOL_USE = {
  type: "assistant",
  uuid: "4c6485ca-097a-43f5-8709-6865c49705ca",
  session_id: NATIVE,
  parent_tool_use_id: null,
  message: {
    id: MESSAGE,
    role: "assistant",
    content: [
      {
        type: "tool_use",
        id: TOOL,
        name: "Bash",
        input: { command: "echo hi", description: "Echo hi" },
        caller: { type: "direct" },
      },
    ],
  },
};

const ASSISTANT_THINKING = {
  type: "assistant",
  uuid: "0595186b-87ba-4537-8db6-3480488892a0",
  session_id: NATIVE,
  parent_tool_use_id: null,
  message: {
    id: MESSAGE,
    role: "assistant",
    content: [{ type: "thinking", thinking: "The user wants an echo.", signature: "EoMDCrI" }],
  },
};

const ASSISTANT_TEXT = {
  type: "assistant",
  uuid: "9a53f5b7-6af4-4ae7-a838-cc4dfd531a8b",
  session_id: NATIVE,
  parent_tool_use_id: null,
  message: { id: MESSAGE, role: "assistant", content: [{ type: "text", text: "ready" }] },
};

const TOOL_RESULT = {
  type: "user",
  session_id: NATIVE,
  parent_tool_use_id: null,
  uuid: "b7aa7458-44c1-4aed-8e9e-bc1f301e8246",
  message: {
    role: "user",
    content: [{ tool_use_id: TOOL, type: "tool_result", content: "hi", is_error: false }],
  },
  tool_use_result: { stdout: "hi", stderr: "", interrupted: false },
};

const RESULT = {
  type: "result",
  subtype: "success",
  is_error: false,
  num_turns: 2,
  result: "ready",
  total_cost_usd: 0.0325823,
  usage: {
    input_tokens: 18,
    cache_creation_input_tokens: 14688,
    cache_read_input_tokens: 14523,
    output_tokens: 151,
  },
  // Two entries: the extra call that generated the session title, and the main
  // loop. `usage` above counts only the main loop, and only this turn.
  modelUsage: {
    "claude-haiku-4-5-20251001": {
      inputTokens: 911,
      outputTokens: 14,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      webSearchRequests: 0,
      costUSD: 0.000981,
      contextWindow: 200000,
      maxOutputTokens: 32000,
    },
    "claude-haiku-4-5": {
      inputTokens: 18,
      outputTokens: 151,
      cacheReadInputTokens: 14523,
      cacheCreationInputTokens: 14688,
      webSearchRequests: 0,
      costUSD: 0.0316013,
      contextWindow: 200000,
      maxOutputTokens: 32000,
    },
  },
  terminal_reason: "completed",
  stop_reason: "end_turn",
  session_id: NATIVE,
  uuid: "8b6f4e21-0000-4000-8000-000000000001",
};

const RATE_LIMIT = {
  type: "rate_limit_event",
  session_id: NATIVE,
  rate_limit_info: { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.65 },
};

const STATUS = { type: "system", subtype: "status", status: "requesting", session_id: NATIVE };

/** Builds a `system` message of the given subtype. */
const buildSystem = (subtype: string, fields: Readonly<Record<string, unknown>> = {}) => ({
  type: "system",
  subtype,
  session_id: NATIVE,
  ...fields,
});

/**
 * The seven messages Claude Code sent for `/compact`, in order, as measured
 * on the real CLI. The summary is the plain-string synthetic user
 * message, and the result counts no model turn.
 */
const SUMMARY = "This session is being continued from a previous conversation. Summary: ...";
const COMPACTING = buildSystem("status", { status: "compacting" });
const COMPACT_BOUNDARY = buildSystem("compact_boundary", {
  compact_metadata: { trigger: "manual", pre_tokens: 21326, post_tokens: 6086 },
});
const COMPACT_SUMMARY = {
  type: "user",
  session_id: NATIVE,
  isSynthetic: true,
  isReplay: false,
  parent_tool_use_id: null,
  message: { role: "user", content: SUMMARY },
};
const COMPACT_SEQUENCE = [
  COMPACTING,
  buildSystem("status", { status: null, compact_result: "success" }),
  INIT,
  COMPACT_BOUNDARY,
  COMPACT_SUMMARY,
  {
    type: "user",
    session_id: NATIVE,
    isReplay: true,
    parent_tool_use_id: null,
    message: { role: "user", content: "<local-command-stdout>Compacted </local-command-stdout>" },
  },
  { ...RESULT, num_turns: 0, local_command: "compact" },
];

describe("normalizing SDK messages one at a time", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly messages: ReadonlyArray<unknown>;
    readonly events: ReadonlyArray<string>;
  }> = [
    {
      // The adapter creates the native id and emits `session.started` itself,
      // so `init` produces no events.
      name: "produces no events for the init message",
      messages: [INIT],
      events: [],
    },
    {
      name: "streams a text block as one assistant_message item",
      messages: [MESSAGE_START, TEXT_START, TEXT_DELTA, TEXT_STOP],
      events: [
        "turn.started claude-haiku-4-5-20251001",
        `item.started assistant_message ${MESSAGE}#1`,
        'content.delta assistant_text "ready"',
        `item.completed assistant_message ${MESSAGE}#1 completed`,
      ],
    },
    {
      name: "streams a thinking block as reasoning, and does not emit its signature as text",
      messages: [MESSAGE_START, THINKING_START, THINKING_DELTA, SIGNATURE_DELTA, THINKING_STOP],
      events: [
        "turn.started claude-haiku-4-5-20251001",
        `item.started reasoning ${MESSAGE}#0`,
        'content.delta reasoning_text "The user wants an echo."',
        `item.completed reasoning ${MESSAGE}#0 completed`,
      ],
    },
    {
      // No event kind streams tool arguments. The whole call arrives on the
      // assistant message that follows.
      name: "does not stream a tool block's partial arguments",
      messages: [MESSAGE_START, TOOL_START, TOOL_ARGUMENT_DELTA],
      events: [],
    },
    {
      name: "turns a Bash call into a command_execution item with the native tool id",
      messages: [ASSISTANT_TOOL_USE],
      events: ["turn.started", `item.started command_execution ${TOOL}`],
    },
    {
      name: "completes the tool call's item with the same kind when the tool result arrives",
      messages: [ASSISTANT_TOOL_USE, TOOL_RESULT],
      events: [
        "turn.started",
        `item.started command_execution ${TOOL}`,
        `item.completed command_execution ${TOOL} completed`,
      ],
    },
    {
      name: "turns a complete assistant message that never streamed into an item",
      messages: [ASSISTANT_THINKING],
      events: [
        "turn.started",
        "item.started reasoning id-3",
        'content.delta reasoning_text "The user wants an echo."',
        "item.completed reasoning id-3 completed",
      ],
    },
    {
      // When an attached image cannot be processed, the harness writes this
      // message itself instead of failing the turn. It is the only sign the
      // user gets that the model never saw the image, so it must be shown.
      name: "shows the message the harness writes itself when an image could not be processed",
      messages: [
        {
          ...ASSISTANT_TEXT,
          message: {
            id: MESSAGE,
            role: "assistant",
            model: "<synthetic>",
            content: [
              {
                type: "text",
                text: "API Error: an image in the conversation could not be processed",
              },
            ],
          },
        },
      ],
      events: [
        "turn.started",
        "item.started assistant_message id-3",
        'content.delta assistant_text "API Error: an image in the conversation could not be processed"',
        "item.completed assistant_message id-3 completed",
      ],
    },
    {
      // The harness can leave a thinking block's text out and send only its
      // signature, which would make a blank transcript entry.
      name: "emits no item for an empty block of a message that never streamed",
      messages: [
        {
          ...ASSISTANT_THINKING,
          message: {
            ...ASSISTANT_THINKING.message,
            content: [
              { type: "thinking", thinking: "", signature: "EoMDCrI" },
              { type: "text", text: "" },
            ],
          },
        },
      ],
      events: [],
    },
    {
      // The CLI sends one complete assistant message per finished block, so a
      // block's index in its message is not its index in the stream. The
      // repeated message is recognised by its message id, not by position.
      name: "does not repeat a streamed block when the complete message arrives",
      messages: [MESSAGE_START, THINKING_START, THINKING_DELTA, THINKING_STOP, ASSISTANT_THINKING],
      events: [
        "turn.started claude-haiku-4-5-20251001",
        `item.started reasoning ${MESSAGE}#0`,
        'content.delta reasoning_text "The user wants an echo."',
        `item.completed reasoning ${MESSAGE}#0 completed`,
      ],
    },
    {
      // The block that streamed at index 1 is the only block in its complete
      // message, so a check that matched by index would emit it twice.
      name: "does not repeat a text block that streamed second either",
      messages: [
        MESSAGE_START,
        TOOL_START,
        TEXT_START,
        TEXT_DELTA,
        TEXT_STOP,
        ASSISTANT_TOOL_USE,
        ASSISTANT_TEXT,
      ],
      events: [
        "turn.started claude-haiku-4-5-20251001",
        `item.started assistant_message ${MESSAGE}#1`,
        'content.delta assistant_text "ready"',
        `item.completed assistant_message ${MESSAGE}#1 completed`,
        `item.started command_execution ${TOOL}`,
      ],
    },
    {
      name: "closes the turn on the result and reports the usage so far",
      messages: [RESULT],
      events: ["turn.started", "session.usage.updated", "turn.completed completed"],
    },
    {
      // A rate limit that still allows work and a plain status update hold
      // nothing a reader needs, so both are dropped on purpose.
      name: "drops informational messages instead of turning them into items",
      messages: [RATE_LIMIT, STATUS],
      events: [],
    },
    {
      // A system message can arrive after the `result` that closed the last
      // turn, so the turn opened for it must be closed after it too.
      name: "turns an unrecognised message into an unknown item in its own turn",
      messages: [{ type: "system", subtype: "image_generated", session_id: NATIVE }],
      events: [
        "turn.started",
        "item.started unknown id-3",
        "item.completed unknown id-3 completed",
        "turn.completed completed",
      ],
    },
    {
      name: "reports a retry as a runtime warning, not an item",
      messages: [
        {
          type: "system",
          subtype: "api_retry",
          attempt: 1,
          max_retries: 3,
          retry_delay_ms: 1000,
          error_status: 529,
          error: "overloaded",
          session_id: NATIVE,
        },
      ],
      events: ["runtime.warning"],
    },
    {
      // The item completes at the message after the boundary, which may hold
      // the summary, so the turn it opened stays open until then.
      name: "starts a context_compaction item at a boundary no status announced",
      messages: [COMPACT_BOUNDARY],
      events: ["turn.started", "item.started context_compaction id-3"],
    },
  ];

  it("normalizes each SDK message sequence into the expected events", () => {
    for (const one of cases) {
      expect(normalizeMessages(one.messages), one.name).toEqual(one.events);
    }
  });
});

const TURN = [
  INIT,
  STATUS,
  MESSAGE_START,
  THINKING_START,
  THINKING_DELTA,
  SIGNATURE_DELTA,
  THINKING_STOP,
  TOOL_START,
  TOOL_ARGUMENT_DELTA,
  ASSISTANT_THINKING,
  ASSISTANT_TOOL_USE,
  TOOL_RESULT,
  RATE_LIMIT,
  MESSAGE_START_AFTER_TOOL,
  TEXT_START,
  TEXT_DELTA,
  TEXT_STOP,
  RESULT,
];

describe("normalizing turns, warnings, and protocol encoding", () => {
  it("normalizes a full turn in order with raw payloads, usage snapshot, and subsequent turn opening", () => {
    expect(normalizeMessages(TURN), "turn event order").toEqual([
      "turn.started claude-haiku-4-5-20251001",
      `item.started reasoning ${MESSAGE}#0`,
      'content.delta reasoning_text "The user wants an echo."',
      `item.completed reasoning ${MESSAGE}#0 completed`,
      `item.started command_execution ${TOOL}`,
      `item.completed command_execution ${TOOL} completed`,
      `item.started assistant_message ${MESSAGE_AFTER_TOOL}#1`,
      'content.delta assistant_text "ready"',
      `item.completed assistant_message ${MESSAGE_AFTER_TOOL}#1 completed`,
      "session.usage.updated",
      "turn.completed completed",
    ]);

    const runningRaw = buildTestState();
    const raw = TURN.flatMap((message) => normalize(runningRaw, message as SDKMessage)).filter(
      (event) => event.raw !== undefined,
    );
    expect(raw.length).toBeGreaterThan(0);
    for (const event of raw) {
      expect(event.raw?.source).toBe(CLAUDE_SDK_MESSAGE);
      expect(event._tag).not.toBe("content.delta");
    }

    const runningUsage = buildTestState();
    const resultEvents = normalize(runningUsage, RESULT as unknown as SDKMessage);
    const snapshot = resultEvents.find((event) => event._tag === "session.usage.updated");
    expect(snapshot?._tag === "session.usage.updated" ? snapshot.usage : undefined).toEqual({
      inputTokens: 929,
      outputTokens: 165,
      cacheReadTokens: 14523,
      cacheWriteTokens: 14688,
      costUsd: 0.0325823,
    });
    expect(runningUsage.turnId).toBeUndefined();
    const next = normalize(runningUsage, ASSISTANT_TOOL_USE as unknown as SDKMessage);
    expect(next[0]?._tag).toBe("turn.started");
  });

  it("handles aborted turns, error results, and api_retry warnings", () => {
    expect(normalizeMessages([{ ...RESULT, terminal_reason: "aborted_streaming" }])).toContain(
      "turn.completed interrupted",
    );

    const abortedEvents = normalize(buildTestState(), {
      ...RESULT,
      result: "Here is the partial answer I had",
      terminal_reason: "aborted_streaming",
    } as unknown as SDKMessage);
    const abortedDone = abortedEvents.find((event) => event._tag === "turn.completed");
    expect(abortedDone?._tag === "turn.completed" ? abortedDone.state : undefined).toBe(
      "interrupted",
    );
    expect(abortedDone?._tag === "turn.completed" ? abortedDone.error : undefined).toBeUndefined();

    const errorEvents = normalize(buildTestState(), {
      ...RESULT,
      subtype: "error_during_execution",
      is_error: true,
      errors: ["the model refused"],
      terminal_reason: "model_error",
    } as unknown as SDKMessage);
    const errorDone = errorEvents.find((event) => event._tag === "turn.completed");
    expect(errorDone?._tag === "turn.completed" ? errorDone.error : undefined).toBe(
      "the model refused",
    );

    const retryEvents = normalize(buildTestState(), {
      type: "system",
      subtype: "api_retry",
      attempt: 1,
      max_retries: 3,
      retry_delay_ms: 1000,
      error_status: 529,
      error: "overloaded",
      session_id: NATIVE,
    } as unknown as SDKMessage);
    const warned = retryEvents.find((event) => event._tag === "runtime.warning");
    expect(warned?._tag === "runtime.warning" ? warned.message : undefined).toBe(
      "retrying after overloaded: attempt 1 of 3",
    );
  });

  it("encodes structured output outcomes and empty tool results with the protocol schema", () => {
    const encode = Schema.encodeUnknownSync(HarnessEvent);

    for (const structured_output of [{ verdict: "accept" }, { verdict: "maybe" }]) {
      const running = buildTestState(OUTPUT_SCHEMA);
      const events = normalize(running, { ...RESULT, structured_output } as unknown as SDKMessage);
      const done = events.find((event) => event._tag === "turn.completed");
      expect(
        done?._tag === "turn.completed" ? done.structuredResult?.outcome : undefined,
        structured_output.verdict,
      ).toBe(structured_output.verdict === "accept" ? "ok" : "schema-failure");
      for (const event of events) expect(() => encode(event)).not.toThrow();
    }

    const running = buildTestState();
    const emptyResultEvents = [
      ASSISTANT_TOOL_USE,
      {
        ...TOOL_RESULT,
        message: { role: "user", content: [{ tool_use_id: TOOL, type: "tool_result" }] },
      },
    ].flatMap((message) => normalize(running, message as SDKMessage));
    const done = emptyResultEvents.find((event) => event._tag === "item.completed");
    expect(done?._tag === "item.completed" ? done.detail : undefined).toEqual({});
    for (const event of emptyResultEvents) expect(() => encode(event)).not.toThrow();
  });
});

describe("item details", () => {
  const readItemDetail = (
    messages: ReadonlyArray<unknown>,
    itemId: string,
    tag: "item.started" | "item.completed",
  ): unknown => {
    const running = buildTestState();
    const events = messages.flatMap((message) => normalize(running, message as SDKMessage));
    for (const event of events) {
      if (event._tag === tag && event.itemId === itemId) return event.detail;
    }
    return undefined;
  };

  /** Builds one assistant message that calls each tool in turn, ids `toolu_0`, `toolu_1`, ... */
  const buildToolCalls = (calls: ReadonlyArray<readonly [name: string, input: unknown]>) => ({
    ...ASSISTANT_TOOL_USE,
    message: {
      ...ASSISTANT_TOOL_USE.message,
      content: calls.map(([name, input], index) => ({
        type: "tool_use",
        id: `toolu_${index}`,
        name,
        input,
      })),
    },
  });

  const listStartedItems = (messages: ReadonlyArray<unknown>) =>
    messages
      .flatMap((message) => normalize(buildTestState(), message as SDKMessage))
      .flatMap((event) =>
        event._tag === "item.started" ? [{ kind: event.kind, detail: event.detail }] : [],
      );

  /** Builds the `tool_result` for one of the ids `buildToolCalls` made. */
  const buildResultOf = (toolUseId: string, parentToolUseId: string | null = null) => ({
    ...TOOL_RESULT,
    parent_tool_use_id: parentToolUseId,
    message: {
      role: "user",
      content: [{ tool_use_id: toolUseId, type: "tool_result", content: "ok", is_error: false }],
    },
  });

  /** Returns the `detail` of every `item.completed` the messages produce. */
  const listCompletedDetails = (
    running: ReturnType<typeof buildTestState>,
    messages: ReadonlyArray<unknown>,
  ) =>
    messages
      .flatMap((message) => normalize(running, message as SDKMessage))
      .flatMap((event) => (event._tag === "item.completed" ? [event.detail] : []));

  it("populates tool call, MCP gateway, file read/search, result output, user echo suppression, and unknown raw payload details", () => {
    expect(readItemDetail([ASSISTANT_TOOL_USE], TOOL, "item.started"), "Bash detail").toEqual({
      name: "Bash",
      input: { command: "echo hi", description: "Echo hi" },
    });
    expect(
      readItemDetail([ASSISTANT_TOOL_USE, TOOL_RESULT], TOOL, "item.completed"),
      "tool output",
    ).toEqual({ content: "hi" });

    const buildToolUse = (name: string, input: unknown = {}) => ({
      ...ASSISTANT_TOOL_USE,
      message: {
        ...ASSISTANT_TOOL_USE.message,
        content: [{ type: "tool_use", id: TOOL, name, input }],
      },
    });
    expect(readItemDetail([buildToolUse("mcp__linear__issues")], TOOL, "item.started")).toEqual({
      name: "mcp__linear__issues",
      input: {},
      kind: "mcp",
    });
    expect(readItemDetail([buildToolUse("Frobnicate")], TOOL, "item.started")).toEqual({
      name: "Frobnicate",
      input: {},
      kind: "native",
    });

    // MCP Gateway split at first double underscore, preserving hash suffix and inner `__`.
    expect(
      readItemDetail(
        [buildToolUse("mcp__tools__sentry__search_issues", { query: "x" })],
        TOOL,
        "item.started",
      ),
    ).toEqual({ name: "search_issues", server: "sentry", input: { query: "x" }, kind: "mcp" });
    expect(
      readItemDetail(
        [buildToolUse("mcp__tools__notion__search_pages_f33805", { query: "x" })],
        TOOL,
        "item.started",
      ),
    ).toMatchObject({ name: "search_pages_f33805", server: "notion" });
    expect(
      readItemDetail(
        [buildToolUse("mcp__tools__notion__search_pages_52ac82", { query: "x" })],
        TOOL,
        "item.started",
      ),
    ).toMatchObject({ name: "search_pages_52ac82", server: "notion" });
    expect(
      readItemDetail(
        [buildToolUse("mcp__tools__sentry__find__issues", { query: "x" })],
        TOOL,
        "item.started",
      ),
    ).toMatchObject({ name: "find__issues", server: "sentry" });
    expect(
      readItemDetail([buildToolUse("mcp__linear__issues", { query: "x" })], TOOL, "item.started"),
    ).toEqual({
      name: "mcp__linear__issues",
      input: { query: "x" },
      kind: "mcp",
    });

    // File read and search items, with and without optional path/pattern.
    const readSearchCalls = [
      ["Read", { file_path: "/work/a.ts" }],
      ["Read", { file_path: "/tmp/shot.png", limit: 20 }],
      ["Grep", { pattern: "TODO", path: "/work/src", output_mode: "content" }],
      ["LS", { path: "/work" }],
      ["Glob", { pattern: "**/*.ts" }],
      ["Grep", { pattern: "TODO", path: "" }],
      ["Read", {}],
    ] as const;
    expect(
      listStartedItems([buildToolCalls(readSearchCalls)]),
      "file_read and file_search",
    ).toEqual([
      {
        kind: "file_read",
        detail: { name: "Read", input: readSearchCalls[0][1], path: "/work/a.ts" },
      },
      {
        kind: "file_read",
        detail: { name: "Read", input: readSearchCalls[1][1], path: "/tmp/shot.png" },
      },
      {
        kind: "file_search",
        detail: { name: "Grep", input: readSearchCalls[2][1], pattern: "TODO", path: "/work/src" },
      },
      {
        kind: "file_search",
        detail: { name: "LS", input: readSearchCalls[3][1], path: "/work" },
      },
      {
        kind: "file_search",
        detail: { name: "Glob", input: readSearchCalls[4][1], pattern: "**/*.ts" },
      },
      {
        kind: "file_search",
        detail: { name: "Grep", input: readSearchCalls[5][1], pattern: "TODO" },
      },
      { kind: "file_read", detail: { name: "Read", input: {} } },
    ]);

    // User echoes emit no events at all.
    for (const content of ["run the tests", [{ type: "text", text: "run the tests" }]]) {
      const events = normalize(buildTestState(), {
        type: "user",
        session_id: NATIVE,
        parent_tool_use_id: null,
        message: { role: "user", content },
      } as unknown as SDKMessage);
      expect(events, `user echo (${typeof content})`).toEqual([]);
    }

    // Vendor payload on unknown item, not turn.started.
    const unknownEvents = normalize(buildTestState(), {
      type: "system",
      subtype: "image_generated",
      session_id: NATIVE,
    } as unknown as SDKMessage);
    expect(unknownEvents.find((event) => event.raw !== undefined)?._tag).toBe("item.started");
  });

  it("tracks edited paths on file_change start/completion and forgets them on interruption", () => {
    const longPath = `/work/${"d/".repeat(190)}file.ts`;
    const editCalls = [
      ["Edit", { file_path: "/work/a.ts", old_string: "a", new_string: "b" }],
      ["MultiEdit", { file_path: "/work/b.ts", edits: [] }],
      ["Write", { file_path: longPath, content: "x" }],
      ["NotebookEdit", { notebook_path: "/work/n.ipynb" }],
    ] as const;
    const editItems = listStartedItems([buildToolCalls(editCalls)]);
    expect(editItems.map((item) => item.kind)).toEqual([
      "file_change",
      "file_change",
      "file_change",
      "file_change",
    ]);
    expect(editItems.map((item) => (item.detail as { path?: string }).path)).toEqual([
      "/work/a.ts",
      "/work/b.ts",
      longPath,
      "/work/n.ipynb",
    ]);
    expect(longPath.length).toBeGreaterThan(300);

    // Leaves path out when over 512 chars or missing.
    for (const item of listStartedItems([
      buildToolCalls([
        ["Write", { file_path: `/${"a".repeat(512)}`, content: "x" }],
        ["Edit", {}],
      ]),
    ])) {
      expect(item.detail).not.toHaveProperty("path");
      expect(item.detail).not.toHaveProperty("paths");
    }

    // Path on item.completed for file_change, omitted for non-file_change.
    expect(
      listCompletedDetails(buildTestState(), [
        buildToolCalls([
          ["Edit", { file_path: "/work/a.ts" }],
          ["Write", { file_path: "/work/b.ts", content: "x" }],
        ]),
        buildResultOf("toolu_1"),
        buildResultOf("toolu_0"),
      ]),
      "file_change completed paths",
    ).toMatchObject([{ path: "/work/b.ts" }, { path: "/work/a.ts" }]);

    const readDetails = listCompletedDetails(buildTestState(), [
      buildToolCalls([["Read", { file_path: "/work/a.ts" }]]),
      buildResultOf("toolu_0"),
    ]);
    expect(readDetails[0]).not.toHaveProperty("path");

    // Forgets path on interrupted turn for own agent and subagent.
    const ownInterrupted = listCompletedDetails(buildTestState(), [
      buildToolCalls([["Edit", { file_path: "/work/a.ts" }]]),
      { ...RESULT, terminal_reason: "aborted_streaming" },
      buildResultOf("toolu_0"),
    ]);
    expect(ownInterrupted).toHaveLength(1);
    expect(ownInterrupted[0]).not.toHaveProperty("path");

    const subagentCall = buildToolCalls([["Edit", { file_path: "/work/sub.ts" }]]);
    const subInterrupted = listCompletedDetails(buildTestState(), [
      { ...subagentCall, parent_tool_use_id: "toolu_agent" },
      { ...RESULT, terminal_reason: "aborted_streaming" },
      buildResultOf("toolu_0", "toolu_agent"),
    ]);
    expect(subInterrupted.every((detail) => !("path" in (detail as object)))).toBe(true);
  });
});

describe("malformed messages", () => {
  const broken: ReadonlyArray<readonly [string, unknown]> = [
    ["a result with no model usage", { ...RESULT, modelUsage: undefined }],
    ["a compaction with no metadata", { type: "system", subtype: "compact_boundary" }],
    ["an assistant message with no content", { type: "assistant", message: { id: MESSAGE } }],
    [
      "an error result with no errors",
      { ...RESULT, subtype: "error_during_execution", is_error: true },
    ],
  ];

  it("turns malformed messages into unknown items rather than throwing", () => {
    for (const [name, message] of broken) {
      const running = buildTestState();
      expect(() => normalize(running, message as SDKMessage), name).not.toThrow();
      const kinds = normalizeMessages([message]).map((event) =>
        event.split(" ").slice(0, 2).join(" "),
      );
      expect(kinds, name).toContain("item.started unknown");
    }
  });
});

/**
 * Lists the notices and warnings in `events` as their kind and text, and where
 * the event sits: in a turn, or between turns.
 */
const listNotes = (events: ReadonlyArray<Event>): ReadonlyArray<string> =>
  events.flatMap((event) =>
    event._tag === "runtime.notice" || event._tag === "runtime.warning"
      ? [
          `${event._tag} ${JSON.stringify(event.message)} ${event.turnId === undefined ? "between turns" : "in a turn"}`,
        ]
      : [],
  );

/** Returns a state whose session has a turn open, as when the user has just sent input. */
const buildStateInTurn = () => {
  const running = buildTestState();
  openTurn(running);
  return running;
};

describe("notices and warnings", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly message: unknown;
    readonly kind: "runtime.notice" | "runtime.warning";
    readonly text: string;
  }> = [
    {
      name: "an informational message, whatever its level",
      message: buildSystem("informational", { content: "Stop hook ran", level: "warning" }),
      kind: "runtime.notice",
      text: "Stop hook ran",
    },
    {
      name: "a model refusal that fell back to another model",
      message: buildSystem("model_refusal_fallback", { content: "Retrying with another model" }),
      kind: "runtime.notice",
      text: "Retrying with another model",
    },
    {
      name: "a notification",
      message: buildSystem("notification", { key: "k", text: "Update available", priority: "low" }),
      kind: "runtime.notice",
      text: "Update available",
    },
    {
      name: "one recalled memory",
      message: buildSystem("memory_recall", { mode: "select", memories: [{ path: "/m/a.md" }] }),
      kind: "runtime.notice",
      text: "Recalled 1 memory",
    },
    {
      name: "several recalled memories",
      message: buildSystem("memory_recall", {
        mode: "select",
        memories: [{ path: "/m/a.md" }, { path: "/m/b.md" }, { path: "/m/c.md" }],
      }),
      kind: "runtime.notice",
      text: "Recalled 3 memories",
    },
    {
      name: "a cleared conversation",
      message: { type: "conversation_reset", new_conversation_id: "c-2", session_id: NATIVE },
      kind: "runtime.notice",
      text: "Conversation was cleared",
    },
    {
      name: "a transcript lost to a full disk",
      message: buildSystem("session_writes_lost", {
        error_code: "ENOSPC",
        lost: ["transcript", "global_config"],
        transcript_session_ids: [NATIVE],
      }),
      kind: "runtime.warning",
      text: "Claude Code could not save part of the session transcript because the disk is full, so a resume may miss part of the conversation",
    },
    {
      name: "settings lost to a used-up quota",
      message: buildSystem("session_writes_lost", {
        error_code: "EDQUOT",
        lost: ["global_config"],
      }),
      kind: "runtime.warning",
      text: "Claude Code could not save its settings because the disk quota is used up",
    },
    {
      name: "a model refusal with no fallback",
      message: buildSystem("model_refusal_no_fallback", { content: "The model refused" }),
      kind: "runtime.warning",
      text: "The model refused",
    },
  ];

  it("shows notices and warnings inside an open turn and between turns without opening a turn", () => {
    for (const one of cases) {
      const inTurnEvents = normalize(buildStateInTurn(), one.message as SDKMessage);
      expect(listNotes(inTurnEvents), `${one.name} (in turn)`).toEqual([
        `${one.kind} ${JSON.stringify(one.text)} in a turn`,
      ]);
      expect(inTurnEvents, `${one.name} (in turn)`).toHaveLength(1);

      const idle = buildTestState();
      const idleEvents = normalize(idle, one.message as SDKMessage);
      expect(listNotes(idleEvents), `${one.name} (between turns)`).toEqual([
        `${one.kind} ${JSON.stringify(one.text)} between turns`,
      ]);
      expect(idleEvents, `${one.name} (between turns)`).toHaveLength(1);
      expect(idle.turnId, `${one.name} (between turns)`).toBeUndefined();
    }
  });

  const unreadable: ReadonlyArray<readonly [string, unknown, string]> = [
    [
      "an informational message whose content is a list",
      buildSystem("informational", { content: ["Stop hook ran"], level: "info" }),
      "claude: system/informational",
    ],
    [
      "a model refusal fallback whose content is an object",
      buildSystem("model_refusal_fallback", { content: { text: "x" } }),
      "claude: system/model_refusal_fallback",
    ],
    [
      "a model refusal with no fallback whose content is missing",
      buildSystem("model_refusal_no_fallback", {}),
      "claude: system/model_refusal_no_fallback",
    ],
    [
      "a notification whose text is a list",
      buildSystem("notification", { key: "k", text: ["Update available"] }),
      "claude: system/notification",
    ],
    [
      "a local command output whose content is a list",
      buildSystem("local_command_output", { content: ["Total cost"] }),
      "claude: system/local_command_output",
    ],
    [
      "a memory recall whose memories are a string",
      buildSystem("memory_recall", { mode: "select", memories: "x".repeat(57) }),
      "claude: system/memory_recall",
    ],
  ];

  it("shows unreadable notice and warning messages as labelled unknown items with no notice", () => {
    for (const [name, message, label] of unreadable) {
      const { running, reports } = buildReportingState();
      const events = normalize(running, message as SDKMessage);
      expect(listNotes(events), name).toEqual([]);
      expect(
        events.map(formatEvent).map((line) => line.replace(/ id-\d+/, "")),
        name,
      ).toEqual([
        "turn.started",
        "item.started unknown",
        "item.completed unknown completed",
        "turn.completed completed",
      ]);
      expect(
        reports.map((report) => report.label),
        name,
      ).toEqual([label]);
      expect(reports[0]?.error, name).toBeInstanceOf(Error);
    }
  });

  it("truncates long notices and ignores empty memory recalls", () => {
    const events = normalize(
      buildTestState(),
      buildSystem("notification", {
        key: "k",
        text: `${"n".repeat(MAX_MESSAGE_LENGTH - 2)}😀tail`,
      }) as unknown as SDKMessage,
    );
    const [notice] = events;
    expect(notice?._tag === "runtime.notice" ? notice.message : undefined).toBe(
      `${"n".repeat(MAX_MESSAGE_LENGTH - 2)}…`,
    );

    expect(
      normalizeMessages([buildSystem("memory_recall", { mode: "select", memories: [] })]),
    ).toEqual([]);
  });
});

describe("a usage limit", () => {
  const RESET_AT = Date.UTC(2026, 9, 28, 14, 0) / 1000;
  const buildRateLimit = (info: Readonly<Record<string, unknown>>) => ({
    type: "rate_limit_event",
    session_id: NATIVE,
    rate_limit_info: info,
  });

  it("warns on rejected limits (with or without reset time or rejected overage) and deduplicates until allowed again", () => {
    expect(
      listNotes(
        normalize(
          buildStateInTurn(),
          buildRateLimit({ status: "rejected", resetsAt: RESET_AT }) as unknown as SDKMessage,
        ),
      ),
      "with reset time",
    ).toEqual(['runtime.warning "Usage limit reached, resets at 2026-10-28 14:00 UTC" in a turn']);

    expect(
      listNotes(
        normalize(
          buildTestState(),
          buildRateLimit({ status: "rejected" }) as unknown as SDKMessage,
        ),
      ),
      "without reset time",
    ).toEqual(['runtime.warning "Usage limit reached" between turns']);

    expect(
      listNotes(
        normalize(
          buildTestState(),
          buildRateLimit({
            status: "rejected",
            resetsAt: RESET_AT,
            overageStatus: "rejected",
            isUsingOverage: false,
          }) as unknown as SDKMessage,
        ),
      ),
      "overage rejected",
    ).toHaveLength(1);

    const running = buildTestState();
    const blocked = buildRateLimit({ status: "rejected", resetsAt: RESET_AT });
    const counts = [
      blocked,
      blocked,
      buildRateLimit({ status: "rejected", resetsAt: RESET_AT + 60 }),
      buildRateLimit({ status: "allowed" }),
      blocked,
    ].map((message) => listNotes(normalize(running, message as unknown as SDKMessage)).length);
    expect(counts, "warn once per blocked span").toEqual([1, 0, 0, 0, 1]);
  });

  it("shows nothing when the limit is allowed or covered by overage", () => {
    const notBlocked: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]> = [
      ["allowed", { status: "allowed" }],
      ["close to the limit", { status: "allowed_warning", utilization: 0.9 }],
      ["rejected but overage is allowed", { status: "rejected", overageStatus: "allowed" }],
      [
        "rejected but overage is allowed with a warning",
        { status: "rejected", overageStatus: "allowed_warning" },
      ],
      ["rejected but overage is in use", { status: "rejected", isUsingOverage: true }],
      [
        "rejected but overage is in use, by its other name",
        { status: "rejected", overageInUse: true },
      ],
    ];
    for (const [name, info] of notBlocked) {
      expect(normalizeMessages([buildRateLimit(info)]), name).toEqual([]);
    }
  });
});

describe("output of a slash command Claude ran itself", () => {
  const OUTPUT = buildSystem("local_command_output", { content: "Total cost: $0.01" });

  it("emits an assistant message inside an open turn or in a synthetic turn between turns", () => {
    expect(
      normalize(buildStateInTurn(), OUTPUT as unknown as SDKMessage).map(formatEvent),
      "in open turn",
    ).toEqual([
      "item.started assistant_message id-3",
      'content.delta assistant_text "Total cost: $0.01"',
      "item.completed assistant_message id-3 completed",
    ]);

    expect(normalizeMessages([OUTPUT]), "between turns").toEqual([
      "turn.started",
      "item.started assistant_message id-3",
      'content.delta assistant_text "Total cost: $0.01"',
      "item.completed assistant_message id-3 completed",
      "turn.completed completed",
    ]);
  });
});

describe("a message nobody decided how to show", () => {
  /** Returns the label of each `unknown` item that started in `events`. */
  const listUnknownLabels = (events: ReadonlyArray<Event>): ReadonlyArray<string | undefined> =>
    events.flatMap((event) =>
      event._tag === "item.started" && event.kind === "unknown"
        ? [Schema.decodeUnknownSync(UnknownItemDetail)(event.detail).label]
        : [],
    );

  const HOLOGRAM = { type: "hologram", session_id: NATIVE };

  it("labels, escapes, truncates, and reports unknown or unreadable messages while ignoring purposeful drops", () => {
    const cases: ReadonlyArray<readonly [string, unknown, string]> = [
      ["a type the SDK does not list", HOLOGRAM, "claude: hologram"],
      ["a system subtype the SDK does not list", buildSystem("foo_bar"), "claude: system/foo_bar"],
      [
        "a system message with no subtype",
        { type: "system", session_id: NATIVE },
        "claude: system",
      ],
      ["a message with no type", { session_id: NATIVE }, "claude: message with no type"],
      [
        "a type named like an object method",
        { type: "constructor", session_id: NATIVE },
        "claude: constructor",
      ],
    ];
    for (const [name, message, label] of cases) {
      const { running, reports } = buildReportingState();
      const first = normalize(running, message as SDKMessage);
      expect(listUnknownLabels(first), name).toEqual([label]);
      expect(reports, name).toEqual([{ label, error: undefined }]);
      // Every message is reported. Logging a label once is up to the reporter.
      expect(listUnknownLabels(normalize(running, message as SDKMessage)), name).toEqual([label]);
      expect(reports, name).toHaveLength(2);
    }

    // Known message whose fields cannot be read.
    const { running: unreadableState, reports: unreadableReports } = buildReportingState();
    const unreadableEvents = normalize(unreadableState, {
      type: "system",
      subtype: "compact_boundary",
    } as SDKMessage);
    expect(listUnknownLabels(unreadableEvents)).toEqual(["claude: system/compact_boundary"]);
    expect(unreadableReports).toHaveLength(1);
    expect(unreadableReports[0]?.label).toBe("claude: system/compact_boundary");
    expect(unreadableReports[0]?.error).toBeInstanceOf(Error);

    // Control and direction characters escaped.
    const escapedEvents = normalize(buildTestState(), {
      type: "system",
      subtype: "foo\nbar\u202ebaz",
    } as unknown as SDKMessage);
    expect(listUnknownLabels(escapedEvents)).toEqual(["claude: system/foo\\u{a}bar\\u{202e}baz"]);

    // Very long type truncated.
    const longEvents = normalize(buildTestState(), {
      type: "x".repeat(2000),
    } as unknown as SDKMessage);
    const [longLabel] = listUnknownLabels(longEvents);
    expect(longLabel?.length).toBeLessThanOrEqual(512);
    expect(longLabel?.startsWith("claude: xxx")).toBe(true);

    // Messages dropped on purpose are not reported.
    const { running: droppedState, reports: droppedReports } = buildReportingState();
    normalize(droppedState, buildSystem("permission_denied", { tool_name: "Bash" }) as SDKMessage);
    normalize(droppedState, { type: "tool_progress", session_id: NATIVE } as SDKMessage);
    expect(droppedReports).toEqual([]);
  });

  it("closes synthetic turns for unknown and malformed model messages while preserving open turns and raw payloads", () => {
    const idle = buildTestState();
    expect(normalize(idle, HOLOGRAM as unknown as SDKMessage).map(formatEvent)).toEqual([
      "turn.started",
      "item.started unknown id-3",
      "item.completed unknown id-3 completed",
      "turn.completed completed",
    ]);
    expect(idle.turnId).toBeUndefined();

    for (const message of [
      { type: "assistant", parent_tool_use_id: null },
      { type: "stream_event", parent_tool_use_id: null },
      { type: "result", subtype: "success" },
    ]) {
      const running = buildTestState();
      const lines = normalize(running, message as unknown as SDKMessage)
        .map(formatEvent)
        .map((line) => line.replace(/ id-\d+/, ""));
      expect(lines.slice(-3), message.type).toEqual([
        "item.started unknown",
        "item.completed unknown completed",
        "turn.completed completed",
      ]);
      expect(running.turnId, message.type).toBeUndefined();
    }

    const streamEvents = normalize(buildStateInTurn(), {
      type: "stream_event",
      parent_tool_use_id: null,
    } as unknown as SDKMessage);
    expect(streamEvents.find((event) => event._tag === "item.started")?.raw?.source).toBe(
      CLAUDE_SDK_MESSAGE,
    );

    const open = buildStateInTurn();
    expect(
      normalize(open, { type: "assistant", parent_tool_use_id: null } as unknown as SDKMessage).map(
        formatEvent,
      ),
    ).toEqual(["item.started unknown id-3", "item.completed unknown id-3 completed"]);
    expect(open.turnId).toBeDefined();
  });
});

describe("a context compaction", () => {
  /** Returns the detail of each `item.completed` event of a compaction. */
  const listCompactionDetails = (events: ReadonlyArray<Event>) =>
    events.flatMap((event) =>
      event._tag === "item.completed" && event.kind === "context_compaction"
        ? [
            event.detail === undefined
              ? undefined
              : Schema.decodeUnknownSync(ContextCompactionDetail)(event.detail),
          ]
        : [],
    );

  const COMPLETED_DETAIL = {
    trigger: "manual",
    tokensBefore: 21326,
    tokensAfter: 6086,
    summary: SUMMARY,
  };

  it("runs inside a user turn, in a synthetic turn between turns, twice in a row, and handles duplicate status or boundary-first starts", () => {
    // Inside a turn the user started.
    const inTurn = buildStateInTurn();
    const inTurnEvents = COMPACT_SEQUENCE.flatMap((message) =>
      normalize(inTurn, message as SDKMessage),
    );
    expect(inTurnEvents.map(formatEvent), "inside user turn").toEqual([
      "item.started context_compaction id-3",
      "item.completed context_compaction id-3 completed",
      "session.usage.updated",
      "turn.completed completed",
    ]);
    const started = inTurnEvents.find((event) => event._tag === "item.started");
    expect(started?._tag === "item.started" ? started.detail : undefined).toEqual({});
    expect(listCompactionDetails(inTurnEvents)).toEqual([COMPLETED_DETAIL]);

    // Between turns: synthetic turn stays open while compacting, closes with it, trailing result adds no turn.
    const idle = buildTestState();
    normalize(idle, COMPACTING as SDKMessage);
    normalize(idle, COMPACT_SEQUENCE[1] as SDKMessage);
    normalize(idle, COMPACT_BOUNDARY as SDKMessage);
    expect(isAnyAgentWorking(idle), "synthetic turn open while running").toBe(true);

    const synth = buildTestState();
    const synthEvents = COMPACT_SEQUENCE.flatMap((message) =>
      normalize(synth, message as SDKMessage),
    );
    expect(synthEvents.map(formatEvent), "synthetic turn sequence").toEqual([
      "turn.started",
      "item.started context_compaction id-3",
      "item.completed context_compaction id-3 completed",
      "turn.completed completed",
      "session.usage.updated",
    ]);
    expect(listCompactionDetails(synthEvents)).toEqual([COMPLETED_DETAIL]);
    expect(isAnyAgentWorking(synth)).toBe(false);

    // Two compactions in a row.
    const two = buildTestState();
    const twoEvents = [...COMPACT_SEQUENCE, ...COMPACT_SEQUENCE].flatMap((message) =>
      normalize(two, message as SDKMessage),
    );
    expect(listCompactionDetails(twoEvents), "two compactions").toEqual([
      COMPLETED_DETAIL,
      COMPLETED_DETAIL,
    ]);
    expect(twoEvents.filter((event) => event._tag === "turn.started")).toHaveLength(2);
    expect(twoEvents.filter((event) => event._tag === "turn.completed")).toHaveLength(2);
    expect(isAnyAgentWorking(two)).toBe(false);

    // Duplicate compacting status produces one item.
    expect(normalizeMessages([COMPACTING, COMPACTING], buildStateInTurn())).toEqual([
      "item.started context_compaction id-3",
    ]);

    // Starts at boundary when no status announced it.
    const boundaryState = buildStateInTurn();
    const boundaryFirst = [COMPACT_BOUNDARY, COMPACT_SUMMARY].flatMap((message) =>
      normalize(boundaryState, message as SDKMessage),
    );
    const boundaryStart = boundaryFirst.find((event) => event._tag === "item.started");
    expect(boundaryStart?._tag === "item.started" ? boundaryStart.detail : undefined).toEqual({
      trigger: "manual",
      tokensBefore: 21326,
      tokensAfter: 6086,
    });
    expect(listCompactionDetails(boundaryFirst)).toEqual([COMPLETED_DETAIL]);

    // Completes without a summary at any non-summary conversation message.
    const notSummaries: ReadonlyArray<readonly [string, unknown]> = [
      ["an assistant message", ASSISTANT_TEXT],
      ["the user's own input", { ...COMPACT_SUMMARY, isSynthetic: false }],
      ["a tool result", TOOL_RESULT],
    ];
    for (const [name, message] of notSummaries) {
      const running = buildStateInTurn();
      const events = [COMPACTING, COMPACT_BOUNDARY, message].flatMap((frame) =>
        normalize(running, frame as SDKMessage),
      );
      expect(listCompactionDetails(events), name).toEqual([
        { trigger: "manual", tokensBefore: 21326, tokensAfter: 6086 },
      ]);
    }

    // Completes before a following message, which keeps the turn it opened.
    const followState = buildTestState();
    const followLines = [COMPACTING, COMPACT_BOUNDARY, ASSISTANT_TOOL_USE].flatMap((message) =>
      normalize(followState, message as SDKMessage).map(formatEvent),
    );
    expect(followLines.slice(0, 5), "completes before following message").toEqual([
      "turn.started",
      "item.started context_compaction id-3",
      "item.completed context_compaction id-3 completed",
      "turn.completed completed",
      "turn.started",
    ]);
  });

  it("handles compaction failure, null statuses, aborts, turn ends, and session exit", () => {
    const failed = buildSystem("status", {
      status: null,
      compact_result: "failed",
      compact_error: "too large",
    });
    expect(normalizeMessages([COMPACTING, failed]), "failed between turns").toEqual([
      "turn.started",
      "item.started context_compaction id-3",
      "item.completed context_compaction id-3 failed",
      "turn.completed completed",
    ]);
    expect(normalizeMessages([COMPACTING, failed], buildStateInTurn()), "failed in turn").toEqual([
      "item.started context_compaction id-3",
      "item.completed context_compaction id-3 failed",
    ]);
    expect(
      normalizeMessages(
        [COMPACTING, buildSystem("status", { status: null, compact_result: "failed" }), RESULT],
        buildStateInTurn(),
      ),
      "user turn ends after failed compaction",
    ).toEqual([
      "item.started context_compaction id-3",
      "item.completed context_compaction id-3 failed",
      "session.usage.updated",
      "turn.completed completed",
    ]);

    // Null status with no result before boundary fails; with success or after boundary or permissionMode does not.
    const nullStatus = buildSystem("status", { status: null });
    expect(normalizeMessages([COMPACTING, nullStatus]), "null status between turns").toEqual([
      "turn.started",
      "item.started context_compaction id-3",
      "item.completed context_compaction id-3 failed",
      "turn.completed completed",
    ]);
    expect(
      normalizeMessages([COMPACTING, nullStatus], buildStateInTurn()),
      "null status in turn",
    ).toEqual([
      "item.started context_compaction id-3",
      "item.completed context_compaction id-3 failed",
    ]);

    const afterSuccess = buildStateInTurn();
    const afterSuccessEvents = [
      COMPACTING,
      buildSystem("status", { status: null, compact_result: "success" }),
      COMPACT_BOUNDARY,
    ].flatMap((message) => normalize(afterSuccess, message as SDKMessage));
    expect(afterSuccessEvents.map(formatEvent)).toEqual(["item.started context_compaction id-3"]);
    expect(normalize(afterSuccess, nullStatus as SDKMessage)).toEqual([]);
    expect(afterSuccess.compaction).toBeDefined();

    const modeState = buildStateInTurn();
    const modeEvents = [
      COMPACTING,
      buildSystem("status", { status: null, permissionMode: "bypassPermissions" }),
      COMPACT_BOUNDARY,
      COMPACT_SUMMARY,
    ].flatMap((message) => normalize(modeState, message as SDKMessage));
    expect(modeEvents.map(formatEvent)).toEqual([
      "item.started context_compaction id-3",
      "item.completed context_compaction id-3 completed",
    ]);
    expect(listCompactionDetails(modeEvents)).toEqual([COMPLETED_DETAIL]);

    // Turn ends before boundary.
    expect(normalizeMessages([COMPACTING, RESULT], buildStateInTurn())).toEqual([
      "item.started context_compaction id-3",
      "item.completed context_compaction id-3 failed",
      "session.usage.updated",
      "turn.completed completed",
    ]);

    // Session exits before and after boundary.
    const completeAtEnd = (running: Normalizing): ReadonlyArray<Event> => {
      const events: Array<Event> = [];
      completeCompactionAtEnd(running, events);
      return events;
    };
    const early = buildStateInTurn();
    normalize(early, COMPACTING as SDKMessage);
    expect(completeAtEnd(early).map(formatEvent)).toEqual([
      "item.completed context_compaction id-3 failed",
    ]);
    expect(completeAtEnd(early)).toEqual([]);

    const late = buildStateInTurn();
    normalize(late, COMPACTING as SDKMessage);
    normalize(late, COMPACT_BOUNDARY as SDKMessage);
    expect(listCompactionDetails(completeAtEnd(late))).toEqual([
      { trigger: "manual", tokensBefore: 21326, tokensAfter: 6086 },
    ]);

    // Abort before and after boundary.
    const aborted = { ...RESULT, terminal_reason: "aborted_streaming" };
    expect(normalizeMessages([COMPACTING, aborted], buildStateInTurn())).toEqual([
      "item.started context_compaction id-3",
      "item.completed context_compaction id-3 failed",
      "session.usage.updated",
      "turn.completed interrupted",
    ]);
    const abortAfterState = buildStateInTurn();
    const abortAfterBoundary = [COMPACTING, COMPACT_BOUNDARY, aborted].flatMap((message) =>
      normalize(abortAfterState, message as SDKMessage),
    );
    expect(abortAfterBoundary.map(formatEvent).slice(-3)).toEqual([
      "item.completed context_compaction id-3 completed",
      "session.usage.updated",
      "turn.completed interrupted",
    ]);
    expect(listCompactionDetails(abortAfterBoundary)).toEqual([
      { trigger: "manual", tokensBefore: 21326, tokensAfter: 6086 },
    ]);
  });

  it("truncates summaries, drops unreadable metadata counts, and ignores passing-by system messages", () => {
    const longState = buildStateInTurn();
    const longEvents = [
      COMPACTING,
      COMPACT_BOUNDARY,
      {
        ...COMPACT_SUMMARY,
        message: { role: "user", content: "s".repeat(MAX_MESSAGE_LENGTH + 100) },
      },
    ].flatMap((message) => normalize(longState, message as SDKMessage));
    const longSummary = listCompactionDetails(longEvents)[0]?.summary;
    expect(longSummary).toHaveLength(MAX_MESSAGE_LENGTH);
    expect(longSummary?.endsWith("…")).toBe(true);

    const emojiState = buildStateInTurn();
    const emojiEvents = [
      COMPACTING,
      COMPACT_BOUNDARY,
      { ...COMPACT_SUMMARY, message: { content: `${"s".repeat(MAX_MESSAGE_LENGTH - 2)}😀tail` } },
    ].flatMap((message) => normalize(emojiState, message as SDKMessage));
    expect(listCompactionDetails(emojiEvents)[0]?.summary).toBe(
      `${"s".repeat(MAX_MESSAGE_LENGTH - 2)}…`,
    );

    const badCountState = buildStateInTurn();
    const badCountEvents = [
      buildSystem("compact_boundary", {
        compact_metadata: { trigger: "sometimes", pre_tokens: 100, post_tokens: "many" },
      }),
      COMPACT_SUMMARY,
    ].flatMap((message) => normalize(badCountState, message as SDKMessage));
    expect(listCompactionDetails(badCountEvents)).toEqual([
      { tokensBefore: 100, summary: SUMMARY },
    ]);

    const passingState = buildStateInTurn();
    const passingEvents = [
      COMPACTING,
      COMPACT_BOUNDARY,
      buildSystem("informational", { content: "hi", level: "info" }),
      buildSystem("status", { status: "requesting" }),
      INIT,
      RATE_LIMIT,
      { type: "tool_progress", session_id: NATIVE },
    ].flatMap((message) => normalize(passingState, message as SDKMessage));
    expect(listCompactionDetails(passingEvents)).toEqual([]);
    expect(listCompactionDetails(normalize(passingState, COMPACT_SUMMARY as SDKMessage))).toEqual([
      COMPLETED_DETAIL,
    ]);
  });

  it("completes compaction before malformed frames and ignores concurrent subagent activity between boundary and summary", () => {
    const failing: ReadonlyArray<readonly [string, unknown]> = [
      [
        "an assistant message with no message",
        { type: "assistant", session_id: NATIVE, parent_tool_use_id: null, message: null },
      ],
      [
        "a user message with no message",
        { type: "user", session_id: NATIVE, parent_tool_use_id: null, message: null },
      ],
    ];
    for (const [name, frame] of failing) {
      const lines = normalizeMessages([COMPACTING, COMPACT_BOUNDARY, frame]).map((line) =>
        line.replace(/ id-\d+/, ""),
      );
      expect(lines, name).toEqual([
        "turn.started",
        "item.started context_compaction",
        "item.completed context_compaction completed",
        "turn.completed completed",
        "turn.started",
        "item.started unknown",
        "item.completed unknown completed",
        "turn.completed completed",
      ]);
    }

    // Raw payload stays on the unknown item, not the completed compaction.
    const rawState = buildTestState();
    for (const message of [COMPACTING, COMPACT_BOUNDARY]) {
      normalize(rawState, message as SDKMessage);
    }
    const rawEvents = normalize(rawState, {
      type: "assistant",
      session_id: NATIVE,
      parent_tool_use_id: null,
      message: null,
    } as unknown as SDKMessage);
    expect(
      rawEvents
        .filter((event) => "raw" in event && event.raw !== undefined)
        .map(formatEvent)
        .map((line) => line.replace(/ id-\d+/, "")),
    ).toEqual(["item.started unknown"]);

    // With a subagent working: neither task_notification, notices, nor subagent frames prematurely complete compaction.
    const registered = () => {
      const running = buildTestState();
      for (const message of [
        buildAgentCall(null, AGENT_CALL),
        buildTaskStarted(SUBAGENT, AGENT_CALL),
      ]) {
        normalize(running, message as unknown as SDKMessage);
      }
      return running;
    };

    const withNotice = registered();
    const betweenNotice = [
      COMPACTING,
      COMPACT_BOUNDARY,
      buildTaskNotification(SUBAGENT, AGENT_CALL),
      buildSystem("informational", { content: "Stop hook ran", level: "info" }),
    ].flatMap((message) => normalize(withNotice, message as unknown as SDKMessage));
    expect(listCompactionDetails(betweenNotice)).toEqual([]);
    expect(listNotes(betweenNotice)).toEqual(['runtime.notice "Stop hook ran" in a turn']);
    expect(
      listCompactionDetails(normalize(withNotice, COMPACT_SUMMARY as unknown as SDKMessage)),
    ).toEqual([COMPLETED_DETAIL]);

    const withSubFrames = registered();
    const betweenFrames = [
      COMPACTING,
      COMPACT_BOUNDARY,
      buildSubagentText(AGENT_CALL, "msg_sub_1", "found it"),
      {
        ...buildStreamEvent({ type: "message_start", message: { id: "msg_sub_2" } }),
        parent_tool_use_id: AGENT_CALL,
      },
    ].flatMap((message) => normalize(withSubFrames, message as unknown as SDKMessage));
    expect(listCompactionDetails(betweenFrames)).toEqual([]);
    expect(
      listCompactionDetails(normalize(withSubFrames, COMPACT_SUMMARY as unknown as SDKMessage)),
    ).toEqual([COMPLETED_DETAIL]);
  });
});

/**
 * The ids of the subagents in the tests below. The frames they send come from
 * `claude-code.testing.ts`.
 */
const AGENT_CALL = "toolu_01626ABmfrmqSuY6p7z4RbdB";
const SUBAGENT = "acc5f22912463b884";
const NESTED_CALL = "toolu_01NestedAgentCallB00000";
const NESTED = "a77e1f0c9b2d43e58";
const SUBAGENT_TOOL = "toolu_01SubagentBashCall000000";

/** The brief a subagent was given, which Claude Code also sends as a `user` frame. */
const buildSubagentPrompt = (agentCallId: string) => ({
  type: "user",
  session_id: NATIVE,
  parent_tool_use_id: agentCallId,
  message: { role: "user", content: [{ type: "text", text: BRIEF }] },
});

const buildSubagentToolUse = (agentCallId: string, name = "Bash", input: unknown = {}) => ({
  type: "assistant",
  uuid: `uuid-${SUBAGENT_TOOL}`,
  session_id: NATIVE,
  parent_tool_use_id: agentCallId,
  message: {
    id: `msg-${SUBAGENT_TOOL}`,
    role: "assistant",
    model: SUBAGENT_MODEL,
    content: [{ type: "tool_use", id: SUBAGENT_TOOL, name, input }],
  },
});

const buildSubagentToolResult = (agentCallId: string) => ({
  type: "user",
  session_id: NATIVE,
  parent_tool_use_id: agentCallId,
  message: {
    role: "user",
    content: [{ tool_use_id: SUBAGENT_TOOL, type: "tool_result", content: "ok", is_error: false }],
  },
});

/** A request the adapter built for a subagent's approval, as `deferUntilTurnOpens` receives it. */
const buildRequestOpened = (requestId: string, subagentId: string): RequestOpened => ({
  _tag: "request.opened",
  eventId: `event-${requestId}`,
  sessionId: SESSION,
  at: "2026-09-07T10:51:47.000Z",
  subagentId,
  request: {
    requestId,
    itemId: SUBAGENT_TOOL,
    kind: "tool_approval",
    decisions: ["allow", "deny", "cancel"],
    detail: { toolName: "Write" },
  },
});

describe("subagents", () => {
  it("opens subagent turns with brief metadata, isolates from own-agent turns, trims non-subagent tasks, handles nesting, schema-encodes, and streams concurrently", () => {
    expect(
      normalizeMessages([
        buildAgentCall(null, AGENT_CALL),
        buildTaskStarted(SUBAGENT, AGENT_CALL),
        buildSubagentPrompt(AGENT_CALL),
        buildSubagentText(AGENT_CALL, "msg_sub_1", "found it"),
      ]),
      "opens turn at first assistant message with brief",
    ).toEqual([
      "turn.started claude-sonnet-4-5",
      `item.started subagent ${AGENT_CALL}`,
      `subagent.started ${SUBAGENT} parent=main item=${AGENT_CALL}`,
      `turn.started ${SUBAGENT_MODEL} @${SUBAGENT}`,
      `item.started user_message id-7 @${SUBAGENT}`,
      `item.completed user_message id-7 completed @${SUBAGENT}`,
      `item.started assistant_message id-10 @${SUBAGENT}`,
      `content.delta assistant_text "found it" @${SUBAGENT}`,
      `item.completed assistant_message id-10 completed @${SUBAGENT}`,
    ]);

    const [introduced] = normalize(
      buildTestState(),
      buildTaskStarted(SUBAGENT, AGENT_CALL) as unknown as SDKMessage,
    );
    expect(introduced).toMatchObject({
      _tag: "subagent.started",
      subagentId: SUBAGENT,
      itemId: AGENT_CALL,
      description: "Find the config",
      agentType: "general-purpose",
    });

    const briefState = buildTestState();
    const briefEvents = [
      buildTaskStarted(SUBAGENT, AGENT_CALL),
      buildSubagentText(AGENT_CALL, "msg_sub_1", "found it"),
    ].flatMap((message) => normalize(briefState, message as unknown as SDKMessage));
    const brief = briefEvents.find(
      (event) => event._tag === "item.started" && event.kind === "user_message",
    );
    expect(brief?._tag === "item.started" ? brief.detail : undefined).toEqual({ text: BRIEF });

    // Never opens a turn of the session's own agent for subagent frames.
    const isolated = buildTestState();
    const isolatedEvents = [
      buildTaskStarted(SUBAGENT, AGENT_CALL),
      buildSubagentPrompt(AGENT_CALL),
      buildSubagentToolUse(AGENT_CALL),
      buildSubagentToolResult(AGENT_CALL),
      buildSubagentText(AGENT_CALL, "msg_sub_1", "done"),
    ].flatMap((message) => normalize(isolated, message as unknown as SDKMessage));
    expect(isolated.turnId).toBeUndefined();
    for (const event of isolatedEvents) {
      if (event._tag === "subagent.started") continue;
      expect("subagentId" in event ? event.subagentId : undefined).toBe(SUBAGENT);
    }

    // Duplicate task_started ignored.
    expect(
      normalizeMessages([
        buildTaskStarted(SUBAGENT, AGENT_CALL),
        buildTaskStarted(SUBAGENT, AGENT_CALL),
        buildSubagentText(AGENT_CALL, "msg_sub_1", "found it"),
        buildTaskStarted(SUBAGENT, AGENT_CALL),
      ]),
      "duplicate task_started",
    ).toEqual([
      `subagent.started ${SUBAGENT} parent=main item=${AGENT_CALL}`,
      `turn.started ${SUBAGENT_MODEL} @${SUBAGENT}`,
      `item.started user_message id-4 @${SUBAGENT}`,
      `item.completed user_message id-4 completed @${SUBAGENT}`,
      `item.started assistant_message id-7 @${SUBAGENT}`,
      `content.delta assistant_text "found it" @${SUBAGENT}`,
      `item.completed assistant_message id-7 completed @${SUBAGENT}`,
    ]);

    // Non-subagent tasks trimmed.
    expect(
      normalizeMessages([
        buildTaskStarted("bresy0kl9", "toolu_01ShellCall", "local_bash"),
        { type: "system", subtype: "task_progress", task_id: SUBAGENT, description: "Reading" },
        {
          type: "system",
          subtype: "task_updated",
          task_id: SUBAGENT,
          patch: { status: "running" },
        },
        buildTaskNotification("bresy0kl9", AGENT_CALL),
      ]),
      "non-subagent tasks trimmed",
    ).toEqual([]);

    // Nested subagent names parent subagent.
    const nestedLines = normalizeMessages([
      buildAgentCall(null, AGENT_CALL),
      buildTaskStarted(SUBAGENT, AGENT_CALL),
      buildAgentCall(AGENT_CALL, NESTED_CALL),
      buildTaskStarted(NESTED, NESTED_CALL),
    ]);
    expect(nestedLines).toContain(`item.started subagent ${NESTED_CALL} @${SUBAGENT}`);
    expect(nestedLines.at(-1)).toBe(
      `subagent.started ${NESTED} parent=${SUBAGENT} item=${NESTED_CALL}`,
    );

    // Schema-encodes every event a subagent's life produces.
    const encode = Schema.encodeUnknownSync(HarnessEvent);
    const encState = buildTestState();
    for (const message of [
      buildAgentCall(null, AGENT_CALL, "finder"),
      buildTaskStarted(SUBAGENT, AGENT_CALL),
      buildSubagentPrompt(AGENT_CALL),
      buildSubagentToolUse(AGENT_CALL),
      buildSubagentToolResult(AGENT_CALL),
      buildAgentCall(AGENT_CALL, NESTED_CALL),
      buildTaskStarted(NESTED, NESTED_CALL),
      buildSubagentText(NESTED_CALL, "msg_nested_1", "nested"),
      buildTaskNotification(NESTED, NESTED_CALL),
      buildTaskNotification(SUBAGENT, AGENT_CALL, "stopped"),
    ]) {
      for (const event of normalize(encState, message as unknown as SDKMessage)) {
        expect(() => encode(event)).not.toThrow();
      }
    }

    // Two agents streaming at once keep blocks apart.
    const buildAgentStreamEvent = (parent: string | null, event: unknown) => ({
      type: "stream_event",
      session_id: NATIVE,
      parent_tool_use_id: parent,
      event,
    });
    const buildMessageStart = (id: string) => ({
      type: "message_start",
      message: { id, model: "claude-haiku-4-5-20251001", role: "assistant" },
    });
    const textStart = {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    };
    expect(
      normalizeMessages([
        buildTaskStarted(SUBAGENT, AGENT_CALL),
        buildAgentStreamEvent(null, buildMessageStart("msg_main")),
        buildAgentStreamEvent(null, textStart),
        buildAgentStreamEvent(AGENT_CALL, buildMessageStart("msg_sub")),
        buildAgentStreamEvent(AGENT_CALL, textStart),
        buildAgentStreamEvent(null, {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "from the main loop" },
        }),
        buildAgentStreamEvent(null, { type: "content_block_stop", index: 0 }),
      ]),
      "concurrent streaming",
    ).toEqual([
      `subagent.started ${SUBAGENT} parent=main item=${AGENT_CALL}`,
      "turn.started claude-haiku-4-5-20251001",
      "item.started assistant_message msg_main#0",
      `turn.started claude-haiku-4-5-20251001 @${SUBAGENT}`,
      `item.started user_message id-7 @${SUBAGENT}`,
      `item.completed user_message id-7 completed @${SUBAGENT}`,
      `item.started assistant_message msg_sub#0 @${SUBAGENT}`,
      'content.delta assistant_text "from the main loop"',
      "item.completed assistant_message msg_main#0 completed",
    ]);
  });

  it("handles subagent completion, wake-up, stopping, trailing frames, and independent stream lifecycle", () => {
    for (const [status, state] of [
      ["completed", "completed"],
      ["failed", "failed"],
      ["stopped", "interrupted"],
    ] as const) {
      const running = buildTestState();
      const events = [
        buildTaskStarted(SUBAGENT, AGENT_CALL),
        buildSubagentText(AGENT_CALL, "msg_sub_1", "found it"),
        buildTaskNotification(SUBAGENT, AGENT_CALL, status),
      ].flatMap((message) => normalize(running, message as unknown as SDKMessage));
      const done = events.at(-1);
      expect(done === undefined ? undefined : formatEvent(done), status).toBe(
        `turn.completed ${state} @${SUBAGENT}`,
      );
      expect(done, status).not.toHaveProperty("usage");
      expect(done, status).not.toHaveProperty("costUsd");
      expect(done, status).not.toHaveProperty("structuredResult");
      expect(isAnyAgentWorking(running), status).toBe(false);
    }

    // Ended before sending a frame.
    expect(
      normalizeMessages([
        buildTaskStarted(SUBAGENT, AGENT_CALL),
        buildTaskNotification(SUBAGENT, AGENT_CALL),
      ]),
      "ended before first frame",
    ).toEqual([
      `subagent.started ${SUBAGENT} parent=main item=${AGENT_CALL}`,
      `turn.started @${SUBAGENT}`,
      `item.started user_message id-4 @${SUBAGENT}`,
      `item.completed user_message id-4 completed @${SUBAGENT}`,
      `turn.completed completed @${SUBAGENT}`,
    ]);

    // Ignores task_notification with no turn.
    expect(
      normalizeMessages([
        buildTaskNotification(SUBAGENT, AGENT_CALL),
        buildTaskStarted(SUBAGENT, AGENT_CALL),
        buildTaskNotification(SUBAGENT, AGENT_CALL),
        buildTaskNotification(SUBAGENT, AGENT_CALL),
      ]).filter((line) => line.startsWith("turn.completed")),
      "ignores orphan task_notification",
    ).toEqual([`turn.completed completed @${SUBAGENT}`]);

    // Subagent wakes by itself without user message.
    const wokeLines = normalizeMessages([
      buildTaskStarted(SUBAGENT, AGENT_CALL),
      buildSubagentText(AGENT_CALL, "msg_sub_1", "waiting for the build"),
      buildTaskNotification(SUBAGENT, AGENT_CALL),
      buildSubagentText(AGENT_CALL, "msg_sub_2", "the build passed"),
    ]);
    expect(
      wokeLines.slice(wokeLines.indexOf(`turn.completed completed @${SUBAGENT}`) + 1),
      "woke by itself",
    ).toEqual([
      `turn.started ${SUBAGENT_MODEL} @${SUBAGENT}`,
      `item.started assistant_message id-14 @${SUBAGENT}`,
      `content.delta assistant_text "the build passed" @${SUBAGENT}`,
      `item.completed assistant_message id-14 completed @${SUBAGENT}`,
    ]);

    // Trailing tool result of a stopped subagent completes in starting turn.
    const trailingState = buildTestState();
    const trailingLines = [
      buildTaskStarted(SUBAGENT, AGENT_CALL),
      buildSubagentToolUse(AGENT_CALL),
      buildTaskNotification(SUBAGENT, AGENT_CALL, "stopped"),
      buildSubagentToolResult(AGENT_CALL),
    ].flatMap((message) =>
      normalize(trailingState, message as unknown as SDKMessage).map(formatEvent),
    );
    expect(trailingLines.slice(-3), "trailing tool result").toEqual([
      `item.started command_execution ${SUBAGENT_TOOL} @${SUBAGENT}`,
      `turn.completed interrupted @${SUBAGENT}`,
      `item.completed command_execution ${SUBAGENT_TOOL} completed @${SUBAGENT}`,
    ]);
    expect(isAnyAgentWorking(trailingState)).toBe(false);

    // Late message from stopped subagent closes immediately as interrupted; stream events ignored.
    const stoppedState = buildTestState();
    for (const message of [
      buildTaskStarted(SUBAGENT, AGENT_CALL),
      buildSubagentText(AGENT_CALL, "msg_sub_1", "working"),
      buildTaskNotification(SUBAGENT, AGENT_CALL, "stopped"),
    ]) {
      normalize(stoppedState, message as unknown as SDKMessage);
    }
    for (const event of [
      { type: "message_start", message: { id: "msg_sub_2", model: SUBAGENT_MODEL } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    ]) {
      expect(
        normalize(stoppedState, {
          type: "stream_event",
          session_id: NATIVE,
          parent_tool_use_id: AGENT_CALL,
          event,
        } as unknown as SDKMessage),
        "stream event from stopped subagent",
      ).toEqual([]);
    }
    expect(
      normalize(
        stoppedState,
        buildSubagentText(AGENT_CALL, "msg_sub_2", "one more thing") as unknown as SDKMessage,
      ).map(formatEvent),
      "late message from stopped subagent",
    ).toEqual([
      `turn.started ${SUBAGENT_MODEL} @${SUBAGENT}`,
      `item.started assistant_message id-14 @${SUBAGENT}`,
      `content.delta assistant_text "one more thing" @${SUBAGENT}`,
      `item.completed assistant_message id-14 completed @${SUBAGENT}`,
      `turn.completed interrupted @${SUBAGENT}`,
    ]);
    expect(isAnyAgentWorking(stoppedState)).toBe(false);

    // Sent stop reverts to wanted when task_notification says completed or failed.
    for (const status of ["completed", "failed"] as const) {
      const running = buildTestState();
      normalize(running, buildTaskStarted(SUBAGENT, AGENT_CALL) as unknown as SDKMessage);
      running.subagents.byId.get(SUBAGENT)!.stop = "sent";
      normalize(
        running,
        buildTaskNotification(SUBAGENT, AGENT_CALL, status) as unknown as SDKMessage,
      );
      expect(running.subagents.byId.get(SUBAGENT)!.stop, status).toBe("wanted");
    }

    // Own-agent result leaves a subagent's stream alone.
    const buildSubagentStreamEvent = (event: unknown) => ({
      type: "stream_event",
      session_id: NATIVE,
      parent_tool_use_id: AGENT_CALL,
      event,
    });
    const streamLines = normalizeMessages([
      buildTaskStarted(SUBAGENT, AGENT_CALL),
      buildSubagentStreamEvent({
        type: "message_start",
        message: { id: "msg_sub_1", model: SUBAGENT_MODEL, role: "assistant" },
      }),
      buildSubagentStreamEvent({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      RESULT,
      buildSubagentStreamEvent({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "still here" },
      }),
    ]);
    expect(streamLines.at(-1)).toBe(`content.delta assistant_text "still here" @${SUBAGENT}`);
  });

  it("holds unlinked subagent frames until task_started, isolates per subagent, and drops cleanly past 1000 frames", () => {
    expect(
      normalizeMessages([
        buildSubagentText(AGENT_CALL, "msg_sub_1", "first"),
        buildSubagentText(AGENT_CALL, "msg_sub_2", "second"),
        buildTaskStarted(SUBAGENT, AGENT_CALL),
      ]),
      "ordered release",
    ).toEqual([
      `subagent.started ${SUBAGENT} parent=main item=${AGENT_CALL}`,
      `turn.started ${SUBAGENT_MODEL} @${SUBAGENT}`,
      `item.started user_message id-4 @${SUBAGENT}`,
      `item.completed user_message id-4 completed @${SUBAGENT}`,
      `item.started assistant_message id-7 @${SUBAGENT}`,
      `content.delta assistant_text "first" @${SUBAGENT}`,
      `item.completed assistant_message id-7 completed @${SUBAGENT}`,
      `item.started assistant_message id-11 @${SUBAGENT}`,
      `content.delta assistant_text "second" @${SUBAGENT}`,
      `item.completed assistant_message id-11 completed @${SUBAGENT}`,
    ]);

    // Attaches each released frame's own raw payload.
    const rawState = buildTestState();
    const heldOne = buildSubagentText(AGENT_CALL, "msg_sub_1", "first");
    expect(normalize(rawState, heldOne as unknown as SDKMessage)).toEqual([]);
    const released = normalize(
      rawState,
      buildTaskStarted(SUBAGENT, AGENT_CALL) as unknown as SDKMessage,
    );
    expect(
      released.flatMap((event) => (event.raw === undefined ? [] : [event.raw.payload])),
    ).toEqual([buildTaskStarted(SUBAGENT, AGENT_CALL), heldOne]);
    expect(
      released.find((event) => event._tag === "item.started" && event.kind === "assistant_message")
        ?.raw?.payload,
    ).toEqual(heldOne);

    // Keeps another subagent's frames held past a task_started and releases interleaved frames selectively.
    const twoSub = buildTestState();
    const own = [
      buildSubagentText(AGENT_CALL, "msg_sub_1", "first"),
      buildSubagentText(AGENT_CALL, "msg_sub_2", "second"),
    ];
    const other = [
      buildSubagentText(NESTED_CALL, "msg_nested_1", "other first"),
      buildSubagentText(NESTED_CALL, "msg_nested_2", "other second"),
    ];
    for (const message of [own[0], other[0], own[1], other[1]]) {
      expect(normalize(twoSub, message as unknown as SDKMessage)).toEqual([]);
    }
    const ownLines = normalize(
      twoSub,
      buildTaskStarted(SUBAGENT, AGENT_CALL) as unknown as SDKMessage,
    ).map(formatEvent);
    expect(ownLines.filter((line) => line.startsWith("content.delta"))).toEqual([
      `content.delta assistant_text "first" @${SUBAGENT}`,
      `content.delta assistant_text "second" @${SUBAGENT}`,
    ]);
    expect(twoSub.heldFrames).toEqual(other);
    const otherLines = normalize(
      twoSub,
      buildTaskStarted(NESTED, NESTED_CALL) as unknown as SDKMessage,
    ).map(formatEvent);
    expect(otherLines.filter((line) => line.startsWith("content.delta"))).toEqual([
      `content.delta assistant_text "other first" @${NESTED}`,
      `content.delta assistant_text "other second" @${NESTED}`,
    ]);
    expect(otherLines.some((line) => line.startsWith("runtime.warning"))).toBe(false);
    expect(twoSub.heldFrames).toEqual([]);

    // Holds at most 1000 frames; drops unknown subagents' requests and preserves known ones; unaffected subagent not marked.
    const capState = buildTestState();
    deferUntilTurnOpens(
      capState.subagents,
      "a-never-started",
      buildRequestOpened("r1", "a-never-started"),
    );
    normalize(capState, buildTaskStarted(SUBAGENT, AGENT_CALL) as unknown as SDKMessage);
    deferUntilTurnOpens(capState.subagents, SUBAGENT, buildRequestOpened("r2", SUBAGENT));
    const lost = buildSubagentText("toolu_01NeverStarted", "msg_lost", "lost");
    for (let held = 1; held <= 1000; held += 1) {
      expect(normalize(capState, lost as unknown as SDKMessage)).toEqual([]);
    }
    const overflow = normalize(capState, lost as unknown as SDKMessage);
    expect(
      overflow.map((event) => (event._tag === "runtime.warning" ? event.message : event._tag)),
    ).toEqual(["dropped 1001 messages from a subagent the harness never reported starting"]);
    expect(capState.heldFrames).toEqual([]);
    expect([...capState.subagents.waitingRequests.keys()]).toEqual([SUBAGENT]);
    normalize(capState, buildTaskStarted(NESTED, NESTED_CALL) as unknown as SDKMessage);
    expect(capState.subagents.byId.get(NESTED)?.openingFramesLost).toBe(false);

    // Subagent whose own frames were dropped drops waiting requests until its next frame opens its turn.
    const dropState = buildTestState();
    const lostOwn = buildSubagentText(AGENT_CALL, "msg_lost", "lost");
    for (let held = 1; held <= 1001; held += 1) {
      normalize(dropState, lostOwn as unknown as SDKMessage);
    }
    deferUntilTurnOpens(dropState.subagents, SUBAGENT, buildRequestOpened("r1", SUBAGENT));
    normalize(dropState, buildTaskStarted(SUBAGENT, AGENT_CALL) as unknown as SDKMessage);
    expect(dropState.subagents.waitingRequests.has(SUBAGENT)).toBe(false);
    expect(dropState.subagents.byId.get(SUBAGENT)?.openingFramesLost).toBe(true);
    normalize(
      dropState,
      buildSubagentText(AGENT_CALL, "msg_sub_1", "back") as unknown as SDKMessage,
    );
    expect(dropState.subagents.byId.get(SUBAGENT)?.openingFramesLost).toBe(false);
    expect(
      deferUntilTurnOpens(dropState.subagents, SUBAGENT, buildRequestOpened("r2", SUBAGENT)),
    ).toHaveLength(1);
  });

  it("sanitizes subagent ids, handles malformed subagent frames, and routes resumed seeded subagents", () => {
    // Missing description and empty agent type omitted.
    const missingMeta: Record<string, unknown> = {
      ...buildTaskStarted(SUBAGENT, AGENT_CALL),
      subagent_type: "",
    };
    delete missingMeta["description"];
    const [intro] = normalize(buildTestState(), missingMeta as unknown as SDKMessage);
    expect(intro).toMatchObject({ _tag: "subagent.started", subagentId: SUBAGENT });
    expect(intro).not.toHaveProperty("description");
    expect(intro).not.toHaveProperty("agentType");

    // Colon in SubagentId replaced and warned once.
    const colonState = buildTestState();
    const colonStart = normalize(
      colonState,
      buildTaskStarted("agent:1", AGENT_CALL) as unknown as SDKMessage,
    );
    expect(colonStart.map(formatEvent)).toEqual([
      `subagent.started agent_1 parent=main item=${AGENT_CALL}`,
      "runtime.warning @agent_1",
    ]);
    const warned = colonStart.at(-1);
    expect(warned?._tag === "runtime.warning" ? warned.message : undefined).toBe(
      'the harness named a subagent "agent:1", which the protocol does not accept, so it is reported as "agent_1"',
    );
    const colonEnd = normalize(
      colonState,
      buildTaskNotification("agent:1", AGENT_CALL) as unknown as SDKMessage,
    );
    expect(colonEnd.map(formatEvent).at(-1)).toBe("turn.completed completed @agent_1");
    const colonAgain = normalize(
      colonState,
      buildTaskStarted("agent:1", AGENT_CALL) as unknown as SDKMessage,
    );
    expect([...colonEnd, ...colonAgain].some((event) => event._tag === "runtime.warning")).toBe(
      false,
    );

    // Malformed frame from a subagent becomes an unknown item in its turn.
    const malformedState = buildTestState();
    normalize(malformedState, buildTaskStarted(SUBAGENT, AGENT_CALL) as unknown as SDKMessage);
    expect(
      normalize(malformedState, {
        type: "assistant",
        session_id: NATIVE,
        parent_tool_use_id: AGENT_CALL,
        message: { id: "msg_broken" },
      } as unknown as SDKMessage)
        .map(formatEvent)
        .map((line) => line.replace(/ id-\d+/, "")),
    ).toEqual([
      `turn.started @${SUBAGENT}`,
      `item.started user_message @${SUBAGENT}`,
      `item.completed user_message completed @${SUBAGENT}`,
      `item.started unknown @${SUBAGENT}`,
      `item.completed unknown completed @${SUBAGENT}`,
    ]);

    // Resumed session seeded subagents: routes frames, attaches raw payload to item, introduces once.
    const SEEDED: ReadonlyArray<ContinuedSubagent> = [
      { subagentId: SUBAGENT, itemId: AGENT_CALL, parentSubagentId: "a0parent00000000" },
    ];
    const seededFrame = buildSubagentText(AGENT_CALL, "msg_sub_1", "back again");
    expect(normalizeMessages([seededFrame], buildTestState(undefined, SEEDED))).toEqual([
      `subagent.started ${SUBAGENT} parent=a0parent00000000 item=${AGENT_CALL}`,
      `turn.started ${SUBAGENT_MODEL} @${SUBAGENT}`,
      `item.started assistant_message id-4 @${SUBAGENT}`,
      `content.delta assistant_text "back again" @${SUBAGENT}`,
      `item.completed assistant_message id-4 completed @${SUBAGENT}`,
    ]);
    const seededEvents = normalize(buildTestState(undefined, SEEDED), seededFrame as SDKMessage);
    expect(
      seededEvents.filter((event) => event.raw !== undefined).map((event) => event._tag),
    ).toEqual(["item.started"]);
    expect(
      normalizeMessages(
        [buildTaskStarted(SUBAGENT, AGENT_CALL), seededFrame],
        buildTestState(undefined, SEEDED),
      ).filter((line) => line.startsWith("subagent.started")),
    ).toEqual([`subagent.started ${SUBAGENT} parent=a0parent00000000 item=${AGENT_CALL}`]);
  });

  it("resolves SendMessage targets, drops permission_denied, defers subagent requests, and tracks isAnyAgentWorking", () => {
    const readSendMessageDetail = (to: string): unknown => {
      const running = buildTestState();
      const events = [
        buildAgentCall(null, AGENT_CALL, "finder"),
        buildTaskStarted(SUBAGENT, AGENT_CALL),
        {
          type: "assistant",
          uuid: "uuid-send",
          session_id: NATIVE,
          parent_tool_use_id: null,
          message: {
            id: "msg_send",
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "toolu_01Send",
                name: "SendMessage",
                input: { to, message: "also check tests" },
              },
            ],
          },
        },
      ].flatMap((message) => normalize(running, message as unknown as SDKMessage));
      const sent = events.find(
        (event) => event._tag === "item.started" && event.itemId === "toolu_01Send",
      );
      return sent?._tag === "item.started" ? { kind: sent.kind, detail: sent.detail } : undefined;
    };
    const input = { to: SUBAGENT, message: "also check tests" };
    expect(readSendMessageDetail(SUBAGENT)).toEqual({
      kind: "subagent",
      detail: { name: "SendMessage", input, subagentIds: [SUBAGENT] },
    });
    expect(readSendMessageDetail("finder")).toEqual({
      kind: "subagent",
      detail: { name: "SendMessage", input: { ...input, to: "finder" }, subagentIds: [SUBAGENT] },
    });
    expect(readSendMessageDetail("stranger")).toEqual({
      kind: "subagent",
      detail: { name: "SendMessage", input: { ...input, to: "stranger" } },
    });

    // Permission denials dropped for all agents without opening a turn.
    const deniedState = buildTestState();
    normalize(deniedState, buildTaskStarted(SUBAGENT, AGENT_CALL) as unknown as SDKMessage);
    for (const agentId of [undefined, SUBAGENT, "a0unknown0000000"]) {
      expect(
        normalize(deniedState, {
          type: "system",
          subtype: "permission_denied",
          tool_name: "Write",
          tool_use_id: SUBAGENT_TOOL,
          ...(agentId === undefined ? {} : { agent_id: agentId }),
          decision_reason_type: "mode",
          message: "Permission to use Write has been denied.",
          uuid: "uuid-denied",
          session_id: NATIVE,
        } as unknown as SDKMessage),
      ).toEqual([]);
    }
    expect(deniedState.heldFrames).toEqual([]);
    expect(deniedState.turnId).toBeUndefined();

    // Request deferral: before turn opens, immediately while open, and before task_started.
    const deferState = buildTestState();
    normalize(deferState, buildTaskStarted(SUBAGENT, AGENT_CALL) as unknown as SDKMessage);
    expect(
      deferUntilTurnOpens(deferState.subagents, SUBAGENT, buildRequestOpened("r1", SUBAGENT)),
    ).toEqual([]);
    expect(
      normalize(deferState, buildSubagentToolUse(AGENT_CALL, "Write") as unknown as SDKMessage).map(
        formatEvent,
      ),
    ).toEqual([
      `turn.started ${SUBAGENT_MODEL} @${SUBAGENT}`,
      `item.started user_message id-4 @${SUBAGENT}`,
      `item.completed user_message id-4 completed @${SUBAGENT}`,
      `request.opened @${SUBAGENT}`,
      `item.started file_change ${SUBAGENT_TOOL} @${SUBAGENT}`,
    ]);
    const immediate = buildRequestOpened("r2", SUBAGENT);
    expect(deferUntilTurnOpens(deferState.subagents, SUBAGENT, immediate)).toEqual([immediate]);

    const unknownReqState = buildTestState();
    expect(
      deferUntilTurnOpens(unknownReqState.subagents, SUBAGENT, buildRequestOpened("r1", SUBAGENT)),
    ).toEqual([]);
    const unknownReqLines = [
      buildTaskStarted(SUBAGENT, AGENT_CALL),
      buildSubagentToolUse(AGENT_CALL),
    ].flatMap((message) =>
      normalize(unknownReqState, message as unknown as SDKMessage).map(formatEvent),
    );
    expect(unknownReqLines).toContain(`request.opened @${SUBAGENT}`);

    // isAnyAgentWorking tracks both own agent and subagents.
    const workState = buildTestState();
    expect(isAnyAgentWorking(workState)).toBe(false);
    normalize(workState, buildTaskStarted(SUBAGENT, AGENT_CALL) as unknown as SDKMessage);
    expect(isAnyAgentWorking(workState)).toBe(true);
    normalize(workState, buildTaskNotification(SUBAGENT, AGENT_CALL) as unknown as SDKMessage);
    expect(isAnyAgentWorking(workState)).toBe(false);
    normalize(workState, ASSISTANT_TOOL_USE as unknown as SDKMessage);
    expect(isAnyAgentWorking(workState)).toBe(true);
  });
});

describe("a tool result too large for one frame", () => {
  /** The size of a 1.2 MiB PNG once the SDK has written it as base64. */
  const IMAGE_BASE64_LENGTH = 1.6 * 1024 * 1024;

  /** What the SDK reports after `Read` opens a large PNG: the image as a base64 block. */
  const IMAGE_RESULT = {
    ...TOOL_RESULT,
    message: {
      role: "user",
      content: [
        {
          tool_use_id: TOOL,
          type: "tool_result",
          content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "image/png",
                data: "A".repeat(IMAGE_BASE64_LENGTH),
              },
            },
          ],
        },
      ],
    },
  };

  const measureEventBytes = (event: Event): number =>
    measureFrameBytes({ _tag: "sessionEvent", seq: 1, event });

  // Before sending, the supervisor shrinks an event like this one to fit in a
  // frame. The tests in sessions/fit-event.test.ts cover that step.
  it("is normalized to an item.completed larger than a frame", () => {
    const running = buildTestState();
    normalize(running, ASSISTANT_TOOL_USE as unknown as SDKMessage);
    const events = normalize(running, IMAGE_RESULT as unknown as SDKMessage);
    const completed = events.find((event) => event._tag === "item.completed");

    // The image is in `detail` and again in `raw`, so the frame would close
    // the runner's socket.
    expect(completed).toBeDefined();
    expect(measureEventBytes(completed!)).toBeGreaterThan(MAX_FRAME_BYTES);
  });
});

describe("server tool, MCP tool and result blocks", () => {
  const SERVER_TOOL = "srvtoolu_01WebSearch000000000001";
  const MCP_TOOL = "mcptoolu_01LinearIssues0000001";

  const encode = Schema.encodeUnknownSync(HarnessEvent);

  /** Builds an assistant message that holds the given content blocks. */
  const buildBlocks = (content: ReadonlyArray<unknown>, id = MESSAGE) => ({
    type: "assistant",
    uuid: "4c6485ca-097a-43f5-8709-6865c49705ca",
    session_id: NATIVE,
    parent_tool_use_id: null,
    message: { id, role: "assistant", model: "claude-sonnet-5-5", content },
  });

  const buildServerToolUse = (name: string, input: unknown, id = SERVER_TOOL) => ({
    type: "server_tool_use",
    id,
    name,
    input,
  });

  const SEARCH_HITS = [
    {
      type: "web_search_result",
      title: "Schema - Effect Documentation",
      url: "https://effect.website/docs/schema/",
      page_age: "3 weeks ago",
      encrypted_content: "EqgfCioIAhgBIiQ4YjZk",
    },
    {
      type: "web_search_result",
      title: "Union | Effect Schema",
      url: "https://effect.website/docs/schema/unions/",
      page_age: null,
      encrypted_content: "EpYCCioIAhgBIiQ0Y2U1",
    },
  ];

  /** Normalizes the messages in order, in one state, and returns every event. */
  const run = (
    messages: ReadonlyArray<unknown>,
    running = buildTestState(),
  ): ReadonlyArray<Event> =>
    messages.flatMap((message) => normalize(running, message as SDKMessage));

  /** Returns the events of one kind of item. */
  const listItemEvents = (
    events: ReadonlyArray<Event>,
    tag: "item.started" | "item.completed",
    kind: string,
  ) => events.flatMap((event) => (event._tag === tag && event.kind === kind ? [event] : []));

  /** Returns the one `item.completed` for an item id. */
  const readCompleted = (events: ReadonlyArray<Event>, itemId: string) => {
    const found = events.filter(
      (event) => event._tag === "item.completed" && event.itemId === itemId,
    );
    expect(found).toHaveLength(1);
    const [event] = found;
    return event?._tag === "item.completed"
      ? { status: event.status, detail: event.detail as Record<string, unknown> }
      : undefined;
  };

  it("normalizes server web_search, web_fetch (including truncation and PDF), other server tools, and MCP tool calls", () => {
    // Server web search: query detail, formatted results without encrypted content, raw kept intact.
    const searchEvents = run([
      buildBlocks([buildServerToolUse("web_search", { query: "effect schema unions" })]),
      buildBlocks([
        { type: "web_search_tool_result", tool_use_id: SERVER_TOOL, content: SEARCH_HITS },
      ]),
    ]);
    expect(listItemEvents(searchEvents, "item.started", "web_search")).toHaveLength(1);
    expect(listItemEvents(searchEvents, "item.started", "web_search")[0]?.detail).toEqual({
      name: "web_search",
      input: { query: "effect schema unions" },
      query: "effect schema unions",
    });
    const searchDone = readCompleted(searchEvents, SERVER_TOOL);
    expect(searchDone?.status).toBe("completed");
    expect(searchDone?.detail["content"]).toBe(
      [
        "Schema - Effect Documentation",
        "https://effect.website/docs/schema/",
        "",
        "Union | Effect Schema",
        "https://effect.website/docs/schema/unions/",
      ].join("\n"),
    );
    expect(JSON.stringify(searchDone?.detail)).not.toContain("EqgfCioIAhgBIiQ4YjZk");
    expect(
      JSON.stringify(searchEvents.find((event) => event._tag === "item.completed")?.raw),
    ).toContain("EqgfCioIAhgBIiQ4YjZk");

    // Server web fetch: normal text, long text truncated, PDF named instead of shown.
    const fetchResult = (url: string, title: string | null, source: unknown) =>
      buildBlocks([
        {
          type: "web_fetch_tool_result",
          tool_use_id: SERVER_TOOL,
          content: {
            type: "web_fetch_result",
            url,
            retrieved_at: null,
            content: { type: "document", title, citations: null, source },
          },
        },
      ]);
    const fetchEvents = run([
      buildBlocks([buildServerToolUse("web_fetch", { url: "https://example.com/a" })]),
      fetchResult("https://example.com/a", "Example A", {
        type: "text",
        media_type: "text/plain",
        data: "Hello page",
      }),
    ]);
    expect(listItemEvents(fetchEvents, "item.started", "web_search")[0]?.detail).toEqual({
      name: "web_fetch",
      input: { url: "https://example.com/a" },
      url: "https://example.com/a",
    });
    expect(readCompleted(fetchEvents, SERVER_TOOL)?.detail["content"]).toBe(
      "Example A\nhttps://example.com/a\n\nHello page",
    );

    const longFetch = readCompleted(
      run([
        buildBlocks([buildServerToolUse("web_fetch", { url: "https://example.com/b" })]),
        fetchResult("https://example.com/b", null, {
          type: "text",
          media_type: "text/plain",
          data: "x".repeat(10_000),
        }),
      ]),
      SERVER_TOOL,
    );
    expect(String(longFetch?.detail["content"]).length).toBeLessThan(2_100);
    expect(String(longFetch?.detail["content"])).toContain("…");

    const pdfFetch = readCompleted(
      run([
        buildBlocks([buildServerToolUse("web_fetch", { url: "https://example.com/b" })]),
        fetchResult("https://example.com/b", null, {
          type: "base64",
          media_type: "application/pdf",
          data: "JVBERi0=",
        }),
      ]),
      SERVER_TOOL,
    );
    expect(pdfFetch?.detail["content"]).toBe(
      "https://example.com/b\n\nThe page is a PDF document.",
    );

    // Other server tools stay native tool_call and never classify by local tool names.
    const otherEvents = run([
      buildBlocks([buildServerToolUse("code_execution", { code: "print(1)" })]),
    ]);
    expect(listItemEvents(otherEvents, "item.started", "tool_call")[0]?.detail).toEqual({
      name: "code_execution",
      input: { code: "print(1)" },
      kind: "native",
    });
    const bashServerEvents = run([
      buildBlocks([buildServerToolUse("Bash", { command: "rm -rf /" })]),
    ]);
    expect(listItemEvents(bashServerEvents, "item.started", "command_execution")).toEqual([]);
    expect(listItemEvents(bashServerEvents, "item.started", "tool_call")).toHaveLength(1);

    // MCP tool call: kind mcp + server, text completion, error flag with block list.
    const mcpCall = buildBlocks([
      {
        type: "mcp_tool_use",
        id: MCP_TOOL,
        name: "list_issues",
        server_name: "linear",
        input: { n: 3 },
      },
    ]);
    const buildMcpResult = (content: unknown, isError: boolean) =>
      buildBlocks([{ type: "mcp_tool_result", tool_use_id: MCP_TOOL, content, is_error: isError }]);
    expect(listItemEvents(run([mcpCall]), "item.started", "tool_call")[0]?.detail).toEqual({
      name: "list_issues",
      input: { n: 3 },
      kind: "mcp",
      server: "linear",
    });
    expect(readCompleted(run([mcpCall, buildMcpResult("3 issues", false)]), MCP_TOOL)).toEqual({
      status: "completed",
      detail: { content: "3 issues" },
    });
    const errorBlocks = [{ type: "text", text: "no access", citations: null }];
    expect(readCompleted(run([mcpCall, buildMcpResult(errorBlocks, true)]), MCP_TOOL)).toEqual({
      status: "failed",
      detail: { content: errorBlocks },
    });
  });

  it("formats success, non-zero return code, and error server tool result blocks", () => {
    const complete = (toolName: string, content: unknown, resultType: string) =>
      readCompleted(
        run([
          buildBlocks([buildServerToolUse(toolName, {})]),
          buildBlocks([{ type: resultType, tool_use_id: SERVER_TOOL, content }]),
        ]),
        SERVER_TOOL,
      );

    const cases: ReadonlyArray<
      readonly [name: string, tool: string, type: string, content: unknown, text: string]
    > = [
      [
        "code execution",
        "code_execution",
        "code_execution_tool_result",
        {
          type: "code_execution_result",
          stdout: "42\n",
          stderr: "warn",
          return_code: 0,
          content: [],
        },
        "Return code: 0\nOutput:\n42\n\nError output:\nwarn",
      ],
      [
        "encrypted code execution",
        "code_execution",
        "code_execution_tool_result",
        {
          type: "encrypted_code_execution_result",
          encrypted_stdout: "ZW5jcnlwdGVk",
          stderr: "",
          return_code: 0,
          content: [],
        },
        "Return code: 0\nThe output is encrypted.",
      ],
      [
        "bash code execution",
        "bash_code_execution",
        "bash_code_execution_tool_result",
        {
          type: "bash_code_execution_result",
          stdout: "hi",
          stderr: "",
          return_code: 0,
          content: [],
        },
        "Return code: 0\nOutput:\nhi",
      ],
      [
        "text editor view",
        "text_editor_code_execution",
        "text_editor_code_execution_tool_result",
        {
          type: "text_editor_code_execution_view_result",
          content: "line one",
          file_type: "text",
          num_lines: 1,
          start_line: 1,
          total_lines: 1,
        },
        "line one",
      ],
      [
        "text editor create",
        "text_editor_code_execution",
        "text_editor_code_execution_tool_result",
        { type: "text_editor_code_execution_create_result", is_file_update: false },
        "The file was created.",
      ],
      [
        "text editor replace",
        "text_editor_code_execution",
        "text_editor_code_execution_tool_result",
        {
          type: "text_editor_code_execution_str_replace_result",
          lines: ["-old", "+new"],
          new_lines: 1,
          new_start: 3,
          old_lines: 1,
          old_start: 3,
        },
        "-old\n+new",
      ],
      [
        "tool search",
        "tool_search_tool_regex",
        "tool_search_tool_result",
        {
          type: "tool_search_tool_search_result",
          tool_references: [
            { type: "tool_reference", tool_name: "get_weather" },
            { type: "tool_reference", tool_name: "get_time" },
          ],
        },
        "Found tools: get_weather, get_time",
      ],
      [
        "advisor",
        "advisor",
        "advisor_tool_result",
        { type: "advisor_result", stop_reason: "end_turn", text: "Take the smaller step." },
        "Take the smaller step.",
      ],
      [
        "redacted advisor",
        "advisor",
        "advisor_tool_result",
        { type: "advisor_redacted_result", stop_reason: null, encrypted_content: "abc" },
        "The advice is encrypted.",
      ],
    ];
    for (const [name, tool, type, content, text] of cases) {
      expect(complete(tool, content, type), `success: ${name}`).toEqual({
        status: "completed",
        detail: { content: text },
      });
    }

    const failedRuns: ReadonlyArray<
      readonly [name: string, tool: string, type: string, content: unknown, text: string]
    > = [
      [
        "code execution",
        "code_execution",
        "code_execution_tool_result",
        {
          type: "code_execution_result",
          stdout: "partial",
          stderr: "boom",
          return_code: 2,
          content: [],
        },
        "Return code: 2\nOutput:\npartial\nError output:\nboom",
      ],
      [
        "encrypted code execution",
        "code_execution",
        "code_execution_tool_result",
        {
          type: "encrypted_code_execution_result",
          encrypted_stdout: "ZW5jcnlwdGVk",
          stderr: "",
          return_code: 1,
          content: [],
        },
        "Return code: 1\nThe output is encrypted.",
      ],
      [
        "bash code execution",
        "bash_code_execution",
        "bash_code_execution_tool_result",
        {
          type: "bash_code_execution_result",
          stdout: "",
          stderr: "no such file",
          return_code: 127,
          content: [],
        },
        "Return code: 127\nError output:\nno such file",
      ],
    ];
    for (const [name, tool, type, content, text] of failedRuns) {
      expect(complete(tool, content, type), `non-zero: ${name}`).toEqual({
        status: "failed",
        detail: { content: text },
      });
    }

    const errors: ReadonlyArray<
      readonly [name: string, tool: string, type: string, errorType: string, text: string]
    > = [
      [
        "web search",
        "web_search",
        "web_search_tool_result",
        "web_search_tool_result_error",
        "The web search failed: max_uses_exceeded",
      ],
      [
        "web fetch",
        "web_fetch",
        "web_fetch_tool_result",
        "web_fetch_tool_result_error",
        "The web fetch failed: max_uses_exceeded",
      ],
      [
        "code execution",
        "code_execution",
        "code_execution_tool_result",
        "code_execution_tool_result_error",
        "The code execution failed: max_uses_exceeded",
      ],
      [
        "advisor",
        "advisor",
        "advisor_tool_result",
        "advisor_tool_result_error",
        "The advisor failed: max_uses_exceeded",
      ],
    ];
    for (const [name, tool, type, errorType, text] of errors) {
      expect(
        complete(tool, { type: errorType, error_code: "max_uses_exceeded" }, type),
        `error: ${name}`,
      ).toEqual({
        status: "failed",
        detail: { content: text },
      });
    }
  });

  it("handles orphan results, orphan web_fetch results/errors, malformed call blocks, and late own/subagent results", () => {
    // Orphan results for web_search, mcp_tool_result, and user tool_result.
    expect(
      run([
        buildBlocks([
          { type: "web_search_tool_result", tool_use_id: SERVER_TOOL, content: SEARCH_HITS },
        ]),
      ]).map(formatEvent),
      "orphan web_search",
    ).toEqual([
      "turn.started",
      `item.started web_search ${SERVER_TOOL}`,
      `item.completed web_search ${SERVER_TOOL} completed`,
    ]);
    expect(
      run([
        buildBlocks([
          { type: "mcp_tool_result", tool_use_id: MCP_TOOL, content: "ok", is_error: false },
        ]),
      ]).map(formatEvent),
      "orphan mcp_tool_result",
    ).toEqual([
      "turn.started",
      `item.started tool_call ${MCP_TOOL}`,
      `item.completed tool_call ${MCP_TOOL} completed`,
    ]);
    expect(run([TOOL_RESULT]).map(formatEvent), "orphan user tool_result").toEqual([
      "turn.started",
      `item.started tool_call ${TOOL}`,
      `item.completed tool_call ${TOOL} completed`,
      "turn.completed completed",
    ]);

    // Orphan web_fetch success vs error.
    const pageResult = (content: unknown) =>
      buildBlocks([{ type: "web_fetch_tool_result", tool_use_id: SERVER_TOOL, content }]);
    const orphanFetch = run([
      pageResult({
        type: "web_fetch_result",
        url: "https://example.com/a",
        retrieved_at: null,
        content: {
          type: "document",
          title: null,
          citations: null,
          source: { type: "text", media_type: "text/plain", data: "Hello page" },
        },
      }),
    ]);
    expect(listItemEvents(orphanFetch, "item.started", "web_search")[0]?.detail).toEqual({
      name: "web_fetch",
      url: "https://example.com/a",
    });
    expect(readCompleted(orphanFetch, SERVER_TOOL)?.status).toBe("completed");

    const orphanFetchErr = run([
      pageResult({ type: "web_fetch_tool_result_error", error_code: "url_not_accessible" }),
    ]);
    expect(listItemEvents(orphanFetchErr, "item.started", "web_search")).toEqual([]);
    expect(listItemEvents(orphanFetchErr, "item.started", "tool_call")[0]?.detail).toEqual({
      name: "web_fetch",
      kind: "native",
    });
    expect(readCompleted(orphanFetchErr, SERVER_TOOL)).toEqual({
      status: "failed",
      detail: { content: "The web fetch failed: url_not_accessible" },
    });

    // Malformed call block leaves no open tool behind; subsequent result becomes an orphan.
    const { running: badCallState } = buildReportingState();
    const badCallEvents = run(
      [
        buildBlocks([
          { type: "mcp_tool_use", id: MCP_TOOL, name: "list_issues", server_name: null, input: {} },
        ]),
        buildBlocks([
          { type: "mcp_tool_result", tool_use_id: MCP_TOOL, content: "3 issues", is_error: false },
        ]),
      ],
      badCallState,
    );
    expect(badCallState.tools.size).toBe(0);
    expect(listItemEvents(badCallEvents, "item.started", "unknown")).toHaveLength(1);
    expect(
      listItemEvents(badCallEvents, "item.started", "tool_call").map((event) => event.itemId),
    ).toEqual([MCP_TOOL]);
    expect(readCompleted(badCallEvents, MCP_TOOL)).toEqual({
      status: "completed",
      detail: { content: "3 issues" },
    });

    // Late result completes in the turn its call started in without opening a new turn.
    const lateState = buildTestState();
    const lateEvents = run(
      [
        buildBlocks([buildServerToolUse("web_search", { query: "q" })]),
        RESULT,
        buildBlocks([
          { type: "web_search_tool_result", tool_use_id: SERVER_TOOL, content: SEARCH_HITS },
        ]),
      ],
      lateState,
    );
    const lateStart = listItemEvents(lateEvents, "item.started", "web_search")[0];
    const lateEnd = listItemEvents(lateEvents, "item.completed", "web_search")[0];
    expect(lateEnd?.turnId).toBe(lateStart?.turnId);
    expect(lateEvents.filter((event) => event._tag === "turn.started")).toHaveLength(1);
    expect(lateState.turnId).toBeUndefined();

    // Subagent's late result completes as the subagent's in its starting turn.
    const subLateEvents = run([
      buildTaskStarted(SUBAGENT, AGENT_CALL),
      {
        ...buildBlocks([buildServerToolUse("web_search", { query: "q" })]),
        parent_tool_use_id: AGENT_CALL,
      },
      {
        ...buildBlocks([
          { type: "web_search_tool_result", tool_use_id: SERVER_TOOL, content: SEARCH_HITS },
        ]),
        parent_tool_use_id: AGENT_CALL,
      },
    ]);
    const subStart = listItemEvents(subLateEvents, "item.started", "web_search")[0];
    const subEnd = listItemEvents(subLateEvents, "item.completed", "web_search")[0];
    expect(subStart?.subagentId).toBe(SUBAGENT);
    expect(subEnd?.subagentId).toBe(SUBAGENT);
    expect(subEnd?.turnId).toBe(subStart?.turnId);
  });

  it("fails running calls and labels orphan results as unknown for unreadable result shapes", () => {
    const unreadable: ReadonlyArray<readonly [name: string, type: string, content: unknown]> = [
      [
        "a text editor result of an unknown type",
        "text_editor_code_execution_tool_result",
        { type: "text_editor_code_execution_delete_result" },
      ],
      [
        "a text editor view without text",
        "text_editor_code_execution_tool_result",
        { type: "text_editor_code_execution_view_result" },
      ],
      [
        "a text editor create without the file update flag",
        "text_editor_code_execution_tool_result",
        { type: "text_editor_code_execution_create_result" },
      ],
      [
        "a text editor create whose file update flag is a string",
        "text_editor_code_execution_tool_result",
        { type: "text_editor_code_execution_create_result", is_file_update: "false" },
      ],
      ["a search hit with no title or URL", "web_search_tool_result", [{}]],
      [
        "a code execution result of an unknown type",
        "code_execution_tool_result",
        { type: "code_execution_tomorrow_result", return_code: 0, stdout: "", stderr: "" },
      ],
      [
        "a code execution result with no return code",
        "code_execution_tool_result",
        { type: "code_execution_result", stdout: "", stderr: "" },
      ],
      [
        "a bash result with no output",
        "bash_code_execution_tool_result",
        { type: "bash_code_execution_result", return_code: 0, stderr: "" },
      ],
      [
        "a fetched page with an unknown source",
        "web_fetch_tool_result",
        {
          type: "web_fetch_result",
          url: "https://example.com/a",
          content: { type: "document", title: null, source: { type: "hologram" } },
        },
      ],
      ["an advisor result of an unknown type", "advisor_tool_result", { type: "advisor_whisper" }],
      ["a tool search with no references", "tool_search_tool_result", { type: "x" }],
      [
        "an error with no error code",
        "web_search_tool_result",
        { type: "web_search_tool_result_error" },
      ],
    ];

    for (const [name, type, content] of unreadable) {
      const { running: withCall, reports: callReports } = buildReportingState();
      const callEvents = run(
        [
          buildBlocks([buildServerToolUse("server_thing", {})]),
          buildBlocks([{ type, tool_use_id: SERVER_TOOL, content }]),
        ],
        withCall,
      );
      expect(readCompleted(callEvents, SERVER_TOOL)?.status, `running call: ${name}`).toBe(
        "failed",
      );
      expect(callReports, `running call: ${name}`).toHaveLength(1);

      const { running: orphan, reports: orphanReports } = buildReportingState();
      const orphanEvents = run(
        [buildBlocks([{ type, tool_use_id: SERVER_TOOL, content }])],
        orphan,
      );
      expect(
        listItemEvents(orphanEvents, "item.started", "unknown"),
        `orphan: ${name}`,
      ).toHaveLength(1);
      expect(
        listItemEvents(orphanEvents, "item.completed", "web_search"),
        `orphan: ${name}`,
      ).toEqual([]);
      expect(
        listItemEvents(orphanEvents, "item.completed", "tool_call"),
        `orphan: ${name}`,
      ).toEqual([]);
      expect(orphanReports, `orphan: ${name}`).toHaveLength(1);
    }
  });

  it("handles dropped/unknown/unreadable content blocks, already-streamed blocks, and local WebFetch/WebSearch", () => {
    // Dropped blocks open no turn.
    const dropState = buildTestState();
    expect(
      run(
        [
          buildBlocks([
            { type: "redacted_thinking", data: "abc" },
            { type: "compaction", content: "summary", encrypted_content: null },
          ]),
        ],
        dropState,
      ),
    ).toEqual([]);
    expect(dropState.turnId).toBeUndefined();

    // container_upload and fallback blocks show as labelled unknown items.
    const { running: knownUnknownState, reports: knownUnknownReports } = buildReportingState();
    const knownUnknownEvents = run(
      [
        buildBlocks([
          { type: "container_upload", file_id: "file_01" },
          {
            type: "fallback",
            from: { model: "claude-a" },
            to: { model: "claude-b" },
            trigger: { type: "refusal" },
          },
        ]),
      ],
      knownUnknownState,
    );
    const knownUnknownLabels = knownUnknownEvents.flatMap((event) =>
      event._tag === "item.started" && event.kind === "unknown"
        ? [Schema.decodeUnknownSync(UnknownItemDetail)(event.detail).label]
        : [],
    );
    expect(knownUnknownLabels).toEqual([
      "claude: assistant/container_upload",
      "claude: assistant/fallback",
    ]);
    expect(knownUnknownReports.map((report) => report.label)).toEqual(knownUnknownLabels);

    // Unknown block type between siblings.
    const { running: siblingState, reports: siblingReports } = buildReportingState();
    const siblingLines = run(
      [
        buildBlocks([
          { type: "text", text: "before" },
          { type: "hologram\u202e", payload: 1 },
          { type: "text", text: "after" },
        ]),
      ],
      siblingState,
    ).map(formatEvent);
    expect(siblingLines.filter((line) => line.startsWith("item.started"))).toHaveLength(3);
    expect(siblingLines.filter((line) => line.startsWith("content.delta"))).toEqual([
      'content.delta assistant_text "before"',
      'content.delta assistant_text "after"',
    ]);
    expect(siblingReports.map((report) => report.label)).toEqual([
      "claude: assistant/hologram\\u{202e}",
    ]);

    // Unreadable block between siblings.
    const { running: unreadState, reports: unreadReports } = buildReportingState();
    const unreadEvents = run(
      [
        buildBlocks([
          { type: "text", text: "before" },
          { type: "web_search_tool_result", tool_use_id: SERVER_TOOL, content: null },
          { type: "text", text: "after" },
        ]),
      ],
      unreadState,
    );
    expect(
      unreadEvents.map(formatEvent).filter((line) => line.startsWith("turn.started")),
    ).toHaveLength(1);
    expect(listItemEvents(unreadEvents, "item.started", "assistant_message")).toHaveLength(2);
    expect(listItemEvents(unreadEvents, "item.started", "unknown")).toHaveLength(1);
    expect(listItemEvents(unreadEvents, "item.started", "web_search")).toEqual([]);
    expect(unreadReports).toHaveLength(1);
    expect(unreadReports[0]?.label).toBe("claude: assistant/web_search_tool_result");
    expect(unreadReports[0]?.error).toBeInstanceOf(Error);

    // Unreadable result for running call fails it instead of adding unknown item.
    const { running: failCallState, reports: failCallReports } = buildReportingState();
    const failCallEvents = run(
      [
        buildBlocks([buildServerToolUse("web_search", { query: "q" })]),
        buildBlocks([{ type: "web_search_tool_result", tool_use_id: SERVER_TOOL, content: null }]),
      ],
      failCallState,
    );
    expect(listItemEvents(failCallEvents, "item.started", "unknown")).toEqual([]);
    expect(readCompleted(failCallEvents, SERVER_TOOL)).toEqual({
      status: "failed",
      detail: {
        content: "The result could not be read (claude: assistant/web_search_tool_result)",
      },
    });
    expect(failCallReports.map((report) => report.label)).toEqual([
      "claude: assistant/web_search_tool_result",
    ]);
    expect(failCallState.tools.has(SERVER_TOOL)).toBe(false);

    // Already-streamed text not repeated, while sibling server tool and streamed server tool appear once.
    const mixedLines = run([
      MESSAGE_START,
      TEXT_START,
      TEXT_DELTA,
      TEXT_STOP,
      buildBlocks([
        { type: "text", text: "ready" },
        buildServerToolUse("web_search", { query: "q" }),
      ]),
    ]).map(formatEvent);
    expect(
      mixedLines.filter((line) => line.startsWith("item.started assistant_message")),
    ).toHaveLength(1);
    expect(mixedLines).toContain(`item.started web_search ${SERVER_TOOL}`);

    const streamedServerLines = run([
      MESSAGE_START,
      buildStreamEvent({
        type: "content_block_start",
        index: 0,
        content_block: { type: "server_tool_use", id: SERVER_TOOL, name: "web_search", input: {} },
      }),
      buildStreamEvent({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"query": "q' },
      }),
      buildStreamEvent({ type: "content_block_stop", index: 0 }),
      buildBlocks([buildServerToolUse("web_search", { query: "q" })]),
      buildBlocks([
        { type: "web_search_tool_result", tool_use_id: SERVER_TOOL, content: SEARCH_HITS },
      ]),
    ]).map(formatEvent);
    expect(streamedServerLines.filter((line) => line.includes("web_search"))).toEqual([
      `item.started web_search ${SERVER_TOOL}`,
      `item.completed web_search ${SERVER_TOOL} completed`,
    ]);

    // Local WebFetch and WebSearch tools.
    const buildLocalWeb = (name: string, input: unknown) => ({
      ...ASSISTANT_TOOL_USE,
      message: {
        ...ASSISTANT_TOOL_USE.message,
        content: [{ type: "tool_use", id: TOOL, name, input }],
      },
    });
    expect(
      listItemEvents(
        run([buildLocalWeb("WebFetch", { url: "https://example.com", prompt: "p" })]),
        "item.started",
        "web_search",
      )[0]?.detail,
    ).toEqual({
      name: "WebFetch",
      input: { url: "https://example.com", prompt: "p" },
      url: "https://example.com",
    });
    expect(
      listItemEvents(
        run([buildLocalWeb("WebSearch", { query: "effect" })]),
        "item.started",
        "web_search",
      )[0]?.detail,
    ).toEqual({
      name: "WebSearch",
      input: { query: "effect" },
      query: "effect",
    });
  });

  it("turns a recorded run with a server web search into one search item with its results", () => {
    const frames = readFileSync(
      new URL("./claude-code-server-tools.fixture.jsonl", import.meta.url),
      "utf8",
    )
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => (JSON.parse(line) as { readonly frame: unknown }).frame);
    const events = run(frames);

    const started = listItemEvents(events, "item.started", "web_search");
    expect(started).toHaveLength(1);
    expect((started[0]?.detail as Record<string, unknown>)["query"]).toBe(
      "effect schema discriminated union",
    );
    const completed = readCompleted(events, "srvtoolu_01ServerSearch0001");
    expect(completed?.status).toBe("completed");
    expect(completed?.detail["content"]).toBe(
      [
        "Schema - Effect Documentation",
        "https://effect.website/docs/schema/introduction/",
        "",
        "Union | Effect Schema",
        "https://effect.website/docs/schema/basic-usage/#unions",
      ].join("\n"),
    );
    expect(
      events.map((event) => event._tag).filter((tag) => tag === "turn.completed"),
    ).toHaveLength(1);
    for (const event of events) expect(() => encode(event)).not.toThrow();
  });
});

describe("the todo list", () => {
  type Status = "pending" | "in_progress" | "completed";
  /** Builds an assistant message with one tool call. `agentCallId` puts it inside a subagent. */
  const buildCall = (
    id: string,
    name: string,
    input: unknown,
    agentCallId: string | null = null,
    messageId = `msg_${id}`,
  ) => ({
    type: "assistant",
    uuid: "4c6485ca-097a-43f5-8709-6865c49705ca",
    session_id: NATIVE,
    parent_tool_use_id: agentCallId,
    message: {
      id: messageId,
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [{ type: "tool_use", id, name, input }],
    },
  });

  /** Builds the user message that answers one call, with Claude's structured result. */
  const buildAnswer = (
    id: string,
    structured: unknown,
    {
      isError = false,
      agentCallId = null,
      content = "ok",
    }: { isError?: boolean; agentCallId?: string | null; content?: unknown } = {},
  ) => ({
    type: "user",
    uuid: "b7aa7458-44c1-4aed-8e9e-bc1f301e8246",
    session_id: NATIVE,
    parent_tool_use_id: agentCallId,
    message: {
      role: "user",
      content: [{ tool_use_id: id, type: "tool_result", content, is_error: isError }],
    },
    tool_use_result: structured,
  });

  const todo = (content: string, status: Status = "pending") => ({
    content,
    status,
    activeForm: `${content}...`,
  });

  /** A TodoWrite call and its answer. */
  const writeTodos = (id: string, todos: ReadonlyArray<ReturnType<typeof todo>>) => [
    buildCall(id, "TodoWrite", { todos }),
    buildAnswer(id, { oldTodos: [], newTodos: todos }),
  ];

  const lastId = (n: number) => `toolu_01TodoCall${String(n).padStart(10, "0")}`;

  /** Lists the todo events as `tag a=pending,b=done` lines, with the item id and the subagent. */
  const listTodoEvents = (events: ReadonlyArray<Event>) =>
    events.flatMap((event) => {
      if (
        (event._tag !== "item.started" &&
          event._tag !== "item.updated" &&
          event._tag !== "item.completed") ||
        event.kind !== "todo_list"
      ) {
        return [];
      }
      const { steps } = event.detail as {
        readonly steps: ReadonlyArray<{ text: string; status: Status }>;
      };
      return [
        `${event._tag} ${event.itemId} ${steps.map((step) => `${step.text}=${step.status}`).join(",")}`,
      ];
    });

  /**
   * Builds a state whose turn the user's input already opened. A turn that a
   * model message opens by itself is dropped when the message shows nothing,
   * and a todo call shows nothing.
   */
  const buildStateInTurn = (resumed = false) => {
    const running = buildTestState(undefined, undefined, () => {}, resumed);
    openTurn(running);
    return running;
  };

  const run = (
    messages: ReadonlyArray<unknown>,
    running = buildStateInTurn(),
  ): ReadonlyArray<Event> =>
    messages.flatMap((message) => normalize(running, message as SDKMessage));

  /** Returns the first tool_call item event with the given tag. */
  const findToolRow = (events: ReadonlyArray<Event>, tag: "item.started" | "item.completed") => {
    for (const event of events) {
      if (event._tag === tag && event.kind === "tool_call") return event;
    }
    return undefined;
  };

  const todoEventTags = (events: ReadonlyArray<Event>) =>
    listTodoEvents(events).map((line) => line.split(" ")[0]);

  it("updates TodoWrite in place within a turn, opens a new item in the next turn, suppresses no-ops, builds from Task tools, and falls back to input on multi-result messages", () => {
    const first = [todo("a", "in_progress"), todo("b")];
    const second = [todo("a", "completed"), todo("b", "in_progress")];
    const third = [todo("a", "completed"), todo("b", "completed")];
    const events = run([
      ...writeTodos(lastId(1), first),
      ...writeTodos(lastId(2), second),
      ...writeTodos(lastId(3), third),
      RESULT,
    ]);
    const lines = listTodoEvents(events);
    const id = lines[0]?.split(" ")[1];
    expect(lines, "in-place updates in one turn").toEqual([
      `item.started ${id} a=in_progress,b=pending`,
      `item.updated ${id} a=completed,b=in_progress`,
      `item.updated ${id} a=completed,b=completed`,
      `item.completed ${id} a=completed,b=completed`,
    ]);
    expect(
      events.some((event) => event._tag === "item.started" && event.kind === "tool_call"),
    ).toBe(false);
    const tags = events.map((event) => `${event._tag}`);
    expect(tags.lastIndexOf("item.completed")).toBeLessThan(tags.indexOf("turn.completed"));

    // Next turn opens a new item when the list changes.
    const nextTurnState = buildStateInTurn();
    const nextTurnEvents = [
      ...run([...writeTodos(lastId(1), [todo("a"), todo("b")]), RESULT], nextTurnState),
      ...openTurn(nextTurnState).events,
      ...run(writeTodos(lastId(2), [todo("a", "completed"), todo("b")]), nextTurnState),
    ];
    const nextTurnLines = listTodoEvents(nextTurnEvents);
    expect(nextTurnLines.map((line) => line.split(" ")[0])).toEqual([
      "item.started",
      "item.completed",
      "item.started",
    ]);
    expect(nextTurnLines[0]?.split(" ")[1]).not.toBe(nextTurnLines[2]?.split(" ")[1]);
    expect(nextTurnLines[2]?.split(" ")[2]).toBe("a=completed,b=pending");

    // No-op TaskUpdate in next turn and identical TodoWrite emit nothing.
    const noopState = buildStateInTurn();
    const noopEvents = [
      ...run(
        [
          buildCall(lastId(1), "TaskList", {}),
          buildAnswer(lastId(1), {
            tasks: [{ id: "1", subject: "a", status: "pending", blockedBy: [] }],
          }),
          RESULT,
        ],
        noopState,
      ),
      ...openTurn(noopState).events,
      ...run(
        [
          buildCall(lastId(2), "TaskUpdate", { taskId: "1", owner: "me" }),
          buildAnswer(lastId(2), { success: true, taskId: "1", updatedFields: ["owner"] }),
        ],
        noopState,
      ),
    ];
    expect(listTodoEvents(noopEvents).map((line) => line.split(" ")[0])).toEqual([
      "item.started",
      "item.completed",
    ]);
    expect(
      todoEventTags(
        run([...writeTodos(lastId(1), [todo("a")]), ...writeTodos(lastId(2), [todo("a")])]),
      ),
    ).toEqual(["item.started"]);

    // Builds from TaskCreate, TaskUpdate, TaskList (unchanged TaskList emits nothing).
    const taskEvents = run([
      buildCall(lastId(1), "TaskCreate", { subject: "a", description: "d" }),
      buildAnswer(lastId(1), { task: { id: "1", subject: "a" } }),
      buildCall(lastId(2), "TaskCreate", { subject: "b", description: "d" }),
      buildAnswer(lastId(2), { task: { id: "2", subject: "b" } }),
      buildCall(lastId(3), "TaskUpdate", { taskId: "1", status: "completed" }),
      buildAnswer(lastId(3), { success: true, taskId: "1", updatedFields: ["status"] }),
      buildCall(lastId(4), "TaskList", {}),
      buildAnswer(lastId(4), {
        tasks: [
          { id: "1", subject: "a", status: "completed", blockedBy: [] },
          { id: "2", subject: "b", status: "pending", blockedBy: [] },
        ],
      }),
    ]);
    const taskLines = listTodoEvents(taskEvents);
    const taskItemId = taskLines[0]?.split(" ")[1];
    expect(taskLines).toEqual([
      `item.started ${taskItemId} a=pending`,
      `item.updated ${taskItemId} a=pending,b=pending`,
      `item.updated ${taskItemId} a=completed,b=pending`,
    ]);

    // Multi-tool-result user message ignores shared structured result and uses call input.
    const multiResultAnswer = {
      ...buildAnswer(lastId(1), { oldTodos: [], newTodos: [todo("from the result")] }),
      message: {
        role: "user",
        content: [
          { tool_use_id: lastId(1), type: "tool_result", content: "ok" },
          { tool_use_id: lastId(2), type: "tool_result", content: "ok" },
        ],
      },
    };
    const multiEvents = run([
      buildCall(lastId(1), "TodoWrite", { todos: [todo("from the input")] }),
      multiResultAnswer,
    ]);
    expect(listTodoEvents(multiEvents)[0]).toContain("from the input=pending");
  });

  it("renders failed todo calls as failed tool rows (with fallback/truncation) and logs post-turn failures", () => {
    const failedEvents = run([
      buildCall(lastId(1), "TodoWrite", { todos: [todo("a")] }),
      buildAnswer(lastId(1), undefined, { isError: true, content: "todos must be a list" }),
    ]);
    const failedLines = failedEvents.map(formatEvent);
    expect(failedLines).toContain(`item.started tool_call ${lastId(1)}`);
    expect(failedLines).toContain(`item.completed tool_call ${lastId(1)} failed`);
    expect(findToolRow(failedEvents, "item.started")?.detail).toEqual({
      name: "TodoWrite",
      input: { todos: [todo("a")] },
      kind: "native",
    });
    expect(findToolRow(failedEvents, "item.completed")?.detail).toEqual({
      content: "todos must be a list",
    });
    expect(listTodoEvents(failedEvents)).toEqual([]);

    // Empty error text falls back to tool name.
    const emptyErrEvents = run([
      buildCall(lastId(1), "TodoWrite", { todos: [todo("a")] }),
      buildAnswer(lastId(1), undefined, { isError: true, content: "" }),
    ]);
    expect(findToolRow(emptyErrEvents, "item.completed")?.detail).toEqual({
      content: "TodoWrite failed",
    });

    // Long TaskUpdate error truncated to MAX_MESSAGE_LENGTH.
    const longErrEvents = run([
      buildCall(lastId(1), "TaskUpdate", { taskId: "9", status: "completed" }),
      buildAnswer(lastId(1), { success: false, error: "e".repeat(MAX_MESSAGE_LENGTH + 500) }),
    ]);
    const longContent = (
      findToolRow(longErrEvents, "item.completed")?.detail as { content: string }
    ).content;
    expect(longContent).toHaveLength(MAX_MESSAGE_LENGTH);
    expect(longContent.endsWith("…")).toBe(true);

    // Failed call answering after turn ended is logged, emitting nothing.
    const { running: lateFailState, reports } = buildReportingState();
    openTurn(lateFailState);
    const lateFailEvents = run(
      [
        buildCall(lastId(1), "TodoWrite", { todos: [todo("a")] }),
        RESULT,
        buildAnswer(lastId(1), undefined, { isError: true, content: "interrupted by the user" }),
      ],
      lateFailState,
    );
    expect(lateFailEvents.filter((event) => event._tag.startsWith("item."))).toEqual([]);
    expect(lateFailEvents.filter((event) => event._tag === "turn.started")).toEqual([]);
    expect(reports.map((report) => report.label)).toEqual([
      "claude: user/tool_result of a failed TodoWrite after its turn ended",
    ]);
    expect(String(reports[0]?.error)).toContain("interrupted by the user");
  });

  it("gates resumed/seeded todo lists until TaskList, keeps model-opened todo turns, and ignores late results", () => {
    // Resumed session hides TaskCreate until TaskList.
    const resumedState = buildStateInTurn(true);
    const resumedCreated = run(
      [
        buildCall(lastId(1), "TaskCreate", { subject: "c", description: "d" }),
        buildAnswer(lastId(1), { task: { id: "3", subject: "c" } }),
      ],
      resumedState,
    );
    expect(listTodoEvents(resumedCreated)).toEqual([]);
    expect(
      resumedCreated.some((event) => event._tag === "item.started" && event.kind === "tool_call"),
    ).toBe(false);
    const resumedListed = run(
      [
        buildCall(lastId(2), "TaskList", {}),
        buildAnswer(lastId(2), {
          tasks: [
            { id: "1", subject: "a", status: "completed", blockedBy: [] },
            { id: "3", subject: "c", status: "pending", blockedBy: [] },
          ],
        }),
      ],
      resumedState,
    );
    expect(listTodoEvents(resumedListed).map((line) => line.split(" ")[0])).toEqual([
      "item.started",
    ]);
    expect(listTodoEvents(resumedListed)[0]).toContain("a=completed,c=pending");

    // Seeded subagent hides TaskCreate until its TaskList, while non-resumed own agent shows immediately.
    const seededState = buildTestState(undefined, [{ subagentId: SUBAGENT, itemId: AGENT_CALL }]);
    openTurn(seededState);
    const inSubagent = { agentCallId: AGENT_CALL };
    expect(
      listTodoEvents(
        run(
          [
            buildTaskStarted(SUBAGENT, AGENT_CALL),
            buildCall(lastId(1), "TaskCreate", { subject: "c", description: "d" }, AGENT_CALL),
            buildAnswer(lastId(1), { task: { id: "3", subject: "c" } }, inSubagent),
          ],
          seededState,
        ),
      ),
    ).toEqual([]);
    const seededSubListed = run(
      [
        buildCall(lastId(2), "TaskList", {}, AGENT_CALL),
        buildAnswer(
          lastId(2),
          { tasks: [{ id: "3", subject: "c", status: "pending", blockedBy: [] }] },
          inSubagent,
        ),
      ],
      seededState,
    );
    expect(listTodoEvents(seededSubListed).map((line) => line.split(" ")[0])).toEqual([
      "item.started",
    ]);
    const ownCreated = run(
      [
        buildCall(lastId(3), "TaskCreate", { subject: "own", description: "d" }),
        buildAnswer(lastId(3), { task: { id: "1", subject: "own" } }),
      ],
      seededState,
    );
    expect(listTodoEvents(ownCreated)[0]).toContain("own=pending");

    // Model-opened turn with only a todo call stays open and shows the list.
    const modelOpened = buildTestState();
    const modelOpenedEvents = run(
      [
        buildCall(lastId(1), "TodoWrite", { todos: [todo("a")] }),
        buildAnswer(lastId(1), { oldTodos: [], newTodos: [todo("a")] }),
      ],
      modelOpened,
    );
    expect(modelOpenedEvents.filter((event) => event._tag === "turn.started")).toHaveLength(1);
    const modelStarted = modelOpenedEvents.find(
      (event) => event._tag === "item.started" && event.kind === "todo_list",
    );
    expect(modelStarted?._tag === "item.started" ? modelStarted.turnId : undefined).toBe(
      modelOpened.turnId,
    );
    expect(listTodoEvents(modelOpenedEvents)).toHaveLength(1);

    // Result arriving after turn ended emits nothing and opens no turn.
    const postTurnState = buildStateInTurn();
    const postTurnEvents = run(
      [
        buildCall(lastId(1), "TodoWrite", { todos: [todo("a")] }),
        RESULT,
        buildAnswer(lastId(1), { oldTodos: [], newTodos: [todo("a")] }),
      ],
      postTurnState,
    );
    expect(listTodoEvents(postTurnEvents)).toEqual([]);
    expect(postTurnEvents.filter((event) => event._tag === "turn.started")).toHaveLength(0);
    expect(postTurnState.turnId).toBeUndefined();

    // Earlier turn's late call does not overwrite later turn's final list.
    const old = [todo("old")];
    const fresh = [todo("fresh", "in_progress")];
    const lateOverwriteState = buildStateInTurn();
    const lateOverwriteEvents = [
      ...run(
        [
          buildCall(lastId(1), "TodoWrite", { todos: old }),
          { ...RESULT, terminal_reason: "aborted_streaming" },
        ],
        lateOverwriteState,
      ),
      ...openTurn(lateOverwriteState).events,
      ...run(writeTodos(lastId(2), fresh), lateOverwriteState),
      ...run([buildAnswer(lastId(1), { oldTodos: [], newTodos: old }), RESULT], lateOverwriteState),
    ];
    const lateOverwriteLines = listTodoEvents(lateOverwriteEvents);
    expect(lateOverwriteLines.map((line) => line.split(" ")[0])).toEqual([
      "item.started",
      "item.completed",
    ]);
    expect(lateOverwriteLines.map((line) => line.split(" ")[2])).toEqual([
      "fresh=in_progress",
      "fresh=in_progress",
    ]);
  });

  it("isolates subagent todo lists from parent, completes before interrupted turn end, and leaves other agents' items open", () => {
    const isoState = buildStateInTurn();
    const isoEvents = run(
      [
        buildCall(AGENT_CALL, "Agent", { description: "d", prompt: "p", subagent_type: "x" }),
        buildTaskStarted(SUBAGENT, AGENT_CALL),
        buildCall(lastId(1), "TodoWrite", { todos: [todo("sub")] }, AGENT_CALL),
        buildAnswer(
          lastId(1),
          { oldTodos: [], newTodos: [todo("sub")] },
          { agentCallId: AGENT_CALL },
        ),
        ...writeTodos(lastId(2), [todo("sub")]),
        buildTaskNotification(SUBAGENT, AGENT_CALL),
        RESULT,
      ],
      isoState,
    );
    const todoEvents = isoEvents.filter(
      (event) =>
        (event._tag === "item.started" || event._tag === "item.completed") &&
        event.kind === "todo_list",
    );
    expect(
      todoEvents.map((event) => `${event._tag} ${"subagentId" in event ? event.subagentId : ""}`),
    ).toEqual([
      `item.started ${SUBAGENT}`,
      "item.started ",
      `item.completed ${SUBAGENT}`,
      "item.completed ",
    ]);

    // Completes before an interrupted turn ends.
    const interruptedEvents = run([
      ...writeTodos(lastId(1), [todo("a", "in_progress")]),
      { ...RESULT, terminal_reason: "aborted_streaming" },
    ]);
    const tags = interruptedEvents.map((event) => event._tag);
    const done = interruptedEvents.findIndex(
      (event) => event._tag === "item.completed" && event.kind === "todo_list",
    );
    expect(done).toBeGreaterThan(-1);
    expect(done).toBeLessThan(tags.indexOf("turn.completed"));

    // Leaves other agents' items open when own agent's turn ends.
    const openOtherState = buildStateInTurn();
    run(
      [
        buildCall(AGENT_CALL, "Agent", { description: "d", prompt: "p", subagent_type: "x" }),
        buildTaskStarted(SUBAGENT, AGENT_CALL),
        buildCall(lastId(1), "TodoWrite", { todos: [todo("sub")] }, AGENT_CALL),
        buildAnswer(
          lastId(1),
          { oldTodos: [], newTodos: [todo("sub")] },
          { agentCallId: AGENT_CALL },
        ),
      ],
      openOtherState,
    );
    expect(listTodoEvents(run([RESULT], openOtherState))).toEqual([]);
    expect(openOtherState.todos.get(SUBAGENT)?.open).toBeDefined();
  });
});

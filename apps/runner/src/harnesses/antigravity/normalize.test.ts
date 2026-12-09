/**
 * Tests the Antigravity normalizer through its functions. The main tests play
 * the recordings of a real `agy` 1.5.15 session (`@hercule/acp/testing`) the way
 * the adapter will: the incoming `session/update` messages go to
 * `normalizeUpdate`, the prompt reply goes to `addPromptUsage` and `closeTurn`,
 * and an approval request asks `describeRequestItem`. The focused tests feed
 * hand-written updates for the cases the recordings do not hold. The tests do
 * not check event ids or timestamps.
 */
import type { SessionUpdate, SessionUpdateNotification, ToolCall } from "@hercule/acp";
import { readRecording, type RecordingName } from "@hercule/acp/testing";
import { MAX_TODO_STEPS, type HarnessEvent } from "@hercule/protocol";
import { describe, expect, it } from "vitest";
import {
  addPromptUsage,
  addSubagentUsage,
  markSubagentUsageIncomplete,
  buildNormalizerState,
  buildProcessEndEvents,
  closeTurn,
  describeRequestItem,
  findLaunchItem,
  findRequestOwner,
  holdTurn,
  makeEventSecretHider,
  markDeclined,
  normalizeUnhandled,
  normalizeUpdate,
  openTurn,
  releaseTurn,
  takeErrorNotice,
  type NormalizerState,
  type RequestItem,
} from "./normalize";
import { buildPlanFilePaths } from "./harness-home";

const SESSION = "0199e0e7-0000-7000-8000-0000000000ff";
const HOME = "/tmp/agy-spike/acctC";

const KNOWN_UPDATES = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "current_mode_update",
  "config_option_update",
]);

/** Builds the notification the connection hands over for the `params` of a `session/update`. */
const buildNotification = (params: {
  sessionId: string;
  update: { sessionUpdate: string };
}): SessionUpdateNotification => ({
  nativeSessionId: params.sessionId,
  update: KNOWN_UPDATES.has(params.update.sessionUpdate)
    ? (params.update as unknown as SessionUpdate)
    : { sessionUpdate: "other", name: params.update.sessionUpdate },
  raw: params,
});

interface Played {
  readonly state: NormalizerState;
  readonly events: HarnessEvent[];
  readonly requests: Array<RequestItem | undefined>;
}

/**
 * Plays a recording through the normalizer as the adapter will. The first
 * prompt opens the turn, and the reply to it ends it: `cancelled` is
 * `interrupted`, anything else `completed`. A deny answer marks the call
 * declined.
 */
const playRecording = (name: RecordingName): Played => {
  const messages = readRecording(name);
  const nativeSessionId = messages
    .map((entry) => (entry.message.result as { sessionId?: string } | undefined)?.sessionId)
    .find((id) => id !== undefined)!;
  const state = buildNormalizerState({
    sessionId: SESSION,
    nativeSessionId,
    planFilePaths: buildPlanFilePaths(HOME, nativeSessionId),
  });
  const events: HarnessEvent[] = [];
  const requests: Array<RequestItem | undefined> = [];
  const callOfRequest = new Map<string | number, string>();
  let opened = false;
  for (const { direction, message } of messages) {
    const params = message.params as never as {
      sessionId: string;
      update: { sessionUpdate: string };
      toolCall?: ToolCall;
    };
    if (direction === "out" && message.method === "session/prompt" && !opened) {
      opened = true;
      holdTurn(state);
      events.push(...openTurn(state, "turn-1"));
    } else if (direction === "in" && message.method === "session/update") {
      events.push(...normalizeUpdate(state, buildNotification(params)));
    } else if (direction === "in" && message.method === "session/request_permission") {
      callOfRequest.set(message.id!, params.toolCall!.toolCallId);
      requests.push(describeRequestItem(state, params.toolCall!.toolCallId, params.toolCall!));
    } else if (direction === "out" && message.id !== undefined && "result" in message) {
      const answer = (message.result as { outcome?: { optionId?: string } }).outcome;
      const callId = callOfRequest.get(message.id);
      if (callId !== undefined && answer?.optionId === "deny") markDeclined(state, callId);
    } else if (
      direction === "in" &&
      message.result !== undefined &&
      "stopReason" in (message.result as object)
    ) {
      const reply = message.result as { stopReason: string; usage?: never };
      events.push(
        ...addPromptUsage(state, reply.usage, "turn-1"),
        ...closeTurn(state, {
          state: reply.stopReason === "cancelled" ? "interrupted" : "completed",
        }),
      );
    }
  }
  return { state, events, requests };
};

type Tagged<Tag extends HarnessEvent["_tag"]> = Extract<HarnessEvent, { _tag: Tag }>;

const only = <Tag extends HarnessEvent["_tag"]>(events: HarnessEvent[], tag: Tag): Tagged<Tag>[] =>
  events.filter((event): event is Tagged<Tag> => event._tag === tag);

const itemsOf = (events: HarnessEvent[], kind: string) =>
  only(events, "item.completed").filter((event) => event.kind === kind);

/** Returns the tags of the events in order, with the item kind for item events. */
const outline = (events: HarnessEvent[]): string[] =>
  events.map((event) => ("kind" in event ? `${event._tag} ${event.kind}` : event._tag));

const buildToolStart = (call: ToolCall): SessionUpdateNotification => ({
  nativeSessionId: "n",
  update: { sessionUpdate: "tool_call", ...call },
  raw: { start: call.toolCallId },
});

const buildToolUpdate = (call: ToolCall): SessionUpdateNotification => ({
  nativeSessionId: "n",
  update: { sessionUpdate: "tool_call_update", ...call },
  raw: { update: call.toolCallId },
});

const buildChunk = (
  text: string,
  kind: "agent_message_chunk" | "agent_thought_chunk" = "agent_message_chunk",
): SessionUpdateNotification => ({
  nativeSessionId: "n",
  update: { sessionUpdate: kind, content: { type: "text", text } },
  raw: { chunk: text },
});

const buildOther = (name: string): SessionUpdateNotification => ({
  nativeSessionId: "n",
  update: { sessionUpdate: "other", name },
  raw: { other: name },
});

const freshState = () =>
  buildNormalizerState({
    sessionId: SESSION,
    nativeSessionId: "native-1",
    planFilePaths: buildPlanFilePaths("/b", "native-1"),
  });

const runCall = (id: string, command = "ls") => ({
  toolCallId: id,
  name: "run_command",
  kind: "execute",
  rawInput: { CommandLine: command },
});

describe("the edit-shell recording", () => {
  it("normalizes turns, usage, tool items, approvals, and closing message from edit-shell", () => {
    const { events, requests } = playRecording("edit-shell");

    expect(events[0]).toMatchObject({ _tag: "turn.started", turnId: "turn-1" });
    expect(events.at(-1)).toMatchObject({
      _tag: "turn.completed",
      state: "completed",
      usage: { inputTokens: 21453, outputTokens: 935, cacheReadTokens: 40912, cacheWriteTokens: 0 },
    });
    expect(only(events, "turn.started")).toHaveLength(1);
    expect(only(events, "session.usage.updated")).toMatchObject([
      {
        usage: {
          inputTokens: 21453,
          outputTokens: 935,
          cacheReadTokens: 40912,
          cacheWriteTokens: 0,
        },
      },
    ]);

    const started = only(events, "item.started");
    const completed = only(events, "item.completed");
    expect(started.filter((e) => e.kind !== "assistant_message")).toHaveLength(5);
    for (const item of started) {
      expect(completed.filter((c) => c.itemId === item.itemId)).toHaveLength(1);
    }
    expect(started[0]).toMatchObject({
      kind: "file_read",
      itemId: "call_986309674396058287",
      detail: { path: "/tmp/agy-spike/rec/w-edit-shell/notes.txt" },
      harnessRefs: { toolCallId: "call_986309674396058287" },
      raw: { source: "antigravity.acp.message" },
    });
    expect(started[0]!.harnessRefs?.["nativeSessionId"]).toBe(
      "54f853ac-6b2b-4622-bca4-16ec1cca394c",
    );

    expect(itemsOf(events, "file_change").map((e) => [e.status, e.detail])).toEqual([
      ["completed", { path: "/tmp/agy-spike/rec/w-edit-shell/notes.txt" }],
      ["completed", { path: "/tmp/agy-spike/rec/w-edit-shell/hello.txt" }],
    ]);

    const [ls] = itemsOf(events, "command_execution");
    expect(ls).toMatchObject({
      status: "completed",
      detail: {
        command: "ls -la && cat hello.txt",
        description: "List directory and print hello.txt",
        exitCode: 0,
      },
    });
    const content = (ls!.detail as { content: string }).content;
    expect(content.startsWith("total 24\ndrwxr-xr-x@")).toBe(true);
    expect(content.endsWith("\nhi")).toBe(true);
    expect(content).not.toContain("Created At");
    expect(content).not.toContain("\r");

    expect(requests.map((r) => r?.description.kind)).toEqual([
      "file_change_approval",
      "file_change_approval",
      "command_approval",
      "command_approval",
    ]);
    expect(requests[2]).toMatchObject({
      turnId: "turn-1",
      itemId: "call_3065961999687177868",
      description: { detail: { command: "ls -la && cat hello.txt" } },
    });

    const messages = itemsOf(events, "assistant_message");
    expect(messages).toHaveLength(1);
    const deltas = only(events, "content.delta").filter((d) => d.itemId === messages[0]!.itemId);
    expect(deltas.every((d) => d.streamKind === "assistant_text")).toBe(true);
    expect(deltas.map((d) => d.delta).join("")).toMatch(
      /^I read \[notes\.txt\].*notes\.txt#L3\)\.$/,
    );
  });
});

describe("the cancel recording", () => {
  it("ends the turn interrupted, joins message chunks before turn end, and fails the command on its late update", () => {
    const { events } = playRecording("cancel");
    const turnEnd = events.findIndex((e) => e._tag === "turn.completed");

    expect(events[turnEnd]).toMatchObject({ state: "interrupted", usage: { outputTokens: 532 } });
    const completed = itemsOf(events, "command_execution");
    expect(completed).toHaveLength(1);
    expect(events.indexOf(completed[0]!)).toBeGreaterThan(turnEnd);
    expect(completed[0]).toMatchObject({
      status: "failed",
      turnId: "turn-1",
      detail: { command: "sleep 90 && echo done" },
    });
    expect(only(events, "turn.started")).toHaveLength(1);

    const message = itemsOf(events, "assistant_message");
    expect(message).toHaveLength(1);
    expect(events.indexOf(message[0]!)).toBeLessThan(turnEnd);
  });
});

describe("the subagent recording", () => {
  it("normalizes subagent launch item, split messages, complete usage, and launch item lookup", () => {
    const { state, events } = playRecording("subagent");

    const launched = itemsOf(events, "subagent");
    expect(launched).toMatchObject([
      {
        status: "completed",
        detail: { description: expect.stringContaining("Notes") as unknown, subagentIds: [] },
      },
    ]);
    expect(itemsOf(events, "assistant_message")).toHaveLength(2);
    const [update] = only(events, "session.usage.updated");
    expect(update).toMatchObject({ usage: { inputTokens: 15385, outputTokens: 783 } });
    expect(update).not.toHaveProperty("usageReport");

    const toolCallId = launched[0]!.harnessRefs!.toolCallId!;
    expect(findLaunchItem(state, toolCallId)).toBe(launched[0]!.itemId);
    expect(findLaunchItem(state, "unknown-call")).toBeUndefined();
  });
});

describe("the todo, plan-mode, websearch, and deny2 recordings", () => {
  it("normalizes todo_list updates beside task.md file_changes, plan-mode, websearch, and declined calls", () => {
    const todo = playRecording("todo").events;
    const lists = only(todo, "item.started")
      .concat(only(todo, "item.updated") as never)
      .filter((e) => e.kind === "todo_list");
    expect(outline(todo).filter((line) => line.includes("todo_list"))).toEqual([
      "item.started todo_list",
      "item.updated todo_list",
      "item.updated todo_list",
      "item.completed todo_list",
    ]);
    expect(lists).toHaveLength(3);
    const [started, first, second] = todo.filter(
      (e) => "kind" in e && e.kind === "todo_list" && e._tag !== "item.completed",
    );
    expect(started).toMatchObject({
      detail: {
        steps: [
          { text: "read package.json", status: "pending" },
          { text: "read notes.txt", status: "pending" },
          { text: "summarise", status: "pending" },
        ],
      },
    });
    expect(first).toMatchObject({
      detail: {
        steps: [{ status: "completed" }, { status: "in_progress" }, { status: "pending" }],
      },
    });
    expect(second).toMatchObject({
      detail: {
        steps: [{ status: "completed" }, { status: "completed" }, { status: "completed" }],
      },
    });
    const names = outline(todo);
    expect(names.at(-2)).toBe("item.completed todo_list");
    expect(names.at(-1)).toBe("turn.completed");
    expect(itemsOf(todo, "file_change")).toHaveLength(3);

    const planEvents = playRecording("plan-mode").events;
    const [plan] = itemsOf(planEvents, "plan");
    expect((plan!.detail as { content: string }).content).toMatch(/^# Add LICENSE/);
    expect(itemsOf(planEvents, "file_change")).toHaveLength(1);
    expect(outline(planEvents).filter((line) => line.includes("todo_list"))).toEqual([]);

    expect(itemsOf(playRecording("websearch").events, "web_search")).toMatchObject([
      { detail: { query: "Bun JavaScript runtime latest stable release version" } },
    ]);
    const wsState = freshState();
    openTurn(wsState, "t");
    expect(
      normalizeUpdate(
        wsState,
        buildToolStart({
          toolCallId: "s1",
          name: "search_web",
          rawInput: { query: "bun", domain: "bun.sh" },
        }),
      ),
    ).toMatchObject([{ kind: "web_search", detail: { query: "bun site:bun.sh" } }]);

    expect(itemsOf(playRecording("deny2").events, "command_execution")).toMatchObject([
      { status: "declined" },
    ]);
    const failState = freshState();
    holdTurn(failState);
    openTurn(failState, "t");
    normalizeUpdate(failState, buildToolStart(runCall("c1")));
    expect(
      normalizeUpdate(failState, buildToolUpdate({ ...runCall("c1"), status: "failed" })),
    ).toMatchObject([{ _tag: "item.completed", status: "failed" }]);
  });
});

describe("a text item whose first chunk holds the start of the token", () => {
  it("carries none of the chunk in its start event", () => {
    const secret = "sess-tok-7f3a91c2e8";
    const hide = makeEventSecretHider(secret);
    const state = freshState();
    openTurn(state, "t");
    const events = [
      ...normalizeUpdate(state, buildChunk(`Bearer ${secret.slice(0, -1)}`)),
      ...normalizeUpdate(state, buildChunk(secret.slice(-1))),
    ].flatMap((event) => hide([event]));
    expect(JSON.stringify(events)).not.toContain(secret.slice(0, 8));
  });
});

describe("a call the pre-tool hook denied", () => {
  const buildDeniedUpdate = (call: ToolCall, reason: string): SessionUpdateNotification =>
    buildToolUpdate({
      ...call,
      status: "failed",
      rawOutput: reason,
      content: [{ type: "content", content: { type: "text", text: reason } }],
    });
  const WRITE = {
    toolCallId: "call_4241516389100288659",
    name: "write_file",
    kind: "edit",
    title: "File hello.txt",
    locations: [{ path: "/w/hello.txt" }],
    rawInput: { Content: "hi", Path: "/w/hello.txt" },
  };
  const RUN = {
    toolCallId: "call_980776587974295514",
    name: "run_command",
    kind: "execute",
    title: "echo hi",
    rawInput: { CommandLine: "echo hi", WaitMsBeforeAsync: 5000, toolSummary: "Echo hi" },
  };
  const REASON = "tool call denied by pre-tool hook: Web search is off in Approval required.";
  const complete = (call: ToolCall, reason = REASON) => {
    const state = freshState();
    openTurn(state, "t");
    normalizeUpdate(state, buildToolStart(call));
    return normalizeUpdate(state, buildDeniedUpdate(call, reason));
  };

  it("shows the denial reason on failed file_change and command_execution items and hides session tokens", () => {
    expect(complete(WRITE)).toMatchObject([
      {
        _tag: "item.completed",
        kind: "file_change",
        status: "failed",
        detail: { content: REASON },
      },
    ]);
    expect(complete(RUN)).toMatchObject([
      {
        _tag: "item.completed",
        kind: "command_execution",
        status: "failed",
        detail: { command: "echo hi", content: REASON },
      },
    ]);

    const secret = "sess-tok-7f3a91c2e8";
    const hide = makeEventSecretHider(secret);
    const events = hide(complete(WRITE, `tool call denied by pre-tool hook: ${secret}`));
    expect(JSON.stringify(events)).not.toContain(secret);
    expect(events).toMatchObject([
      { detail: { content: "tool call denied by pre-tool hook: [hidden]" } },
    ]);
  });
});

describe("tool items", () => {
  const openState = () => {
    const state = freshState();
    openTurn(state, "t1");
    return state;
  };

  it("enforces item lifecycle: idempotent start/end, ignores non-terminal and late updates without splitting open messages, and merges fields", () => {
    const s1 = openState();
    normalizeUpdate(s1, buildToolStart(runCall("c1")));
    expect(normalizeUpdate(s1, buildToolStart(runCall("c1")))).toEqual([]);
    for (const status of ["pending", "in_progress"]) {
      expect(normalizeUpdate(s1, buildToolUpdate({ ...runCall("c1"), status }))).toEqual([]);
    }
    expect(
      normalizeUpdate(s1, buildToolUpdate({ ...runCall("c1"), status: "completed" })),
    ).toHaveLength(1);
    for (const status of ["in_progress", "pending", "completed", "failed"]) {
      expect(normalizeUpdate(s1, buildToolUpdate({ ...runCall("c1"), status }))).toEqual([]);
    }
    expect(normalizeUpdate(s1, buildToolStart(runCall("c1")))).toEqual([]);

    const s2 = openState();
    normalizeUpdate(s2, buildToolStart(runCall("c1")));
    normalizeUpdate(s2, buildToolUpdate({ ...runCall("c1"), status: "completed" }));
    normalizeUpdate(s2, buildChunk("Hello "));
    expect(normalizeUpdate(s2, buildToolUpdate({ ...runCall("c1"), status: "completed" }))).toEqual(
      [],
    );
    expect(outline(normalizeUpdate(s2, buildChunk("world")))).toEqual(["content.delta"]);

    const s3 = freshState();
    openTurn(s3, "t1");
    normalizeUpdate(s3, buildToolStart(runCall("old")));
    closeTurn(s3, { state: "completed" });
    openTurn(s3, "t2");
    const crossTurn = [
      ...normalizeUpdate(s3, buildChunk("Hel")),
      ...normalizeUpdate(s3, buildToolUpdate({ ...runCall("old"), status: "completed" })),
      ...normalizeUpdate(s3, buildChunk("lo")),
      ...closeTurn(s3, { state: "completed" }),
    ];
    expect(
      only(crossTurn, "item.completed").filter((e) => e.kind === "assistant_message"),
    ).toHaveLength(1);
    expect(
      only(crossTurn, "content.delta")
        .map((e) => e.delta)
        .join(""),
    ).toBe("Hello");
    expect(
      only(crossTurn, "item.completed").find((e) => e.kind === "command_execution"),
    ).toMatchObject({ turnId: "t1", status: "completed" });

    const s4 = openState();
    normalizeUpdate(s4, buildToolStart(runCall("c1", "make test")));
    expect(
      normalizeUpdate(
        s4,
        buildToolUpdate({
          toolCallId: "c1",
          status: "completed",
          rawInput: { toolSummary: "Run tests" },
          rawOutput: { output: "ok", exit_code: 0 },
        }),
      )[0],
    ).toMatchObject({ detail: { description: "Run tests", content: "ok", exitCode: 0 } });

    const s5 = openState();
    expect(normalizeUpdate(s5, buildToolUpdate({ toolCallId: "x", status: "failed" }))).toEqual([]);
    expect(
      outline(normalizeUpdate(s5, buildToolUpdate({ ...runCall("y"), status: "completed" }))),
    ).toEqual(["item.started command_execution", "item.completed command_execution"]);
  });

  it("tracks declines, request descriptions/owners, ended-turn completions, and turn-id guarded closes", () => {
    const s1 = openState();
    markDeclined(s1, "never-seen");
    normalizeUpdate(s1, buildToolStart(runCall("c1")));
    normalizeUpdate(s1, buildToolUpdate({ ...runCall("c1"), status: "completed" }));
    markDeclined(s1, "c1");
    expect(s1.declined.size).toBe(0);

    const s2 = openState();
    normalizeUpdate(s2, buildToolStart(runCall("c1", "ls")));
    const snapshot = { toolCallId: "c1", rawInput: { CommandLine: "ls -la" }, title: "x" };
    expect(describeRequestItem(s2, "c1", snapshot)).toMatchObject({
      turnId: "t1",
      itemId: "c1",
      description: { kind: "command_approval", detail: { command: "ls -la" } },
    });
    expect(describeRequestItem(s2, "c1", { toolCallId: "c1" })).toMatchObject({
      description: { detail: { command: "ls" } },
    });
    expect(describeRequestItem(s2, "nope", { toolCallId: "nope" })).toBeUndefined();
    expect(findRequestOwner(s2, "c1")).toEqual({ turnId: "t1", itemId: "c1" });
    expect(findRequestOwner(s2, "nope")).toBeUndefined();

    expect(closeTurn(s2, { state: "interrupted", turnId: "older" })).toEqual([]);
    expect(closeTurn(s2, { state: "interrupted", turnId: "t1" })).toMatchObject([
      { _tag: "turn.completed", turnId: "t1" },
    ]);
    expect(describeRequestItem(s2, "c1", { toolCallId: "c1" })).toBeUndefined();
    expect(findRequestOwner(s2, "c1")).toBeUndefined();
    expect(
      normalizeUpdate(s2, buildToolUpdate({ ...runCall("c1"), status: "failed" })),
    ).toMatchObject([{ _tag: "item.completed", turnId: "t1", status: "failed" }]);
  });
});

describe("text items", () => {
  it("streams deltas, switches with reasoning, splits on tool/usage_update, ignores dropped updates, and closes with turn", () => {
    const s1 = freshState();
    openTurn(s1, "t");
    expect(outline(normalizeUpdate(s1, buildChunk("Hel")))).toEqual([
      "item.started assistant_message",
      "content.delta",
    ]);
    expect(normalizeUpdate(s1, buildChunk("lo"))).toMatchObject([
      { _tag: "content.delta", delta: "lo" },
    ]);
    for (const name of ["available_commands_update", "session_info_update", "user_message_chunk"]) {
      expect(normalizeUpdate(s1, buildOther(name))).toEqual([]);
    }
    expect(normalizeUpdate(s1, buildChunk("!"))).toMatchObject([{ _tag: "content.delta" }]);
    expect(outline(normalizeUpdate(s1, buildToolStart(runCall("c"))))).toEqual([
      "item.completed assistant_message",
      "item.started command_execution",
    ]);

    const s2 = freshState();
    openTurn(s2, "t");
    normalizeUpdate(s2, buildChunk("thinking", "agent_thought_chunk"));
    expect(outline(normalizeUpdate(s2, buildChunk("answer")))).toEqual([
      "item.completed reasoning",
      "item.started assistant_message",
      "content.delta",
    ]);
    expect(outline(normalizeUpdate(s2, buildOther("usage_update")))).toEqual([
      "item.completed assistant_message",
    ]);
    expect(outline(normalizeUpdate(s2, buildChunk("two")))[0]).toBe(
      "item.started assistant_message",
    );
    expect(outline(closeTurn(s2, { state: "failed", error: "boom" }))).toEqual([
      "item.completed assistant_message",
      "turn.completed",
    ]);
  });
});

describe("synthetic turns", () => {
  it("opens and closes synthetic turns for unsolicited text/tool updates, marks usage incomplete, and stays idle during real turns", () => {
    const s1 = freshState();
    const opened = normalizeUpdate(s1, buildChunk("hello"));
    expect(outline(opened)).toEqual([
      "turn.started",
      "session.usage.updated",
      "item.started assistant_message",
      "content.delta",
    ]);
    const closed = normalizeUpdate(s1, buildOther("usage_update"));
    expect(outline(closed)).toEqual(["item.completed assistant_message", "turn.completed"]);
    expect(closed[1]).toMatchObject({
      state: "completed",
      turnId: (opened[0] as { turnId: string }).turnId,
    });
    expect(
      addPromptUsage(s1, { totalTokens: 3, inputTokens: 1, outputTokens: 2 }, "t1"),
    ).toMatchObject([
      { usageReport: { status: "incomplete", counts: { inputTokens: 1, outputTokens: 2 } } },
    ]);

    const s2 = freshState();
    expect(outline(normalizeUpdate(s2, buildToolStart(runCall("c"))))).toEqual([
      "turn.started",
      "session.usage.updated",
      "item.started command_execution",
    ]);
    expect(
      outline(normalizeUpdate(s2, buildToolUpdate({ ...runCall("c"), status: "completed" }))),
    ).toEqual(["item.completed command_execution", "turn.completed"]);

    const s3 = freshState();
    normalizeUpdate(s3, buildToolStart(runCall("a")));
    normalizeUpdate(s3, buildToolStart(runCall("b")));
    expect(
      outline(normalizeUpdate(s3, buildToolUpdate({ ...runCall("a"), status: "completed" }))),
    ).toEqual(["item.completed command_execution"]);

    const s4 = freshState();
    openTurn(s4, "t");
    normalizeUpdate(s4, buildToolStart(runCall("c")));
    expect(
      normalizeUpdate(s4, buildToolUpdate({ ...runCall("c"), status: "completed" })),
    ).toHaveLength(1);
  });
});

describe("holding a turn", () => {
  const holdAndBuffer = () => {
    const state = freshState();
    holdTurn(state);
    expect(normalizeUpdate(state, buildChunk("early"))).toEqual([]);
    expect(normalizeUpdate(state, buildOther("usage_update"))).toEqual([]);
    expect(normalizeUpdate(state, buildChunk("later"))).toEqual([]);
    expect(normalizeUnhandled(state, { method: "x/y", reason: "r", raw: {} })).toEqual([]);
    return state;
  };

  it("buffers updates while held, replays on open/release, passes known-call updates through, and closes open synthetic turns", () => {
    const s1 = holdAndBuffer();
    const opened = openTurn(s1, "t-user");
    expect(outline(opened)).toEqual([
      "turn.started",
      "item.started assistant_message",
      "content.delta",
      "item.completed assistant_message",
      "item.started assistant_message",
      "content.delta",
      "item.completed assistant_message",
      "item.started unknown",
      "item.completed unknown",
    ]);
    expect(only(opened, "item.started").every((e) => e.turnId === "t-user")).toBe(true);

    const s2 = holdAndBuffer();
    const released = releaseTurn(s2);
    expect(only(released, "turn.started")).toHaveLength(2);
    expect(only(released, "turn.completed")).toHaveLength(2);
    expect(released.at(-1)).toMatchObject({ _tag: "turn.completed", state: "completed" });

    const s3 = freshState();
    normalizeUpdate(s3, buildToolStart(runCall("c")));
    closeTurn(s3, { state: "completed" });
    holdTurn(s3);
    expect(normalizeUpdate(s3, buildToolStart(runCall("d")))).toEqual([]);
    expect(
      normalizeUpdate(s3, buildToolUpdate({ ...runCall("c"), status: "completed" })),
    ).toMatchObject([{ _tag: "item.completed", itemId: "c" }]);

    const s4 = freshState();
    normalizeUpdate(s4, buildToolStart(runCall("c")));
    holdTurn(s4);
    expect(outline(openTurn(s4, "t-user"))).toEqual(["turn.completed", "turn.started"]);
  });
});

describe("unknown items", () => {
  it("normalizes unknown updates, unhandled methods with control chars, non-text chunks, synthetic turns, and dropped updates", () => {
    const state = freshState();
    openTurn(state, "t");
    for (const name of ["plan", "brand_new_update"]) {
      expect(normalizeUpdate(state, buildOther(name))).toMatchObject([
        {
          _tag: "item.started",
          kind: "unknown",
          detail: { label: `antigravity: ${name}` },
          raw: { source: "antigravity.acp.message" },
        },
        { _tag: "item.completed", kind: "unknown", status: "completed" },
      ]);
    }
    expect(
      normalizeUnhandled(state, { method: "fs/read\n‮", reason: "r", raw: { a: 1 } })[0],
    ).toMatchObject({ detail: { label: "antigravity: fs/read\\u{a}\\u{202e}" } });

    const image = {
      nativeSessionId: "n",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "image" } },
      raw: {},
    } as SessionUpdateNotification;
    expect(normalizeUpdate(state, image)[0]).toMatchObject({
      detail: { label: "antigravity: agent_message_chunk" },
    });

    for (const name of ["available_commands_update", "session_info_update", "user_message_chunk"]) {
      expect(normalizeUpdate(state, buildOther(name))).toEqual([]);
    }
    for (const update of [
      { sessionUpdate: "current_mode_update", currentModeId: "auto" },
      { sessionUpdate: "config_option_update", configOptions: [] },
    ] as const) {
      expect(normalizeUpdate(state, { nativeSessionId: "n", update, raw: {} })).toEqual([]);
    }

    const s2 = freshState();
    expect(outline(normalizeUpdate(s2, buildOther("plan")))).toEqual([
      "turn.started",
      "session.usage.updated",
      "item.started unknown",
      "item.completed unknown",
      "turn.completed",
    ]);
  });
});

describe("the files of the plan", () => {
  const writeFile = (path: string, text: string | undefined, id = "w1", status = "completed") =>
    buildToolUpdate({
      toolCallId: id,
      name: "write_file",
      kind: "edit",
      status,
      rawInput: { Path: path },
      ...(text === undefined ? {} : { content: [{ type: "diff", path, newText: text }] }),
    });

  const startWrite = (state: NormalizerState, path: string, id = "w1") =>
    normalizeUpdate(
      state,
      buildToolStart({ toolCallId: id, name: "write_file", rawInput: { Path: path } }),
    );

  const TASK = "/b/antigravity-acp/brain/native-1/task.md";

  const write = (
    state: NormalizerState,
    path: string,
    text: string | undefined,
    id = "w1",
    status = "completed",
  ) => {
    startWrite(state, path, id);
    return normalizeUpdate(state, writeFile(path, text, id, status));
  };

  const open = () => {
    const state = freshState();
    openTurn(state, "t");
    return state;
  };

  it("matches plan/task paths (including /private on darwin) and ignores lookalike, failed, diff-less, and ended-turn writes", () => {
    const sLong = open();
    expect(outline(write(sLong, TASK, `- [ ] x${" ".repeat(80_000)}x\n`))).toEqual([
      "item.completed file_change",
      "item.started todo_list",
    ]);

    const sDarwin = buildNormalizerState({
      sessionId: SESSION,
      nativeSessionId: "native-1",
      planFilePaths: buildPlanFilePaths("/tmp/b", "native-1", "darwin"),
    });
    openTurn(sDarwin, "t");
    expect(
      outline(write(sDarwin, "/private/tmp/b/antigravity-acp/brain/native-1/task.md", "- [ ] a\n")),
    ).toEqual(["item.completed file_change", "item.started todo_list"]);

    const sIgnore = open();
    for (const path of [
      "/b/antigravity-acp/brain/other/task.md",
      "/b/antigravity-acp/brain/native-1/notes.md",
      "/b/antigravity-acp/brain/native-1/sub/task.md",
      "/b/antigravity-acp/brain/native-12/task.md",
      "/b/antigravity-acp/brain/native-1/task.md.bak",
    ]) {
      expect(outline(write(sIgnore, path, "- [ ] a\n", path)), path).toEqual([
        "item.completed file_change",
      ]);
    }
    expect(outline(write(sIgnore, TASK, undefined, "a"))).toEqual(["item.completed file_change"]);
    expect(outline(write(sIgnore, TASK, "- [ ] a", "b", "failed"))).toEqual([
      "item.completed file_change",
    ]);
    startWrite(sIgnore, TASK, "late");
    closeTurn(sIgnore, { state: "completed" });
    expect(outline(normalizeUpdate(sIgnore, writeFile(TASK, "- [ ] a", "late")))).toEqual([
      "item.completed file_change",
    ]);
  });

  it("dedupes unchanged todo lists, resets per turn, warns past MAX_TODO_STEPS, completes on interrupt, and emits plan items", () => {
    const s1 = open();
    write(s1, TASK, "# T\n- [ ] a\n- [/] b\n", "w1");
    expect(outline(write(s1, TASK, "# Other title\n- [ ] a\n- [/] b\n", "w2"))).toEqual([
      "item.completed file_change",
    ]);
    expect(write(s1, TASK, "- [x] a\n- [/] b\n  - [ ] c\n- [ ]\n", "w3")[1]).toMatchObject({
      _tag: "item.updated",
      itemId: "t:todo",
      detail: {
        steps: [
          { text: "a", status: "completed" },
          { text: "b", status: "in_progress" },
          { text: "c", status: "pending" },
        ],
      },
    });
    expect(closeTurn(s1, { state: "interrupted" })[0]).toMatchObject({
      kind: "todo_list",
      status: "completed",
      detail: {
        steps: [
          { text: "a", status: "completed" },
          { text: "b", status: "in_progress" },
          { text: "c", status: "pending" },
        ],
      },
    });
    openTurn(s1, "t2");
    expect(write(s1, TASK, "- [ ] a\n", "w4")[1]).toMatchObject({
      _tag: "item.started",
      itemId: "t2:todo",
    });

    const sBound = open();
    write(sBound, TASK, "- [ ] a\n", "w1");
    const many = Array.from(
      { length: MAX_TODO_STEPS + 1 },
      (_, i) => `- [ ] step ${String(i)}`,
    ).join("\n");
    const boundEvents = write(sBound, TASK, many, "w2");
    expect(outline(boundEvents)).toEqual(["item.completed file_change", "runtime.warning"]);
    expect(boundEvents[1]).toMatchObject({
      turnId: "t",
      message: expect.stringContaining(String(MAX_TODO_STEPS + 1)) as unknown,
    });
    expect(outline(closeTurn(sBound, { state: "completed" }))).toEqual([
      "item.completed todo_list",
      "turn.completed",
    ]);

    const sPlan = open();
    const planEvents = write(
      sPlan,
      "/b/antigravity-acp/brain/native-1/implementation_plan.md",
      "# Plan\nDo it",
    );
    expect(planEvents.slice(1)).toMatchObject([
      { _tag: "item.started", kind: "plan" },
      {
        _tag: "item.completed",
        kind: "plan",
        status: "completed",
        detail: { content: "# Plan\nDo it" },
      },
    ]);
  });
});

describe("usage", () => {
  const reply = {
    totalTokens: 99,
    inputTokens: 10,
    outputTokens: 5,
    thoughtTokens: 4,
    cachedReadTokens: 7,
    cachedWriteTokens: 1,
  };

  it("accumulates per-turn and process usage, isolates late replies, and omits usage when none reported", () => {
    const s1 = freshState();
    openTurn(s1, "t1");
    addPromptUsage(s1, reply, "t1");
    addPromptUsage(s1, reply, "t1");
    expect(closeTurn(s1, { state: "completed" }).at(-1)).toMatchObject({
      usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 14, cacheWriteTokens: 2 },
    });
    openTurn(s1, "t2");
    addPromptUsage(s1, reply, "t2");
    expect(closeTurn(s1, { state: "completed" }).at(-1)).toMatchObject({
      usage: { inputTokens: 10 },
    });
    expect(
      addPromptUsage(s1, { totalTokens: 0, inputTokens: 1, outputTokens: 0 }, "t2"),
    ).toMatchObject([{ usage: { inputTokens: 31, outputTokens: 15 } }]);

    const s2 = freshState();
    openTurn(s2, "t1");
    closeTurn(s2, { state: "completed" });
    openTurn(s2, "t2");
    expect(addPromptUsage(s2, reply, "t1")).toMatchObject([{ usage: { inputTokens: 10 } }]);
    expect(closeTurn(s2, { state: "completed" }).at(-1)).not.toHaveProperty("usage");
  });

  it("tracks incomplete usage (missing reply, unsolicited output, subagent gaps) and clamps subagent usage at MAX_SAFE_INTEGER", () => {
    const s1 = freshState();
    expect(addPromptUsage(s1, undefined, "t1")[0]).toMatchObject({
      usageReport: { status: "incomplete" },
    });
    expect(addPromptUsage(s1, reply, "t1")[0]).toMatchObject({
      usageReport: { status: "incomplete", counts: { inputTokens: 10 } },
    });

    const s2 = freshState();
    expect(normalizeUpdate(s2, buildChunk("unasked")).map((e) => e._tag)).toContain(
      "session.usage.updated",
    );
    expect(normalizeUpdate(s2, buildToolStart(runCall("c1"))).map((e) => e._tag)).not.toContain(
      "session.usage.updated",
    );

    const s3 = freshState();
    addPromptUsage(s3, reply, "t1");
    expect(
      addSubagentUsage(s3, { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30 }),
    ).toMatchObject([
      { usage: { inputTokens: 110, outputTokens: 25, cacheReadTokens: 37, cacheWriteTokens: 1 } },
    ]);
    expect(
      addSubagentUsage(s3, { inputTokens: 1, outputTokens: 1, cacheReadTokens: 1 }),
    ).toMatchObject([{ usage: { inputTokens: 111, outputTokens: 26, cacheReadTokens: 38 } }]);
    expect(markSubagentUsageIncomplete(s3)).toMatchObject([
      { usageReport: { status: "incomplete", counts: { inputTokens: 111 } } },
    ]);
    expect(markSubagentUsageIncomplete(s3)).toEqual([]);

    const s4 = freshState();
    const forged = {
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: Number.MAX_SAFE_INTEGER,
      cacheReadTokens: Number.MAX_SAFE_INTEGER,
    };
    addPromptUsage(s4, reply, "t1");
    addSubagentUsage(s4, forged);
    expect(addSubagentUsage(s4, forged)[0]).toMatchObject({
      usage: {
        inputTokens: Number.MAX_SAFE_INTEGER,
        outputTokens: Number.MAX_SAFE_INTEGER,
        cacheReadTokens: Number.MAX_SAFE_INTEGER,
      },
    });
  });
});

describe("buildProcessEndEvents", () => {
  it("fails running items in their own turns, closes synthetic turns, leaves user turns open, and ignores late updates", () => {
    const s1 = freshState();
    openTurn(s1, "t1");
    normalizeUpdate(s1, buildToolStart(runCall("a")));
    closeTurn(s1, { state: "interrupted" });
    normalizeUpdate(s1, buildToolStart(runCall("b")));
    normalizeUpdate(s1, buildChunk("partial"));
    const events = buildProcessEndEvents(s1);
    const completed = only(events, "item.completed");
    expect(
      completed.map((e) => [e.itemId === "a" || e.itemId === "b" ? e.itemId : "text", e.turnId]),
    ).toEqual([
      ["text", expect.any(String)],
      ["a", "t1"],
      ["b", expect.any(String)],
    ]);
    expect(events.at(-1)?._tag).toBe("turn.completed");
    expect(completed.slice(1).map((e) => e.status)).toEqual(["failed", "failed"]);

    const s2 = freshState();
    openTurn(s2, "t1");
    normalizeUpdate(s2, buildToolStart(runCall("a")));
    expect(outline(buildProcessEndEvents(s2))).toEqual(["item.completed command_execution"]);
    expect(normalizeUpdate(s2, buildToolUpdate({ ...runCall("a"), status: "completed" }))).toEqual(
      [],
    );
  });
});

describe("makeEventSecretHider", () => {
  const SECRET = "sess-tok-7f3a91c2e8";
  const fields = { sessionId: "s", turnId: "t1", itemId: "i1" } as never;
  const delta = (text: string, itemId = "i1"): HarnessEvent =>
    ({
      _tag: "content.delta",
      ...(fields as object),
      itemId,
      streamKind: "assistant_text",
      delta: text,
    }) as HarnessEvent;
  const closing = (tag: "item.completed" | "turn.completed" | "session.exited"): HarnessEvent =>
    ({ _tag: tag, ...(fields as object) }) as HarnessEvent;
  const joinEventText = (events: ReadonlyArray<HarnessEvent>): string =>
    events
      .map((event) => (event._tag === "content.delta" ? event.delta : `<${event._tag}>`))
      .join("");

  /** Fails when the text holds 8 consecutive characters of the token. */
  const expectNoRunOfEight = (text: string) => {
    for (let at = 0; at + 8 <= SECRET.length; at += 1) {
      expect(text).not.toContain(SECRET.slice(at, at + 8));
    }
  };

  it("hides tokens split across 2, 3, or character-by-character deltas", () => {
    const publish = (parts: ReadonlyArray<string>): string => {
      const hide = makeEventSecretHider(SECRET);
      const events = [
        ...parts.flatMap((part) => hide([delta(part)])),
        ...hide([closing("item.completed")]),
      ];
      return joinEventText(events);
    };
    for (let first = 1; first < SECRET.length; first += 1) {
      expect(publish([`before ${SECRET.slice(0, first)}`, `${SECRET.slice(first)} after`])).toBe(
        "before [hidden] after<item.completed>",
      );
      for (let second = first + 1; second < SECRET.length; second += 1) {
        const three = publish([
          `before ${SECRET.slice(0, first)}`,
          SECRET.slice(first, second),
          `${SECRET.slice(second)} after`,
        ]);
        expectNoRunOfEight(three);
        expect(three).toBe("before [hidden] after<item.completed>");
      }
    }

    const charByChar = makeEventSecretHider(SECRET);
    expect(
      joinEventText([
        ...[...SECRET].flatMap((c) => charByChar([delta(c)])),
        ...charByChar([closing("item.completed")]),
      ]),
    ).toBe("[hidden]<item.completed>");
  });

  it("flushes <8-char prefixes and hides >=8-char prefixes on closing events, isolates items, and passes other events through", () => {
    for (const tag of ["item.completed", "turn.completed", "session.exited"] as const) {
      for (let length = 1; length < SECRET.length; length += 1) {
        const hide = makeEventSecretHider(SECRET);
        const events = [
          ...hide([delta(`The answer is ${SECRET.slice(0, length)}`)]),
          ...hide([closing(tag)]),
        ];
        const shown = length < 8 ? SECRET.slice(0, length) : "[hidden]";
        expect(joinEventText(events), `${tag}:${length}`).toBe(`The answer is ${shown}<${tag}>`);
      }
    }

    const multi = makeEventSecretHider(SECRET);
    multi([delta(SECRET.slice(0, 3), "i1"), delta(SECRET.slice(0, 9), "i2")]);
    expect(joinEventText(multi([closing("turn.completed")]))).toBe(
      `${SECRET.slice(0, 3)}[hidden]<turn.completed>`,
    );

    const interrupted = makeEventSecretHider(SECRET);
    const state = freshState();
    openTurn(state, "t");
    const events = [
      buildChunk(`text ${SECRET.slice(0, 10)}`),
      buildChunk("thinking", "agent_thought_chunk"),
      buildChunk(SECRET.slice(10)),
    ].flatMap((chunk) => normalizeUpdate(state, chunk).flatMap((event) => interrupted([event])));
    events.push(...interrupted(buildProcessEndEvents(state)));
    const text = JSON.stringify(events);
    expect(text).not.toContain(SECRET.slice(0, 8));
    expect(text).toContain(SECRET.slice(10));

    const otherItem = makeEventSecretHider(SECRET);
    otherItem([delta(SECRET.slice(0, 3), "i1")]);
    expect(
      joinEventText(otherItem([{ ...closing("item.completed"), itemId: "i2" } as HarnessEvent])),
    ).toBe("<item.completed>");

    const passthrough = makeEventSecretHider(SECRET);
    const event = closing("turn.completed");
    expect(passthrough([event])).toEqual([event]);
  });
});

describe("the held error notice", () => {
  const NOTICE = "\n\u26a0 agent executor error: Service Unavailable\n";

  it("holds standalone notices for takeErrorNotice, flushes them on next output/close/new call, and passes through when unsolicited or mid-message", () => {
    const s1 = freshState();
    openTurn(s1, "t");
    expect(normalizeUpdate(s1, buildChunk(NOTICE))).toEqual([]);
    expect(
      only(normalizeUpdate(s1, buildChunk("more")), "content.delta").map((e) => e.delta),
    ).toEqual([NOTICE, "more"]);

    const s2 = freshState();
    openTurn(s2, "t");
    normalizeUpdate(s2, buildChunk(NOTICE));
    expect(takeErrorNotice(s2)).toBe("agent executor error: Service Unavailable");
    expect(takeErrorNotice(s2)).toBeUndefined();
    expect(only(closeTurn(s2, { state: "failed" }), "content.delta")).toEqual([]);

    for (const [label, end] of [
      ["closeTurn", (state: NormalizerState) => closeTurn(state, { state: "completed" })],
      ["buildProcessEndEvents", (state: NormalizerState) => buildProcessEndEvents(state)],
    ] as const) {
      const s = freshState();
      openTurn(s, "t");
      normalizeUpdate(s, buildChunk(NOTICE));
      expect(
        only(end(s), "content.delta").map((e) => e.delta),
        label,
      ).toEqual([NOTICE]);
    }

    const s3 = freshState();
    openTurn(s3, "t");
    normalizeUpdate(s3, buildToolStart({ toolCallId: "c1", name: "search_web" }));
    normalizeUpdate(s3, buildChunk(NOTICE));
    expect(
      only(
        normalizeUpdate(
          s3,
          buildToolUpdate({ toolCallId: "c1", name: "search_web", status: "completed" }),
        ),
        "content.delta",
      ),
    ).toEqual([]);
    expect(takeErrorNotice(s3)).toBe("agent executor error: Service Unavailable");
    normalizeUpdate(s3, buildChunk(NOTICE));
    expect(
      only(
        normalizeUpdate(s3, buildToolStart({ toolCallId: "c2", name: "search_web" })),
        "content.delta",
      ).map((e) => e.delta),
    ).toEqual([NOTICE]);

    const s4 = freshState();
    const unsolicited = normalizeUpdate(s4, buildChunk(NOTICE));
    expect(only(unsolicited, "content.delta").map((e) => e.delta)).toEqual([NOTICE]);
    expect(only(unsolicited, "turn.started")).toHaveLength(1);
    expect(takeErrorNotice(s4)).toBeUndefined();

    const s5 = freshState();
    openTurn(s5, "t");
    normalizeUpdate(s5, buildChunk("Hello"));
    expect(
      only(normalizeUpdate(s5, buildChunk(NOTICE)), "content.delta").map((e) => e.delta),
    ).toEqual([NOTICE]);
    expect(takeErrorNotice(s5)).toBeUndefined();
  });
});

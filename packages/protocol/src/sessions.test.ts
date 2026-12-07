import { describe, expect, it } from "vitest";
import { Effect, Schema } from "effect";
import { AdapterError } from "./adapter-errors";
import { MAX_CATALOG_MODELS } from "./models";
import { MAX_FACT_LENGTH, MAX_MESSAGE_LENGTH } from "./primitives";
import {
  EditedFile,
  GithubTokenAnswer,
  GithubTokenRequest,
  MAX_TODO_STEPS,
  MAX_ANSWERS_LENGTH,
  isAsyncQuestion,
  splitGatewayToolName,
  buildForkCapability,
  readForkHarnessIds,
  ContextCompactionDetail,
  HarnessEvent,
  parseStoredEvent,
  SessionBinding,
  SessionInputResult,
  SessionInterrupt,
  SessionRespondToQuestion,
  SessionRespondToQuestionResult,
  SessionSpec,
  SessionStart,
  SessionStop,
  TodoListDetail,
  WaitDetail,
  ImageGenerationDetail,
  TurnInput,
  UnknownItemDetail,
  type HarnessEvent as Event,
} from "./sessions";

const decode = (
  schema:
    | typeof HarnessEvent
    | typeof SessionSpec
    | typeof SessionBinding
    | typeof SessionStart
    | typeof SessionStop
    | typeof SessionInterrupt,
  input: unknown,
) => Effect.runSyncExit(Schema.decodeUnknownEffect(schema)(input));

/** A copy of `message` without `key`, for asserting a field is required. */
const omitKey = (message: object, key: string) => {
  const copy: Record<string, unknown> = { ...message };
  delete copy[key];
  return copy;
};

const SESSION_ID = "0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c74";

/** The three base fields every event must have. */
const baseFields = {
  eventId: "0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c75",
  sessionId: SESSION_ID,
  at: "2026-09-07T10:00:00.000Z",
} as const;

const spec = {
  providerAccountId: "0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c73",
  workspaceId: null,
  modelSelection: { model: "sonnet", options: { thinking: true, effort: "medium" } },
  accessMode: "approval-required",
  timeouts: { inactivityMs: 1_800_000, absoluteMs: 28_800_000 },
} as const;

const start = {
  _tag: "sessionStart",
  /** The id of the Queued Input row the session starts with. */
  requestId: "0199e0e7-0000-7000-8000-00000000000d",
  sessionId: SESSION_ID,
  input: { text: "fix the login bug" },
  harnessId: "claude-code/claude-code",
  /** A per-machine account: no credential. */
  harnessAccount: {
    providerAccountId: "0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c73",
    harnessHome: "providers/homes/0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c73/claude-code/claude-code",
    modelArgument: "{model}",
    credentialVariables: ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"],
  },
  spec,
  /** The session's own credential for the public API, created for each start. */
  token: "a-session-token",
} as const;

/**
 * One example per member, with the optional keys set on enough of them that
 * every optional field is exercised somewhere.
 */
const events: ReadonlyArray<Event> = [
  { _tag: "session.started", ...baseFields, harnessRefs: { threadId: "abc" } },
  { _tag: "session.exited", ...baseFields, reason: "process_exit" },
  {
    _tag: "subagent.started",
    ...baseFields,
    subagentId: "agent-b",
    parentSubagentId: "agent-a",
    itemId: "toolu_1",
    description: "Find the flaky test",
    agentType: "Explore",
  },
  { _tag: "turn.started", ...baseFields, subagentId: "agent-b", turnId: "t1", model: "sonnet" },
  {
    _tag: "turn.completed",
    ...baseFields,
    turnId: "t1",
    state: "interrupted",
    usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 5, costUsd: 0.02 },
    error: "the user pressed stop",
  },
  { _tag: "item.started", ...baseFields, turnId: "t1", itemId: "i1", kind: "command_execution" },
  {
    _tag: "item.updated",
    ...baseFields,
    turnId: "t1",
    itemId: "i1",
    kind: "command_execution",
    detail: { command: "pnpm test" },
  },
  {
    _tag: "item.completed",
    ...baseFields,
    turnId: "t1",
    itemId: "i1",
    kind: "file_change",
    status: "declined",
    detail: { path: "src/main.ts", nested: [1, null] },
  },
  {
    _tag: "content.delta",
    ...baseFields,
    turnId: "t1",
    itemId: "i1",
    streamKind: "reasoning_text",
    delta: "thinking",
  },
  {
    _tag: "session.usage.updated",
    ...baseFields,
    subagentId: "agent-b",
    usage: { inputTokens: 1, outputTokens: 2, cacheWriteTokens: 3 },
  },
  {
    _tag: "session.usage.updated",
    ...baseFields,
    usageReport: { status: "incomplete", counts: { inputTokens: 0, outputTokens: 0 } },
  },
  {
    _tag: "runtime.warning",
    ...baseFields,
    message: "Sentry needs sign-in",
    mcpServers: [
      { mcpServerId: "01a06d02-0001-7000-8000-000000000001", reason: "needs-sign-in" },
      { mcpServerId: "01a06d02-0002-7000-8000-000000000001", reason: "timed-out" },
    ],
  },
  { _tag: "runtime.notice", ...baseFields, message: "Conversation was cleared" },
  { _tag: "runtime.error", ...baseFields, class: "ContextWindowExceeded", message: "too long" },
  {
    _tag: "request.opened",
    ...baseFields,
    request: {
      requestId: "r1",
      itemId: "i1",
      kind: "command_approval",
      decisions: ["allow", "allow_always", "deny", "cancel"],
      detail: { command: "ls -la" },
    },
  },
  { _tag: "request.resolved", ...baseFields, requestId: "r1", decision: "allow" },
  {
    _tag: "request.resolved",
    ...baseFields,
    requestId: "r1",
    answers: { Storage: "localStorage", Features: ["Sync", "Search"] },
  },
  {
    _tag: "unknown",
    ...baseFields,
    originalType: "turn.paused",
    payload: { _tag: "turn.paused", ...baseFields, turnId: "t1" },
  },
];

/**
 * One detail per request kind: five closed structs in one vocabulary. An
 * approval lists the decisions it accepts; a question takes answers only.
 */
const DENY_OR_CANCEL = ["deny", "cancel"] as const;
const requests = [
  { kind: "command_approval", decisions: DENY_OR_CANCEL, detail: { command: "ls -la" } },
  {
    kind: "file_change_approval",
    decisions: DENY_OR_CANCEL,
    detail: { paths: ["src/main.ts", "src/old.ts"] },
  },
  { kind: "file_read_approval", decisions: DENY_OR_CANCEL, detail: { paths: ["/etc/hosts"] } },
  { kind: "tool_approval", decisions: DENY_OR_CANCEL, detail: { toolName: "WebFetch" } },
  {
    kind: "question",
    detail: {
      questions: [
        {
          question: "Which branch should this land on?",
          header: "Branch",
          options: [
            { label: "main", description: "straight onto the default branch" },
            { label: "a branch", description: "a branch per ticket, as the conventions ask" },
          ],
          multiSelect: false,
        },
      ],
    },
  },
] as const;

/**
 * The tags the arms of `HarnessEvent` decode, the `unknown` arm included. The
 * member that only decodes an event of a tag no arm has is not counted: it has
 * no tag of its own.
 */
const listTags = (schema: unknown): ReadonlyArray<string> => {
  if ((typeof schema !== "object" && typeof schema !== "function") || schema === null) return [];
  if ("fields" in schema) return [(schema.fields as { _tag: { literal: string } })._tag.literal];
  if ("members" in schema) return (schema.members as ReadonlyArray<unknown>).flatMap(listTags);
  return [];
};

describe("the normalized event taxonomy", () => {
  it.each(events)("round-trips $_tag unchanged", (event) => {
    const encoded = Schema.encodeSync(HarnessEvent)(event);
    expect(Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(encoded))).toEqual(event);
  });

  it("has exactly the members the round-trip cases cover", () => {
    expect(listTags(HarnessEvent)).toEqual(events.map((event) => event._tag));
  });

  it.each(requests)("accepts a $kind request with the detail that kind has", (request) => {
    const opened = {
      _tag: "request.opened",
      ...baseFields,
      request: { requestId: "r1", itemId: "i1", ...request },
    };
    expect(Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(opened))).toEqual(opened);
  });

  it("needs the base fields on every member", () => {
    for (const event of events) {
      for (const key of ["eventId", "sessionId", "at"]) {
        expect(decode(HarnessEvent, omitKey(event, key))._tag, `${event._tag} without ${key}`).toBe(
          "Failure",
        );
      }
    }
  });

  it("keeps an unmapped vendor message whole, as an unknown item with its raw", () => {
    const passthrough = {
      _tag: "item.completed",
      ...baseFields,
      turnId: "t1",
      itemId: "i9",
      kind: "unknown",
      status: "completed",
      raw: { source: "claude.sdk.message", payload: { type: "prompt_suggestion", ids: ["a"] } },
    };
    expect(Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(passthrough))).toEqual(
      passthrough,
    );
  });

  it("rejects a kind, a reason, a state or a stream kind outside its vocabulary", () => {
    const item = {
      _tag: "item.started",
      ...baseFields,
      turnId: "t1",
      itemId: "i1",
      kind: "review",
    };
    expect(decode(HarnessEvent, item)._tag).toBe("Failure");
    expect(
      decode(HarnessEvent, { _tag: "session.exited", ...baseFields, reason: "killed" })._tag,
    ).toBe("Failure");
    expect(
      decode(HarnessEvent, { _tag: "turn.completed", ...baseFields, state: "aborted" })._tag,
    ).toBe("Failure");
    expect(
      decode(HarnessEvent, {
        _tag: "content.delta",
        ...baseFields,
        turnId: "t1",
        itemId: "i1",
        streamKind: "reasoning_summary_text",
        delta: "x",
      })._tag,
    ).toBe("Failure");
    expect(decode(HarnessEvent, { _tag: "request.opened", ...baseFields })._tag).toBe("Failure");
    // A detail that belongs to another kind: the kind and its detail are
    // validated as a pair, so a surface that reads the kind can trust the
    // detail.
    expect(
      decode(HarnessEvent, {
        _tag: "request.opened",
        ...baseFields,
        request: {
          requestId: "r1",
          itemId: "i1",
          kind: "command_approval",
          decisions: ["allow"],
          detail: { paths: ["src/main.ts"] },
        },
      })._tag,
    ).toBe("Failure");
  });

  it("accepts one or more structured questions, and rejects a request with none", () => {
    const decodeQuestionRequest = (questions: unknown) =>
      decode(HarnessEvent, {
        _tag: "request.opened",
        ...baseFields,
        request: {
          requestId: "r1",
          itemId: "i1",
          kind: "question",
          detail: { questions },
        },
      })._tag;
    const one = {
      question: "Which database should this use?",
      header: "Database",
      options: [{ label: "SQLite", description: "the one Hercule ships" }],
      multiSelect: false,
    };

    expect(decodeQuestionRequest([one, { ...one, header: "Second" }])).toBe("Success");
    // The questions are the payload, so a request with none is a card with
    // nothing on it; the adapter falls back to something else rather than send
    // it.
    expect(decodeQuestionRequest([])).toBe("Failure");
    // The struct has no vendor extras: the Claude SDK's optional `preview` is
    // dropped when decoding, so what the user sees never depends on which
    // harness asked (ADR 0007).
    const withPreview = {
      _tag: "request.opened",
      ...baseFields,
      request: {
        requestId: "r1",
        itemId: "i1",
        kind: "question",
        detail: {
          questions: [{ ...one, options: [{ label: "SQLite", description: "it", preview: "x" }] }],
        },
      },
    };
    expect(Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(withPreview))).toEqual({
      ...withPreview,
      request: {
        ...withPreview.request,
        detail: {
          questions: [{ ...one, options: [{ label: "SQLite", description: "it" }] }],
        },
      },
    });
    expect(decodeQuestionRequest([omitKey(one, "multiSelect")])).toBe("Failure");
    expect(decodeQuestionRequest([{ ...one, header: "" }])).toBe("Failure");
  });

  it("keeps the async mark on a question request, and accepts options with no description", () => {
    const opened = {
      _tag: "request.opened",
      ...baseFields,
      request: {
        requestId: "r1",
        itemId: "i1",
        kind: "question",
        async: true,
        detail: {
          questions: [
            {
              question: "Should the migration run now?",
              header: "Migration",
              options: [{ label: "Yes" }, { label: "No" }],
              multiSelect: false,
            },
          ],
        },
      },
    };

    expect(Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(opened))).toEqual(opened);
  });

  it("recognizes an async question, and no other request", () => {
    const detail = {
      questions: [{ question: "Q?", header: "Q", options: [], multiSelect: false }],
    } as const;
    const blocking = { requestId: "r1", itemId: "i1", kind: "question", detail } as const;

    expect(isAsyncQuestion({ ...blocking, async: true })).toBe(true);
    expect(isAsyncQuestion(blocking)).toBe(false);
  });

  it("keeps the mark on a question whose answer the harness asked to keep secret", () => {
    const secret = {
      question: "Which token should this use?",
      header: "Token",
      options: [],
      multiSelect: false,
      secret: true,
    };
    const opened = {
      _tag: "request.opened",
      ...baseFields,
      request: { requestId: "r1", itemId: "i1", kind: "question", detail: { questions: [secret] } },
    };

    expect(Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(opened))).toEqual(opened);
  });

  it("requires the turn id on both the start and the completion of a turn", () => {
    for (const tag of ["turn.started", "turn.completed"]) {
      const complete = { _tag: tag, ...baseFields, turnId: "t1", state: "completed" };
      expect(decode(HarnessEvent, complete)._tag, tag).toBe("Success");
      expect(decode(HarnessEvent, omitKey(complete, "turnId"))._tag, tag).toBe("Failure");
    }
  });

  it("accepts a harness message far longer than a fact, and rejects only a document", () => {
    const decodeWarning = (message: string) =>
      decode(HarnessEvent, { _tag: "runtime.warning", ...baseFields, message })._tag;
    // Stack traces arrive here, and a rejected frame costs the runner its
    // socket, so the limit is well above a fact's.
    expect(decodeWarning("x".repeat(MAX_MESSAGE_LENGTH))).toBe("Success");
    expect(decodeWarning("x".repeat(MAX_MESSAGE_LENGTH + 1))).toBe("Failure");
  });

  it("refuses a warning that names an MCP server for a reason nobody defined", () => {
    const warning = (reason: string) =>
      decode(HarnessEvent, {
        _tag: "runtime.warning",
        ...baseFields,
        message: "an MCP server was left out",
        mcpServers: [{ mcpServerId: "01a06d02-0001-7000-8000-000000000001", reason }],
      })._tag;
    expect(warning("harness-unsupported")).toBe("Success");
    expect(warning("not-in-list")).toBe("Success");
    expect(warning("out-of-coffee")).toBe("Failure");
  });

  it("accepts a notice inside a turn and between turns, but not without a message", () => {
    const notice = { _tag: "runtime.notice", ...baseFields, message: "Recalled 2 memories" };
    expect(decode(HarnessEvent, notice)._tag).toBe("Success");
    expect(decode(HarnessEvent, { ...notice, turnId: "t1" })._tag).toBe("Success");
    expect(decode(HarnessEvent, omitKey(notice, "message"))._tag).toBe("Failure");
  });

  it("gives a delta no length limit, because the payload is not a fact about a peer", () => {
    const delta = {
      _tag: "content.delta",
      ...baseFields,
      turnId: "t1",
      itemId: "i1",
      streamKind: "assistant_text",
      delta: "x".repeat(100_000),
    };
    expect(decode(HarnessEvent, delta)._tag).toBe("Success");
  });

  it("rejects a negative or fractional token count", () => {
    const decodeUsage = (value: unknown) =>
      decode(HarnessEvent, {
        _tag: "session.usage.updated",
        ...baseFields,
        usage: { inputTokens: value, outputTokens: 0 },
      })._tag;
    expect(decodeUsage(0)).toBe("Success");
    expect(decodeUsage(-1)).toBe("Failure");
    expect(decodeUsage(1.5)).toBe("Failure");
  });
});

/** One event of each tag that an agent causes, so each can be given a `subagentId`. */
const AGENT_EVENTS = events.filter(
  (event) => !["session.started", "session.exited", "subagent.started"].includes(event._tag),
);

describe("an event whose tag this build does not know", () => {
  const received = {
    _tag: "turn.paused",
    ...baseFields,
    turnId: "t1",
    reason: { nested: [1, null, "x"] },
  };

  it("decodes as an unknown event that keeps the received event whole", () => {
    expect(Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(received))).toEqual({
      _tag: "unknown",
      originalType: "turn.paused",
      payload: received,
      ...baseFields,
    });
  });

  it("takes the subagent from the received event", () => {
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(HarnessEvent)({ ...received, subagentId: "agent-b" }),
    );
    expect(decoded).toMatchObject({ _tag: "unknown", subagentId: "agent-b" });
  });

  it("writes an unknown event as it is, so it reads back the same", () => {
    const unknown = Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(received));
    const encoded = Schema.encodeSync(HarnessEvent)(unknown);
    expect(encoded).toEqual(unknown);
    expect(Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(encoded))).toEqual(unknown);
  });

  it("fails without the fields every event has", () => {
    for (const key of ["eventId", "sessionId", "at"]) {
      expect(decode(HarnessEvent, omitKey(received, key))._tag, key).toBe("Failure");
    }
  });

  it("fails for an event with no string tag", () => {
    expect(decode(HarnessEvent, { ...received, _tag: 7 })._tag).toBe("Failure");
    expect(decode(HarnessEvent, omitKey(received, "_tag"))._tag).toBe("Failure");
  });

  it("fails for a tag that is not a fact, because the UI draws the tag", () => {
    expect(decode(HarnessEvent, { ...received, _tag: "" })._tag).toBe("Failure");
    expect(decode(HarnessEvent, { ...received, _tag: "x".repeat(513) })._tag).toBe("Failure");
    expect(decode(HarnessEvent, { ...received, _tag: "x".repeat(512) })._tag).toBe("Success");
  });

  it("never takes in a malformed event of a tag it knows", () => {
    const exited = { _tag: "session.exited", ...baseFields, reason: "process_exit" };
    expect(decode(HarnessEvent, { ...exited, reason: "killed" })._tag).toBe("Failure");
    expect(decode(HarnessEvent, omitKey(exited, "reason"))._tag).toBe("Failure");
    const turn = { _tag: "turn.completed", ...baseFields, turnId: "t1", state: "completed" };
    expect(decode(HarnessEvent, turn)._tag).toBe("Success");
    expect(decode(HarnessEvent, omitKey(turn, "turnId"))._tag).toBe("Failure");
  });

  it("does not wrap an unknown event a second time", () => {
    const unknown = { _tag: "unknown", ...baseFields, originalType: "turn.paused", payload: 1 };
    expect(Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(unknown))).toEqual(unknown);
    expect(decode(HarnessEvent, omitKey(unknown, "originalType"))._tag).toBe("Failure");
  });
});

describe("parsing an event back from storage", () => {
  it("turns a stored event of a tag this build does not know into the unknown event", () => {
    const stored = { _tag: "turn.paused", ...baseFields, turnId: "t1", subagentId: "agent-b" };
    const read = parseStoredEvent(JSON.stringify(stored));
    expect(read).toEqual(Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(stored)));
    expect(read).toMatchObject({
      _tag: "unknown",
      originalType: "turn.paused",
      payload: stored,
      subagentId: "agent-b",
    });
    // The row can be served: encoding it for a transcript response succeeds.
    expect(Schema.encodeSync(HarnessEvent)(read)).toEqual(read);
  });

  it("returns a stored event of a known tag as parsed, without decoding it", () => {
    // Not a valid `turn.completed` (its state is outside the vocabulary): a
    // decode would reject it, so getting it back proves there was none.
    const stored = {
      _tag: "turn.completed",
      ...baseFields,
      turnId: "t1",
      state: "from-an-older-build",
    };
    expect(parseStoredEvent(JSON.stringify(stored))).toEqual(stored);
  });

  it("returns a stored unknown event as it was stored", () => {
    const stored = events.find((event) => event._tag === "unknown");
    expect(stored).toBeDefined();
    expect(parseStoredEvent(JSON.stringify(stored))).toEqual(stored);
  });
});

describe("an event's subagent", () => {
  it.each(AGENT_EVENTS)("names the subagent a $_tag belongs to", (event) => {
    const attributed = { ...event, subagentId: "agent-b" };
    const decoded = Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(attributed));
    expect(decoded).toEqual(attributed);
  });

  it.each(AGENT_EVENTS)("belongs to the session's own agent when a $_tag names none", (event) => {
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(HarnessEvent)(omitKey(event, "subagentId")),
    );
    expect("subagentId" in decoded).toBe(false);
  });

  it("never attributes the start or the exit of the session's process to a subagent", () => {
    // Both events belong to the process, not to one agent: the field is not
    // part of their shape, so it is dropped on decode.
    for (const event of [events[0], events[1]]) {
      const decoded = Effect.runSync(
        Schema.decodeUnknownEffect(HarnessEvent)({ ...event, subagentId: "agent-b" }),
      );
      expect("subagentId" in decoded, event?._tag).toBe(false);
    }
  });

  it("introduces a subagent with its id alone, every other field being optional", () => {
    const minimal = { _tag: "subagent.started", ...baseFields, subagentId: "agent-b" };
    expect(decode(HarnessEvent, minimal)._tag).toBe("Success");
    expect(decode(HarnessEvent, omitKey(minimal, "subagentId"))._tag).toBe("Failure");
  });

  it("refuses a subagent id with a colon, which would make its live topic ambiguous", () => {
    const turn = { _tag: "turn.started", ...baseFields, turnId: "t1" };
    expect(decode(HarnessEvent, { ...turn, subagentId: "a:b" })._tag).toBe("Failure");
    expect(decode(HarnessEvent, { ...turn, subagentId: "" })._tag).toBe("Failure");
    const started = { _tag: "subagent.started", ...baseFields, subagentId: "agent-b" };
    expect(decode(HarnessEvent, { ...started, subagentId: "a:b" })._tag).toBe("Failure");
    expect(decode(HarnessEvent, { ...started, parentSubagentId: "a:b" })._tag).toBe("Failure");
  });
});

describe("stopping a subagent", () => {
  const interrupt = { _tag: "sessionInterrupt", sessionId: SESSION_ID } as const;

  it("stops all work in the session without a subagent id, and one subagent with it", () => {
    for (const frame of [interrupt, { ...interrupt, subagentId: "agent-b" }]) {
      expect(Effect.runSync(Schema.decodeUnknownEffect(SessionInterrupt)(frame))).toEqual(frame);
    }
  });

  it("refuses a subagent id with a colon", () => {
    expect(decode(SessionInterrupt, { ...interrupt, subagentId: "a:b" })._tag).toBe("Failure");
  });
});

describe("what the controller sends for a session", () => {
  it("round-trips a spec, a binding and an input", () => {
    expect(Effect.runSync(Schema.encodeEffect(SessionSpec)(spec))).toEqual(spec);
    const binding = {
      sessionId: SESSION_ID,
      nativeSessionId: "native-1",
      providerAccountId: "acct-1",
    };
    expect(Effect.runSync(Schema.encodeEffect(SessionBinding)(binding))).toEqual(binding);
    expect(Effect.runSync(Schema.encodeEffect(TurnInput)({ text: "" }))).toEqual({ text: "" });
  });

  it("carries an input's images as references, and refuses a type or a digest it cannot check", () => {
    const image = {
      id: "0199c3f4-1f2a-7c31-9f0e-6d2b8a4e5c80",
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 446_464,
      sha256: "a".repeat(64),
    };
    const decodeInput = (input: unknown) =>
      Effect.runSyncExit(Schema.decodeUnknownEffect(TurnInput)(input))._tag;
    expect(decodeInput({ text: "", attachments: [image] })).toBe("Success");
    expect(decodeInput({ text: "", attachments: [{ ...image, mimeType: "image/svg+xml" }] })).toBe(
      "Failure",
    );
    expect(decodeInput({ text: "", attachments: [{ ...image, sha256: "A".repeat(64) }] })).toBe(
      "Failure",
    );
  });

  it("needs every field of the spec and of the binding", () => {
    for (const key of Object.keys(spec)) {
      expect(decode(SessionSpec, omitKey(spec, key))._tag, key).toBe("Failure");
    }
    expect(
      decode(SessionBinding, { sessionId: SESSION_ID, providerAccountId: "acct-1" })._tag,
    ).toBe("Failure");
  });

  it("turns auto-compaction off, or sets the token limit it compacts at", () => {
    expect(decode(SessionSpec, { ...spec, autoCompaction: false })._tag).toBe("Success");
    for (const tokenLimit of [100_000, 1_000_000]) {
      expect(decode(SessionSpec, { ...spec, autoCompaction: { tokenLimit } })._tag).toBe("Success");
    }
    for (const autoCompaction of [
      true,
      { tokenLimit: 99_999 },
      { tokenLimit: 1_000_001 },
      { tokenLimit: 150_000.5 },
      {},
    ]) {
      expect(decode(SessionSpec, { ...spec, autoCompaction })._tag).toBe("Failure");
    }
  });

  it("requires both timeouts on the spec, so a runner never has to pick one", () => {
    // The runner reads its two time limits from here and has no default of its
    // own, so a spec missing either one is a controller bug the schema rejects.
    expect(decode(SessionSpec, { ...spec, timeouts: { inactivityMs: 1 } })._tag).toBe("Failure");
    expect(decode(SessionSpec, { ...spec, timeouts: { absoluteMs: 1 } })._tag).toBe("Failure");
    expect(
      decode(SessionSpec, { ...spec, timeouts: { inactivityMs: 1, absoluteMs: 2 } })._tag,
    ).toBe("Success");
  });

  it("has an exit reason for each of the runner's time limits", () => {
    // Only the supervisor knows why it stopped a session, so the reason has to
    // exist in the exit event's vocabulary.
    for (const reason of ["inactivity_timeout", "absolute_timeout"]) {
      expect(decode(HarnessEvent, { _tag: "session.exited", ...baseFields, reason })._tag).toBe(
        "Success",
      );
    }
  });

  it("carries the session's known subagents on a resume, each with its item and parent when known", () => {
    const resumed = {
      ...spec,
      continue: {
        nativeSessionId: "native-1",
        mode: "resume",
        subagents: [
          { subagentId: "agent-a", itemId: "toolu_1" },
          { subagentId: "agent-b", parentSubagentId: "agent-a" },
        ],
      },
    } as const;
    expect(Effect.runSync(Schema.decodeUnknownEffect(SessionSpec)(resumed))).toEqual(resumed);
    const forked = { ...spec, continue: { nativeSessionId: "native-1", mode: "fork" } } as const;
    expect(Effect.runSync(Schema.decodeUnknownEffect(SessionSpec)(forked))).toEqual(forked);
  });

  it("returns a saved harness usage report unchanged on a resume", () => {
    const lastUsageReport = {
      source: "codex.app-server.notification",
      payload: {
        threadId: "agent-a",
        tokenUsage: { total: { inputTokens: 10 }, last: { inputTokens: 10 } },
      },
    };
    const resumed = {
      ...spec,
      continue: {
        nativeSessionId: "native-1",
        mode: "resume",
        subagents: [
          {
            subagentId: "agent-a",
            itemId: "toolu_1",
            parentSubagentId: "agent-parent",
            lastUsageReport,
          },
        ],
      },
    };
    expect(Effect.runSync(Schema.decodeUnknownEffect(SessionSpec)(resumed))).toEqual(resumed);
  });

  it("accepts a session without a workspace as an explicit null, never as an absent key", () => {
    expect(decode(SessionSpec, { ...spec, workspaceId: "w1" })._tag).toBe("Success");
    expect(decode(SessionSpec, omitKey(spec, "workspaceId"))._tag).toBe("Failure");
  });

  it("rejects an access mode the vocabulary does not have", () => {
    expect(decode(SessionSpec, { ...spec, accessMode: "yolo" })._tag).toBe("Failure");
  });

  it("rejects a session id that could escape its directory", () => {
    // The runner names the scratch directory of a session without a workspace
    // after this id, and removes that directory when the session exits, so a
    // traversal here would be an `rm -rf` somewhere nobody chose.
    for (const sessionId of ["../../etc", "with/a/slash", ""]) {
      expect(decode(SessionStart, { ...start, sessionId })._tag, sessionId).toBe("Failure");
      expect(decode(SessionStop, { _tag: "sessionStop", sessionId })._tag, sessionId).toBe(
        "Failure",
      );
    }
  });

  it("requires the input every start hands its harness, with the id it is answered under", () => {
    // A start with no input would leave a session running with nothing to do,
    // and a start whose input has no id could never be answered.
    expect(decode(SessionStart, omitKey(start, "input"))._tag).toBe("Failure");
    expect(decode(SessionStart, omitKey(start, "requestId"))._tag).toBe("Failure");
  });

  it("keeps the step key on the input a start carries", () => {
    // The first prompt of an agent step's session rides on its start, so the
    // runner learns the turn is the step's from the start's input.
    const step = {
      runId: "0199e0e7-0000-7000-8000-000000000001",
      stepId: "implement",
      iteration: 1,
    };
    const stepStart = { ...start, input: { ...start.input, step } };
    expect(Effect.runSync(Schema.decodeUnknownEffect(SessionStart)(stepStart))).toEqual(stepStart);
  });

  it("requires a non-empty session token on every start", () => {
    // The token is the session's own credential on the public API, and the
    // frame is the only place its plaintext ever appears: a start without one
    // would leave the agent inside that session unable to reach Hercule at all,
    // and an empty one would be a credential that authenticates nobody.
    expect(decode(SessionStart, start)._tag).toBe("Success");
    expect(decode(SessionStart, omitKey(start, "token"))._tag).toBe("Failure");
    expect(decode(SessionStart, { ...start, token: "" })._tag).toBe("Failure");
  });

  it("carries the GitHub token's Connection and expiry, and refuses an expiry that is not an instant", () => {
    const withToken = {
      ...start,
      ghToken: "ghu_a-token",
      githubConnectionId: "0199e0e7-0000-7000-8000-000000000020",
      ghTokenExpiresAt: "2026-10-26T18:00:00.000Z",
    };
    expect(Effect.runSync(Schema.decodeUnknownEffect(SessionStart)(withToken))).toEqual(withToken);
    // A token without an expiry is a personal access token.
    expect(decode(SessionStart, omitKey(withToken, "ghTokenExpiresAt"))._tag).toBe("Success");
    expect(decode(SessionStart, { ...withToken, ghTokenExpiresAt: "tomorrow" })._tag).toBe(
      "Failure",
    );
  });

  it("accepts the `userMaterial` flag only as true, and a start without it", () => {
    // Only `true` is allowed, so a session that runs isolated has one
    // spelling: no key at all.
    expect(Effect.runSync(Schema.decodeUnknownEffect(SessionStart)(start))).toEqual(start);
    const flagged = { ...start, userMaterial: true };
    expect(Effect.runSync(Schema.decodeUnknownEffect(SessionStart)(flagged))).toEqual(flagged);
    expect(decode(SessionStart, { ...start, userMaterial: false })._tag).toBe("Failure");
  });

  it("carries the catalog models with only what a harness needs, up to a limit", () => {
    const bare = { slug: "acme/free", name: "Acme: Free", imageInput: null };
    const detailed = {
      ...bare,
      contextWindow: 200_000,
      outputLimit: 8_192,
      reasoning: true,
      imageInput: { maxBytes: null },
    };
    const withModels = { ...start, catalogModels: [bare, detailed] };
    expect(Effect.runSync(Schema.decodeUnknownEffect(SessionStart)(withModels))).toEqual(
      withModels,
    );
    // A start without the key is a start that manages no declarations.
    expect(decode(SessionStart, start)._tag).toBe("Success");
    const tooMany = Array.from({ length: MAX_CATALOG_MODELS + 1 }, () => bare);
    expect(decode(SessionStart, { ...start, catalogModels: tooMany })._tag).toBe("Failure");
    expect(
      decode(SessionStart, { ...start, catalogModels: [{ ...bare, contextWindow: 0 }] })._tag,
    ).toBe("Failure");
  });

  it("drops the catalog details of a model declaration instead of carrying them to the runner", () => {
    const catalogModel = {
      slug: "acme/free",
      name: "Acme: Free",
      imageInput: null,
      options: [],
      maker: "Acme",
      inputPrice: 0,
      releasedAt: "2026-10-01T00:00:00.000Z",
      tools: true,
      isDefault: true,
    };
    const decoded = Effect.runSync(
      Schema.decodeUnknownEffect(SessionStart)({ ...start, catalogModels: [catalogModel] }),
    );
    expect(decoded.catalogModels).toEqual([
      { slug: "acme/free", name: "Acme: Free", imageInput: null },
    ]);
  });

  it("rejects a Provider Account id that could escape its directory, on the spec and on the binding", () => {
    // The runner uses this id as a directory name, so a traversal would arrive
    // in a spec.
    expect(decode(SessionSpec, { ...spec, providerAccountId: "../../etc" })._tag).toBe("Failure");
    expect(
      decode(SessionBinding, {
        sessionId: SESSION_ID,
        nativeSessionId: "native-1",
        providerAccountId: "../../etc",
      })._tag,
    ).toBe("Failure");
  });
});

describe("the result of one input", () => {
  const delivered = { _tag: "sessionInputResult", requestId: "r-1", ok: true, delivery: "opened" };
  const refused = (tag: string) => ({
    _tag: "sessionInputResult",
    requestId: "r-1",
    ok: false,
    error: { _tag: tag, message: "Claude Code is not installed on this runner." },
  });
  const decodeResult = (frame: unknown) =>
    Effect.runSyncExit(Schema.decodeUnknownEffect(SessionInputResult)(frame));

  it("round-trips a delivered input with its delivery", () => {
    const decoded = Effect.runSync(Schema.decodeUnknownEffect(SessionInputResult)(delivered));
    expect(Effect.runSync(Schema.encodeEffect(SessionInputResult)(decoded))).toEqual(delivered);
  });

  // Derived from the union, so a new AdapterError class is covered without editing this list.
  it.each(AdapterError.members.map((member) => member.fields._tag.schema.literal))(
    "round-trips a refused input whose error is %s",
    (tag) => {
      const frame = refused(tag);
      const decoded = Effect.runSync(Schema.decodeUnknownEffect(SessionInputResult)(frame));
      expect(Effect.runSync(Schema.encodeEffect(SessionInputResult)(decoded))).toEqual(frame);
    },
  );

  it("does not decode a refused input whose error is AnswerNotDelivered", () => {
    expect(decodeResult(refused("AnswerNotDelivered"))._tag).toBe("Failure");
  });

  it("does not decode a delivered input without its delivery", () => {
    expect(decodeResult(omitKey(delivered, "delivery"))._tag).toBe("Failure");
  });
});

describe("the frames that ask for a session's GitHub token", () => {
  const request = { _tag: "githubTokenRequest", requestId: "r-1", sessionToken: "a-session-token" };
  const granted = { _tag: "githubTokenAnswer", requestId: "r-1", token: "ghu_a-token" };
  const refused = { _tag: "githubTokenAnswer", requestId: "r-1", reason: "needs reconnecting" };
  const decodeAnswer = (input: unknown) =>
    Effect.runSyncExit(Schema.decodeUnknownEffect(GithubTokenAnswer)(input))._tag;

  it("needs a non-empty session token to identify who asks", () => {
    const decodeRequest = (input: unknown) =>
      Effect.runSyncExit(Schema.decodeUnknownEffect(GithubTokenRequest)(input))._tag;
    expect(decodeRequest(request)).toBe("Success");
    expect(decodeRequest({ ...request, sessionToken: "" })).toBe("Failure");
    expect(decodeRequest(omitKey(request, "sessionToken"))).toBe("Failure");
  });

  it("answers with a token, with or without an expiry, or with a reason", () => {
    const expiring = { ...granted, expiresAt: "2026-10-26T18:00:00.000Z" };
    for (const answer of [granted, expiring, refused]) {
      expect(Effect.runSync(Schema.decodeUnknownEffect(GithubTokenAnswer)(answer))).toEqual(answer);
    }
  });

  it("rejects an answer that has both a token and a reason, or neither", () => {
    expect(decodeAnswer({ ...granted, reason: "needs reconnecting" })).toBe("Failure");
    expect(decodeAnswer({ ...refused, token: "ghu_a-token" })).toBe("Failure");
    expect(decodeAnswer({ ...refused, expiresAt: "2026-10-26T18:00:00.000Z" })).toBe("Failure");
    expect(decodeAnswer({ _tag: "githubTokenAnswer", requestId: "r-1" })).toBe("Failure");
  });
});

describe("the frames that answer a Request an agent is parked on", () => {
  it("decodes a frame that answers a question with answers keyed by header", () => {
    // A single-select question is answered with one string, a multi-select
    // question with a list.
    const frame = {
      _tag: "sessionRespondToQuestion",
      sessionId: SESSION_ID,
      requestId: "r1",
      answerId: "a1",
      modelSelection: { model: "gpt-5.5", options: {} },
      answers: { Storage: "localStorage", Features: ["Sync", "Search"] },
    };
    expect(Effect.runSync(Schema.decodeUnknownEffect(SessionRespondToQuestion)(frame))).toEqual(
      frame,
    );
  });

  it("decodes the result of an attempt to answer, with a message only when it failed", () => {
    const decodeResult = (frame: unknown) =>
      Effect.runSync(Schema.decodeUnknownEffect(SessionRespondToQuestionResult)(frame));
    const delivered = { _tag: "sessionRespondToQuestionResult", answerId: "a1", ok: true };
    const failed = {
      _tag: "sessionRespondToQuestionResult",
      answerId: "a1",
      ok: false,
      message: "The agent has stopped, so it did not get your answer.",
    };
    expect(decodeResult(delivered)).toEqual(delivered);
    expect(decodeResult(failed)).toEqual(failed);
  });

  it("refuses an answer that is only spaces", () => {
    const frame = {
      _tag: "sessionRespondToQuestion",
      sessionId: SESSION_ID,
      requestId: "r1",
      answerId: "a1",
      modelSelection: { model: "gpt-5.5", options: {} },
      answers: { Storage: "  " },
    };
    expect(
      Effect.runSyncExit(Schema.decodeUnknownEffect(SessionRespondToQuestion)(frame))._tag,
    ).toBe("Failure");
  });

  it("refuses answers that together hold more characters than the limit, though each fits", () => {
    // Each answer is at most a full message, so only the limit on all of them
    // together, headers included, keeps the frame within what the socket carries.
    const full = "x".repeat(MAX_MESSAGE_LENGTH);
    const buildFrame = (lastLength: number) => ({
      _tag: "sessionRespondToQuestion",
      sessionId: SESSION_ID,
      requestId: "r1",
      answerId: "a1",
      modelSelection: { model: "gpt-5.5", options: {} },
      answers: {
        F: [
          ...Array.from({ length: MAX_ANSWERS_LENGTH / MAX_MESSAGE_LENGTH - 1 }, () => full),
          "x".repeat(lastLength),
        ],
      },
    });
    const decodeFrame = (lastLength: number) =>
      Effect.runSyncExit(
        Schema.decodeUnknownEffect(SessionRespondToQuestion)(buildFrame(lastLength)),
      )._tag;
    // The one-character header and the answers fill the limit exactly.
    expect(decodeFrame(MAX_MESSAGE_LENGTH - 1)).toBe("Success");
    expect(decodeFrame(MAX_MESSAGE_LENGTH)).toBe("Failure");
  });

  it("keeps a header no question could have, so the controller can refuse it by name", () => {
    // A header that is empty or too long can match no question. Dropping it
    // here would accept the rest of the answers as if it had never been sent.
    const frame = {
      _tag: "sessionRespondToQuestion",
      sessionId: SESSION_ID,
      requestId: "r1",
      answerId: "a1",
      modelSelection: { model: "gpt-5.5", options: {} },
      answers: { "": "x", ["h".repeat(600)]: "y", Storage: "localStorage" },
    };
    expect(Effect.runSync(Schema.decodeUnknownEffect(SessionRespondToQuestion)(frame))).toEqual(
      frame,
    );
  });
});

describe("incomplete token accounting", () => {
  it("rejects legacy counts alongside an incomplete report instead of stripping the warning", () => {
    expect(
      decode(HarnessEvent, {
        _tag: "session.usage.updated",
        ...baseFields,
        usage: { inputTokens: 100, outputTokens: 10 },
        usageReport: { status: "incomplete", counts: { inputTokens: 100, outputTokens: 10 } },
      })._tag,
    ).toBe("Failure");
  });
});

it("makes an incomplete transcript event undecodable as a legacy exact event", () => {
  const legacyUsageEvent = Schema.Struct({
    _tag: Schema.Literal("session.usage.updated"),
    usage: Schema.Struct({ inputTokens: Schema.Number, outputTokens: Schema.Number }),
  });
  const incomplete = {
    _tag: "session.usage.updated",
    ...baseFields,
    usageReport: { status: "incomplete", counts: { inputTokens: 100, outputTokens: 10 } },
  };
  expect(() => Schema.decodeUnknownSync(legacyUsageEvent)(incomplete)).toThrow();
});

describe("an edited file", () => {
  const isEditedFile = Schema.is(EditedFile);
  const at = (path: string) => isEditedFile({ resourceId: "r1", path });

  it("accepts a relative path with / separators", () => {
    expect(at("a.ts")).toBe(true);
    expect(at("src/.hidden/a..b.ts")).toBe(true);
    expect(at(`${"a/".repeat(511)}a`)).toBe(true);
  });

  it("rejects an empty path and one over 1,024 characters", () => {
    expect(at("")).toBe(false);
    expect(at("a".repeat(1025))).toBe(false);
  });

  it.each([
    ["a leading slash", "/a.ts"],
    ["a trailing slash", "a/"],
    ["an empty segment", "a//b.ts"],
    ["a . segment", "a/./b.ts"],
    ["a .. segment", "a/../b.ts"],
    ["only ..", ".."],
    ["a backslash", "a\\b.ts"],
    ["a C0 control character", "a\u0000b"],
    ["DEL", "a\u007fb"],
    ["a C1 control character", "a\u0085b"],
    ["a line separator", "a\u2028b"],
    ["a paragraph separator", "a\u2029b"],
    ["a bidirectional override", "a\u202eb.ts"],
    ["a zero-width space", "a\u200bb"],
  ])("rejects a path with %s", (_name, path) => {
    expect(at(path)).toBe(false);
  });
});

describe("the detail of an unknown item", () => {
  const decodeDetail = (input: unknown) =>
    Effect.runSyncExit(Schema.decodeUnknownEffect(UnknownItemDetail)(input))._tag;

  it("holds the label the adapter gave it, and may hold none", () => {
    expect(decodeDetail({ label: "claude: system/foo_bar" })).toBe("Success");
    expect(decodeDetail({})).toBe("Success");
  });

  it("refuses a label that is not text", () => {
    expect(decodeDetail({ label: 7 })).toBe("Failure");
  });
});

describe("an item update", () => {
  const update = {
    _tag: "item.updated",
    ...baseFields,
    turnId: "t1",
    itemId: "i1",
    kind: "todo_list",
    detail: { steps: [{ text: "Run the tests", status: "in_progress" }] },
  };

  it("decodes and keeps the whole detail it carries", () => {
    expect(Effect.runSync(Schema.decodeUnknownEffect(HarnessEvent)(update))).toEqual(update);
  });

  it("is refused without an item id or with a kind outside the vocabulary", () => {
    expect(decode(HarnessEvent, { ...update, itemId: undefined })._tag).toBe("Failure");
    expect(decode(HarnessEvent, { ...update, kind: "checklist" })._tag).toBe("Failure");
  });
});

describe("the detail of a todo list", () => {
  const decodeDetail = (input: unknown) =>
    Effect.runSyncExit(Schema.decodeUnknownEffect(TodoListDetail)(input))._tag;
  const step = { text: "Run the tests", status: "pending" };

  it("accepts steps in each status, and an empty list", () => {
    expect(
      decodeDetail({
        steps: [
          step,
          { text: "Fix the failure", status: "in_progress" },
          { text: "Commit", status: "completed" },
        ],
      }),
    ).toBe("Success");
    expect(decodeDetail({ steps: [] })).toBe("Success");
  });

  it("refuses a status outside the three, a step with no text, and a list that is missing", () => {
    expect(decodeDetail({ steps: [{ ...step, status: "blocked" }] })).toBe("Failure");
    expect(decodeDetail({ steps: [{ ...step, text: "" }] })).toBe("Failure");
    expect(decodeDetail({ steps: [{ status: "pending" }] })).toBe("Failure");
    expect(decodeDetail({})).toBe("Failure");
  });

  it("refuses a step longer than a fact", () => {
    expect(decodeDetail({ steps: [{ ...step, text: "x".repeat(MAX_FACT_LENGTH) }] })).toBe(
      "Success",
    );
    expect(decodeDetail({ steps: [{ ...step, text: "x".repeat(MAX_FACT_LENGTH + 1) }] })).toBe(
      "Failure",
    );
  });

  it("refuses more steps than the limit", () => {
    expect(decodeDetail({ steps: Array.from({ length: MAX_TODO_STEPS }, () => step) })).toBe(
      "Success",
    );
    expect(decodeDetail({ steps: Array.from({ length: MAX_TODO_STEPS + 1 }, () => step) })).toBe(
      "Failure",
    );
  });
});

describe("the detail of a wait", () => {
  const decodeDetail = (input: unknown) =>
    Effect.runSyncExit(Schema.decodeUnknownEffect(WaitDetail)(input))._tag;

  it("accepts a whole number of milliseconds, zero included", () => {
    expect(decodeDetail({ durationMs: 30_000 })).toBe("Success");
    expect(decodeDetail({ durationMs: 0 })).toBe("Success");
  });

  it("refuses a negative or fractional duration, a duration that is not a number, and none", () => {
    expect(decodeDetail({ durationMs: -1 })).toBe("Failure");
    expect(decodeDetail({ durationMs: 1.5 })).toBe("Failure");
    expect(decodeDetail({ durationMs: "30s" })).toBe("Failure");
    expect(decodeDetail({})).toBe("Failure");
  });
});

describe("the detail of an image generation", () => {
  const decodeDetail = (input: unknown) =>
    Effect.runSyncExit(Schema.decodeUnknownEffect(ImageGenerationDetail)(input))._tag;

  it("accepts a path, and also none", () => {
    expect(decodeDetail({ path: "/tmp/hercule/logo.png" })).toBe("Success");
    expect(decodeDetail({})).toBe("Success");
  });

  it("refuses a path that is empty or not text", () => {
    expect(decodeDetail({ path: "" })).toBe("Failure");
    expect(decodeDetail({ path: 7 })).toBe("Failure");
  });
});

describe("the detail of a context compaction", () => {
  const decodeDetail = (input: unknown) =>
    Effect.runSyncExit(Schema.decodeUnknownEffect(ContextCompactionDetail)(input))._tag;

  it("accepts every field, and also none of them", () => {
    expect(
      decodeDetail({ trigger: "auto", tokensBefore: 182_000, tokensAfter: 31_000, summary: "..." }),
    ).toBe("Success");
    expect(decodeDetail({ trigger: "manual" })).toBe("Success");
    expect(decodeDetail({})).toBe("Success");
  });

  it("refuses a negative or fractional token count", () => {
    expect(decodeDetail({ tokensBefore: 0, tokensAfter: 0 })).toBe("Success");
    expect(decodeDetail({ tokensBefore: -1 })).toBe("Failure");
    expect(decodeDetail({ tokensAfter: -1 })).toBe("Failure");
    expect(decodeDetail({ tokensAfter: 1.5 })).toBe("Failure");
  });

  it("refuses a trigger other than auto or manual", () => {
    expect(decodeDetail({ trigger: "scheduled" })).toBe("Failure");
  });

  it("refuses a summary longer than a message", () => {
    expect(decodeDetail({ summary: "x".repeat(MAX_MESSAGE_LENGTH) })).toBe("Success");
    expect(decodeDetail({ summary: "x".repeat(MAX_MESSAGE_LENGTH + 1) })).toBe("Failure");
  });
});

// The cases of a normal name and of a tool name holding `__` are covered
// through the Claude Code and Codex item tests. These are the names the
// gateway never builds.
describe("splitGatewayToolName", () => {
  it.each(["__search_issues", "sentry__"])(
    "returns undefined for %j, which has an empty server part or tool part",
    (name) => {
      expect(splitGatewayToolName(name)).toBeUndefined();
    },
  );
});

describe("readForkHarnessIds", () => {
  it("reads the harnesses a runner forks from its fork capabilities", () => {
    expect(
      readForkHarnessIds([
        "attachments",
        buildForkCapability("antigravity/antigravity"),
        buildForkCapability("codex/codex"),
      ]),
    ).toEqual(["antigravity/antigravity", "codex/codex"]);
  });

  it("gives a runner of a build from before fork capabilities the harnesses that build forks, without Antigravity", () => {
    expect(readForkHarnessIds(["attachments"])).toEqual([
      "claude-code/claude-code",
      "codex/codex",
      "pi/pi",
    ]);
  });
});

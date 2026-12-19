/**
 * Tests `buildThreadBlocks(rows, agent)`, which turns a thread's transcript
 * into the flat list of blocks the desktop draws, and
 * `appendSendingMessages(blocks, sending, rows)`, which adds the messages on their
 * way into the session.
 *
 * The fixtures follow the adapters' real shapes: a user message is an
 * `item.started` and an `item.completed` with the same time and
 * `detail: { text }`, and an assistant message's text arrives only in
 * `content.delta` rows. Times are seconds after 09:00.
 */
import { describe, expect, it } from "vitest";
import {
  appendPromptContext,
  type Input,
  type OpenRequest,
  type Session,
  type Subagent,
  type TranscriptRow,
} from "@hercule/contract";
import { buildSessionAgentState, buildSubagentAgentState, type AgentState } from "./agent-state";
import { collectLatestTurns } from "./transcript";
import {
  appendSendingMessages,
  buildThreadBlocks,
  findBlockIndexAtPosition,
  type ThreadBlock,
} from "./blocks";
import type { McpServerWarningEntry } from "../mcp-servers/fix";
import { describeTurnEnding } from "./turn-divider";
import { describeWorkStretch } from "./work-summary";
import { buildWorkRows } from "./work-rows";

type HarnessEvent = TranscriptRow["event"];
type ItemKind = Extract<HarnessEvent, { _tag: "item.started" }>["kind"];

const START = Date.parse("2026-09-30T09:00:00.000Z");

const buildInstant = (seconds: number): string => new Date(START + seconds * 1000).toISOString();

let position = 0;

const buildRow = (event: HarnessEvent): TranscriptRow => ({
  position: ++position,
  at: event.at,
  event,
});

const buildEnvelope = (seconds: number) => ({
  eventId: `e${position}`,
  sessionId: "s1",
  at: buildInstant(seconds),
});

const buildTurnStarted = (turnId: string, seconds: number, model?: string): TranscriptRow =>
  buildRow({
    _tag: "turn.started",
    ...buildEnvelope(seconds),
    turnId,
    ...(model === undefined ? {} : { model }),
  });

const buildTurnCompleted = (
  turnId: string,
  seconds: number,
  state: "completed" | "failed" | "interrupted" = "completed",
): TranscriptRow => buildRow({ _tag: "turn.completed", ...buildEnvelope(seconds), turnId, state });

const buildUserMessage = (
  turnId: string,
  itemId: string,
  seconds: number,
  text: string,
  steered = false,
): TranscriptRow[] => {
  const detail = { text, ...(steered ? { steered: true } : {}) };
  return [
    buildRow({
      _tag: "item.started",
      ...buildEnvelope(seconds),
      turnId,
      itemId,
      kind: "user_message",
      detail,
    }),
    buildRow({
      _tag: "item.completed",
      ...buildEnvelope(seconds),
      turnId,
      itemId,
      kind: "user_message",
      status: "completed",
      detail,
    }),
  ];
};

const buildItemStarted = (
  turnId: string,
  itemId: string,
  kind: ItemKind,
  seconds: number,
  detail?: unknown,
): TranscriptRow =>
  buildRow({
    _tag: "item.started",
    ...buildEnvelope(seconds),
    turnId,
    itemId,
    kind,
    ...(detail === undefined ? {} : { detail: detail as never }),
  });

const buildItemCompleted = (
  turnId: string,
  itemId: string,
  kind: ItemKind,
  seconds: number,
  status: "completed" | "failed" | "declined" = "completed",
  detail?: unknown,
): TranscriptRow =>
  buildRow({
    _tag: "item.completed",
    ...buildEnvelope(seconds),
    turnId,
    itemId,
    kind,
    status,
    ...(detail === undefined ? {} : { detail: detail as never }),
  });

const buildItemUpdated = (
  turnId: string,
  itemId: string,
  kind: ItemKind,
  seconds: number,
  detail?: unknown,
): TranscriptRow =>
  buildRow({
    _tag: "item.updated",
    ...buildEnvelope(seconds),
    turnId,
    itemId,
    kind,
    ...(detail === undefined ? {} : { detail: detail as never }),
  });

const buildText = (turnId: string, itemId: string, seconds: number, delta: string): TranscriptRow =>
  buildRow({
    _tag: "content.delta",
    ...buildEnvelope(seconds),
    turnId,
    itemId,
    streamKind: "assistant_text",
    delta,
  });

const buildReasoningText = (
  turnId: string,
  itemId: string,
  seconds: number,
  delta: string,
): TranscriptRow =>
  buildRow({
    _tag: "content.delta",
    ...buildEnvelope(seconds),
    turnId,
    itemId,
    streamKind: "reasoning_text",
    delta,
  });

const buildAgentMessage = (
  turnId: string,
  itemId: string,
  seconds: number,
  text: string,
): TranscriptRow[] => [
  buildItemStarted(turnId, itemId, "assistant_message", seconds),
  buildText(turnId, itemId, seconds, text),
  buildItemCompleted(turnId, itemId, "assistant_message", seconds + 1),
];

const buildCommand = (
  turnId: string,
  itemId: string,
  seconds: number,
  endSeconds: number,
): TranscriptRow[] => [
  buildItemStarted(turnId, itemId, "command_execution", seconds, {
    name: "Bash",
    input: { command: "ls" },
  }),
  buildItemCompleted(turnId, itemId, "command_execution", endSeconds),
];

const buildWarning = (
  seconds: number,
  turnId: string | undefined,
  message: string,
  mcpServers?: McpServerWarningEntry[],
): TranscriptRow =>
  buildRow({
    _tag: "runtime.warning",
    ...buildEnvelope(seconds),
    ...(turnId === undefined ? {} : { turnId }),
    message,
    ...(mcpServers === undefined ? {} : { mcpServers }),
  });

const buildRuntimeNotice = (
  seconds: number,
  turnId: string | undefined,
  message: string,
): TranscriptRow =>
  buildRow({
    _tag: "runtime.notice",
    ...buildEnvelope(seconds),
    ...(turnId === undefined ? {} : { turnId }),
    message,
  });

const buildUnknownEvent = (seconds: number, originalType: string): TranscriptRow =>
  buildRow({
    _tag: "unknown",
    ...buildEnvelope(seconds),
    originalType,
    payload: { _tag: originalType },
  });

const buildError = (
  seconds: number,
  turnId: string | undefined,
  errorClass: string,
  message?: string,
): TranscriptRow =>
  buildRow({
    _tag: "runtime.error",
    ...buildEnvelope(seconds),
    ...(turnId === undefined ? {} : { turnId }),
    class: errorClass,
    ...(message === undefined ? {} : { message }),
  });

const REQUEST: OpenRequest = {
  requestId: "r1",
  itemId: "c1",
  kind: "command_approval",
  decisions: ["allow", "deny"],
  detail: { command: "rm -rf build" },
};

const buildRequestOpened = (seconds: number, request: OpenRequest = REQUEST): TranscriptRow =>
  buildRow({ _tag: "request.opened", ...buildEnvelope(seconds), request });

const BASE: Session = {
  id: "s1",
  title: "Fix the login bug",
  kind: "thread",
  role: null,
  status: "idle",
  resumable: false,
  resumeHeld: false,
  toolCalls: 0,
  permissionProfileId: "profile-unrestricted",
  agentId: null,
  conversationId: null,
  runId: null,
  stepId: null,
  providerAccountId: "account-anthropic",
  harnessId: "claude-code/claude-code",
  runnerId: "runner-1",
  workspaceId: null,
  projectId: null,
  requestedAccessMode: "approval-required",
  accessMode: "approval-required",
  nativeSessionId: null,
  modelSelection: { model: "claude-sonnet-5", options: {} },
  parentSessionId: null,
  openRequests: [],
  openPermissionRequests: [],
  createdAt: "2026-09-30T08:59:00.000Z",
  startedAt: "2026-09-30T08:59:01.000Z",
  exitedAt: null,
  lastActivityAt: "2026-09-30T09:00:00.000Z",
  unenforced: [],
  subagentCounts: { total: 0, running: 0 },
  mcpServers: [],
};

const IDLE = BASE;
const BUSY: Session = { ...BASE, status: "busy" };

const listKeys = (blocks: readonly ThreadBlock[]): readonly string[] =>
  blocks.map((block) => block.key);

const findBlock = <K extends ThreadBlock["kind"]>(
  blocks: readonly ThreadBlock[],
  kind: K,
  key: string,
): Extract<ThreadBlock, { kind: K }> => {
  const found = blocks.find((block) => block.key === key);
  if (found?.kind !== kind) throw new Error(`no ${kind} block with key ${key}`);
  return found as Extract<ThreadBlock, { kind: K }>;
};

describe("buildThreadBlocks", () => {
  it("projects user messages with attachments, skills, senders, and first-message prompt context, alongside assistant answers", () => {
    const simple = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Say hi"),
        ...buildAgentMessage("t1", "a1", 2, "Hi there."),
        buildTurnCompleted("t1", 3),
      ],
      buildSessionAgentState(IDLE),
    );
    expect(simple).toEqual([
      {
        kind: "user",
        key: "user:u1",
        itemId: "u1",
        text: "Say hi",
        attachments: [],
        skills: [],
        steered: false,
        at: buildInstant(0),
      },
      {
        kind: "agent",
        key: "agent:a1",
        itemId: "a1",
        turnId: "t1",
        text: "Hi there.",
        startedAt: buildInstant(2),
        model: "claude-sonnet-5",
        open: false,
        live: false,
      },
    ]);

    const screenshot = {
      id: "01920000-0000-7000-8000-000000000001",
      name: "error.png",
      mimeType: "image/png",
      sizeBytes: 2048,
    };
    const metaBlocks = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        buildRow({
          _tag: "item.started",
          ...buildEnvelope(0),
          turnId: "t1",
          itemId: "u1",
          kind: "user_message",
          detail: { text: "", attachments: [screenshot, { id: "img-2" }], skills: ["review", 7] },
        }),
        ...buildUserMessage("t1", "u2", 1, "plain"),
        buildRow({
          _tag: "item.started",
          ...buildEnvelope(2),
          turnId: "t1",
          itemId: "u3",
          kind: "user_message",
          detail: { text: "Rebase on main", steered: true, senderSessionId: "s-sender" },
        }),
      ],
      buildSessionAgentState(BUSY),
    );
    expect(findBlock(metaBlocks, "user", "user:u1")).toMatchObject({
      text: "",
      attachments: [screenshot],
      skills: ["review"],
    });
    expect(findBlock(metaBlocks, "user", "user:u2")).toMatchObject({ skills: [], steered: false });
    expect(findBlock(metaBlocks, "user", "user:u2")).not.toHaveProperty("senderSessionId");
    expect(findBlock(metaBlocks, "user", "user:u3")).toMatchObject({
      text: "Rebase on main",
      steered: true,
      senderSessionId: "s-sender",
    });

    // Context block parsed only in the first user message
    const ctxBlock = appendPromptContext("", {
      origin: { kind: "one" },
      things: [
        {
          entityId: "01a1317e-d8d3-7402-8971-cfcc37f653cb",
          ref: "linear:issue:northwind/SHOP-142",
          fields: [],
        },
      ],
    });
    const ctxText = `Look into this.\n\n${ctxBlock}`;
    const [firstCtx, laterCtx] = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 1, ctxText),
        buildTurnCompleted("t1", 2),
        buildTurnStarted("t2", 3),
        ...buildUserMessage("t2", "u2", 4, ctxText),
        buildTurnCompleted("t2", 5),
      ],
      buildSessionAgentState(IDLE),
    ).filter((each) => each.kind === "user");
    expect(firstCtx).toMatchObject({ text: "Look into this.", context: { text: ctxBlock } });
    expect(laterCtx).toMatchObject({ text: ctxText });
    expect(laterCtx).not.toHaveProperty("context");

    // The latest turns alone do not hold the session's first message, so
    // their first message keeps its block as words.
    const [latestFirst] = buildThreadBlocks(
      [
        buildTurnStarted("t2", 3),
        ...buildUserMessage("t2", "u2", 4, ctxText),
        buildTurnCompleted("t2", 5),
      ],
      buildSessionAgentState(IDLE),
      "latestTurns",
    ).filter((each) => each.kind === "user");
    expect(latestFirst).toMatchObject({ text: ctxText });
    expect(latestFirst).not.toHaveProperty("context");
  });

  it("groups work stretches between messages, handles steered messages, ignores usage rows, and keeps keys stable as rows append", () => {
    const stretched = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0, "gpt-5.5"),
        ...buildUserMessage("t1", "u1", 0, "Fix the login bug"),
        buildItemStarted("t1", "r1", "reasoning", 1),
        buildItemCompleted("t1", "r1", "reasoning", 2),
        ...buildCommand("t1", "c1", 2, 5),
        buildItemStarted("t1", "f1", "file_change", 5, {
          name: "Edit",
          input: { file_path: "a.ts" },
        }),
        buildItemCompleted("t1", "f1", "file_change", 6, "failed"),
        ...buildAgentMessage("t1", "a1", 10, "Found it."),
        ...buildCommand("t1", "c2", 12, 20),
        ...buildAgentMessage("t1", "a2", 30, "Fixed."),
        buildTurnCompleted("t1", 31),
      ],
      buildSessionAgentState(IDLE),
    );
    expect(listKeys(stretched)).toEqual(["user:u1", "work:r1", "agent:a1", "work:c2", "agent:a2"]);
    expect(findBlock(stretched, "work", "work:r1")).toMatchObject({
      startedAt: buildInstant(0),
      endedAt: buildInstant(10),
    });
    expect(
      findBlock(stretched, "work", "work:r1").items.map((item) => [item.kind, item.result]),
    ).toEqual([
      ["command_execution", "completed"],
      ["file_change", "failed"],
    ]);
    expect(findBlock(stretched, "work", "work:c2")).toMatchObject({
      startedAt: buildInstant(11),
      endedAt: buildInstant(30),
    });
    expect(findBlock(stretched, "agent", "agent:a2").model).toBe("gpt-5.5");

    // Steered message splits stretches
    const steered = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Fix the login bug"),
        ...buildCommand("t1", "c1", 1, 2),
        ...buildAgentMessage("t1", "a1", 3, "Looking."),
        ...buildUserMessage("t1", "u2", 5, "Also check the logout", true),
        ...buildCommand("t1", "c2", 6, 7),
        ...buildAgentMessage("t1", "a2", 8, "Both fixed."),
        buildTurnCompleted("t1", 9),
      ],
      buildSessionAgentState(IDLE),
    );
    expect(listKeys(steered)).toEqual([
      "user:u1",
      "work:c1",
      "agent:a1",
      "user:u2",
      "work:c2",
      "agent:a2",
    ]);
    expect(findBlock(steered, "user", "user:u2").text).toBe("Also check the logout");
    expect(findBlock(steered, "work", "work:c2").startedAt).toBe(buildInstant(5));

    // Steered message landing between assistant start and text
    const opening = [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Say hi"),
      buildItemStarted("t1", "a1", "assistant_message", 1),
      ...buildUserMessage("t1", "u2", 2, "In French", true),
    ];
    const closing = [
      buildText("t1", "a1", 1, "Hello there."),
      buildItemCompleted("t1", "a1", "assistant_message", 3),
    ];
    const writing = buildThreadBlocks(opening, buildSessionAgentState(BUSY));
    expect(listKeys(writing)).toEqual(["user:u1", "agent:a1", "user:u2"]);
    expect(findBlock(writing, "agent", "agent:a1")).toMatchObject({
      text: "",
      open: true,
      live: true,
    });
    const written = buildThreadBlocks([...opening, ...closing], buildSessionAgentState(BUSY));
    expect(findBlock(written, "agent", "agent:a1")).toMatchObject({
      text: "Hello there.",
      open: false,
      live: false,
    });
    expect(listKeys(written)).toEqual(["user:u1", "agent:a1", "user:u2", "pending"]);

    // Usage and session rows produce no blocks
    expect(
      listKeys(
        buildThreadBlocks(
          [
            buildRow({ _tag: "session.started", ...buildEnvelope(0) }),
            buildTurnStarted("t1", 0),
            ...buildUserMessage("t1", "u1", 0, "Hi"),
            buildRow({
              _tag: "session.usage.updated",
              ...buildEnvelope(1),
              usage: { inputTokens: 10, outputTokens: 5 },
            }),
            ...buildAgentMessage("t1", "a1", 2, "Hello."),
            buildTurnCompleted("t1", 3),
          ],
          buildSessionAgentState(IDLE),
        ),
      ),
    ).toEqual(["user:u1", "agent:a1"]);

    // Key stability across incremental prefixes
    const stream = [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Hi"),
      ...buildCommand("t1", "c1", 1, 2),
      ...buildAgentMessage("t1", "a1", 3, "Halfway."),
      ...buildCommand("t1", "c2", 5, 6),
      buildWarning(6, "t1", "retrying after a 529"),
      ...buildAgentMessage("t1", "a2", 7, "Done."),
      buildTurnCompleted("t1", 9, "interrupted"),
    ];
    const finalKeys = listKeys(buildThreadBlocks(stream, buildSessionAgentState(IDLE)));
    for (let length = 1; length < stream.length; length++) {
      const keys = listKeys(
        buildThreadBlocks(stream.slice(0, length), buildSessionAgentState(BUSY)),
      ).filter((key) => key !== "pending");
      expect(finalKeys.slice(0, keys.length), `prefix ${length}`).toEqual(keys);
    }
  });

  it("handles reasoning stretches: empty reasoning stays pending, reasoning with text draws alone or mixed, and late deltas attach", () => {
    const thinking = [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Hi"),
      buildItemStarted("t1", "r1", "reasoning", 1),
    ];
    expect(listKeys(buildThreadBlocks(thinking, buildSessionAgentState(BUSY)))).toEqual([
      "user:u1",
      "pending",
    ]);

    const working = [...thinking, buildItemStarted("t1", "c1", "command_execution", 2)];
    const workBlocks = buildThreadBlocks(working, buildSessionAgentState(BUSY));
    expect(listKeys(workBlocks)).toEqual(["user:u1", "work:r1"]);
    expect(findBlock(workBlocks, "work", "work:r1")).toMatchObject({
      reasoningOnly: false,
      endedAt: null,
    });
    expect(findBlock(workBlocks, "work", "work:r1").items.map((i) => i.kind)).toEqual([
      "command_execution",
    ]);

    const withThought = buildThreadBlocks(
      [...working, buildReasoningText("t1", "r1", 3, "Run the tests.")],
      buildSessionAgentState(BUSY),
    );
    expect(findBlock(withThought, "work", "work:r1").items.map((i) => i.kind)).toEqual([
      "reasoning",
      "command_execution",
    ]);

    // Reasoning-only stretch skips whitespace-only reasoning items
    const reasoningOnly = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        buildItemStarted("t1", "r1", "reasoning", 1),
        buildReasoningText("t1", "r1", 2, "**Plan**"),
        buildItemCompleted("t1", "r1", "reasoning", 3),
        buildItemStarted("t1", "r2", "reasoning", 3),
        buildReasoningText("t1", "r2", 3, "  \n "),
        buildItemCompleted("t1", "r2", "reasoning", 4),
        buildItemStarted("t1", "r3", "reasoning", 4),
        buildReasoningText("t1", "r3", 5, "Read `a.ts`."),
        buildItemCompleted("t1", "r3", "reasoning", 5),
        ...buildAgentMessage("t1", "a1", 6, "Done."),
        buildTurnCompleted("t1", 8),
      ],
      buildSessionAgentState(IDLE),
    );
    expect(findBlock(reasoningOnly, "work", "work:r1")).toMatchObject({ reasoningOnly: true });
    expect(
      findBlock(reasoningOnly, "work", "work:r1").items.map((i) => [i.itemId, i.reasoningText]),
    ).toEqual([
      ["r1", "**Plan**"],
      ["r3", "Read `a.ts`."],
    ]);

    // Mixed stretch keeps reasoning text on reasoning item only
    const mixed = findBlock(
      buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Hi"),
          buildItemStarted("t1", "r1", "reasoning", 1),
          buildReasoningText("t1", "r1", 1, "Look first."),
          buildItemCompleted("t1", "r1", "reasoning", 2),
          ...buildCommand("t1", "c1", 2, 3),
          buildItemStarted("t1", "r2", "reasoning", 3),
          buildItemCompleted("t1", "r2", "reasoning", 4),
          buildTurnCompleted("t1", 5),
        ],
        buildSessionAgentState(IDLE),
      ),
      "work",
      "work:r1",
    );
    expect(mixed.items.map((i) => [i.itemId, i.reasoningText])).toEqual([
      ["r1", "Look first."],
      ["c1", ""],
    ]);
    expect(mixed.reasoningOnly).toBe(false);

    // Late reasoning delta after turn end attaches; unknown itemId is dropped
    const lateDelta = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        buildItemStarted("t1", "r1", "reasoning", 1),
        buildItemCompleted("t1", "r1", "reasoning", 2),
        ...buildAgentMessage("t1", "a1", 3, "Done."),
        buildTurnCompleted("t1", 5),
        buildReasoningText("t1", "r1", 5, "Late."),
        buildReasoningText("t1", "r9", 5, "Lost."),
      ],
      buildSessionAgentState(IDLE),
    );
    expect(findBlock(lateDelta, "work", "work:r1")).toMatchObject({
      reasoningOnly: true,
      items: [expect.objectContaining({ itemId: "r1", reasoningText: "Late." })],
    });

    // Pending hands over to reasoning divider with the same start time
    const afterMsg = [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Hi"),
      ...buildAgentMessage("t1", "a1", 1, "Let me think."),
      buildItemStarted("t1", "r1", "reasoning", 5),
    ];
    expect(buildThreadBlocks(afterMsg, buildSessionAgentState(BUSY)).at(-1)).toEqual({
      kind: "pending",
      key: "pending",
      since: buildInstant(2),
    });
    const handedOver = buildThreadBlocks(
      [...afterMsg, buildReasoningText("t1", "r1", 7, "Hm.")],
      buildSessionAgentState(BUSY),
    );
    expect(listKeys(handedOver)).toEqual(["user:u1", "agent:a1", "work:r1"]);
    expect(findBlock(handedOver, "work", "work:r1")).toMatchObject({
      startedAt: buildInstant(2),
      endedAt: null,
      reasoningOnly: true,
    });
  });

  it("manages pending status lines, open/live assistant messages, and empty/interrupted assistant messages", () => {
    expect(buildThreadBlocks([], buildSessionAgentState({ ...BASE, status: "starting" }))).toEqual([
      { kind: "pending", key: "pending", since: null },
    ]);
    expect(buildThreadBlocks([], buildSessionAgentState(IDLE))).toEqual([]);

    expect(
      buildThreadBlocks(
        [buildTurnStarted("t1", 0, "gpt-5.5"), ...buildUserMessage("t1", "u1", 0, "Hi")],
        buildSessionAgentState(BUSY),
      ),
    ).toEqual([
      expect.objectContaining({ key: "user:u1" }),
      { kind: "pending", key: "pending", since: buildInstant(0) },
    ]);

    // Streaming assistant message holds working face and closes preceding work stretch
    const streaming = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        ...buildCommand("t1", "c1", 1, 2),
        buildItemStarted("t1", "a1", "assistant_message", 3),
        buildText("t1", "a1", 3, "Hel"),
      ],
      buildSessionAgentState(BUSY),
    );
    expect(listKeys(streaming)).toEqual(["user:u1", "work:c1", "agent:a1"]);
    expect(findBlock(streaming, "agent", "agent:a1")).toMatchObject({
      text: "Hel",
      open: true,
      live: true,
    });
    expect(findBlock(streaming, "work", "work:c1").endedAt).toBe(buildInstant(3));

    // Only the latest unfinished message is open
    const twoOpen = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        buildItemStarted("t1", "a1", "assistant_message", 1),
        buildText("t1", "a1", 1, "Hel"),
        buildItemStarted("t1", "a2", "assistant_message", 2),
      ],
      buildSessionAgentState(BUSY),
    );
    expect(findBlock(twoOpen, "agent", "agent:a1")).toMatchObject({
      text: "Hel",
      open: false,
      live: false,
    });
    expect(findBlock(twoOpen, "agent", "agent:a2")).toMatchObject({ open: true, live: true });

    // Completed message keeps live until turn.completed
    const answered = [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Hi"),
      ...buildAgentMessage("t1", "a1", 1, "Hello."),
    ];
    expect(
      findBlock(buildThreadBlocks(answered, buildSessionAgentState(BUSY)), "agent", "agent:a1"),
    ).toMatchObject({ open: false, live: true });
    expect(
      findBlock(
        buildThreadBlocks([...answered, buildTurnCompleted("t1", 3)], buildSessionAgentState(IDLE)),
        "agent",
        "agent:a1",
      ).live,
    ).toBe(false);

    // Empty open message stays open; empty completed or interrupted message is omitted
    const openEmpty = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        buildItemStarted("t1", "a1", "assistant_message", 1),
      ],
      buildSessionAgentState(BUSY),
    );
    expect(findBlock(openEmpty, "agent", "agent:a1")).toMatchObject({
      text: "",
      open: true,
      live: true,
    });

    expect(
      listKeys(
        buildThreadBlocks(
          [
            buildTurnStarted("t1", 0),
            ...buildUserMessage("t1", "u1", 0, "Hi"),
            buildItemStarted("t1", "a1", "assistant_message", 1),
            buildItemCompleted("t1", "a1", "assistant_message", 2),
          ],
          buildSessionAgentState(BUSY),
        ),
      ),
    ).toEqual(["user:u1", "pending"]);

    expect(
      listKeys(
        buildThreadBlocks(
          [
            buildTurnStarted("t1", 0),
            ...buildUserMessage("t1", "u1", 0, "Hi"),
            buildItemStarted("t1", "a1", "assistant_message", 1),
            buildTurnCompleted("t1", 3, "interrupted"),
          ],
          buildSessionAgentState(IDLE),
        ),
      ),
    ).toEqual(["user:u1", "ending:t1"]);

    // New turn reasoning after closed work stretch shows pending; tool after message hides pending
    const newTurnReasoning = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        ...buildCommand("t1", "c1", 1, 2),
        buildTurnCompleted("t1", 3),
        buildTurnStarted("t2", 4),
        buildItemStarted("t2", "r1", "reasoning", 5),
      ],
      buildSessionAgentState(BUSY),
    );
    expect(listKeys(newTurnReasoning)).toEqual(["user:u1", "work:c1", "pending"]);
    expect(findBlock(newTurnReasoning, "work", "work:c1").endedAt).not.toBeNull();

    const toolAfterMsg = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        ...buildAgentMessage("t1", "a1", 1, "Let me look."),
        buildItemStarted("t1", "c1", "command_execution", 3),
      ],
      buildSessionAgentState(BUSY),
    );
    expect(listKeys(toolAfterMsg)).toEqual(["user:u1", "agent:a1", "work:c1"]);
    expect(findBlock(toolAfterMsg, "agent", "agent:a1").live).toBe(false);
  });

  it("handles turn endings, cut-short turns, out-of-order completions, and late item completions", () => {
    // Interrupted and failed endings + duration from turn.started when user message came first
    const interrupted = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        buildItemStarted("t1", "c1", "command_execution", 1),
        buildTurnCompleted("t1", 4, "interrupted"),
      ],
      buildSessionAgentState(IDLE),
    );
    expect(listKeys(interrupted)).toEqual(["user:u1", "work:c1", "ending:t1"]);
    expect(findBlock(interrupted, "ending", "ending:t1")).toEqual({
      kind: "ending",
      key: "ending:t1",
      turnId: "t1",
      endState: "interrupted",
      duration: 4000,
    });
    expect(findBlock(interrupted, "work", "work:c1").endedAt).toBe(buildInstant(4));

    expect(
      buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Hi"),
          buildTurnCompleted("t1", 2, "failed"),
        ],
        buildSessionAgentState(IDLE),
      ),
    ).toEqual([
      expect.objectContaining({ key: "user:u1" }),
      { kind: "ending", key: "ending:t1", turnId: "t1", endState: "failed", duration: 2000 },
    ]);

    expect(
      findBlock(
        buildThreadBlocks(
          [
            ...buildUserMessage("t1", "u1", 0, "Hi"),
            buildTurnStarted("t1", 1),
            buildTurnCompleted("t1", 5, "interrupted"),
          ],
          buildSessionAgentState(IDLE),
        ),
        "ending",
        "ending:t1",
      ).duration,
    ).toBe(4000);

    // Cut short on session.exited, exited/queued status, session.started, or next turn.started
    const exited = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        buildItemStarted("t1", "c1", "command_execution", 1),
        buildRow({ _tag: "session.exited", ...buildEnvelope(7), reason: "crash" }),
      ],
      buildSessionAgentState({ ...BASE, status: "exited" }),
    );
    expect(findBlock(exited, "ending", "ending:t1")).toMatchObject({
      endState: null,
      duration: null,
    });
    expect(findBlock(exited, "work", "work:c1").endedAt).toBe(buildInstant(7));

    for (const status of ["exited", "queued"] as const) {
      const blocks = buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Hi"),
          buildItemStarted("t1", "c1", "command_execution", 3),
        ],
        buildSessionAgentState({ ...BASE, status }),
      );
      expect(listKeys(blocks), status).toEqual(["user:u1", "work:c1", "ending:t1"]);
      expect(findBlock(blocks, "ending", "ending:t1").endState, status).toBeNull();
      expect(findBlock(blocks, "work", "work:c1").endedAt, status).toBe(buildInstant(3));
    }

    for (const status of ["idle", "starting"] as const) {
      expect(
        buildThreadBlocks(
          [
            buildRow({ _tag: "session.started", ...buildEnvelope(0) }),
            buildTurnStarted("t1", 0),
            ...buildUserMessage("t1", "u1", 0, "Hi"),
          ],
          buildSessionAgentState({ ...BASE, status }),
        ),
        status,
      ).toEqual([
        expect.objectContaining({ key: "user:u1" }),
        { kind: "pending", key: "pending", since: buildInstant(0) },
      ]);
    }

    const restarted = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        buildItemStarted("t1", "c1", "command_execution", 1),
        buildRow({ _tag: "session.started", ...buildEnvelope(9) }),
      ],
      buildSessionAgentState({ ...BASE, status: "starting" }),
    );
    expect(listKeys(restarted)).toEqual(["user:u1", "work:c1", "ending:t1"]);
    expect(findBlock(restarted, "work", "work:c1").endedAt).toBe(buildInstant(9));

    expect(
      listKeys(
        buildThreadBlocks(
          [
            buildTurnStarted("t1", 0),
            ...buildUserMessage("t1", "u1", 0, "Hi"),
            buildItemStarted("t1", "c1", "command_execution", 1),
            buildTurnStarted("t2", 5),
            ...buildUserMessage("t2", "u2", 5, "Again"),
            ...buildAgentMessage("t2", "a2", 6, "Done."),
            buildTurnCompleted("t2", 8),
          ],
          buildSessionAgentState(IDLE),
        ),
      ),
    ).toEqual(["user:u1", "work:c1", "ending:t1", "user:u2", "agent:a2"]);

    // Late turn.completed after next turn started
    const lateEnd = (state: "completed" | "failed" | "interrupted") => [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "First"),
      buildItemStarted("t1", "c1", "command_execution", 1),
      buildTurnStarted("t2", 5),
      ...buildUserMessage("t2", "u2", 5, "Second"),
      ...buildCommand("t2", "c2", 6, 7),
      buildTurnCompleted("t1", 8, state),
    ];
    const lateCompleted = buildThreadBlocks(lateEnd("completed"), buildSessionAgentState(BUSY));
    expect(listKeys(lateCompleted)).toEqual(["user:u1", "work:c1", "user:u2", "work:c2"]);
    expect(findBlock(lateCompleted, "work", "work:c2").endedAt).toBeNull();

    for (const state of ["failed", "interrupted"] as const) {
      const blocks = buildThreadBlocks(lateEnd(state), buildSessionAgentState(BUSY));
      expect(listKeys(blocks), state).toEqual([
        "user:u1",
        "work:c1",
        "ending:t1",
        "user:u2",
        "work:c2",
      ]);
      expect(findBlock(blocks, "ending", "ending:t1"), state).toMatchObject({
        endState: state,
        duration: 8000,
      });
      expect(findBlock(blocks, "work", "work:c2").endedAt, state).toBeNull();
    }

    for (const status of ["busy", "idle"] as const) {
      const blocks = buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Hi"),
          buildItemStarted("t1", "c1", "command_execution", 1),
          buildTurnCompleted("t2", 8),
        ],
        buildSessionAgentState({ ...BASE, status }),
      );
      expect(listKeys(blocks), status).toEqual(["user:u1", "work:c1", "ending:t1"]);
      expect(findBlock(blocks, "work", "work:c1").endedAt, status).toBe(buildInstant(1));
    }

    expect(buildThreadBlocks([buildTurnCompleted("t2", 8)], buildSessionAgentState(BUSY))).toEqual(
      [],
    );

    const preRestartLate = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        buildRow({ _tag: "session.started", ...buildEnvelope(2) }),
        buildTurnStarted("t2", 5),
        ...buildUserMessage("t2", "u2", 5, "Second"),
        ...buildCommand("t2", "c2", 6, 7),
        buildTurnCompleted("t1", 8),
      ],
      buildSessionAgentState(IDLE),
    );
    expect(findBlock(preRestartLate, "ending", "ending:t2").endState).toBeNull();
    expect(findBlock(preRestartLate, "work", "work:c2").endedAt).not.toBeNull();

    const duplicateEnd = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "First"),
        buildTurnCompleted("t1", 3, "interrupted"),
        buildTurnStarted("t2", 5),
        ...buildUserMessage("t2", "u2", 5, "Second"),
        ...buildCommand("t2", "c2", 6, 7),
        buildTurnCompleted("t1", 8, "failed"),
      ],
      buildSessionAgentState(BUSY),
    );
    expect(findBlock(duplicateEnd, "work", "work:c2").endedAt).toBeNull();
    expect(findBlock(duplicateEnd, "ending", "ending:t1").endState).toBe("interrupted");

    const newerEnds = buildThreadBlocks(
      [...lateEnd("completed"), buildTurnCompleted("t2", 9)],
      buildSessionAgentState(IDLE),
    );
    expect(findBlock(newerEnds, "work", "work:c2").endedAt).toBe(buildInstant(9));

    // Late item completion in a follow-up turn or after turn end, and late-starting stretch
    const lateItemTurn = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        buildItemStarted("t1", "c1", "command_execution", 1),
        buildTurnCompleted("t1", 3, "interrupted"),
        buildTurnStarted("t2", 4),
        buildItemCompleted("t2", "c1", "command_execution", 4, "failed"),
        buildTurnCompleted("t2", 4),
      ],
      buildSessionAgentState(IDLE),
    );
    expect(listKeys(lateItemTurn)).toEqual(["user:u1", "work:c1", "ending:t1"]);
    expect(findBlock(lateItemTurn, "work", "work:c1").items[0]!.result).toBe("failed");
    expect(findBlock(lateItemTurn, "ending", "ending:t1").duration).toBe(3000);

    const lateItemResult = findBlock(
      buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Look"),
          buildItemStarted("t1", "run", "command_execution", 1),
          buildTurnCompleted("t1", 2, "interrupted"),
          buildItemCompleted("t1", "run", "command_execution", 3, "failed", { content: "killed" }),
        ],
        buildSessionAgentState(IDLE),
      ),
      "work",
      "work:run",
    );
    expect(lateItemResult.items[0]).toMatchObject({ result: "failed", resultContent: "killed" });

    const lateStretch = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Hi"),
        buildTurnCompleted("t1", 5),
        buildItemStarted("t1", "late", "command_execution", 8, {
          name: "Bash",
          input: { command: "ls" },
        }),
      ],
      buildSessionAgentState(IDLE),
    );
    expect(findBlock(lateStretch, "work", "work:late").endedAt).toBe(buildInstant(8));
  });

  it("draws the latest turns as the whole transcript draws them, however many rows were read from its end", () => {
    // Codex can report the end of t1 after t2 started, or a late item of
    // t1; a harness can lose a turn's start. The latest turns the rows read
    // so far yield must draw as the tail of the whole transcript, or yield
    // nothing until the earlier rows tell those cases apart.
    const expectLatestDrawsAsWhole = (
      name: string,
      rows: readonly TranscriptRow[],
      agent: AgentState,
    ): void => {
      const whole = buildThreadBlocks(rows, agent, "whole");
      for (let read = 1; read <= rows.length; read += 1) {
        const latest = collectLatestTurns(rows.slice(-read).reverse());
        if (latest.length === 0) continue;
        const drawn = buildThreadBlocks(latest, agent, "latestTurns");
        expect(drawn, `${name}, ${String(read)} rows read`).toEqual(
          whole.slice(whole.length - drawn.length),
        );
      }
    };
    const running = buildSessionAgentState(BUSY);
    const ended = buildSessionAgentState(IDLE);
    for (const state of ["completed", "failed", "interrupted"] as const) {
      const lateEnd = [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "First"),
        buildItemStarted("t1", "c1", "command_execution", 1),
        buildTurnStarted("t2", 5),
        ...buildUserMessage("t2", "u2", 5, "Second"),
        ...buildCommand("t2", "c2", 6, 7),
        buildTurnCompleted("t1", 8, state),
      ];
      expectLatestDrawsAsWhole(`late ${state} end, running`, lateEnd, running);
      expectLatestDrawsAsWhole(
        `late ${state} end, ended`,
        [...lateEnd, buildTurnCompleted("t2", 9, "interrupted")],
        ended,
      );
    }
    const earlier = [
      buildTurnStarted("t1", 0),
      ...buildAgentMessage("t1", "m1", 1, "Answer"),
      buildTurnCompleted("t1", 3, "interrupted"),
    ];
    const latest = [buildTurnStarted("t2", 4), ...buildAgentMessage("t2", "m2", 5, "Answer")];
    for (const agent of [running, ended]) {
      expectLatestDrawsAsWhole(
        "a turn whose start was lost",
        [...earlier, ...latest, buildTurnCompleted("t3", 7)],
        agent,
      );
      expectLatestDrawsAsWhole(
        "a late item of an earlier turn",
        [...earlier, ...latest, ...buildAgentMessage("t1", "late", 7, "Late")],
        agent,
      );
    }
  });

  it("places runtime warnings, notices, unknown events, and errors in-order without splitting work stretches", () => {
    // Warnings + MCP server entries + no pending after running work
    const warningsBlocks = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Fix it"),
        ...buildCommand("t1", "c1", 1, 2),
        buildWarning(3, "t1", "retrying after a 529"),
        ...buildCommand("t1", "c2", 4, 5),
        ...buildAgentMessage("t1", "a1", 6, "Done."),
        buildTurnCompleted("t1", 8),
        buildWarning(9, undefined, "the model was rerouted"),
        buildTurnStarted("t2", 10),
        ...buildUserMessage("t2", "u2", 10, "Thanks"),
      ],
      buildSessionAgentState(BUSY),
    );
    expect(warningsBlocks.map((b) => (b.kind === "warning" ? b.message : b.key))).toEqual([
      "user:u1",
      "work:c1",
      "retrying after a 529",
      "agent:a1",
      "the model was rerouted",
      "user:u2",
      "pending",
    ]);
    expect(findBlock(warningsBlocks, "work", "work:c1").items.map((i) => i.itemId)).toEqual([
      "c1",
      "c2",
    ]);
    expect(findBlock(warningsBlocks, "work", "work:c1").endedAt).toBe(buildInstant(6));
    expect(warningsBlocks.find((b) => b.kind === "warning")).toMatchObject({ at: buildInstant(3) });

    const entries: McpServerWarningEntry[] = [
      { mcpServerId: "s-work", reason: "needs-sign-in" },
      { mcpServerId: "s-hobby", reason: "missing-grant" },
    ];
    const mcpWarnings = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        buildWarning(1, "t1", "Sentry (work) needs sign-in", entries),
        buildWarning(2, "t1", "retrying after a 529"),
      ],
      buildSessionAgentState(BUSY),
    ).filter((b) => b.kind === "warning");
    expect(mcpWarnings[0]?.mcpServers).toEqual(entries);
    expect(mcpWarnings[1]).not.toHaveProperty("mcpServers");

    expect(
      buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Hi"),
          buildItemStarted("t1", "c1", "command_execution", 1),
          buildWarning(2, "t1", "retrying after a 529"),
        ],
        buildSessionAgentState(BUSY),
      ).map((b) => b.kind),
    ).toEqual(["user", "work", "warning"]);

    // Runtime notices and unknown events
    const noticeBlocks = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Fix it"),
        ...buildCommand("t1", "c1", 1, 2),
        buildRuntimeNotice(3, "t1", "Recalled 2 memories"),
        ...buildCommand("t1", "c2", 4, 5),
        ...buildAgentMessage("t1", "a1", 6, "Done."),
        buildTurnCompleted("t1", 8),
        buildRuntimeNotice(9, undefined, "Conversation was cleared"),
        buildTurnStarted("t2", 10),
        ...buildUserMessage("t2", "u2", 10, "Thanks"),
      ],
      buildSessionAgentState(BUSY),
    );
    expect(noticeBlocks.map((b) => (b.kind === "runtime-notice" ? b.message : b.key))).toEqual([
      "user:u1",
      "work:c1",
      "Recalled 2 memories",
      "agent:a1",
      "Conversation was cleared",
      "user:u2",
      "pending",
    ]);
    expect(findBlock(noticeBlocks, "work", "work:c1").items.map((i) => i.itemId)).toEqual([
      "c1",
      "c2",
    ]);
    expect(noticeBlocks.find((b) => b.kind === "runtime-notice")).toMatchObject({
      kind: "runtime-notice",
      at: buildInstant(3),
    });

    const unknownBlocks = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Fix it"),
        ...buildCommand("t1", "c1", 1, 2),
        buildUnknownEvent(3, "turn.`plan`.updated"),
        ...buildCommand("t1", "c2", 4, 5),
      ],
      buildSessionAgentState(BUSY),
    );
    expect(unknownBlocks.map((b) => b.kind)).toEqual(["user", "work", "runtime-notice"]);
    expect(unknownBlocks.find((b) => b.kind === "runtime-notice")).toMatchObject({
      message: "Unknown event: turn.plan.updated",
      at: buildInstant(3),
    });

    expect(
      buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Hi"),
          buildItemStarted("t1", "c1", "command_execution", 1),
          buildRuntimeNotice(2, "t1", "Recalled 1 memory"),
        ],
        buildSessionAgentState(BUSY),
      ).map((b) => b.kind),
    ).toEqual(["user", "work", "runtime-notice"]);

    // Runtime errors inside turns and outside turns (start failures)
    const errRows = [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Fix it"),
      ...buildCommand("t1", "c1", 1, 2),
      buildError(3, "t1", "ContextWindowExceeded", "The context window is full."),
      ...buildCommand("t1", "c2", 4, 5),
    ];
    const describeBlocks = (blocks: readonly ThreadBlock[]) =>
      blocks.map((b) => (b.kind === "error" ? b.message : b.key));
    expect(describeBlocks(buildThreadBlocks(errRows, buildSessionAgentState(BUSY)))).toEqual([
      "user:u1",
      "work:c1",
      "The context window is full.",
    ]);
    const failedErr = buildThreadBlocks(
      [...errRows, buildTurnCompleted("t1", 6, "failed")],
      buildSessionAgentState(IDLE),
    );
    expect(describeBlocks(failedErr)).toEqual([
      "user:u1",
      "work:c1",
      "The context window is full.",
      "ending:t1",
    ]);
    expect(failedErr.find((b) => b.kind === "error")).toMatchObject({ at: buildInstant(3) });

    expect(
      describeBlocks(
        buildThreadBlocks(
          [
            buildError(
              0,
              undefined,
              "unknown",
              "Could not load skill `review`. The Thread did not start.",
            ),
            buildRow({ _tag: "session.exited", ...buildEnvelope(0), reason: "crash" }),
            buildError(1, undefined, "usageLimitExceeded"),
          ],
          buildSessionAgentState(IDLE),
        ),
      ),
    ).toEqual(["Could not load skill `review`. The Thread did not start.", "usageLimitExceeded"]);
  });

  it("handles waiting requests, async questions, resolved requests, and subagent states", () => {
    const waiting = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Clean up"),
        buildItemStarted("t1", "c1", "command_execution", 1, {
          name: "Bash",
          input: { command: "rm -rf build" },
        }),
        buildRequestOpened(3),
      ],
      buildSessionAgentState({ ...BUSY, openRequests: [REQUEST] }),
    );
    expect(listKeys(waiting)).toEqual(["user:u1", "work:c1", "waiting:r1"]);
    expect(findBlock(waiting, "waiting", "waiting:r1")).toEqual({
      kind: "waiting",
      key: "waiting:r1",
      requestId: "r1",
      openedAt: buildInstant(3),
    });
    expect(findBlock(waiting, "work", "work:c1").endedAt).toBe(buildInstant(3));
    expect(findBlock(waiting, "work", "work:c1").items[0]!.result).toBe("awaiting approval");

    const second: OpenRequest = { ...REQUEST, requestId: "r2", itemId: "c2" };
    const multiWait = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Clean up"),
        buildItemStarted("t1", "c1", "command_execution", 1),
        buildItemStarted("t1", "c2", "command_execution", 1),
        buildRequestOpened(2),
        buildRequestOpened(3, second),
      ],
      buildSessionAgentState({ ...BUSY, openRequests: [REQUEST, second] }),
    );
    expect(listKeys(multiWait)).toEqual(["user:u1", "work:c1", "waiting:r1", "waiting:r2"]);
    expect(findBlock(multiWait, "work", "work:c1").items.map((i) => i.result)).toEqual([
      "awaiting approval",
      "awaiting approval",
    ]);

    // Resolved request leaves work running
    const resolved = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Clean up"),
        buildItemStarted("t1", "c1", "command_execution", 1),
        buildRequestOpened(3),
        buildRow({
          _tag: "request.resolved",
          ...buildEnvelope(5),
          requestId: "r1",
          decision: "allow",
        }),
      ],
      buildSessionAgentState(BUSY),
    );
    expect(listKeys(resolved)).toEqual(["user:u1", "work:c1"]);
    expect(findBlock(resolved, "work", "work:c1").endedAt).toBeNull();
    expect(findBlock(resolved, "work", "work:c1").items[0]!.result).toBe("running");

    // Async question is not a wait
    const asked: OpenRequest = {
      requestId: "q1",
      itemId: "a1",
      kind: "question",
      async: true,
      detail: {
        questions: [
          {
            question: "Which storage should drafts use?",
            header: "Question",
            options: [{ label: "localStorage" }],
            multiSelect: false,
          },
        ],
      },
    };
    const asyncWork = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Pick"),
        ...buildAgentMessage("t1", "a1", 1, "Which storage should drafts use?"),
        buildRequestOpened(2, asked),
        buildItemStarted("t1", "c1", "command_execution", 3),
      ],
      buildSessionAgentState({ ...BUSY, openRequests: [asked] }),
    );
    expect(listKeys(asyncWork)).toEqual(["user:u1", "agent:a1", "work:c1"]);
    expect(findBlock(asyncWork, "work", "work:c1")).toMatchObject({
      endedAt: null,
      items: [expect.objectContaining({ result: "running" })],
    });
    expect(
      listKeys(
        buildThreadBlocks(
          [buildTurnStarted("t1", 0), ...buildUserMessage("t1", "u1", 0, "Go")],
          buildSessionAgentState({ ...BUSY, openRequests: [asked] }),
        ),
      ),
    ).toEqual(["user:u1", "pending"]);

    // Subagent running before first turn, completed, and stopped mid-turn
    const subagent: Subagent = {
      id: "agent-1",
      sessionId: BUSY.id,
      status: "running",
      toolCalls: 0,
      startedAt: buildInstant(0),
    };
    expect(listKeys(buildThreadBlocks([], buildSubagentAgentState(subagent, IDLE)))).toEqual([
      "pending",
    ]);
    expect(
      buildThreadBlocks([], buildSubagentAgentState({ ...subagent, status: "completed" }, BUSY)),
    ).toEqual([]);

    const stoppedSub = buildThreadBlocks(
      [
        buildTurnStarted("t1", 0),
        ...buildUserMessage("t1", "u1", 0, "Look around"),
        buildItemStarted("t1", "c1", "command_execution", 2),
      ],
      buildSubagentAgentState({ ...subagent, status: "stopped", endedAt: buildInstant(5) }, IDLE),
    );
    expect(listKeys(stoppedSub)).toEqual(["user:u1", "work:c1", "ending:t1"]);
    expect(findBlock(stoppedSub, "ending", "ending:t1").endState).toBeNull();
  });

  it("leaves the time a turn sat parked on a Request out of its work stretches and its ending (#319)", () => {
    const resolve = (seconds: number, requestId = "r1"): TranscriptRow =>
      buildRow({
        _tag: "request.resolved",
        ...buildEnvelope(seconds),
        requestId,
        decision: "allow",
      });
    // The agent works 4s, asks for an approval, the user answers 90s later, and the agent works 6s more.
    const parked = (): TranscriptRow[] => [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Clean up"),
      buildItemStarted("t1", "c1", "command_execution", 2),
      buildRequestOpened(4),
    ];
    const readStretch = (rows: TranscriptRow[], session: Session, nowSeconds: number) => {
      const work = buildThreadBlocks(rows, buildSessionAgentState(session)).find(
        (block) => block.kind === "work",
      )!;
      return describeWorkStretch(work, START + nowSeconds * 1000);
    };
    const waiting = { ...BUSY, openRequests: [REQUEST] };

    expect(readStretch(parked(), waiting, 64)).toBe("Worked for 4s");
    expect(readStretch([...parked(), resolve(94)], BUSY, 96)).toBe("Working for 6s");
    const done = [
      ...parked(),
      resolve(94),
      buildItemCompleted("t1", "c1", "command_execution", 95),
      ...buildAgentMessage("t1", "a1", 96, "Cleaned up."),
      buildTurnCompleted("t1", 100),
    ];
    // The stretch ends where the agent's message starts, at 96s: 96s less the 90s wait.
    expect(readStretch(done, IDLE, 500)).toBe("Worked for 6s");

    // The agent's record lags the transcript, either way: the count still stands still while parked.
    expect(readStretch(parked(), BUSY, 64)).toBe("Working for 4s");
    expect(readStretch([...parked(), resolve(94)], waiting, 96)).toBe("Worked for 4s");

    // Stopped, or failed, while parked: no resolve row, and the turn's end closes the wait.
    for (const [state, words] of [
      ["interrupted", "Stopped after 4s"],
      ["failed", "Failed after 4s"],
    ] as const) {
      const ending = findBlock(
        buildThreadBlocks(
          [...parked(), buildTurnCompleted("t1", 50, state)],
          buildSessionAgentState(IDLE),
        ),
        "ending",
        "ending:t1",
      );
      expect(describeTurnEnding(ending)).toBe(words);
      expect(readStretch([...parked(), buildTurnCompleted("t1", 50, state)], IDLE, 500)).toBe(
        "Worked for 4s",
      );
    }

    // A turn cut short by the next turn's start, whose late end lands afterwards: the
    // wait ends at that late end, or at a resolve that came in between, never at the
    // last row seen before the cut.
    const cutShort = (...late: TranscriptRow[]) =>
      findBlock(
        buildThreadBlocks(
          [
            buildTurnStarted("t1", 0),
            ...buildUserMessage("t1", "u1", 0, "Clean up"),
            buildText("t1", "a1", 1, "Cleaning up."),
            buildRequestOpened(4),
            buildTurnStarted("t2", 100),
            ...late,
          ],
          buildSessionAgentState(IDLE),
        ),
        "ending",
        "ending:t1",
      );
    expect(describeTurnEnding(cutShort())).toBe("Cut short");
    expect(describeTurnEnding(cutShort(buildTurnCompleted("t1", 95, "interrupted")))).toBe(
      "Stopped after 4s",
    );
    expect(
      describeTurnEnding(cutShort(resolve(50), buildTurnCompleted("t1", 95, "interrupted"))),
    ).toBe("Stopped after 49s");
    expect(
      describeTurnEnding(cutShort(buildTurnCompleted("t1", 95, "interrupted"), resolve(96))),
    ).toBe("Stopped after 4s");

    // Two Requests that overlap count once, and a later one is left out too.
    const second: OpenRequest = { ...REQUEST, requestId: "r2", itemId: "c2" };
    const third: OpenRequest = { ...REQUEST, requestId: "r3", itemId: "c2" };
    const overlapping = [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Clean up"),
      buildItemStarted("t1", "c1", "command_execution", 1),
      buildItemStarted("t1", "c2", "command_execution", 1),
      buildRequestOpened(2),
      buildRequestOpened(10, second),
      resolve(30),
      resolve(40, "r2"),
      buildRequestOpened(45, third),
      resolve(55, "r3"),
      buildTurnCompleted("t1", 60),
    ];
    expect(readStretch(overlapping, IDLE, 500)).toBe("Worked for 12s");

    // A later turn keeps none of an earlier turn's waits.
    const later = [
      ...done,
      buildTurnStarted("t2", 200),
      ...buildUserMessage("t2", "u2", 200, "Again"),
      buildItemStarted("t2", "c9", "command_execution", 201),
      buildTurnCompleted("t2", 210, "interrupted"),
    ];
    expect(
      describeTurnEnding(
        findBlock(buildThreadBlocks(later, buildSessionAgentState(IDLE)), "ending", "ending:t2"),
      ),
    ).toBe("Stopped after 10s");

    // A subagent's Request parks the subagent alone: its transcript holds the row,
    // and the session's own agent keeps counting.
    const subagent: Subagent = {
      id: "agent-1",
      sessionId: BUSY.id,
      status: "running",
      toolCalls: 0,
      startedAt: buildInstant(0),
    };
    const askingSub = { ...BUSY, openRequests: [{ ...REQUEST, subagentId: "agent-1" }] };
    const subWork = buildThreadBlocks(parked(), buildSubagentAgentState(subagent, askingSub)).find(
      (block) => block.kind === "work",
    )!;
    expect(describeWorkStretch(subWork, START + 64_000)).toBe("Worked for 4s");
    const ownRows = [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Delegate"),
      buildItemStarted("t1", "s1", "subagent", 1),
    ];
    expect(readStretch(ownRows, askingSub, 64)).toBe("Working for 1m 4s");
  });

  it("extracts file paths, tool names, targets, targetIsCode, and resultContent from tool items", () => {
    const filePaths = findBlock(
      buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Edit"),
          buildItemStarted("t1", "claude", "file_change", 1, {
            name: "Edit",
            input: { file_path: "src/a.ts" },
          }),
          buildItemStarted("t1", "codex", "file_change", 1, {
            path: "src/b.ts",
            paths: ["src/b.ts", "src/c.ts"],
          }),
          buildItemStarted("t1", "pi", "file_change", 1, { path: "src/d.ts" }),
          buildItemStarted("t1", "bare", "file_change", 1),
          buildItemStarted("t1", "command", "command_execution", 1, { path: "src/e.ts" }),
        ],
        buildSessionAgentState(BUSY),
      ),
      "work",
      "work:claude",
    );
    expect(filePaths.items.map((item) => item.paths)).toEqual([
      ["src/a.ts"],
      ["src/b.ts", "src/c.ts"],
      ["src/d.ts"],
      [],
      [],
    ]);

    const toolMeta = findBlock(
      buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Look"),
          buildItemStarted("t1", "fetch", "tool_call", 2, {
            name: "WebFetch",
            input: { url: "https://example.com" },
          }),
          buildItemStarted("t1", "read", "file_read", 3, {
            path: "/tmp/shot.png",
            name: "Read",
            input: { file_path: "/tmp/shot.png" },
          }),
          buildItemStarted("t1", "plan", "plan", 4),
        ],
        buildSessionAgentState(BUSY),
      ),
      "work",
      "work:fetch",
    );
    expect(toolMeta.items.map((item) => [item.startedAt, item.toolName])).toEqual([
      [buildInstant(2), "WebFetch"],
      [buildInstant(3), ""],
      [buildInstant(4), ""],
    ]);

    const readSearch = findBlock(
      buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Look"),
          buildItemStarted("t1", "read", "file_read", 1, {
            path: "src/a.ts",
            name: "Read",
            input: { file_path: "src/other.ts" },
          }),
          buildItemStarted("t1", "grep", "file_search", 2, {
            pattern: "TODO",
            path: "src",
            name: "Grep",
          }),
          buildItemStarted("t1", "glob", "file_search", 3, { pattern: "**/*.ts", name: "Glob" }),
          buildItemStarted("t1", "ls", "file_search", 4, { path: "src", name: "LS" }),
        ],
        buildSessionAgentState(BUSY),
      ),
      "work",
      "work:read",
    );
    expect(readSearch.items.map((item) => [item.target, item.targetIsCode, item.paths])).toEqual([
      ["src/a.ts", true, ["src/a.ts"]],
      ["TODO in src", true, []],
      ["**/*.ts", true, []],
      ["src", true, []],
    ]);

    const toolTargets = findBlock(
      buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Look"),
          buildItemStarted("t1", "fetch", "tool_call", 1, {
            name: "WebFetch",
            input: { description: "Fetch the release notes\nand more" },
          }),
          buildItemStarted("t1", "todo", "tool_call", 2, {
            name: "TodoWrite",
            input: { todos: [] },
          }),
          buildItemStarted("t1", "exec", "tool_call", 3, {
            name: "mcp__tools__exec",
            input: { command: "git status" },
          }),
          buildItemStarted("t1", "open", "tool_call", 4, {
            name: "mcp__files__open",
            input: { file_path: "src/a.ts" },
          }),
        ],
        buildSessionAgentState(BUSY),
      ),
      "work",
      "work:fetch",
    );
    expect(toolTargets.items.map((item) => [item.target, item.targetIsCode])).toEqual([
      ["Fetch the release notes", false],
      ["", false],
      ["git status", true],
      ["src/a.ts", true],
    ]);

    const contentBlocks = [{ type: "text", text: "first" }, null, { type: "image" }];
    const results = findBlock(
      buildThreadBlocks(
        [
          buildTurnStarted("t1", 0),
          ...buildUserMessage("t1", "u1", 0, "Look"),
          buildItemStarted("t1", "text", "command_execution", 1),
          buildItemCompleted("t1", "text", "command_execution", 2, "completed", {
            content: "a.ts\nb.ts",
          }),
          buildItemStarted("t1", "blocks", "tool_call", 2),
          buildItemCompleted("t1", "blocks", "tool_call", 3, "completed", {
            content: contentBlocks,
          }),
          buildItemStarted("t1", "bare", "tool_call", 3),
          buildItemCompleted("t1", "bare", "tool_call", 4),
          buildItemStarted("t1", "running", "tool_call", 4),
        ],
        buildSessionAgentState(BUSY),
      ),
      "work",
      "work:text",
    );
    expect(results.items.map((item) => item.resultContent)).toEqual([
      "a.ts\nb.ts",
      contentBlocks,
      undefined,
      undefined,
    ]);
    expect(results.items[1]!.resultContent).toBe(contentBlocks);
  });

  it("projects compaction, unknown steps, image generation, todo lists, and page fetches into work rows", () => {
    type Status = "pending" | "in_progress" | "completed";
    const buildTodoDetail = (...statuses: readonly Status[]) => ({
      steps: statuses.map((status, index) => ({ text: `step ${index + 1}`, status })),
    });
    const buildRowsOf = (itemRows: readonly TranscriptRow[]) => {
      const blocks = buildThreadBlocks(
        [buildTurnStarted("t1", 0), ...buildUserMessage("t1", "u1", 0, "Hi"), ...itemRows],
        buildSessionAgentState(BUSY),
      );
      return buildWorkRows(blocks.flatMap((block) => (block.kind === "work" ? block.items : [])));
    };

    // Compaction & unknown updates
    expect(
      buildRowsOf([
        buildItemStarted("t1", "k1", "context_compaction", 1, {
          trigger: "auto",
          tokensBefore: 182_000,
          summary: "the summary",
        }),
        buildItemCompleted("t1", "k1", "context_compaction", 5, "completed", {
          tokensAfter: 31_000,
        }),
      ])[0],
    ).toMatchObject({ target: "182k → 31k tokens (auto)", output: "the summary", canOpen: true });

    expect(
      buildRowsOf([
        buildItemStarted("t1", "k1", "context_compaction", 1, { summary: "the summary" }),
        buildItemCompleted("t1", "k1", "context_compaction", 5, "failed"),
      ])[0],
    ).toMatchObject({ output: "the summary", canOpen: true });

    expect(
      buildRowsOf([
        buildItemStarted("t1", "x1", "unknown", 1, { label: "claude: system/first" }),
        buildItemUpdated("t1", "x1", "unknown", 2, { label: "claude: system/second" }),
        buildItemCompleted("t1", "x1", "unknown", 3),
      ]).map((row) => row.label),
    ).toEqual(["claude: system/second"]);

    // Image generation
    const imgStart = buildItemStarted("t1", "g1", "image_generation", 1, { path: "/tmp/a.png" });
    expect(buildRowsOf([imgStart])[0]).toMatchObject({
      label: "Generating an image",
      target: "/tmp/a.png",
    });
    expect(
      buildRowsOf([imgStart, buildItemCompleted("t1", "g1", "image_generation", 5, "failed")])[0],
    ).toMatchObject({ label: "Could not generate an image", target: "/tmp/a.png" });

    // Todo list updates, referential stability, failed status, non-folding, and open assistant message
    const todoStart = buildItemStarted(
      "t1",
      "todo",
      "todo_list",
      1,
      buildTodoDetail("in_progress", "pending", "pending"),
    );
    const todoMid = buildItemUpdated(
      "t1",
      "todo",
      "todo_list",
      2,
      buildTodoDetail("completed", "in_progress", "pending"),
    );
    const todoDone = buildItemUpdated(
      "t1",
      "todo",
      "todo_list",
      3,
      buildTodoDetail("completed", "completed", "completed"),
    );
    const drawnTodos = [todoStart, todoMid, todoDone].map((_, i, all) =>
      buildRowsOf(all.slice(0, i + 1)),
    );
    expect(drawnTodos.map((rows) => rows.map((r) => [r.icon, r.label, r.target]))).toEqual([
      [["tasks", "Tasks 0/3", "step 1"]],
      [["tasks", "Tasks 1/3", "step 2"]],
      [["tasks", "Tasks 3/3", ""]],
    ]);
    expect(drawnTodos[1]![0]).toMatchObject({
      key: "row:todo",
      targetIsCode: false,
      result: "completed",
      canOpen: true,
      todoSteps: [
        { text: "step 1", status: "completed" },
        { text: "step 2", status: "in_progress" },
        { text: "step 3", status: "pending" },
      ],
      steps: [],
    });

    const stableRows = [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Hi"),
      buildItemStarted("t1", "todo", "todo_list", 1, buildTodoDetail("in_progress", "pending")),
      buildItemUpdated("t1", "todo", "todo_list", 2, buildTodoDetail("completed", "in_progress")),
    ];
    const readSteps = () =>
      findBlock(buildThreadBlocks(stableRows, buildSessionAgentState(BUSY)), "work", "work:todo")
        .items[0]!;
    expect(readSteps().todoSteps).toBe(readSteps().todoSteps);
    expect(readSteps()).toMatchObject({ verb: "tasks", target: "step 2" });

    expect(
      buildRowsOf([
        buildItemStarted("t1", "todo", "todo_list", 1, buildTodoDetail("pending")),
        buildItemCompleted("t1", "todo", "todo_list", 2, "failed", buildTodoDetail("pending")),
      ])[0]!.result,
    ).toBe("failed");

    expect(
      buildRowsOf([
        buildItemStarted("t1", "todo1", "todo_list", 1, buildTodoDetail("pending")),
        buildItemStarted("t1", "todo2", "todo_list", 2, buildTodoDetail("pending")),
      ]).map((row) => row.key),
    ).toEqual(["row:todo1", "row:todo2"]);

    const writingWithTodo = [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Hi"),
      buildItemStarted("t1", "todo", "todo_list", 1, buildTodoDetail("in_progress")),
      buildItemStarted("t1", "a1", "assistant_message", 2),
    ];
    expect(
      buildThreadBlocks(writingWithTodo, buildSessionAgentState(BUSY)).filter(
        (b) => b.kind === "agent",
      ),
    ).toEqual([expect.objectContaining({ itemId: "a1", open: true, live: true })]);
    expect(
      buildThreadBlocks(
        [...writingWithTodo, buildTurnCompleted("t1", 5, "interrupted")],
        buildSessionAgentState(IDLE),
      ).some((b) => b.kind === "agent"),
    ).toBe(false);

    // Page fetches vs web searches and folding
    expect(
      buildRowsOf([
        buildItemStarted("t1", "fetch", "web_search", 1, {
          name: "WebFetch",
          input: { url: "https://example.com/a", prompt: "Summarise" },
          url: "https://example.com/a",
        }),
        buildItemStarted("t1", "search", "web_search", 2, {
          name: "WebSearch",
          input: { query: "effect schema" },
          query: "effect schema",
        }),
      ]).map((r) => [r.icon, r.label, r.target, r.targetIsCode, r.steps.length]),
    ).toEqual([
      ["globe", "Fetched", "https://example.com/a", true, 0],
      ["globe", "Searched the web", "effect schema", false, 0],
    ]);

    const fetch = (id: string, seconds: number) =>
      buildItemStarted("t1", id, "web_search", seconds, {
        name: "WebFetch",
        url: `https://x/${id}`,
      });
    const search = (id: string, seconds: number) =>
      buildItemStarted("t1", id, "web_search", seconds, { name: "WebSearch", query: id });
    expect(
      buildRowsOf([
        fetch("f1", 1),
        fetch("f2", 2),
        fetch("f3", 3),
        search("s1", 4),
        search("s2", 5),
        fetch("f4", 6),
      ]).map((r) => [r.label, r.steps.length]),
    ).toEqual([
      ["Fetched 3 pages", 3],
      ["Searched the web 2 times", 2],
      ["Fetched", 0],
    ]);
  });

  it("appends sending messages before pending, attaches sender and context, and preserves reference when empty", () => {
    const SENDING: Input = {
      id: "01a1317e-d8d3-7402-8971-cfcc37f653ca",
      sessionId: "s1",
      source: "user",
      actor: "user",
      text: "please rebase the pr on main",
      attachments: [],
      status: "queued",
      delivery: null,
      createdAt: buildInstant(60),
      deliveredAt: null,
      sentAt: buildInstant(60),
      reason: null,
      paused: false,
    };
    const SENT_BLOCK: ThreadBlock = {
      kind: "user",
      key: `sending:${SENDING.id}`,
      itemId: SENDING.id,
      text: "please rebase the pr on main",
      attachments: [],
      skills: [],
      steered: false,
      at: buildInstant(60),
      sending: true,
    };
    const EARLIER: ThreadBlock = {
      kind: "user",
      key: "user:u1",
      itemId: "u1",
      text: "Fix the typo.",
      attachments: [],
      skills: [],
      steered: false,
      at: buildInstant(0),
    };
    const EARLIER_ROWS = [
      buildTurnStarted("t1", 0),
      ...buildUserMessage("t1", "u1", 0, "Fix the typo."),
    ];
    const PENDING: ThreadBlock = { kind: "pending", key: "pending", since: buildInstant(1) };

    expect(appendSendingMessages([EARLIER], [SENDING], EARLIER_ROWS)).toEqual([
      EARLIER,
      SENT_BLOCK,
    ]);
    expect(appendSendingMessages([EARLIER, PENDING], [SENDING], EARLIER_ROWS)).toEqual([
      EARLIER,
      SENT_BLOCK,
      PENDING,
    ]);

    const sender = "01a12f36-0000-7000-8000-0000000000aa";
    expect(
      appendSendingMessages([EARLIER], [{ ...SENDING, actor: `session:${sender}` }], EARLIER_ROWS),
    ).toEqual([EARLIER, { ...SENT_BLOCK, senderSessionId: sender }]);

    const block = appendPromptContext("", {
      origin: { kind: "one" },
      things: [
        {
          entityId: "01a1317e-d8d3-7402-8971-cfcc37f653cb",
          ref: "linear:issue:northwind/SHOP-142",
          fields: [],
        },
      ],
    });
    const [withCtx] = appendSendingMessages(
      [],
      [{ ...SENDING, text: `Look into this.\n\n${block}` }],
      [],
    );
    expect(withCtx).toMatchObject({
      text: "Look into this.",
      context: { text: block, lineCount: 3 },
    });
    const [plain] = appendSendingMessages([], [SENDING], []);
    expect(plain).not.toHaveProperty("context");

    const unchanged = [EARLIER];
    expect(appendSendingMessages(unchanged, [], [])).toBe(unchanged);
  });

  it("maps transcript positions to block indices, handling steered messages, hidden rows, and unread positions", () => {
    const user = buildUserMessage("t1", "u1", 0, "Fix the login bug");
    const command = buildCommand("t1", "c1", 1, 2);
    const agentStart = buildItemStarted("t1", "a1", "assistant_message", 3);
    const firstText = buildText("t1", "a1", 3, "I found ");
    const secondText = buildText("t1", "a1", 4, "the bug.");
    const rows = [
      buildTurnStarted("t1", 0),
      ...user,
      ...command,
      agentStart,
      firstText,
      secondText,
      buildItemCompleted("t1", "a1", "assistant_message", 5),
      buildTurnCompleted("t1", 6),
    ];
    const blocks = buildThreadBlocks(rows, buildSessionAgentState(IDLE));
    expect(listKeys(blocks)).toEqual(["user:u1", "work:c1", "agent:a1"]);

    const indexAt = (row: TranscriptRow) => findBlockIndexAtPosition(rows, blocks, row.position);
    expect(user.map(indexAt)).toEqual([0, 0]);
    expect(command.map(indexAt)).toEqual([1, 1]);
    expect([firstText, secondText].map(indexAt)).toEqual([2, 2]);
    expect(findBlockIndexAtPosition(rows, blocks, rows[0]!.position)).toBe("none");
    expect(findBlockIndexAtPosition(rows, blocks, rows.at(-1)!.position)).toBe("none");
    expect(findBlockIndexAtPosition(rows, blocks, rows.at(-1)!.position + 100)).toBe("waiting");
    expect(findBlockIndexAtPosition(rows, blocks.slice(1), user[0]!.position)).toBe("none");

    // Late text after steered message maps back to the assistant block
    const first = buildItemStarted("t1", "a1", "assistant_message", 1);
    const steered = buildUserMessage("t1", "u2", 2, "Also check the logs", true);
    const late = buildText("t1", "a1", 3, "Done.");
    const steeredRows = [buildTurnStarted("t1", 0), first, ...steered, late];
    const steeredBlocks = buildThreadBlocks(steeredRows, buildSessionAgentState(IDLE));
    expect(listKeys(steeredBlocks)).toEqual(["agent:a1", "user:u2"]);
    expect(findBlockIndexAtPosition(steeredRows, steeredBlocks, late.position)).toBe(0);
    expect(findBlockIndexAtPosition(steeredRows, steeredBlocks, steered[0]!.position)).toBe(1);
  });
});

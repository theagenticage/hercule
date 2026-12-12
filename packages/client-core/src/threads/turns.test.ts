/**
 * Tests `buildTurns(rows, agent)`, which groups an agent's transcript rows
 * into turns.
 *
 * The fixtures use the Claude adapter's real shapes (spec 06 §6.3, and
 * `apps/runner/src/harnesses/claude-code.ts` / `claude-code-normalize.ts`):
 *
 * - a `user_message` item has `detail: { text }` on both `item.started` and
 *   `item.completed`;
 * - a tool item's `detail` on `item.started` is `{ name, input, kind? }`;
 * - assistant text and reasoning arrive only as `content.delta`, never on the
 *   `assistant_message` item events.
 */
import { describe, expect, it } from "vitest";
import { appendPromptContext, type SessionRequest, type TranscriptRow } from "@hercule/contract";
import type { AgentState } from "./agent-state";
import { buildTurns } from "./turns";
import { describeTurnDivider, describeTurnEnding, showsTurnDivider } from "./turn-divider";

const SESSION_ID = "session-1";

const buildAgentAskingAbout = (...itemIds: readonly string[]): AgentState => ({
  working: true,
  mayBeRunningTurn: true,
  openRequests: itemIds.map((itemId): SessionRequest => ({
    requestId: `r-${itemId}`,
    itemId,
    kind: "command_approval",
    decisions: ["allow", "deny"],
    detail: { command: "ls -la" },
  })),
  model: "claude-sonnet-5",
  isSubagent: false,
});

const AGENT_ASKING_NOTHING = buildAgentAskingAbout();

let idSeq = 0;
const nextId = (): string => `e${idSeq++}`;

const buildRow = (event: TranscriptRow["event"]): TranscriptRow => ({
  position: idSeq,
  at: event.at,
  event,
});

type ItemKindType = Extract<TranscriptRow["event"], { _tag: "item.started" }>["kind"];

describe("buildTurns", () => {
  it("groups multi-turn rows, joins distinct assistant messages, tracks hasOpenMessage, and separates steered user messages", () => {
    const rows: TranscriptRow[] = [
      buildRow({
        _tag: "turn.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:00.000Z",
        turnId: "t1",
      }),
      buildRow({
        _tag: "item.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:00.100Z",
        turnId: "t1",
        itemId: "u1",
        kind: "user_message",
        detail: { text: "Fix the login bug" },
      }),
      buildRow({
        _tag: "item.completed",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:00.100Z",
        turnId: "t1",
        itemId: "u1",
        kind: "user_message",
        status: "completed",
        detail: { text: "Fix the login bug" },
      }),
      buildRow({
        _tag: "item.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:01.000Z",
        turnId: "t1",
        itemId: "tool1",
        kind: "command_execution",
        detail: { name: "Bash", input: { command: "ls -la" } },
      }),
      buildRow({
        _tag: "content.delta",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:02.000Z",
        turnId: "t1",
        itemId: "a1",
        streamKind: "assistant_text",
        delta: "I'll ",
      }),
      buildRow({
        _tag: "content.delta",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:02.500Z",
        turnId: "t1",
        itemId: "a1",
        streamKind: "assistant_text",
        delta: "look at the file.",
      }),
      buildRow({
        _tag: "item.completed",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:03.000Z",
        turnId: "t1",
        itemId: "tool1",
        kind: "command_execution",
        status: "completed",
        detail: { name: "Bash", input: { command: "ls -la" } },
      }),
      buildRow({
        _tag: "item.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:03.500Z",
        turnId: "t1",
        itemId: "a1",
        kind: "assistant_message",
      }),
      buildRow({
        _tag: "item.completed",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:03.600Z",
        turnId: "t1",
        itemId: "a1",
        kind: "assistant_message",
        status: "completed",
      }),
      buildRow({
        _tag: "turn.completed",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:05.000Z",
        turnId: "t1",
        state: "completed",
      }),
      buildRow({
        _tag: "turn.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:01:00.000Z",
        turnId: "t2",
      }),
      buildRow({
        _tag: "item.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:01:00.100Z",
        turnId: "t2",
        itemId: "u2",
        kind: "user_message",
        detail: { text: "What about the tests?" },
      }),
      buildRow({
        _tag: "item.completed",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:01:00.100Z",
        turnId: "t2",
        itemId: "u2",
        kind: "user_message",
        status: "completed",
        detail: { text: "What about the tests?" },
      }),
      buildRow({
        _tag: "item.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:01:01.000Z",
        turnId: "t2",
        itemId: "edit1",
        kind: "file_change",
        detail: { name: "Edit", input: { path: "src/auth.ts" } },
      }),
      buildRow({
        _tag: "item.completed",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:01:01.500Z",
        turnId: "t2",
        itemId: "edit1",
        kind: "file_change",
        status: "completed",
        detail: { name: "Edit", input: { path: "src/auth.ts" } },
      }),
      buildRow({
        _tag: "content.delta",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:01:02.000Z",
        turnId: "t2",
        itemId: "a2",
        streamKind: "assistant_text",
        delta: "Added a test too.",
      }),
      buildRow({
        _tag: "turn.completed",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:01:03.000Z",
        turnId: "t2",
        state: "completed",
      }),
    ];

    const turns = buildTurns(rows, AGENT_ASKING_NOTHING).turns;
    expect(turns).toHaveLength(2);
    expect(turns[0]).toMatchObject({
      turnId: "t1",
      userMessages: [{ text: "Fix the login bug", steered: false }],
      assistantText: "I'll look at the file.",
      startedAt: "2026-09-08T10:00:00.000Z",
      duration: 5000,
      endState: "completed",
    });
    expect(turns[0]!.items.map((item) => item.itemId)).toEqual(["tool1"]);
    expect(turns[0]!.items[0]).toMatchObject({
      itemId: "tool1",
      kind: "command_execution",
      verb: "command",
      target: "ls -la",
      result: "completed",
    });
    expect(turns[1]).toMatchObject({
      turnId: "t2",
      userMessages: [{ text: "What about the tests?", steered: false }],
      assistantText: "Added a test too.",
      startedAt: "2026-09-08T10:01:00.000Z",
      duration: 3000,
    });
    expect(turns[1]!.items).toEqual([
      expect.objectContaining({ itemId: "edit1", verb: "edit", result: "completed" }),
    ]);

    // Distinct assistant_message items joined with blank line; hasOpenMessage tracking
    const delta = (itemId: string, text: string, turnId = "t1"): TranscriptRow =>
      buildRow({
        _tag: "content.delta",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:01.000Z",
        turnId,
        itemId,
        streamKind: "assistant_text",
        delta: text,
      });
    const completedMsg = (itemId: string, turnId = "t1"): TranscriptRow =>
      buildRow({
        _tag: "item.completed",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:02.000Z",
        turnId,
        itemId,
        kind: "assistant_message",
        status: "completed",
      });
    const twoMsgTurn = buildTurns(
      [
        buildRow({
          _tag: "turn.started",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T10:00:00.000Z",
          turnId: "t1",
        }),
        delta("a1", "Sleep 1 "),
        delta("a1", "of 4 finished."),
        delta("a2", "Sleep 2 of 4 finished."),
      ],
      AGENT_ASKING_NOTHING,
    ).turns[0]!;
    expect(twoMsgTurn.assistantText).toBe("Sleep 1 of 4 finished.\n\nSleep 2 of 4 finished.");

    const hasOpenMessage = (r: TranscriptRow[]) =>
      buildTurns(r, AGENT_ASKING_NOTHING).turns[0]!.hasOpenMessage;
    expect(hasOpenMessage([delta("a1", "First.")])).toBe(true);
    expect(hasOpenMessage([delta("a1", "First."), delta("a1", " More.")])).toBe(true);
    expect(hasOpenMessage([delta("a1", "First."), completedMsg("a1")])).toBe(false);
    expect(hasOpenMessage([delta("a1", "First."), completedMsg("a1"), delta("a2", "Second")])).toBe(
      true,
    );

    // Turn with only user + assistant message has no items
    const chatOnly = buildTurns(
      [
        buildRow({
          _tag: "turn.started",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T14:00:00.000Z",
          turnId: "t6",
        }),
        buildRow({
          _tag: "item.started",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T14:00:00.100Z",
          turnId: "t6",
          itemId: "u6",
          kind: "user_message",
          detail: { text: "Say hi" },
        }),
        delta("a6", "Hi!", "t6"),
        completedMsg("a6", "t6"),
        buildRow({
          _tag: "turn.completed",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T14:00:01.000Z",
          turnId: "t6",
          state: "completed",
        }),
      ],
      AGENT_ASKING_NOTHING,
    ).turns[0]!;
    expect(chatOnly.items).toEqual([]);
    expect(chatOnly.assistantText).toBe("Hi!");

    // Steered message from another agent joins the same turn
    const steeredTurn = buildTurns(
      [
        buildRow({
          _tag: "turn.started",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T16:00:00.000Z",
          turnId: "t8",
        }),
        buildRow({
          _tag: "item.started",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T16:00:00.100Z",
          turnId: "t8",
          itemId: "u8a",
          kind: "user_message",
          detail: { text: "Fix the login bug" },
        }),
        buildRow({
          _tag: "item.started",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T16:00:01.000Z",
          turnId: "t8",
          itemId: "u8b",
          kind: "user_message",
          detail: { text: "Also check auth.ts", steered: true, senderSessionId: "s-sender" },
        }),
        buildRow({
          _tag: "turn.completed",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T16:00:02.000Z",
          turnId: "t8",
          state: "completed",
        }),
      ],
      AGENT_ASKING_NOTHING,
    ).turns;
    expect(steeredTurn).toHaveLength(1);
    expect(steeredTurn[0]!.userMessages).toEqual([
      { itemId: "u8a", text: "Fix the login bug", attachments: [], skills: [], steered: false },
      {
        itemId: "u8b",
        text: "Also check auth.ts",
        attachments: [],
        skills: [],
        steered: true,
        senderSessionId: "s-sender",
      },
    ]);
  });

  it("summarizes item targets across tool kinds, fallbacks, missing details, unknown kinds, and item/turn statuses", () => {
    const startItem = (kind: ItemKindType, detail?: unknown) =>
      buildTurns(
        [
          buildRow({
            _tag: "item.started",
            eventId: nextId(),
            sessionId: SESSION_ID,
            at: "2026-09-08T10:00:00.000Z",
            turnId: "t1",
            itemId: "i1",
            kind,
            ...(detail === undefined ? {} : { detail: detail as never }),
          }),
        ],
        AGENT_ASKING_NOTHING,
      ).turns[0]!.items[0]!;

    const targetCases: readonly (readonly [string, ItemKindType, unknown, string])[] = [
      [
        "command",
        "command_execution",
        { name: "Bash", input: { command: "ls -la", description: "List" } },
        "ls -la",
      ],
      [
        "web_search",
        "web_search",
        { name: "WebSearch", input: { query: "3-D Secure challenge timeout" } },
        "3-D Secure challenge timeout",
      ],
      [
        "file_search",
        "file_search",
        { pattern: "handlePaymentResult", path: "src", name: "Grep" },
        "handlePaymentResult",
      ],
      ["file_change paths", "file_change", { paths: ["src/a.ts", "src/b.ts"] }, "src/a.ts"],
      [
        "non-string field raw JSON",
        "tool_call",
        { name: "McpTool", input: { command: 123 } },
        JSON.stringify({ name: "McpTool", input: { command: 123 } }),
      ],
      ["fallback file_path", "file_change", { input: { file_path: "src/auth.ts" } }, "src/auth.ts"],
      [
        "fallback description",
        "file_change",
        { input: { description: "Search the web" } },
        "Search the web",
      ],
      ["fallback name", "file_change", { name: "some_mcp_tool" }, "some_mcp_tool"],
      ["fallback raw JSON", "file_change", { foo: "bar" }, JSON.stringify({ foo: "bar" })],
      ["no detail", "tool_call", undefined, ""],
    ];
    for (const [label, kind, detail, expected] of targetCases) {
      expect(startItem(kind, detail).target, label).toBe(expected);
    }

    // Novel unknown kind doesn't crash
    const novelKind = "audio_generation" as unknown as ItemKindType;
    expect(startItem(novelKind, { note: "review mode" })).toMatchObject({ verb: "unknown" });

    // Open turn leaves duration/endState null and items running; turn states preserve endState
    const openTurn = buildTurns(
      [
        buildRow({
          _tag: "turn.started",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T11:00:00.000Z",
          turnId: "t3",
        }),
        buildRow({
          _tag: "item.started",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T11:00:01.000Z",
          turnId: "t3",
          itemId: "tool3",
          kind: "command_execution",
          detail: { name: "Bash", input: { command: "pnpm test" } },
        }),
      ],
      AGENT_ASKING_NOTHING,
    ).turns[0]!;
    expect(openTurn).toMatchObject({ duration: null, endState: null });
    expect(openTurn.items).toEqual([
      expect.objectContaining({ itemId: "tool3", result: "running" }),
    ]);

    const endTurn = (turnId: string, state: "completed" | "failed" | "interrupted") => [
      buildRow({
        _tag: "turn.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T12:00:00.000Z",
        turnId,
      }),
      buildRow({
        _tag: "turn.completed",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T12:00:22.000Z",
        turnId,
        state,
      }),
    ];
    expect(
      buildTurns(
        [
          ...endTurn("done", "completed"),
          ...endTurn("broke", "failed"),
          ...endTurn("stopped", "interrupted"),
        ],
        AGENT_ASKING_NOTHING,
      ).turns.map((turn) => [turn.turnId, turn.endState, turn.duration]),
    ).toEqual([
      ["done", "completed", 22000],
      ["broke", "failed", 22000],
      ["stopped", "interrupted", 22000],
    ]);

    // Failed and declined item results
    const failedDeclined = buildTurns(
      [
        buildRow({
          _tag: "turn.started",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T12:00:00.000Z",
          turnId: "t4",
        }),
        buildRow({
          _tag: "item.started",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T12:00:00.500Z",
          turnId: "t4",
          itemId: "edit4",
          kind: "file_change",
          detail: { name: "Edit", input: { path: "src/broken.ts" } },
        }),
        buildRow({
          _tag: "item.completed",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T12:00:01.000Z",
          turnId: "t4",
          itemId: "edit4",
          kind: "file_change",
          status: "failed",
        }),
        buildRow({
          _tag: "item.started",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T12:00:01.500Z",
          turnId: "t4",
          itemId: "tool4",
          kind: "tool_call",
          detail: { name: "mcp__example__do_thing", input: {}, kind: "mcp" },
        }),
        buildRow({
          _tag: "item.completed",
          eventId: nextId(),
          sessionId: SESSION_ID,
          at: "2026-09-08T12:00:02.000Z",
          turnId: "t4",
          itemId: "tool4",
          kind: "tool_call",
          status: "declined",
        }),
      ],
      AGENT_ASKING_NOTHING,
    ).turns[0]!.items;
    expect(failedDeclined).toEqual([
      expect.objectContaining({ itemId: "edit4", verb: "edit", result: "failed" }),
      expect.objectContaining({ itemId: "tool4", verb: "tool", result: "declined" }),
    ]);
  });

  it("marks open-request items as awaiting approval unless finished, and keeps attachments, skills, and context blocks on user messages", () => {
    const parkedRows: TranscriptRow[] = [
      buildRow({
        _tag: "turn.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T17:00:00.000Z",
        turnId: "t9",
      }),
      buildRow({
        _tag: "item.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T17:00:01.000Z",
        turnId: "t9",
        itemId: "tool9",
        kind: "command_execution",
        detail: { name: "Bash", input: { command: "ls -la" } },
      }),
      buildRow({
        _tag: "item.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T17:00:02.000Z",
        turnId: "t9",
        itemId: "tool10",
        kind: "file_change",
        detail: { input: { file_path: "src/auth.ts" } },
      }),
    ];

    expect(
      buildTurns(parkedRows, buildAgentAskingAbout("tool9")).turns[0]!.items.map((i) => i.result),
    ).toEqual(["awaiting approval", "running"]);
    expect(
      buildTurns(parkedRows, buildAgentAskingAbout("tool9", "tool10")).turns[0]!.items.map(
        (i) => i.result,
      ),
    ).toEqual(["awaiting approval", "awaiting approval"]);
    expect(
      buildTurns(parkedRows, AGENT_ASKING_NOTHING).turns[0]!.items.map((i) => i.result),
    ).toEqual(["running", "running"]);
    expect(
      buildTurns(
        [
          ...parkedRows,
          buildRow({
            _tag: "item.completed",
            eventId: nextId(),
            sessionId: SESSION_ID,
            at: "2026-09-08T17:00:03.000Z",
            turnId: "t9",
            itemId: "tool9",
            kind: "command_execution",
            status: "completed",
          }),
        ],
        buildAgentAskingAbout("tool9"),
      ).turns[0]!.items[0]!.result,
    ).toBe("completed");

    // Attachments & skills with referentially stable empty arrays
    const buildUserStarted = (itemId: string, detail: Record<string, unknown>): TranscriptRow =>
      buildRow({
        _tag: "item.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-09-08T10:00:00.100Z",
        turnId: "t1",
        itemId,
        kind: "user_message",
        detail: detail as never,
      });

    const firstImg = {
      id: "01920000-0000-7000-8000-000000000001",
      name: "before.png",
      mimeType: "image/png",
      sizeBytes: 2048,
    };
    const secondImg = {
      id: "01920000-0000-7000-8000-000000000002",
      name: "after.webp",
      mimeType: "image/webp",
      sizeBytes: 4096,
    };
    const imgTurn = buildTurns(
      [
        buildUserStarted("u1", { text: "Compare", attachments: [firstImg] }),
        buildUserStarted("u2", { text: "plain" }),
        buildUserStarted("u3", { text: "", attachments: [secondImg] }),
      ],
      AGENT_ASKING_NOTHING,
    ).turns[0]!;
    expect(imgTurn.userMessages.map((m) => m.attachments)).toEqual([[firstImg], [], [secondImg]]);

    const plainRow = [buildUserStarted("u1", { text: "Fix the login bug" })];
    const msgA = buildTurns(plainRow, AGENT_ASKING_NOTHING).turns[0]!.userMessages[0]!;
    const msgB = buildTurns(plainRow, AGENT_ASKING_NOTHING).turns[0]!.userMessages[0]!;
    expect(msgA.attachments).toBe(msgB.attachments);
    expect(msgA.skills).toBe(msgB.skills);

    const skillTurn = buildTurns(
      [
        buildUserStarted("u1", { text: "x", skills: ["review", "webshop:release"] }),
        buildUserStarted("u2", { text: "x", skills: ["review", 3, null, { name: "a" }] }),
        buildUserStarted("u3", { text: "x", skills: "review" }),
        buildUserStarted("u4", { text: "x", skills: [4] }),
      ],
      AGENT_ASKING_NOTHING,
    ).turns[0]!;
    expect(skillTurn.userMessages.map((m) => m.skills)).toEqual([
      ["review", "webshop:release"],
      ["review"],
      [],
      [],
    ]);

    // Prompt context block parsing: first message only, not subagent briefs, not near misses
    const THING_ID = "01a1317e-d8d3-7402-8971-cfcc37f653ca";
    const BLOCK = appendPromptContext("", {
      origin: { kind: "one" },
      things: [
        {
          entityId: THING_ID,
          ref: "linear:issue:northwind/SHOP-142",
          title: "Show the delivery cost",
          fields: [],
        },
      ],
    });
    const readSent = (text: string, senderSessionId?: string, earlier = 0, isSubagent = false) => {
      const rows = [
        ...Array.from({ length: earlier }, (_, i) =>
          buildUserStarted(`e-${String(i)}`, { text: "Hi" }),
        ),
        buildUserStarted("u1", {
          text,
          ...(senderSessionId === undefined ? {} : { senderSessionId }),
        }),
      ];
      return buildTurns(rows, { ...AGENT_ASKING_NOTHING, isSubagent }).turns[0]?.userMessages[
        earlier
      ];
    };

    expect(readSent(`Look into this.\n\n${BLOCK}`)).toMatchObject({
      text: "Look into this.",
      context: {
        text: BLOCK,
        lineCount: 3,
        things: [{ entityId: THING_ID, title: "Show the delivery cost" }],
      },
    });
    expect(readSent(BLOCK)).toMatchObject({ text: "", context: { text: BLOCK } });
    expect(readSent(`Look into this.\n\n${BLOCK}`, "s-spawner")).toMatchObject({
      text: "Look into this.",
      senderSessionId: "s-spawner",
      context: { text: BLOCK },
    });
    const laterText = `Look into this.\n\n${BLOCK}`;
    for (const sender of [undefined, "s-sender"]) {
      const m = readSent(laterText, sender, 1);
      expect(m).toMatchObject({ text: laterText });
      expect(m).not.toHaveProperty("context");
    }
    const subBrief = readSent(`Investigate.\n\n${BLOCK}`, undefined, 0, true);
    expect(subBrief).toMatchObject({ text: `Investigate.\n\n${BLOCK}` });
    expect(subBrief).not.toHaveProperty("context");

    const nearMiss = `Look.\n\n${BLOCK.replace("hercule entity read", "hercule entity show")}`;
    expect(readSent("Fix the login bug")).not.toHaveProperty("context");
    expect(readSent(nearMiss)).toMatchObject({ text: nearMiss });
    expect(readSent(nearMiss)).not.toHaveProperty("context");
  });

  it("places runtime errors, notices, warnings, and unknown events inside or outside turns, handling late completions", () => {
    const INSTALL_COMMAND = "hercule runner install-harness r1 --harness claude-code/claude-code";
    const base = (pos: number, at: string) => ({ eventId: `n${pos}`, sessionId: SESSION_ID, at });
    const row = (pos: number, event: TranscriptRow["event"]): TranscriptRow => ({
      position: pos,
      at: event.at,
      event,
    });
    const turnStarted = (pos: number, turnId: string, at: string) =>
      row(pos, { _tag: "turn.started", ...base(pos, at), turnId });
    const turnCompleted = (pos: number, turnId: string, at: string) =>
      row(pos, { _tag: "turn.completed", ...base(pos, at), turnId, state: "failed" });
    const errorRow = (pos: number, at: string, over: { turnId?: string; message?: string }) =>
      row(pos, { _tag: "runtime.error", ...base(pos, at), class: "HarnessNotInstalled", ...over });

    // Named turn error
    const inTurn = buildTurns(
      [
        turnStarted(1, "t1", "2026-09-08T10:00:00.000Z"),
        errorRow(2, "2026-09-08T10:00:01.000Z", { turnId: "t1", message: "Context window full." }),
        turnCompleted(3, "t1", "2026-09-08T10:00:02.000Z"),
      ],
      AGENT_ASKING_NOTHING,
    );
    expect(inTurn.outsideRuntimeNotes).toEqual([]);
    expect(inTurn.turns[0]?.runtimeNotes).toEqual([
      {
        key: "runtime.error:2",
        severity: "error",
        message: "Context window full.",
        at: "2026-09-08T10:00:01.000Z",
      },
    ]);

    // Open turn error + late completion of earlier turn + duplicate earlier completion
    expect(
      buildTurns(
        [
          turnStarted(1, "t1", "2026-09-08T10:00:00.000Z"),
          errorRow(2, "2026-09-08T10:00:01.000Z", { message: "Rate limited." }),
        ],
        AGENT_ASKING_NOTHING,
      ).turns[0]?.runtimeNotes.map((n) => n.message),
    ).toEqual(["Rate limited."]);

    const lateEnd = buildTurns(
      [
        turnStarted(1, "t1", "2026-09-08T10:00:00.000Z"),
        turnStarted(2, "t2", "2026-09-08T10:00:01.000Z"),
        turnCompleted(3, "t1", "2026-09-08T10:00:02.000Z"),
        errorRow(4, "2026-09-08T10:00:03.000Z", { message: "Rate limited." }),
      ],
      AGENT_ASKING_NOTHING,
    );
    expect(lateEnd.outsideRuntimeNotes).toEqual([]);
    expect(
      lateEnd.turns.find((t) => t.turnId === "t2")?.runtimeNotes.map((n) => n.message),
    ).toEqual(["Rate limited."]);
    expect(lateEnd.turns.find((t) => t.turnId === "t1")?.endState).toBe("failed");
    expect(lateEnd.turns.find((t) => t.turnId === "t2")?.endState).toBeNull();

    expect(
      buildTurns(
        [
          turnStarted(1, "t1", "2026-09-08T10:00:00.000Z"),
          turnCompleted(2, "t1", "2026-09-08T10:00:01.000Z"),
          turnStarted(3, "t2", "2026-09-08T10:00:02.000Z"),
          turnCompleted(4, "t1", "2026-09-08T10:00:03.000Z"),
          errorRow(5, "2026-09-08T10:00:04.000Z", { message: "Rate limited." }),
        ],
        AGENT_ASKING_NOTHING,
      ).turns.find((t) => t.turnId === "t2")?.runtimeNotes,
    ).toHaveLength(1);

    // Pre-restart completion or unknown turn completion closes the open turn
    const preRestart = buildTurns(
      [
        turnStarted(1, "t1", "2026-09-08T10:00:00.000Z"),
        row(2, { _tag: "session.started", ...base(2, "2026-09-08T10:00:01.000Z") }),
        turnStarted(3, "t2", "2026-09-08T10:00:02.000Z"),
        turnCompleted(4, "t1", "2026-09-08T10:00:03.000Z"),
        errorRow(5, "2026-09-08T10:00:04.000Z", { message: "Rate limited." }),
      ],
      AGENT_ASKING_NOTHING,
    );
    expect(preRestart.outsideRuntimeNotes).toHaveLength(1);
    expect(preRestart.turns.find((t) => t.turnId === "t2")?.runtimeNotes).toEqual([]);

    expect(
      buildTurns(
        [
          turnStarted(1, "t1", "2026-09-08T10:00:00.000Z"),
          turnCompleted(2, "t2", "2026-09-08T10:00:01.000Z"),
          errorRow(3, "2026-09-08T10:00:02.000Z", { message: "Rate limited." }),
        ],
        AGENT_ASKING_NOTHING,
      ).outsideRuntimeNotes.map((n) => n.message),
    ).toEqual(["Rate limited."]);

    // Outside turn errors with turnsBefore counts
    const beforeAny = buildTurns(
      [
        errorRow(1, "2026-09-08T10:00:00.000Z", {
          message: `Claude Code is not installed on this runner. Install it with: \`${INSTALL_COMMAND}\``,
        }),
      ],
      AGENT_ASKING_NOTHING,
    );
    expect(beforeAny.turns).toEqual([]);
    expect(beforeAny.outsideRuntimeNotes).toEqual([
      {
        key: "runtime.error:1",
        severity: "error",
        message: expect.stringContaining(INSTALL_COMMAND) as unknown,
        at: "2026-09-08T10:00:00.000Z",
        turnsBefore: 0,
      },
    ]);

    const betweenTurns = buildTurns(
      [
        turnStarted(1, "t1", "2026-09-08T10:00:00.000Z"),
        turnCompleted(2, "t1", "2026-09-08T10:00:01.000Z"),
        errorRow(3, "2026-09-08T10:00:02.000Z", { message: "after a completed turn" }),
        turnStarted(4, "t2", "2026-09-08T10:00:03.000Z"),
        row(5, { _tag: "session.exited", ...base(5, "2026-09-08T10:00:04.000Z"), reason: "crash" }),
        errorRow(6, "2026-09-08T10:00:05.000Z", { message: "after an abandoned turn" }),
      ],
      AGENT_ASKING_NOTHING,
    );
    expect(betweenTurns.turns.map((t) => t.runtimeNotes)).toEqual([[], []]);
    expect(betweenTurns.outsideRuntimeNotes.map((n) => [n.message, n.turnsBefore])).toEqual([
      ["after a completed turn", 1],
      ["after an abandoned turn", 2],
    ]);

    // Runtime notices, unknown events, warnings, error class fallback, and MCP servers
    const notices = buildTurns(
      [
        turnStarted(1, "t1", "2026-09-08T10:00:00.000Z"),
        row(2, {
          _tag: "runtime.notice",
          ...base(2, "2026-09-08T10:00:01.000Z"),
          turnId: "t1",
          message: "Recalled 2 memories",
        }),
        row(3, {
          _tag: "runtime.notice",
          ...base(3, "2026-09-08T10:00:02.000Z"),
          message: "Conversation was cleared",
        }),
        turnCompleted(4, "t1", "2026-09-08T10:00:03.000Z"),
        row(5, {
          _tag: "runtime.notice",
          ...base(5, "2026-09-08T10:00:04.000Z"),
          message: "Between turns",
        }),
      ],
      AGENT_ASKING_NOTHING,
    );
    expect(notices.turns[0]?.runtimeNotes.map((n) => [n.key, n.severity, n.message])).toEqual([
      ["runtime.notice:2", "notice", "Recalled 2 memories"],
      ["runtime.notice:3", "notice", "Conversation was cleared"],
    ]);
    expect(notices.outsideRuntimeNotes.map((n) => [n.severity, n.message])).toEqual([
      ["notice", "Between turns"],
    ]);

    const unknownRow = (pos: number, originalType: string) =>
      row(pos, {
        _tag: "unknown",
        ...base(pos, "2026-09-08T10:00:01.000Z"),
        originalType,
        payload: { _tag: originalType },
      });
    const unknowns = buildTurns(
      [
        unknownRow(1, "before.any.turn"),
        turnStarted(2, "t1", "2026-09-08T10:00:00.000Z"),
        unknownRow(3, "turn.`plan`.updated"),
      ],
      AGENT_ASKING_NOTHING,
    );
    expect(unknowns.outsideRuntimeNotes.map((n) => [n.severity, n.message])).toEqual([
      ["notice", "Unknown event: before.any.turn"],
    ]);
    expect(unknowns.turns[0]?.runtimeNotes.map((n) => [n.key, n.severity, n.message])).toEqual([
      ["unknown:3", "notice", "Unknown event: turn.plan.updated"],
    ]);

    const mcpServers = [{ mcpServerId: "s-work", reason: "needs-sign-in" as const }];
    const warnErr = buildTurns(
      [
        turnStarted(1, "t1", "2026-09-08T10:00:00.000Z"),
        row(2, {
          _tag: "runtime.warning",
          ...base(2, "2026-09-08T10:00:01.000Z"),
          turnId: "t1",
          message: "Sentry (work) needs sign-in",
          mcpServers,
        }),
        row(3, {
          _tag: "runtime.warning",
          ...base(3, "2026-09-08T10:00:01.000Z"),
          message: "Retrying the request.",
        }),
        errorRow(4, "2026-09-08T10:00:02.000Z", {}),
      ],
      AGENT_ASKING_NOTHING,
    ).turns[0]!.runtimeNotes;
    expect(warnErr.map((n) => [n.severity, n.message])).toEqual([
      ["warning", "Sentry (work) needs sign-in"],
      ["warning", "Retrying the request."],
      ["error", "HarnessNotInstalled"],
    ]);
    expect(warnErr[0]?.mcpServers).toEqual(mcpServers);
    expect(warnErr[1]).not.toHaveProperty("mcpServers");
  });

  it("handles context_compaction and unknown items across start, update, and completion details", () => {
    const buildItemRows = (
      kind: "context_compaction" | "unknown",
      startDetail: unknown,
      completion?: { readonly status: "completed" | "failed"; readonly detail?: unknown },
    ): TranscriptRow[] => [
      buildRow({
        _tag: "turn.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-10-28T09:00:00.000Z",
        turnId: "t1",
      }),
      buildRow({
        _tag: "item.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: "2026-10-28T09:00:01.000Z",
        turnId: "t1",
        itemId: "i1",
        kind,
        ...(startDetail === undefined ? {} : { detail: startDetail as never }),
      }),
      ...(completion === undefined
        ? []
        : [
            buildRow({
              _tag: "item.completed",
              eventId: nextId(),
              sessionId: SESSION_ID,
              at: "2026-10-28T09:00:02.000Z",
              turnId: "t1",
              itemId: "i1",
              kind,
              status: completion.status,
              ...(completion.detail === undefined ? {} : { detail: completion.detail as never }),
            }),
          ]),
    ];

    expect(
      buildTurns(
        buildItemRows("context_compaction", undefined, {
          status: "completed",
          detail: {
            trigger: "auto",
            tokensBefore: 182_000,
            tokensAfter: 31_000,
            summary: "The user asked for a login fix.",
          },
        }),
        AGENT_ASKING_NOTHING,
      ).turns[0]!.items,
    ).toEqual([
      {
        itemId: "i1",
        kind: "context_compaction",
        verb: "compaction",
        target: "182k → 31k tokens (auto)",
        result: "completed",
        todoSteps: [],
        reasoningText: "",
        compactionSummary: "The user asked for a login fix.",
      },
    ]);

    const noSummaryCases = [
      ["running compaction", buildItemRows("context_compaction", { summary: "At start." })],
      [
        "completed without summary",
        buildItemRows("context_compaction", undefined, {
          status: "completed",
          detail: { trigger: "auto", tokensBefore: 182_000, tokensAfter: 31_000 },
        }),
      ],
      [
        "empty summary",
        buildItemRows("context_compaction", undefined, {
          status: "completed",
          detail: { summary: "" },
        }),
      ],
      [
        "blank summary",
        buildItemRows("context_compaction", undefined, {
          status: "completed",
          detail: { summary: " \n\t " },
        }),
      ],
      [
        "non-compaction item",
        buildItemRows("unknown", undefined, {
          status: "completed",
          detail: { summary: "Not a compaction." },
        }),
      ],
    ] as const;
    for (const [label, rows] of noSummaryCases) {
      expect(buildTurns(rows, AGENT_ASKING_NOTHING).turns[0]!.items[0], label).not.toHaveProperty(
        "compactionSummary",
      );
    }

    expect(
      buildTurns(
        buildItemRows(
          "context_compaction",
          { summary: "Written at the start." },
          { status: "failed" },
        ),
        AGENT_ASKING_NOTHING,
      ).turns[0]!.items[0],
    ).toMatchObject({ result: "failed", compactionSummary: "Written at the start." });

    expect(
      buildTurns(buildItemRows("context_compaction", undefined), AGENT_ASKING_NOTHING).turns[0]!
        .items[0],
    ).toMatchObject({ verb: "compaction", target: "", result: "running" });

    expect(
      buildTurns(
        buildItemRows(
          "context_compaction",
          { trigger: "manual", tokensBefore: 21_326, tokensAfter: 6086 },
          { status: "failed" },
        ),
        AGENT_ASKING_NOTHING,
      ).turns[0]!.items[0],
    ).toMatchObject({ target: "21.3k → 6.1k tokens (manual)", result: "failed" });

    expect(
      buildTurns(
        buildItemRows(
          "context_compaction",
          { trigger: "auto", tokensBefore: 182_000, tokensAfter: 40_000 },
          {
            status: "completed",
            detail: { tokensAfter: 31_000, summary: "The user asked for a fix." },
          },
        ),
        AGENT_ASKING_NOTHING,
      ).turns[0]!.items[0],
    ).toMatchObject({ target: "182k → 31k tokens (auto)", result: "completed" });

    expect(
      buildTurns(
        buildItemRows("context_compaction", undefined, {
          status: "completed",
          detail: { trigger: "auto", preTokens: 182_000, postTokens: 31_000 },
        }),
        AGENT_ASKING_NOTHING,
      ).turns[0]!.items[0],
    ).toMatchObject({ verb: "compaction", target: "", result: "completed" });

    expect(
      buildTurns(
        buildItemRows("unknown", { label: "claude: system/foo_bar" }),
        AGENT_ASKING_NOTHING,
      ).turns[0]!.items[0],
    ).toMatchObject({ verb: "unknown", target: "claude: system/foo_bar" });

    expect(
      buildTurns(buildItemRows("unknown", undefined), AGENT_ASKING_NOTHING).turns[0]!.items[0],
    ).toMatchObject({ verb: "unknown", target: "" });
  });

  it("handles todo lists, waits, image generation, web search/fetch updates, compaction updates, and MCP tool names", () => {
    const AT = "2026-10-29T09:00:00.000Z";
    type Status = "pending" | "in_progress" | "completed";
    const todo = (...statuses: readonly Status[]) => ({
      steps: statuses.map((status, index) => ({ text: `step ${index + 1}`, status })),
    });
    const buildRowsOfItem = (
      kind: ItemKindType,
      startDetail: unknown,
      ...events: readonly (
        | { readonly _tag: "item.updated"; readonly detail?: unknown }
        | {
            readonly _tag: "item.completed";
            readonly status: "completed" | "failed";
            readonly detail?: unknown;
          }
      )[]
    ): TranscriptRow[] => [
      buildRow({
        _tag: "turn.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: AT,
        turnId: "t1",
      }),
      buildRow({
        _tag: "item.started",
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: AT,
        turnId: "t1",
        itemId: "i1",
        kind,
        detail: startDetail as never,
      }),
      ...events.map((event) =>
        event._tag === "item.updated"
          ? buildRow({
              _tag: "item.updated",
              eventId: nextId(),
              sessionId: SESSION_ID,
              at: AT,
              turnId: "t1",
              itemId: "i1",
              kind,
              ...(event.detail === undefined ? {} : { detail: event.detail as never }),
            })
          : buildRow({
              _tag: "item.completed",
              eventId: nextId(),
              sessionId: SESSION_ID,
              at: AT,
              turnId: "t1",
              itemId: "i1",
              kind,
              status: event.status,
              ...(event.detail === undefined ? {} : { detail: event.detail as never }),
            }),
      ),
    ];
    const readItems = (rows: readonly TranscriptRow[]) =>
      buildTurns(rows, AGENT_ASKING_NOTHING).turns[0]!.items;

    // Todo list updates, invalid update resilience, progress targets, truncation, completion, failed status
    const todoRows = buildRowsOfItem(
      "todo_list",
      todo("in_progress", "pending"),
      { _tag: "item.updated", detail: todo("completed", "in_progress") },
      { _tag: "item.updated", detail: todo("completed", "completed") },
    );
    expect(readItems(todoRows)).toEqual([
      {
        itemId: "i1",
        kind: "todo_list",
        verb: "tasks",
        target: "2/2",
        result: "completed",
        todoSteps: todo("completed", "completed").steps,
        reasoningText: "",
      },
    ]);
    expect(readItems(todoRows.slice(0, 3))[0]!.target).toBe("1/2 · step 2");
    expect(readItems(todoRows.slice(0, 2))[0]!.target).toBe("0/2 · step 1");

    expect(
      readItems(
        buildRowsOfItem(
          "todo_list",
          todo("in_progress", "pending"),
          { _tag: "item.updated" },
          { _tag: "item.updated", detail: { steps: 3 } },
          { _tag: "item.updated", detail: { steps: [{ text: "step 9", status: "blocked" }] } },
          { _tag: "item.updated", detail: { steps: [{ text: "", status: "pending" }] } },
        ),
      )[0],
    ).toMatchObject({ target: "0/2 · step 1", todoSteps: todo("in_progress", "pending").steps });

    expect(
      readItems(
        buildRowsOfItem("todo_list", todo("completed", "in_progress", "in_progress", "pending")),
      )[0]!.target,
    ).toBe("1/4 · step 2");
    expect(readItems(buildRowsOfItem("todo_list", todo("completed", "pending")))[0]!.target).toBe(
      "1/2",
    );
    expect(readItems(buildRowsOfItem("todo_list", { steps: [] }))[0]).toMatchObject({
      target: "0/0",
      todoSteps: [],
    });

    expect(
      readItems(
        buildRowsOfItem("todo_list", {
          steps: [{ text: "First line\nsecond line", status: "in_progress" }],
        }),
      )[0]!.target,
    ).toBe("0/1 · First line");
    const wideItem = readItems(
      buildRowsOfItem("todo_list", { steps: [{ text: "x".repeat(512), status: "in_progress" }] }),
    )[0]!;
    expect(wideItem.target).toBe(`0/1 · ${"x".repeat(194)}…`);
    expect(wideItem.todoSteps[0]!.text).toHaveLength(512);

    const ghostUpdate = buildRow({
      _tag: "item.updated",
      eventId: nextId(),
      sessionId: SESSION_ID,
      at: AT,
      turnId: "t1",
      itemId: "ghost",
      kind: "todo_list",
      detail: todo("completed") as never,
    });
    expect(readItems([...buildRowsOfItem("todo_list", todo("pending")), ghostUpdate])).toHaveLength(
      1,
    );

    expect(
      readItems(
        buildRowsOfItem("todo_list", todo("in_progress", "pending"), {
          _tag: "item.completed",
          status: "completed",
          detail: todo("completed", "completed"),
        }),
      )[0]!.target,
    ).toBe("2/2");
    expect(
      readItems(
        buildRowsOfItem("todo_list", todo("in_progress", "pending"), {
          _tag: "item.completed",
          status: "completed",
        }),
      )[0]!.target,
    ).toBe("0/2 · step 1");
    expect(
      readItems(
        buildRowsOfItem("todo_list", todo("in_progress", "pending"), {
          _tag: "item.completed",
          status: "completed",
          detail: { steps: 1 },
        }),
      )[0]!.target,
    ).toBe("0/2 · step 1");
    expect(
      readItems(
        buildRowsOfItem("todo_list", todo("pending"), { _tag: "item.completed", status: "failed" }),
      )[0]!.result,
    ).toBe("failed");

    // Wait durations
    const waitCases = [
      [{ durationMs: 30_000 }, "30s"],
      [{ durationMs: 90_000 }, "1m 30s"],
      [{ durationMs: 500 }, "500ms"],
      [{ durationMs: "30s" }, ""],
      [undefined, ""],
    ] as const;
    for (const [detail, target] of waitCases) {
      expect(readItems(buildRowsOfItem("wait", detail))[0], JSON.stringify(detail)).toMatchObject({
        verb: "wait",
        target,
      });
    }

    // Image generation
    expect(
      readItems(buildRowsOfItem("image_generation", { path: "/tmp/logo.png" }))[0],
    ).toMatchObject({ verb: "image", target: "/tmp/logo.png" });
    expect(readItems(buildRowsOfItem("image_generation", {}))[0]).toMatchObject({
      verb: "image",
      target: "",
    });
    expect(
      readItems(
        buildRowsOfItem(
          "image_generation",
          {},
          { _tag: "item.updated", detail: { path: "/tmp/late.png" } },
          { _tag: "item.completed", status: "completed" },
        ),
      )[0],
    ).toMatchObject({ target: "/tmp/late.png", result: "completed" });

    // Web search / fetch + updates
    const searchToFetch = buildRowsOfItem(
      "web_search",
      { query: "effect schema" },
      { _tag: "item.updated", detail: { url: "https://example.com/a" } },
      { _tag: "item.updated" },
    );
    expect(readItems(searchToFetch.slice(0, 2))[0]).toMatchObject({
      verb: "search",
      target: "effect schema",
    });
    expect(readItems(searchToFetch)[0]).toMatchObject({
      verb: "fetch",
      target: "https://example.com/a",
    });
    expect(
      readItems(
        buildRowsOfItem("web_search", {
          name: "WebFetch",
          input: { url: "https://example.com/a" },
          url: "https://example.com/a",
        }),
      )[0],
    ).toMatchObject({ verb: "fetch", target: "https://example.com/a" });
    expect(
      readItems(
        buildRowsOfItem("web_search", {
          name: "WebSearch",
          input: { query: "effect schema" },
          query: "effect schema",
        }),
      )[0],
    ).toMatchObject({ verb: "search", target: "effect schema" });
    expect(
      readItems(buildRowsOfItem("web_search", { input: { query: "codex" } }))[0],
    ).toMatchObject({ verb: "search", target: "codex" });

    // Compaction updates merged with completion
    expect(
      readItems(
        buildRowsOfItem(
          "context_compaction",
          { trigger: "auto", tokensBefore: 100_000 },
          { _tag: "item.updated", detail: { trigger: "auto", tokensBefore: 182_000 } },
          { _tag: "item.updated", detail: { tokensBefore: "lots" } },
          { _tag: "item.completed", status: "completed", detail: { tokensAfter: 31_000 } },
        ),
      )[0]!.target,
    ).toBe("182k → 31k tokens (auto)");
    expect(
      readItems(
        buildRowsOfItem(
          "context_compaction",
          { trigger: "auto" },
          { _tag: "item.updated", detail: { summary: "Given while it ran." } },
          { _tag: "item.completed", status: "completed", detail: { tokensAfter: 31_000 } },
        ),
      )[0]!.compactionSummary,
    ).toBe("Given while it ran.");

    // API connector MCP tool name
    expect(
      readItems(
        buildRowsOfItem("tool_call", {
          name: "create_issue",
          input: {},
          kind: "mcp",
          server: "github",
        }),
      )[0],
    ).toMatchObject({ verb: "tool", target: "github/create_issue" });
  });

  it("joins reasoning deltas in order, attaches late deltas, drops unknown or blank reasoning, and hides divider for empty reasoning", () => {
    const AT = "2026-12-04T09:00:00.000Z";
    const buildTurnRow = (event: Record<string, unknown>): TranscriptRow =>
      buildRow({
        eventId: nextId(),
        sessionId: SESSION_ID,
        at: AT,
        turnId: "t1",
        ...event,
      } as TranscriptRow["event"]);
    const buildReasoning = (itemId: string, delta?: string): TranscriptRow[] => [
      buildTurnRow({ _tag: "item.started", itemId, kind: "reasoning" }),
      ...(delta === undefined
        ? []
        : [buildTurnRow({ _tag: "content.delta", itemId, streamKind: "reasoning_text", delta })]),
      buildTurnRow({ _tag: "item.completed", itemId, kind: "reasoning", status: "completed" }),
    ];
    const TURN_START = buildTurnRow({ _tag: "turn.started" });
    const TURN_END = buildTurnRow({ _tag: "turn.completed", state: "completed" });

    const [joined] = buildTurns(
      [
        TURN_START,
        buildTurnRow({ _tag: "item.started", itemId: "r1", kind: "reasoning" }),
        buildTurnRow({
          _tag: "content.delta",
          itemId: "r1",
          streamKind: "reasoning_text",
          delta: "**Plan**\n\n",
        }),
        buildTurnRow({
          _tag: "content.delta",
          itemId: "r1",
          streamKind: "reasoning_text",
          delta: "Read the tests.",
        }),
        TURN_END,
      ],
      AGENT_ASKING_NOTHING,
    ).turns;
    expect(joined!.items).toMatchObject([
      { itemId: "r1", kind: "reasoning", reasoningText: "**Plan**\n\nRead the tests." },
    ]);
    expect(joined!.assistantText).toBe("");

    expect(
      buildTurns(
        [
          TURN_START,
          ...buildReasoning("r1"),
          buildTurnRow({
            _tag: "content.delta",
            itemId: "r1",
            streamKind: "reasoning_text",
            delta: "Late.",
          }),
          TURN_END,
        ],
        AGENT_ASKING_NOTHING,
      ).turns[0]!.items,
    ).toMatchObject([{ itemId: "r1", result: "completed", reasoningText: "Late." }]);

    expect(
      buildTurns(
        [
          TURN_START,
          buildTurnRow({
            _tag: "content.delta",
            itemId: "r9",
            streamKind: "reasoning_text",
            delta: "Lost.",
          }),
          TURN_END,
        ],
        AGENT_ASKING_NOTHING,
      ).turns[0]!.items,
    ).toEqual([]);

    expect(
      buildTurns(
        [
          TURN_START,
          ...buildReasoning("r1"),
          ...buildReasoning("r3", " \n\t "),
          buildTurnRow({ _tag: "item.started", itemId: "c1", kind: "command_execution" }),
          ...buildReasoning("r2", "Check the output."),
          TURN_END,
        ],
        AGENT_ASKING_NOTHING,
      ).turns[0]!.items.map((item) => item.itemId),
    ).toEqual(["c1", "r2"]);

    const [emptyOnly] = buildTurns(
      [TURN_START, ...buildReasoning("r1"), TURN_END],
      AGENT_ASKING_NOTHING,
    ).turns;
    expect(emptyOnly!.items).toEqual([]);
    expect(showsTurnDivider(emptyOnly!, false)).toBe(false);
  });
});

/**
 * The time a turn sat parked on a Request is left out of its duration and
 * its live count (#319). Times are seconds after 10:00.
 */
describe("buildTurns waits", () => {
  const START = Date.parse("2026-09-08T10:00:00.000Z");
  const at = (seconds: number): string => new Date(START + seconds * 1000).toISOString();
  const envelope = (seconds: number) => ({
    eventId: nextId(),
    sessionId: SESSION_ID,
    at: at(seconds),
  });
  const started = (turnId: string, seconds: number) =>
    buildRow({ _tag: "turn.started", ...envelope(seconds), turnId });
  const completed = (
    turnId: string,
    seconds: number,
    state: "completed" | "failed" | "interrupted" = "completed",
  ) => buildRow({ _tag: "turn.completed", ...envelope(seconds), turnId, state });
  const command = (turnId: string, itemId: string, seconds: number) =>
    buildRow({
      _tag: "item.started",
      ...envelope(seconds),
      turnId,
      itemId,
      kind: "command_execution",
      detail: { name: "Bash", input: { command: "rm -rf build" } },
    });
  const opened = (seconds: number, requestId: string, itemId: string) =>
    buildRow({
      _tag: "request.opened",
      ...envelope(seconds),
      request: {
        requestId,
        itemId,
        kind: "command_approval",
        decisions: ["allow", "deny"],
        detail: { command: "rm -rf build" },
      },
    });
  const resolved = (seconds: number, requestId: string) =>
    buildRow({ _tag: "request.resolved", ...envelope(seconds), requestId, decision: "allow" });
  const readDivider = (rows: TranscriptRow[], agent: AgentState, nowSeconds: number) => {
    const turn = buildTurns(rows, agent).turns.at(-1)!;
    return describeTurnDivider(turn, turn.duration === null, START + nowSeconds * 1000);
  };

  // The agent works 4s, asks for an approval, the user answers 90s later, and the agent works 6s more.
  const parked = () => [started("t1", 0), command("t1", "c1", 2), opened(4, "r-c1", "c1")];

  it("counts a turn that waited 90s on a Request and worked 10s as 10s, live and after", () => {
    const asking = buildAgentAskingAbout("c1");
    const rows = parked();
    expect(readDivider(rows, asking, 5)).toBe("Working for 4s");
    expect(readDivider(rows, asking, 64)).toBe("Working for 4s");
    rows.push(resolved(94, "r-c1"));
    expect(readDivider(rows, AGENT_ASKING_NOTHING, 96)).toBe("Working for 6s");
    rows.push(completed("t1", 100));
    expect(buildTurns(rows, AGENT_ASKING_NOTHING).turns[0]!.duration).toBe(10_000);
    expect(readDivider(rows, AGENT_ASKING_NOTHING, 500)).toBe("Worked for 10s");
  });

  it("stands still while the transcript holds the Request open, whatever the agent's record says", () => {
    // The record already dropped the Request; its resolve row has not arrived yet.
    expect(readDivider(parked(), AGENT_ASKING_NOTHING, 64)).toBe("Working for 4s");
    // The record still lists the Request; its resolve row has arrived.
    const rows = [...parked(), resolved(94, "r-c1")];
    expect(readDivider(rows, buildAgentAskingAbout("c1"), 96)).toBe("Working for 6s");
  });

  it("ends a wait with no resolve at the turn's end, when the turn is stopped or fails while parked", () => {
    expect(
      readDivider([...parked(), completed("t1", 50, "interrupted")], AGENT_ASKING_NOTHING, 500),
    ).toBe("Stopped after 4s");
    expect(
      readDivider([...parked(), completed("t1", 50, "failed")], AGENT_ASKING_NOTHING, 500),
    ).toBe("Failed after 4s");
  });

  it("ends a wait at its turn's late end, after the next turn started, or at a resolve before it", () => {
    const cutShort = (...late: TranscriptRow[]) =>
      buildTurns([...parked(), started("t2", 100), ...late], AGENT_ASKING_NOTHING).turns[0]!;
    expect(describeTurnEnding(cutShort(completed("t1", 95, "interrupted")))).toBe(
      "Stopped after 4s",
    );
    expect(
      describeTurnEnding(cutShort(resolved(50, "r-c1"), completed("t1", 95, "interrupted"))),
    ).toBe("Stopped after 49s");
    expect(
      describeTurnEnding(cutShort(completed("t1", 95, "interrupted"), resolved(96, "r-c1"))),
    ).toBe("Stopped after 4s");
  });

  it("counts overlapping Requests once and leaves out a later one too", () => {
    const rows = [
      started("t1", 0),
      command("t1", "c1", 1),
      command("t1", "c2", 1),
      opened(2, "r-c1", "c1"),
      opened(10, "r-c2", "c2"),
      resolved(30, "r-c1"),
      // The agent's other command moves on while the second Request is still open.
      buildRow({
        _tag: "item.completed",
        ...envelope(35),
        turnId: "t1",
        itemId: "c1",
        kind: "command_execution",
        status: "completed",
      }),
      resolved(40, "r-c2"),
      opened(45, "r-c3", "c2"),
      resolved(55, "r-c3"),
      completed("t1", 60),
    ];
    // 60s less 2-40 (38s) and 45-55 (10s).
    expect(readDivider(rows, AGENT_ASKING_NOTHING, 500)).toBe("Worked for 12s");
  });

  it("keeps each turn's waits to itself", () => {
    const rows = [
      ...parked(),
      resolved(94, "r-c1"),
      completed("t1", 100),
      started("t2", 200),
      command("t2", "c9", 201),
      completed("t2", 210, "interrupted"),
    ];
    const [first, second] = buildTurns(rows, AGENT_ASKING_NOTHING).turns;
    expect([first!.duration, second!.duration]).toEqual([10_000, 10_000]);
  });

  it("does not leave out the time an async question is open, because its agent keeps working", () => {
    const rows = [
      started("t1", 0),
      buildRow({
        _tag: "request.opened",
        ...envelope(2),
        request: {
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
        },
      }),
      completed("t1", 30),
    ];
    expect(readDivider(rows, AGENT_ASKING_NOTHING, 500)).toBe("Worked for 30s");
  });
});

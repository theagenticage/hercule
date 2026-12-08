/**
 * Tests the functions that build an assistant's Conversation as the desktop
 * draws it:
 *
 * - `trimToRunningTurn(rows)` drops the rows before the running turn as rows
 *   stream in.
 * - `collectRunningTurnRows(rowsNewestFirst)` keeps the rows of the session's
 *   running turn from the rows read so far.
 * - `decideOpenReply(input)` decides the reply the assistant is writing, as
 *   far as no stored message holds it, by the rules the controller stores
 *   replies by.
 * - `describeOpenReply(block)` returns the words beside the open reply's
 *   name.
 * - `buildConversationBlocks(input)` lays out the day stamps, the stored
 *   messages and the open reply.
 *
 * The transcript fixtures follow the adapters' real shapes: an assistant
 * text's words arrive only in `content.delta` rows. Every time is in UTC, and
 * now is 12:00 on 7 October 2026.
 */
import { describe, expect, it } from "vitest";
import type { ConversationMessage, TranscriptRow } from "@hercule/contract";
import { buildSession } from "../threads/workspaces.testing";
import {
  buildConversationBlocks,
  collectRunningTurnRows,
  decideOpenReply,
  describeOpenReply,
  hasMessageAfter,
  trimToRunningTurn,
  type ConversationBlock,
  type OpenReplyBlock,
} from "./conversation-blocks";

type HarnessEvent = TranscriptRow["event"];
type ItemKind = Extract<HarnessEvent, { _tag: "item.started" }>["kind"];

const NOW = new Date("2026-10-07T12:00:00.000Z");
const TODAY = "2026-10-07T09:00:00.000Z";

const BUSY = buildSession({ id: "s1", status: "busy", conversationId: "c1" });
const IDLE = buildSession({ id: "s1", status: "idle", conversationId: "c1" });

let position = 0;

/** Wraps an event in a transcript row at the next position. */
const buildRow = (event: HarnessEvent): TranscriptRow => ({
  position: ++position,
  at: event.at,
  event,
});

/** Returns the fields every event carries. */
const buildEnvelope = () => ({ eventId: `e${String(position)}`, sessionId: "s1", at: TODAY });

const buildTurnStarted = (turnId: string): TranscriptRow =>
  buildRow({ _tag: "turn.started", ...buildEnvelope(), turnId });

const buildTurnCompleted = (
  turnId: string,
  state: "completed" | "failed" | "interrupted" = "completed",
): TranscriptRow => buildRow({ _tag: "turn.completed", ...buildEnvelope(), turnId, state });

const buildItemStarted = (
  turnId: string,
  itemId: string,
  kind: ItemKind = "assistant_message",
): TranscriptRow => buildRow({ _tag: "item.started", ...buildEnvelope(), turnId, itemId, kind });

const buildItemCompleted = (
  turnId: string,
  itemId: string,
  status: "completed" | "failed" | "declined" = "completed",
  kind: ItemKind = "assistant_message",
): TranscriptRow =>
  buildRow({ _tag: "item.completed", ...buildEnvelope(), turnId, itemId, kind, status });

const buildText = (turnId: string, itemId: string, delta: string): TranscriptRow =>
  buildRow({
    _tag: "content.delta",
    ...buildEnvelope(),
    turnId,
    itemId,
    streamKind: "assistant_text",
    delta,
  });

const buildSessionExited = (): TranscriptRow =>
  buildRow({ _tag: "session.exited", ...buildEnvelope(), reason: "crash" });

const buildSessionStarted = (): TranscriptRow =>
  buildRow({ _tag: "session.started", ...buildEnvelope() });

/** Returns the rows of a whole assistant text: its start, its words, and its end. */
const buildAssistantText = (turnId: string, itemId: string, text: string): TranscriptRow[] => [
  buildItemStarted(turnId, itemId),
  buildText(turnId, itemId, text),
  buildItemCompleted(turnId, itemId),
];

/** Returns the rows of a tool call that has started and not completed. */
const buildRunningTool = (turnId: string, itemId: string): TranscriptRow =>
  buildItemStarted(turnId, itemId, "command_execution");

let messagePosition = 0;

/** Builds the next stored message of the Conversation. */
const buildMessage = (
  senderRole: ConversationMessage["senderRole"],
  over: Partial<ConversationMessage> = {},
): ConversationMessage => {
  messagePosition += 1;
  return {
    id: `m${String(messagePosition)}`,
    conversationId: "c1",
    containerKey: null,
    position: messagePosition,
    senderRole,
    senderLabel: senderRole === "owner" ? "rogier" : "Ada",
    text: `message ${String(messagePosition)}`,
    sessionId: senderRole === "owner" ? null : "s1",
    turnId: null,
    itemId: null,
    actor: senderRole === "owner" ? "user" : "session:s1",
    createdAt: TODAY,
    ...over,
  };
};

/**
 * Builds a reply the controller stores for `turnId` that holds the assistant
 * text `itemId`, or, with `itemId` null, the turn's texts joined.
 */
const buildReply = (turnId: string, itemId: string | null, text = "stored"): ConversationMessage =>
  buildMessage("assistant", { turnId, itemId, text });

/** Returns the open reply's shown items as "<itemId>:<rowText>". */
const describeItems = (items: readonly { itemId: string; rowText: string }[]) =>
  items.map(({ itemId, rowText }) => `${itemId}:${rowText}`);

/** Decides the open reply with the defaults most tests share. */
const decide = (
  over: Partial<Parameters<typeof decideOpenReply>[0]> = {},
): ReturnType<typeof decideOpenReply> =>
  decideOpenReply({
    messages: [],
    runningTurnRows: [],
    session: BUSY,
    reply: "turn-end",
    pose: "working",
    ...over,
  });

/** Builds the blocks with the defaults most tests share. */
const build = (
  over: Partial<Parameters<typeof buildConversationBlocks>[0]> = {},
): readonly ConversationBlock[] =>
  buildConversationBlocks({
    messages: [],
    runningTurnRows: [],
    session: IDLE,
    reply: "turn-end",
    pose: "idle",
    timezone: "UTC",
    now: NOW,
    ...over,
  });

/** Returns each block as its kind and, for a stamp, its label. */
const describeBlocks = (blocks: readonly ConversationBlock[]) =>
  blocks.map((block) => (block.kind === "stamp" ? `stamp ${block.label}` : block.kind));

describe("trimToRunningTurn and collectRunningTurnRows", () => {
  it("trims rows to the newest turn.started and preserves identity when already trimmed or missing", () => {
    const older = [buildTurnStarted("t0"), ...buildAssistantText("t0", "a0", "old")];
    const ended = buildTurnCompleted("t0");
    const running = [buildTurnStarted("t1"), buildItemStarted("t1", "a1")];

    expect(trimToRunningTurn([...older, ended, ...running])).toEqual(running);
    expect(trimToRunningTurn(running)).toBe(running);

    const noStart = [buildItemStarted("t1", "a1"), buildText("t1", "a1", "hi")];
    expect(trimToRunningTurn(noStart)).toBe(noStart);
  });

  it("collects running turn rows oldest-first from newest-first pages, including turn end or missing start", () => {
    const older = [buildTurnStarted("t0"), ...buildAssistantText("t0", "a0", "old")];
    const running = [
      buildTurnStarted("t1"),
      buildItemStarted("t1", "a1"),
      buildText("t1", "a1", "hi"),
    ];
    expect(collectRunningTurnRows([...older, ...running].reverse())).toEqual({
      reachedTurnStart: true,
      rows: running,
    });

    const completed = [
      buildTurnStarted("t1"),
      ...buildAssistantText("t1", "a1", "hi"),
      buildTurnCompleted("t1"),
    ];
    expect(collectRunningTurnRows([...completed].reverse())).toEqual({
      reachedTurnStart: true,
      rows: completed,
    });

    const partial = [buildItemStarted("t1", "a1"), buildText("t1", "a1", "hi")];
    expect(collectRunningTurnRows([...partial].reverse())).toEqual({
      reachedTurnStart: false,
      rows: partial,
    });
    expect(collectRunningTurnRows([])).toEqual({ reachedTurnStart: false, rows: [] });
  });
});

describe("decideOpenReply in turn-end mode", () => {
  it("tracks streaming text, out-of-order start/delta, later items, tool pauses, and completion until stored", () => {
    const streaming = decide({
      runningTurnRows: [
        buildTurnStarted("t1"),
        buildItemStarted("t1", "a1"),
        buildText("t1", "a1", "Look"),
      ],
    });
    expect(streaming).toMatchObject({
      key: "open-reply",
      turnId: "t1",
      openItemId: "a1",
      pose: "working",
    });
    expect(describeItems(streaming?.items ?? [])).toEqual(["a1:Look"]);

    expect(
      describeItems(
        decide({
          runningTurnRows: [
            buildTurnStarted("t1"),
            buildText("t1", "a1", "Look"),
            buildItemStarted("t1", "a1"),
          ],
        })?.items ?? [],
      ),
    ).toEqual(["a1:Look"]);

    const secondText = decide({
      runningTurnRows: [
        buildTurnStarted("t1"),
        ...buildAssistantText("t1", "a1", "Let me look."),
        buildItemStarted("t1", "tool1", "command_execution"),
        buildItemCompleted("t1", "tool1", "completed", "command_execution"),
        buildItemStarted("t1", "a2"),
        buildText("t1", "a2", "Found"),
      ],
    });
    expect(describeItems(secondText?.items ?? [])).toEqual(["a2:Found"]);
    expect(secondText?.openItemId).toBe("a2");

    const duringTool = decide({
      runningTurnRows: [
        buildTurnStarted("t1"),
        ...buildAssistantText("t1", "a1", "Let me look."),
        buildRunningTool("t1", "tool1"),
      ],
    });
    expect(describeItems(duringTool?.items ?? [])).toEqual(["a1:Let me look."]);
    expect(duringTool?.openItemId).toBeNull();

    const endedRows = [
      buildTurnStarted("t1"),
      ...buildAssistantText("t1", "a1", "Done."),
      buildTurnCompleted("t1"),
    ];
    const waiting = decide({ runningTurnRows: endedRows, session: IDLE });
    expect(describeItems(waiting?.items ?? [])).toEqual(["a1:Done."]);
    expect(waiting?.openItemId).toBeNull();
    expect(
      decide({ runningTurnRows: endedRows, session: IDLE, messages: [buildReply("t1", "a1")] }),
    ).toBeNull();
  });

  it("handles pre-stored segments, other-turn filtering, empty texts, and last-first-delta ordering", () => {
    const singleStoredRows = [buildTurnStarted("t1"), ...buildAssistantText("t1", "a1", "Done.")];
    const singleStoredMessages = [buildReply("t1", "a1")];
    expect(
      decide({ runningTurnRows: singleStoredRows, messages: singleStoredMessages }),
    ).toMatchObject({
      turnId: "t1",
      items: [],
      openItemId: null,
    });
    expect(
      decide({
        runningTurnRows: [...singleStoredRows, buildTurnCompleted("t1")],
        messages: singleStoredMessages,
      }),
    ).toBeNull();

    const afterSegments = decide({
      runningTurnRows: [
        buildTurnStarted("t1"),
        ...buildAssistantText("t1", "a1", "First."),
        ...buildAssistantText("t1", "a2", "Second."),
        buildItemStarted("t1", "a3"),
        buildText("t1", "a3", "Thi"),
      ],
      messages: [buildReply("t1", "a1", "First."), buildReply("t1", "a2", "Second.")],
    });
    expect(describeItems(afterSegments?.items ?? [])).toEqual(["a3:Thi"]);
    expect(afterSegments?.openItemId).toBe("a3");

    expect(
      describeItems(
        decide({
          runningTurnRows: [buildTurnStarted("t2"), ...buildAssistantText("t2", "a2", "Again.")],
          messages: [buildReply("t1", "a2")],
        })?.items ?? [],
      ),
    ).toEqual(["a2:Again."]);

    expect(
      decide({
        runningTurnRows: [
          buildTurnStarted("t1"),
          ...buildAssistantText("t1", "a1", ""),
          buildTurnCompleted("t1"),
        ],
        session: IDLE,
      }),
    ).toBeNull();

    expect(
      decide({
        runningTurnRows: [
          buildTurnStarted("t0"),
          ...buildAssistantText("t0", "a0", "Old answer."),
          buildTurnCompleted("t0"),
          buildTurnStarted("t1"),
        ],
      })?.items,
    ).toEqual([]);

    const emptyTrailing = [
      buildTurnStarted("t1"),
      ...buildAssistantText("t1", "a1", "Answer."),
      buildItemStarted("t1", "a2"),
      buildItemCompleted("t1", "a2"),
    ];
    expect(describeItems(decide({ runningTurnRows: emptyTrailing })?.items ?? [])).toEqual([
      "a1:Answer.",
    ]);
    expect(
      describeItems(
        decide({
          runningTurnRows: [...emptyTrailing, buildTurnCompleted("t1")],
          session: IDLE,
        })?.items ?? [],
      ),
    ).toEqual(["a1:Answer."]);

    const interleaved = [
      buildTurnStarted("t1"),
      buildItemStarted("t1", "a1"),
      buildItemStarted("t1", "a2"),
      buildText("t1", "a2", "Second."),
      buildItemCompleted("t1", "a2"),
      buildText("t1", "a1", "First."),
      buildItemCompleted("t1", "a1"),
      buildTurnCompleted("t1"),
    ];
    expect(
      describeItems(decide({ runningTurnRows: interleaved, session: IDLE })?.items ?? []),
    ).toEqual(["a1:First."]);

    expect(
      describeItems(
        decide({
          runningTurnRows: [
            buildTurnStarted("t1"),
            buildItemStarted("t1", "a1"),
            buildText("t1", "a1", "Mine."),
            buildText("t0", "a1", " Not mine."),
          ],
        })?.items ?? [],
      ),
    ).toEqual(["a1:Mine."]);
  });

  it("handles failed, interrupted, joined-reply, and session exit/restart edge cases", () => {
    const failed = decide({
      runningTurnRows: [
        buildTurnStarted("t1"),
        ...buildAssistantText("t1", "a1", "First."),
        ...buildAssistantText("t1", "a2", ""),
        buildItemStarted("t1", "a3"),
        buildText("t1", "a3", "Half"),
        buildTurnCompleted("t1", "failed"),
      ],
      session: IDLE,
    });
    expect(describeItems(failed?.items ?? [])).toEqual(["a1:First.", "a3:Half"]);
    expect(failed?.openItemId).toBeNull();

    const interruptedRows = [
      buildTurnStarted("t1"),
      ...buildAssistantText("t1", "a1", "First."),
      buildItemStarted("t1", "a2"),
      buildText("t1", "a2", "Half"),
      buildTurnCompleted("t1", "interrupted"),
    ];
    const joinedMessages = [buildReply("t1", null, "First.\n\nHalf")];
    expect(decide({ runningTurnRows: interruptedRows, messages: joinedMessages })).toBeNull();
    expect(
      decide({ runningTurnRows: interruptedRows, messages: joinedMessages, session: IDLE }),
    ).toBeNull();

    const segment = buildReply("t1", "a1", "First.");
    expect(
      describeItems(
        decide({ runningTurnRows: interruptedRows, messages: [segment], session: IDLE })?.items ??
          [],
      ),
    ).toEqual(["a2:Half"]);
    expect(
      decide({
        runningTurnRows: interruptedRows,
        messages: [segment, buildReply("t1", null, "Half")],
        session: IDLE,
      }),
    ).toBeNull();

    expect(
      decide({
        runningTurnRows: [
          buildTurnStarted("t1"),
          ...buildAssistantText("t1", "a1", "First."),
          buildTurnCompleted("t1", "interrupted"),
        ],
        messages: [buildReply("t1", "a1", "First.")],
        session: IDLE,
      }),
    ).toBeNull();

    expect(
      decide({
        runningTurnRows: [
          buildTurnStarted("t1"),
          buildItemStarted("t1", "a1"),
          buildText("t1", "a1", "Half"),
        ],
        messages: [buildReply("t1", null, "Half")],
      }),
    ).toBeNull();

    const exitedRows = [
      buildTurnStarted("t1"),
      buildItemStarted("t1", "a1"),
      buildText("t1", "a1", "Half"),
      buildSessionExited(),
    ];
    expect(decide({ runningTurnRows: exitedRows })).toBeNull();
    expect(decide({ runningTurnRows: exitedRows, session: IDLE })).toBeNull();

    expect(
      decide({
        runningTurnRows: [
          buildTurnStarted("t1"),
          ...buildAssistantText("t1", "a1", "Lost."),
          buildSessionStarted(),
        ],
      }),
    ).toBeNull();
  });
});

describe("decideOpenReply in segments mode", () => {
  const segments = { reply: "segments" } as const;

  it("shows unstored segments in order, hides stored/preceding/paginated segments, and keeps caret while running", () => {
    const twoCompleted = [
      buildTurnStarted("t1"),
      ...buildAssistantText("t1", "a1", "First."),
      ...buildAssistantText("t1", "a2", "Second."),
    ];
    expect(
      describeItems(
        decide({ ...segments, runningTurnRows: twoCompleted, messages: [buildReply("t1", "a1")] })
          ?.items ?? [],
      ),
    ).toEqual(["a2:Second."]);

    const streaming = decide({
      ...segments,
      runningTurnRows: [
        buildTurnStarted("t1"),
        ...buildAssistantText("t1", "a1", "First."),
        buildItemStarted("t1", "a2"),
        buildText("t1", "a2", "Sec"),
      ],
    });
    expect(describeItems(streaming?.items ?? [])).toEqual(["a1:First.", "a2:Sec"]);
    expect(streaming?.openItemId).toBe("a2");

    const completionOrder = [
      buildTurnStarted("t1"),
      buildItemStarted("t1", "a1"),
      buildText("t1", "a1", "First."),
      buildItemStarted("t1", "a2"),
      buildText("t1", "a2", "Second."),
      buildItemCompleted("t1", "a2"),
      buildItemCompleted("t1", "a1"),
    ];
    expect(
      describeItems(
        decide({
          ...segments,
          runningTurnRows: completionOrder,
          messages: [buildReply("t1", "a2")],
        })?.items ?? [],
      ),
    ).toEqual(["a1:First."]);
    expect(
      decide({ ...segments, runningTurnRows: completionOrder, messages: [buildReply("t1", "a1")] }),
    ).toMatchObject({ items: [] });

    const texts = Array.from({ length: 51 }, (_, index) => `a${String(index + 1)}`);
    const pagedRows = [
      buildTurnStarted("t1"),
      ...texts.flatMap((itemId) => buildAssistantText("t1", itemId, `Text ${itemId}.`)),
    ];
    const pagedMessages = texts
      .slice(1)
      .map((itemId) => buildReply("t1", itemId, `Text ${itemId}.`));
    expect(
      decide({ ...segments, runningTurnRows: pagedRows, messages: pagedMessages }),
    ).toMatchObject({ items: [] });
    expect(
      decide({
        ...segments,
        runningTurnRows: [...pagedRows, buildTurnCompleted("t1")],
        messages: pagedMessages,
        session: IDLE,
      }),
    ).toBeNull();

    expect(
      decide({
        ...segments,
        runningTurnRows: [
          buildTurnStarted("t1"),
          ...buildAssistantText("t1", "a1", "First."),
          buildRunningTool("t1", "tool1"),
        ],
        messages: [buildReply("t1", "a1")],
      }),
    ).toMatchObject({ key: "open-reply", items: [], openItemId: null });
  });

  it("drops failed, empty, cut-off, pre-start, orphan, and mid-text exited segments", () => {
    expect(
      describeItems(
        decide({
          ...segments,
          runningTurnRows: [
            buildTurnStarted("t1"),
            buildItemStarted("t1", "a1"),
            buildText("t1", "a1", "Half"),
            buildItemCompleted("t1", "a1", "failed"),
            ...buildAssistantText("t1", "a2", ""),
            ...buildAssistantText("t1", "a3", "Third."),
          ],
        })?.items ?? [],
      ),
    ).toEqual(["a3:Third."]);

    expect(
      decide({
        ...segments,
        runningTurnRows: [
          buildTurnStarted("t1"),
          ...buildAssistantText("t1", "a1", "First."),
          buildItemStarted("t1", "a2"),
          buildText("t1", "a2", "Cut"),
          buildTurnCompleted("t1", "interrupted"),
        ],
        session: IDLE,
        messages: [buildReply("t1", "a1")],
      }),
    ).toBeNull();

    expect(
      describeItems(
        decide({
          ...segments,
          runningTurnRows: [
            buildTurnStarted("t1"),
            buildText("t1", "a1", "Early "),
            buildItemStarted("t1", "a1"),
            buildText("t1", "a1", "Late."),
            buildItemCompleted("t1", "a1"),
          ],
        })?.items ?? [],
      ),
    ).toEqual(["a1:Late."]);

    expect(
      decide({
        ...segments,
        runningTurnRows: [
          buildTurnStarted("t1"),
          buildText("t1", "a1", "Orphan."),
          buildItemCompleted("t1", "a1"),
        ],
      }),
    ).toMatchObject({ items: [] });

    expect(
      decide({
        ...segments,
        runningTurnRows: [
          buildTurnStarted("t1"),
          ...buildAssistantText("t1", "a1", "Stored."),
          buildItemStarted("t1", "a2"),
          buildText("t1", "a2", "Half"),
          buildSessionExited(),
        ],
        messages: [buildReply("t1", "a1", "Stored.")],
      }),
    ).toBeNull();
  });
});

describe("decideOpenReply caret states and next owner messages", () => {
  const LATER = "2026-10-07T09:10:00.000Z";
  const NEXT_TURN_CARET = {
    kind: "open-reply",
    key: "open-reply",
    turnId: null,
    items: [],
    openItemId: null,
    pose: "working",
  };

  it("shows caret for busy sessions without text, preserves pose, and returns null when idle or ended empty", () => {
    const toolRows = [buildTurnStarted("t1"), buildRunningTool("t1", "tool1")];
    expect(decide({ runningTurnRows: toolRows })).toEqual({
      kind: "open-reply",
      key: "open-reply",
      turnId: "t1",
      items: [],
      openItemId: null,
      pose: "working",
    });
    expect(decide({ runningTurnRows: toolRows, pose: "waiting" })?.pose).toBe("waiting");
    expect(decide()).toMatchObject({ key: "open-reply", turnId: null, items: [] });
    expect(decide({ session: IDLE })).toBeNull();
    expect(decide({ session: null })).toBeNull();
    expect(
      decide({ runningTurnRows: [buildTurnStarted("t1"), buildTurnCompleted("t1")] }),
    ).toBeNull();
  });

  it("transitions to next-turn caret after owner sends next message, and stays null when stale or idle", () => {
    const completedRows = [
      buildTurnStarted("t1"),
      ...buildAssistantText("t1", "a1", "Done."),
      buildTurnCompleted("t1"),
    ];
    expect(
      decide({
        runningTurnRows: completedRows,
        messages: [
          buildMessage("owner"),
          buildReply("t1", "a1", "Done."),
          buildMessage("owner", { createdAt: LATER }),
        ],
      }),
    ).toEqual(NEXT_TURN_CARET);

    expect(
      decide({
        runningTurnRows: [
          buildTurnStarted("t1"),
          buildItemStarted("t1", "a1"),
          buildText("t1", "a1", "Half"),
        ],
        messages: [buildMessage("owner"), buildReply("t1", null, "Half"), buildMessage("owner")],
      }),
    ).toEqual(NEXT_TURN_CARET);

    expect(
      decide({
        runningTurnRows: [buildTurnStarted("t1"), ...buildAssistantText("t1", "a1", "Done.")],
        messages: [buildMessage("owner"), buildReply("t1", "a1", "Done."), buildMessage("owner")],
      }),
    ).toEqual({ ...NEXT_TURN_CARET, turnId: "t1" });

    expect(
      decide({
        reply: "segments",
        runningTurnRows: completedRows,
        messages: [buildReply("t1", "a1", "Done."), buildMessage("owner", { createdAt: LATER })],
      }),
    ).toEqual(NEXT_TURN_CARET);

    expect(
      decide({
        reply: "segments",
        runningTurnRows: completedRows,
        messages: [buildMessage("owner", { createdAt: LATER })],
      }),
    ).toEqual(NEXT_TURN_CARET);

    const staleMessages = [buildMessage("owner"), buildReply("t1", "a1", "Done.")];
    expect(decide({ runningTurnRows: completedRows, messages: staleMessages })).toBeNull();
    expect(
      decide({ reply: "segments", runningTurnRows: completedRows, messages: staleMessages }),
    ).toBeNull();

    expect(
      decide({
        runningTurnRows: [buildTurnStarted("t1"), buildTurnCompleted("t1")],
        messages: [buildMessage("owner", { createdAt: LATER })],
        session: IDLE,
      }),
    ).toBeNull();
  });
});

describe("buildConversationBlocks, describeOpenReply, and hasMessageAfter", () => {
  it("lays out stored messages, day stamps across years/timezones, open reply placement, and interrupted notices", () => {
    expect(build()).toEqual([]);

    const owner = buildMessage("owner");
    const reply = buildReply("t1", "a1");
    const notice = buildMessage("notice", { createdAt: "2026-10-07T09:05:00.000Z" });
    expect(build({ messages: [owner, reply, notice] })).toEqual([
      { kind: "stamp", key: "stamp:Today", label: "Today" },
      { kind: "owner", key: `message:${owner.id}`, message: owner, time: "09:00" },
      { kind: "reply", key: `message:${reply.id}`, message: reply, time: "09:00" },
      { kind: "notice", key: `message:${notice.id}`, message: notice, time: "09:05" },
    ]);

    const multiDay = build({
      messages: [
        buildMessage("owner", { createdAt: "2025-12-31T09:00:00.000Z" }),
        buildMessage("owner", { createdAt: "2026-09-04T09:00:00.000Z" }),
        buildMessage("assistant", { createdAt: "2026-09-04T09:01:00.000Z" }),
        buildMessage("owner", { createdAt: "2026-10-06T23:00:00.000Z" }),
        buildMessage("owner", { createdAt: "2026-10-07T00:10:00.000Z" }),
      ],
    });
    expect(describeBlocks(multiDay)).toEqual([
      "stamp 31 Dec 2025",
      "owner",
      "stamp 4 Sep",
      "owner",
      "reply",
      "stamp Yesterday",
      "owner",
      "stamp Today",
      "owner",
    ]);
    expect(multiDay.map((block) => (block.kind === "owner" ? block.time : null))).toContain(
      "31 Dec 09:00",
    );

    expect(
      describeBlocks(
        build({
          messages: [buildMessage("owner", { createdAt: "2026-10-06T23:00:00.000Z" })],
          timezone: "Europe/Amsterdam",
        }),
      ),
    ).toEqual(["stamp Today", "owner"]);

    expect(
      describeBlocks(
        build({
          messages: [buildMessage("owner"), buildMessage("owner")],
          runningTurnRows: [
            buildTurnStarted("t1"),
            buildItemStarted("t1", "a1"),
            buildText("t1", "a1", "Lo"),
          ],
          session: BUSY,
          pose: "working",
        }),
      ),
    ).toEqual(["stamp Today", "owner", "owner", "open-reply"]);

    expect(
      describeBlocks(
        build({
          messages: [buildMessage("owner", { createdAt: "2026-10-06T09:00:00.000Z" })],
          session: BUSY,
        }),
      ),
    ).toEqual(["stamp Yesterday", "owner", "stamp Today", "open-reply"]);

    const later = buildMessage("owner", { createdAt: "2026-10-07T09:30:00.000Z" });
    const earlier = buildMessage("owner", { createdAt: "2026-10-07T08:00:00.000Z" });
    expect(build({ messages: [later] })[0]?.key).toBe("stamp:Today");
    expect(build({ messages: [earlier, later] })[0]?.key).toBe("stamp:Today");

    expect(
      describeBlocks(
        build({
          messages: [
            buildMessage("owner"),
            buildReply("t1", null, "Half an ans"),
            buildMessage("notice", {
              turnId: null,
              text: "Ada was interrupted: its turn was stopped",
            }),
          ],
          runningTurnRows: [
            buildTurnStarted("t1"),
            buildItemStarted("t1", "a1"),
            buildText("t1", "a1", "Half an ans"),
            buildTurnCompleted("t1", "interrupted"),
          ],
        }),
      ),
    ).toEqual(["stamp Today", "owner", "reply", "notice"]);
  });

  it("describes open reply status and detects messages after a notice", () => {
    const OPEN: OpenReplyBlock = {
      kind: "open-reply",
      key: "open-reply",
      turnId: "t1",
      items: [{ itemId: "i1", rowText: "Hello" }],
      openItemId: "i1",
      pose: "working",
    };
    expect(describeOpenReply(OPEN)).toBe("answering…");
    expect(describeOpenReply({ ...OPEN, items: [], openItemId: null })).toBe("thinking…");
    expect(describeOpenReply({ ...OPEN, pose: "waiting" })).toBe("waiting on you");

    const blocks = [
      { kind: "stamp" },
      { kind: "notice" },
      { kind: "stamp" },
      { kind: "reply" },
      { kind: "notice" },
      { kind: "stamp" },
    ];
    expect(hasMessageAfter(blocks, 1)).toBe(true);
    expect(hasMessageAfter(blocks, 4)).toBe(false);
    expect(hasMessageAfter([{ kind: "notice" }, { kind: "open-reply" }], 0)).toBe(true);
  });
});

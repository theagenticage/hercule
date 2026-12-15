/**
 * Tests `splitQueuedInputs(session, inputs)`, which splits a session's queued
 * inputs into the ones that wait and the ones on their way into the session,
 * `dropInputsInTranscript(sending, rows)`, which leaves out the ones whose
 * message already reached the transcript, and `canSteerQueuedInputs(session)`.
 */
import { describe, expect, it } from "vitest";
import type { Input, SessionStatus, TranscriptRow } from "@hercule/contract";
import { canSteerQueuedInputs, dropInputsInTranscript, splitQueuedInputs } from "./queued-inputs";
import { buildSession } from "./workspaces.testing";

const SESSION_ID = "01a12f36-6bab-7539-97e1-94b213c91582";

const buildInput = (id: string, over: Partial<Input> = {}): Input => ({
  id,
  sessionId: SESSION_ID,
  source: "user",
  actor: "user",
  text: `message ${id}`,
  attachments: [],
  status: "queued",
  delivery: null,
  createdAt: "2026-10-12T19:02:39.059Z",
  deliveredAt: null,
  sentAt: null,
  reason: null,
  ...over,
});

const sessionIn = (status: SessionStatus) => buildSession({ id: SESSION_ID, status });

const FIRST = buildInput("01a1317e-d8d3-7402-8971-cfcc37f653c1");
const SECOND = buildInput("01a1317e-d8d3-7402-8971-cfcc37f653c2");
const HANDED_OVER = { ...FIRST, sentAt: "2026-10-12T19:02:39.071Z" };

describe("splitQueuedInputs", () => {
  it("shows an input the runner was handed as sending, whatever the session's status", () => {
    for (const status of ["idle", "starting", "busy"] as const) {
      expect(splitQueuedInputs(sessionIn(status), [HANDED_OVER, SECOND])).toEqual({
        waiting: [SECOND],
        sending: [HANDED_OVER],
      });
    }
  });

  it("shows the input a waiting start will carry as sending, and the rest as waiting", () => {
    expect(splitQueuedInputs(sessionIn("queued"), [FIRST, SECOND])).toEqual({
      waiting: [SECOND],
      sending: [FIRST],
    });
  });

  it("keeps every input of a busy session waiting until the runner is handed one", () => {
    expect(splitQueuedInputs(sessionIn("busy"), [FIRST, SECOND])).toEqual({
      waiting: [FIRST, SECOND],
      sending: [],
    });
  });

  it("leaves out inputs that are no longer queued", () => {
    const delivered = { ...FIRST, status: "delivered" as const };
    const cancelled = { ...SECOND, status: "cancelled" as const };
    expect(splitQueuedInputs(sessionIn("queued"), [delivered, cancelled])).toEqual({
      waiting: [],
      sending: [],
    });
  });
});

describe("dropInputsInTranscript", () => {
  const CONTINUE_1 = buildInput("01a1317e-d8d3-7402-8971-cfcc37f653d1", {
    text: "continue",
    sentAt: "2026-10-12T19:02:40.000Z",
  });
  const CONTINUE_2 = buildInput("01a1317e-d8d3-7402-8971-cfcc37f653d2", {
    text: "continue",
    sentAt: "2026-10-12T19:02:41.000Z",
  });

  /** Returns the rows of one transcript, positioned in order, from their events. */
  const buildRows = (events: readonly TranscriptRow["event"][]): TranscriptRow[] =>
    events.map((event, position) => ({ position, at: event.at, event }));

  const base = { eventId: "e", sessionId: SESSION_ID, at: "2026-10-12T19:02:42.000Z" } as const;
  const turnStart = (turnId: string): TranscriptRow["event"] => ({
    ...base,
    _tag: "turn.started",
    turnId,
  });
  /** Returns the `item.started` event of a user message whose detail is `detail`. */
  const message = (
    turnId: string,
    detail: Readonly<Record<string, unknown>>,
  ): TranscriptRow["event"] => ({
    ...base,
    _tag: "item.started",
    turnId,
    itemId: `${turnId}-user`,
    kind: "user_message",
    detail: { text: "continue", ...detail },
  });
  const agentText = (turnId: string): TranscriptRow["event"] => ({
    ...base,
    _tag: "item.started",
    turnId,
    itemId: `${turnId}-answer`,
    kind: "assistant_message",
    detail: {},
  });

  it("leaves out only the input its message names, when two inputs have the same words", () => {
    const rows = buildRows([
      turnStart("t1"),
      message("t1", { inputId: "01a1317e-d8d3-7402-8971-cfcc37f653d0" }),
      agentText("t1"),
      turnStart("t2"),
      message("t2", { inputId: CONTINUE_1.id }),
    ]);
    expect(dropInputsInTranscript([CONTINUE_1, CONTINUE_2], rows)).toEqual([CONTINUE_2]);
  });

  it("leaves out an input whose message steered a turn that went on writing", () => {
    const rows = buildRows([
      turnStart("t1"),
      message("t1", { steered: true, inputId: CONTINUE_1.id }),
      agentText("t1"),
    ]);
    expect(dropInputsInTranscript([CONTINUE_1], rows)).toEqual([]);
  });

  it("leaves out the input a start carried, once the session's first message names it", () => {
    const carried = splitQueuedInputs(sessionIn("queued"), [FIRST]).sending;
    const rows = buildRows([turnStart("t1"), message("t1", { inputId: FIRST.id })]);
    expect(dropInputsInTranscript(carried, rows)).toEqual([]);
  });

  it("leaves out an input whose message reached the transcript twice, as after a resend", () => {
    const rows = buildRows([
      message("t1", { inputId: CONTINUE_1.id }),
      message("t2", { inputId: CONTINUE_1.id }),
    ]);
    expect(dropInputsInTranscript([CONTINUE_1], rows)).toEqual([]);
  });

  it("keeps every input for a message that names none, whatever its words: an answer to a question, or an older runner's message", () => {
    const sending = [CONTINUE_1, CONTINUE_2];
    const rows = buildRows([turnStart("t1"), message("t1", {}), message("t1", { inputId: "" })]);
    expect(dropInputsInTranscript(sending, rows)).toBe(sending);
  });

  it("reads no row when nothing is sending, and stops at the message it looks for", () => {
    const rows = buildRows([
      turnStart("t1"),
      message("t1", { inputId: "01a1317e-d8d3-7402-8971-cfcc37f653d0" }),
      agentText("t1"),
      turnStart("t2"),
      message("t2", { inputId: CONTINUE_1.id }),
      agentText("t2"),
    ]);
    const read: number[] = [];
    const counted = new Proxy(rows, {
      get: (target, key, receiver) => {
        if (typeof key === "string" && /^\d+$/.test(key)) read.push(Number(key));
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    expect(dropInputsInTranscript([], counted)).toEqual([]);
    expect(read).toEqual([]);
    expect(dropInputsInTranscript([CONTINUE_1], counted)).toEqual([]);
    expect(read).toEqual([5, 4]);
  });
});

describe("canSteerQueuedInputs", () => {
  it("offers Steer only while a turn runs", () => {
    expect(canSteerQueuedInputs(sessionIn("busy"))).toBe(true);
    for (const status of ["queued", "starting", "idle", "exited"] as const) {
      expect(canSteerQueuedInputs(sessionIn(status))).toBe(false);
    }
  });

  it("never offers Steer on a session that answers an assistant's conversation", () => {
    const conversation = buildSession({
      id: SESSION_ID,
      status: "busy",
      kind: "assistant",
      conversationId: "01a12f36-0000-7000-8000-000000000001",
    });
    expect(canSteerQueuedInputs(conversation)).toBe(false);
  });
});

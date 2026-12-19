/**
 * Tests `findWorkspaceFailure(rows)`, `pickUnsentInputs(inputs, failure)` and
 * `appendUnsentMessages(...)`: which thread shows what it never sent because
 * its workspace could not be made, which inputs those are, and the blocks
 * that draw them.
 */
import { describe, expect, it } from "vitest";
import type { Input, TranscriptRow } from "@hercule/contract";
import type { ThreadBlock } from "./blocks";
import { appendUnsentMessages, findWorkspaceFailure, pickUnsentInputs } from "./unsent-inputs";

const SESSION_ID = "01a12f36-6bab-7539-97e1-94b213c91582";
const ERROR = "fatal: unable to access 'https://git.example.com/acme/storefront.git/'";

type ExitEvent = Extract<TranscriptRow["event"], { _tag: "session.exited" }>;

const EXIT: ExitEvent = {
  _tag: "session.exited",
  eventId: "e-exit",
  sessionId: SESSION_ID,
  at: "2026-12-12T10:00:05.000Z",
  reason: "workspace_failed",
  message: ERROR,
};

const buildExitRow = (event: ExitEvent): TranscriptRow => ({ position: 1, at: event.at, event });

const EXITED = buildExitRow(EXIT);

const MESSAGE: TranscriptRow = {
  position: 0,
  at: "2026-12-12T10:00:01.000Z",
  event: {
    _tag: "item.started",
    eventId: "e-message",
    sessionId: SESSION_ID,
    at: "2026-12-12T10:00:01.000Z",
    turnId: "t1",
    itemId: "i1",
    kind: "user_message",
    detail: { text: "Add a refund button." },
  },
};

const buildInput = (id: string, over: Partial<Input> = {}): Input => ({
  id,
  sessionId: SESSION_ID,
  source: "user",
  actor: "user",
  text: `message ${id}`,
  attachments: [],
  status: "cancelled",
  delivery: null,
  createdAt: "2026-12-12T10:00:00.000Z",
  deliveredAt: null,
  sentAt: null,
  reason: ERROR,
  paused: false,
  ...over,
});

const FAILURE = { message: ERROR, at: "2026-12-12T10:00:05.000Z" };

describe("findWorkspaceFailure", () => {
  it("finds the failure of a thread that no message reached", () => {
    expect(findWorkspaceFailure([EXITED])).toEqual(FAILURE);
  });

  it("finds a failure with no message from the runner", () => {
    const silent: ExitEvent = {
      _tag: "session.exited",
      eventId: EXIT.eventId,
      sessionId: SESSION_ID,
      at: EXIT.at,
      reason: "workspace_failed",
    };
    expect(findWorkspaceFailure([buildExitRow(silent)])).toEqual({
      message: null,
      at: FAILURE.at,
    });
  });

  it("finds nothing once a message reached the thread, or for another exit", () => {
    expect(findWorkspaceFailure([MESSAGE, EXITED])).toBeNull();
    expect(findWorkspaceFailure([buildExitRow({ ...EXIT, reason: "stopped" })])).toBeNull();
    expect(findWorkspaceFailure([])).toBeNull();
  });
});

describe("pickUnsentInputs", () => {
  it("keeps the inputs the failure cancelled, and leaves out one cancelled by hand", () => {
    const first = buildInput("i1");
    const byHand = buildInput("i2", { reason: null });
    const second = buildInput("i3");
    expect(pickUnsentInputs([first, byHand, second], FAILURE)).toEqual([first, second]);
  });

  it("returns none when the failure has no message to tell them apart", () => {
    expect(
      pickUnsentInputs([buildInput("i1", { reason: null })], { ...FAILURE, message: null }),
    ).toEqual([]);
  });
});

describe("appendUnsentMessages", () => {
  it("draws each unsent message, then why it was not sent", () => {
    const first = buildInput("i1", { text: "Add a refund button." });
    const blocks = appendUnsentMessages([], [EXITED], FAILURE, [first]);
    expect(blocks).toEqual([
      {
        kind: "user",
        key: "unsent:i1",
        itemId: "i1",
        text: "Add a refund button.",
        attachments: [],
        skills: [],
        steered: false,
        at: first.createdAt,
        unsent: true,
      },
      {
        kind: "error",
        key: "workspace-failed",
        message: `The thread's workspace could not be made: ${ERROR}`,
        at: FAILURE.at,
      },
    ] satisfies ThreadBlock[]);
  });

  it("says why alone while the inputs are not read", () => {
    expect(appendUnsentMessages([], [EXITED], { ...FAILURE, message: null }, [])).toEqual([
      {
        kind: "error",
        key: "workspace-failed",
        message: "The thread's workspace could not be made.",
        at: FAILURE.at,
      },
    ]);
  });
});

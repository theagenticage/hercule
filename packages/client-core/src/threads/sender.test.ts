/**
 * Tests `describeSender`, which decides the name, face and link a message
 * shows for the agent of another session that sent it, and the functions
 * that find and read those senders.
 */
import { describe, expect, it } from "vitest";
import type { Assistant, Session, TranscriptRow } from "@hercule/contract";
import type { HerculeClient } from "../client";
import { ApiError, ConnectionError } from "../errors";
import {
  collectSenderSessionIds,
  describeSender,
  readInputSender,
  readUserSender,
  readSenderSession,
} from "./sender";
import { buildSession } from "./workspaces.testing";

const AT = "2026-10-05T09:00:00.000Z";
const SENDER_ID = "01a0ec64-6e80-7000-8000-00007c82ebeb";
const CONVERSATION_ID = "01a0ec64-6e80-7000-8000-c00000000010";

const ADA: Assistant = {
  id: "01a0ec64-6e80-7000-8000-a00000000010",
  name: "Ada",
  systemPrompt: "You are Ada.",
  providerAccountId: "a-anthropic",
  harnessId: "claude-code/claude-code",
  permissionProfileId: "p-unrestricted",
  accessMode: "auto-accept-edits",
  model: null,
  disallowedTools: [],
  unenforced: [],
  heartbeat: { enabled: false, schedule: "0 7-23 * * *", prompt: "Check in.", target: "web" },
  rotation: { contextFraction: 0.7, maxContextTokens: 200000, dailyAt: "04:00" },
  reply: "turn-end",
  mainConversationId: CONVERSATION_ID,
  createdAt: AT,
  updatedAt: AT,
};

/** A session of Ada's conversation: an assistant's session names the assistant as its Agent. */
const ADA_SESSION = buildSession({
  id: SENDER_ID,
  title: "Check in.",
  agentId: ADA.id,
  conversationId: CONVERSATION_ID,
});

const RECEIVER_ID = "01a0ec64-6e80-7000-8000-0000000000b2";

describe("sender", () => {
  it("describes assistant, thread, untitled, and unreadable senders", () => {
    expect(describeSender(SENDER_ID, ADA_SESSION, [ADA])).toEqual({
      label: "Ada",
      name: "Ada",
      face: { kind: "assistant", seed: ADA.id },
      link: { kind: "assistant", assistantId: ADA.id },
    });

    const named = buildSession({ id: SENDER_ID, title: "Fix EU checkout" });
    expect(describeSender(SENDER_ID, named, [ADA])).toEqual({
      label: "Fix EU checkout",
      name: "Fix EU checkout",
      face: { kind: "thread", seed: SENDER_ID },
      link: { kind: "session", sessionId: SENDER_ID },
    });

    expect(describeSender(SENDER_ID, ADA_SESSION, [])).toEqual({
      label: "Check in.",
      name: "Check in.",
      face: { kind: "thread", seed: SENDER_ID },
      link: { kind: "session", sessionId: SENDER_ID },
    });

    const untitled = describeSender(SENDER_ID, buildSession({ id: SENDER_ID, title: "" }), []);
    expect([untitled.label, untitled.name]).toEqual(["session 7c82ebeb", "session 7c82ebeb"]);

    expect(describeSender(SENDER_ID, null, [ADA])).toEqual({
      label: "another agent",
      name: "Another agent",
      face: { kind: "thread", seed: SENDER_ID },
      link: { kind: "none" },
    });
  });

  it("reads a sender session, maps not_found/forbidden to null, and rethrows other errors", async () => {
    const buildClient = (read: () => Promise<Session>): HerculeClient =>
      ({ session: { read } }) as unknown as HerculeClient;
    const session = buildSession({ id: SENDER_ID });

    await expect(
      readSenderSession(
        buildClient(() => Promise.resolve(session)),
        SENDER_ID,
      ),
    ).resolves.toBe(session);

    for (const code of ["not_found", "forbidden"] as const) {
      const client = buildClient(() => Promise.reject(new ApiError(code, "no such session")));
      await expect(readSenderSession(client, SENDER_ID), code).resolves.toBeNull();
    }

    const failure = new ConnectionError({
      operation: "session.read",
      url: "http://localhost:4100",
      reason: "cannot connect to http://localhost:4100",
      cause: new Error("refused"),
    });
    await expect(
      readSenderSession(
        buildClient(() => Promise.reject(failure)),
        SENDER_ID,
      ),
    ).rejects.toBe(failure);
  });

  it("reads sender ids from queued inputs and user message details", () => {
    expect(
      readInputSender({ sessionId: RECEIVER_ID, source: "user", actor: `session:${SENDER_ID}` }),
    ).toBe(SENDER_ID);

    const ignoredInputs = [
      { label: "the owner", source: "user", actor: "user" },
      { label: "a run", source: "user", actor: "run:01a0ec64-6e80-7000-8000-0000000000c3" },
      { label: "the session itself", source: "user", actor: `session:${RECEIVER_ID}` },
      { label: "a subscription delivery", source: "subscription", actor: `session:${SENDER_ID}` },
    ] as const;
    for (const { label, source, actor } of ignoredInputs) {
      expect(readInputSender({ sessionId: RECEIVER_ID, source, actor }), label).toBeUndefined();
    }

    expect(readUserSender({ text: "Rebase on main", senderSessionId: "s-sender" })).toBe(
      "s-sender",
    );
    expect(readUserSender({ text: "Fix the login bug" })).toBeUndefined();
    expect(readUserSender({ text: "Fix the login bug", senderSessionId: "" })).toBeUndefined();
    expect(readUserSender(undefined)).toBeUndefined();
  });

  it("collects unique sender session ids from user messages first, then queued inputs, ignoring non-messages", () => {
    const OTHER_SENDER_ID = "01a0ec64-6e80-7000-8000-0000000000d4";
    const buildMessageRow = (
      itemId: string,
      detail: { readonly text: string; readonly senderSessionId?: string },
    ): TranscriptRow => ({
      position: 0,
      at: AT,
      event: {
        _tag: "item.started",
        eventId: `e-${itemId}`,
        sessionId: RECEIVER_ID,
        at: AT,
        turnId: "t1",
        itemId,
        kind: "user_message",
        detail,
      },
    });

    const rows = [
      buildMessageRow("u1", { text: "Fix the login bug" }),
      buildMessageRow("u2", { text: "Rebase on main", senderSessionId: SENDER_ID }),
      buildMessageRow("u3", { text: "And run the tests", senderSessionId: SENDER_ID }),
    ];
    const inputs = [
      { sessionId: RECEIVER_ID, source: "user", actor: "user" },
      { sessionId: RECEIVER_ID, source: "user", actor: `session:${OTHER_SENDER_ID}` },
      { sessionId: RECEIVER_ID, source: "user", actor: `session:${SENDER_ID}` },
    ] as const;
    expect(collectSenderSessionIds(rows, inputs)).toEqual([SENDER_ID, OTHER_SENDER_ID]);

    const nonMessageRows: TranscriptRow[] = [
      {
        position: 0,
        at: AT,
        event: {
          _tag: "item.started",
          eventId: "e-tool",
          sessionId: RECEIVER_ID,
          at: AT,
          turnId: "t1",
          itemId: "tool",
          kind: "command_execution",
          detail: { senderSessionId: SENDER_ID },
        },
      },
    ];
    expect(collectSenderSessionIds(nonMessageRows, [])).toEqual([]);
  });
});

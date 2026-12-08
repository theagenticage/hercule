/**
 * Tests the word the sidebar row and the conversation header show for an
 * assistant:
 *
 * - `findNewestConversationSession(assistantId, sessions)` finds the session
 *   it is read from;
 * - `decideAssistantPresence(session)` reads it.
 */
import { describe, expect, it } from "vitest";
import type { Session } from "@hercule/contract";
import { buildSession } from "../threads/workspaces.testing";
import { decideAssistantPresence, findNewestConversationSession } from "./presence";

const ADA = "assistant-ada";
const BOB = "assistant-bob";

/** Builds one of Ada's conversation sessions, created at `createdAt`. */
const buildAdaSession = (id: string, createdAt: string, over: Partial<Session> = {}): Session =>
  buildSession({ id, agentId: ADA, conversationId: "c1", createdAt, ...over });

const EARLIER = "2026-09-26T10:00:00.000Z";
const LATER = "2026-09-26T11:00:00.000Z";

describe("assistant presence", () => {
  it("finds the newest conversation session for an assistant regardless of order or unrelated sessions", () => {
    const older = buildAdaSession("s1", EARLIER);
    const newer = buildAdaSession("s2", LATER);

    expect(findNewestConversationSession(ADA, [newer, older])).toBe(newer);
    expect(findNewestConversationSession(ADA, [older, newer])).toBe(newer);
    expect(findNewestConversationSession(ADA, [])).toBeNull();

    const sessions = [
      buildSession({ id: "b1", agentId: BOB, conversationId: "c2", createdAt: LATER }),
      buildSession({ id: "t1", createdAt: LATER }),
      buildSession({ id: "w1", agentId: ADA, createdAt: LATER }),
      older,
    ];
    expect(findNewestConversationSession(ADA, sessions)).toBe(older);
  });

  it("maps session states to working, idle, asleep, unavailable, or null", () => {
    for (const status of ["queued", "starting", "busy"] as const) {
      expect(decideAssistantPresence(buildAdaSession("s1", LATER, { status })), status).toBe(
        "working",
      );
    }
    expect(decideAssistantPresence(buildAdaSession("s1", LATER))).toBe("idle");
    expect(
      decideAssistantPresence(buildAdaSession("s1", LATER, { status: "exited", resumable: true })),
    ).toBe("asleep");
    expect(decideAssistantPresence(null)).toBeNull();
    expect(
      decideAssistantPresence(buildAdaSession("s1", LATER, { status: "exited", resumable: false })),
    ).toBe("unavailable");
    expect(
      decideAssistantPresence(
        buildAdaSession("s1", LATER, { status: "exited", resumable: true, resumeHeld: true }),
      ),
    ).toBe("unavailable");
  });
});

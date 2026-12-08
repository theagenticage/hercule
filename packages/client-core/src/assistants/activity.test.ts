/**
 * Tests `decideConversationActivity(session)`, which picks the row the
 * conversation screen shows under its last message from the conversation's
 * current session. The working and awaiting-approval rows both link to the
 * session, so both carry the session's id.
 */
import { describe, expect, it } from "vitest";
import type { Session, SessionRequest } from "@hercule/contract";
import { buildSession } from "../threads/workspaces.testing";
import { decideConversationActivity } from "./activity";

const REQUEST: SessionRequest = {
  requestId: "req-1",
  itemId: "tool-1",
  kind: "command_approval",
  decisions: ["allow", "deny"],
  detail: { command: "ls -la" },
};

/** Builds a session of the conversation `c1`, answered by the assistant `ada`. */
const buildConversationSession = (overrides: Partial<Session>): Session =>
  buildSession({ id: "s1", agentId: "ada", conversationId: "c1", ...overrides });

describe("decideConversationActivity", () => {
  it("classifies session states into quiet, working, and awaiting-approval (including subagent requests)", () => {
    expect(decideConversationActivity(null)).toEqual({ kind: "quiet" });
    expect(decideConversationActivity(buildConversationSession({ status: "exited" }))).toEqual({
      kind: "quiet",
    });
    expect(
      decideConversationActivity(
        buildConversationSession({ status: "exited", openRequests: [REQUEST] }),
      ),
    ).toEqual({ kind: "quiet" });
    expect(decideConversationActivity(buildConversationSession({ status: "idle" }))).toEqual({
      kind: "quiet",
    });

    expect(
      decideConversationActivity(
        buildConversationSession({ status: "busy", openRequests: [REQUEST] }),
      ),
    ).toEqual({ kind: "awaiting-approval", sessionId: "s1" });
    expect(
      decideConversationActivity(
        buildConversationSession({
          status: "busy",
          openRequests: [{ ...REQUEST, subagentId: "agent-1" }],
        }),
      ),
    ).toEqual({ kind: "awaiting-approval", sessionId: "s1" });

    for (const status of ["queued", "starting", "busy"] as const) {
      expect(decideConversationActivity(buildConversationSession({ status })), status).toEqual({
        kind: "working",
        sessionId: "s1",
      });
    }
  });
});

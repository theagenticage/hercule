/**
 * Tests `buildSessionAgentState` and `buildSubagentAgentState`, which read
 * the state of one agent of a session from its records: whether it works,
 * whether it may still be running a turn, its own open Requests and its model.
 */
import { describe, expect, it } from "vitest";
import type { SessionRequest, Subagent } from "@hercule/contract";
import { buildSessionAgentState, buildSubagentAgentState } from "./agent-state";
import { buildSession } from "./workspaces.testing";

const buildRequest = (requestId: string, subagentId?: string): SessionRequest => ({
  requestId,
  itemId: `item-${requestId}`,
  kind: "command_approval",
  decisions: ["allow", "deny"],
  detail: { command: "git push" },
  ...(subagentId === undefined ? {} : { subagentId }),
});

const SUBAGENT: Subagent = {
  id: "agent-1",
  sessionId: "s-1",
  status: "running",
  toolCalls: 2,
  startedAt: "2026-10-05T09:00:00.000Z",
};

const SESSION = buildSession({
  id: "s-1",
  status: "busy",
  openRequests: [
    buildRequest("r-1", "agent-1"),
    buildRequest("r-2"),
    buildRequest("r-3", "agent-2"),
  ],
});

describe("agent-state", () => {
  it("builds session agent state: filters own requests, maps status to working/mayBeRunningTurn, and reads model", () => {
    const state = buildSessionAgentState(SESSION);
    expect(state.openRequests.map((r) => r.requestId)).toEqual(["r-2"]);
    expect(state.model).toBe(SESSION.modelSelection.model);

    const statusCases = [
      ["starting", true, true],
      ["busy", true, true],
      ["idle", false, true],
      ["queued", false, false],
      ["exited", false, false],
    ] as const;
    for (const [status, working, mayBeRunningTurn] of statusCases) {
      expect(buildSessionAgentState({ ...SESSION, status }), status).toMatchObject({
        working,
        mayBeRunningTurn,
      });
    }
  });

  it("builds subagent agent state: filters subagent requests, derives working/mayBeRunningTurn, and falls back to session model", () => {
    expect(buildSubagentAgentState(SUBAGENT, SESSION).openRequests.map((r) => r.requestId)).toEqual(
      ["r-1"],
    );
    expect(buildSubagentAgentState(SUBAGENT, SESSION).working).toBe(true);
    expect(buildSubagentAgentState({ ...SUBAGENT, status: "completed" }, SESSION).working).toBe(
      false,
    );

    const turnCases = [
      ["running", "idle", true],
      ["stopped", "idle", false],
      ["completed", "busy", false],
      ["running", "exited", false],
    ] as const;
    for (const [subagentStatus, sessionStatus, expected] of turnCases) {
      const state = buildSubagentAgentState(
        { ...SUBAGENT, status: subagentStatus },
        { ...SESSION, status: sessionStatus },
      );
      expect(state.mayBeRunningTurn, `${subagentStatus}/${sessionStatus}`).toBe(expected);
    }

    expect(buildSubagentAgentState({ ...SUBAGENT, model: "claude-haiku-5" }, SESSION).model).toBe(
      "claude-haiku-5",
    );
    expect(buildSubagentAgentState(SUBAGENT, SESSION).model).toBe(SESSION.modelSelection.model);
  });
});

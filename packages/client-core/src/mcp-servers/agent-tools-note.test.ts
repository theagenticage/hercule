import { describe, expect, it } from "vitest";
import type { McpServer } from "@hercule/contract";
import { describeAgentToolsNote, describeUnavailableAgentToolsNote } from "./agent-tools-note";
import { SENTRY_WORK } from "./testing";

const describeNote = (overrides: Partial<McpServer>) =>
  describeAgentToolsNote({ ...SENTRY_WORK, ...overrides });

describe("agent tools notes", () => {
  it("formats off, on, checking, failing, and unavailable agent tools notes", () => {
    expect(describeAgentToolsNote(null)).toEqual({ words: "agent tools off", failing: false });
    expect(describeNote({ enabled: false, status: "needs-sign-in" })).toEqual({
      words: "agent tools off",
      failing: false,
    });
    expect(describeNote({ status: "ready" })).toEqual({ words: "agent tools on", failing: false });
    expect(describeNote({ status: "checking" })).toEqual({
      words: "agent tools: checking",
      failing: false,
    });

    const failingCases = [
      ["needs-sign-in", "agent tools: needs sign-in"],
      ["unreachable", "agent tools: unreachable"],
      ["error", "agent tools: error"],
    ] as const;
    for (const [status, words] of failingCases) {
      expect(describeNote({ status }), status).toEqual({ words, failing: true });
    }

    expect(describeUnavailableAgentToolsNote()).toEqual({
      words: "agent tools: not available",
      failing: false,
    });
  });
});

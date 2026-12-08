/**
 * Tests `SubagentFace` and the agents' face seeds: a subagent's look
 * follows its session and its id, and its face never moves.
 */
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Subagent } from "@hercule/contract";
import { buildLook } from "../../faces";
import { SubagentFace, buildAgentFaceSeed, buildSubagentLook } from "./subagent-face";

const SUBAGENT: Subagent = {
  sessionId: "ses_1",
  id: "toolu_a",
  status: "running",
  startedAt: "2026-10-05T09:00:00.000Z",
  toolCalls: 0,
};

describe("SubagentFace", () => {
  it("derives deterministic seeds/looks and draws working vs waiting poses", () => {
    expect(buildAgentFaceSeed("ses_1", "toolu_a")).toBe("ses_1:toolu_a");
    expect(buildAgentFaceSeed("ses_1", undefined)).toBe("ses_1");
    expect(buildSubagentLook(SUBAGENT)).toEqual(buildLook("ses_1:toolu_a"));

    const { container, rerender } = render(
      <SubagentFace subagent={SUBAGENT} waiting={false} size={24} />,
    );
    expect(container.querySelector("svg")?.getAttribute("class")).toBe("cr cr--working");

    rerender(<SubagentFace subagent={SUBAGENT} waiting size={24} />);
    expect(container.querySelector("svg")?.getAttribute("class")).toBe("cr cr--waiting");
  });
});

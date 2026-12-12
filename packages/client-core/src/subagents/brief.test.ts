/**
 * Tests `findSubagentBrief`, `splitSubagentBrief`, and `describeBriefSource`.
 */
import { describe, expect, it } from "vitest";
import type { ThreadBlock } from "../threads/blocks";
import type { ThreadTurn } from "../threads/turns";
import { describeBriefSource, findSubagentBrief, splitSubagentBrief } from "./brief";
import { buildSubagent } from "./subagents.testing";

const buildTurn = (turnId: string, text: string): ThreadTurn => ({
  turnId,
  userMessages: [{ itemId: `u-${turnId}`, text, attachments: [], skills: [], steered: false }],
  items: [],
  assistantText: "",
  hasOpenMessage: false,
  startedAt: "2026-10-05T09:00:00.000Z",
  duration: null,
  waits: [],
  endState: null,
  runtimeNotes: [],
});

describe("subagent brief helpers", () => {
  it("finds and splits the opening brief, ignoring steered or missing messages, and describes the source", () => {
    expect(
      findSubagentBrief([buildTurn("t-1", "Read the docs"), buildTurn("t-2", "And then?")]),
    ).toEqual({ turnId: "t-1", text: "Read the docs" });

    const first = buildTurn("t-1", "Read the docs");
    const steered = {
      itemId: "u-steered",
      text: "Skip the changelog",
      attachments: [],
      skills: [],
      steered: true,
    };
    expect(
      findSubagentBrief([{ ...first, userMessages: [...first.userMessages, steered] }]),
    ).toEqual({ turnId: "t-1", text: "Read the docs" });
    expect(findSubagentBrief([])).toBeUndefined();
    expect(findSubagentBrief([buildTurn("t-1", "")])).toBeUndefined();

    const user = (text: string): ThreadBlock => ({
      kind: "user",
      key: `user:${text}`,
      itemId: text,
      text,
      attachments: [],
      skills: [],
      steered: false,
      at: "2026-10-05T09:00:00.000Z",
    });
    const pending: ThreadBlock = { kind: "pending", key: "pending", since: null };
    const later = user("And then?");
    expect(splitSubagentBrief([user("Read the docs"), pending, later])).toEqual({
      brief: "Read the docs",
      blocks: [pending, later],
    });

    const warning: ThreadBlock = {
      kind: "warning",
      key: "warning:0",
      message: "the harness named a subagent",
      at: "2026-10-05T09:00:00.000Z",
    };
    expect(splitSubagentBrief([warning, user("Read the docs"), pending])).toEqual({
      brief: "Read the docs",
      blocks: [warning, pending],
    });

    const empty = user("");
    expect(splitSubagentBrief([])).toEqual({ brief: undefined, blocks: [] });
    expect(splitSubagentBrief([pending, user("Late")])).toEqual({
      brief: undefined,
      blocks: [pending, user("Late")],
    });
    expect(splitSubagentBrief([empty, pending])).toEqual({
      brief: undefined,
      blocks: [empty, pending],
    });

    const planner = buildSubagent({ id: "p", description: "Plan the migration" });
    const reader = buildSubagent({ id: "r", parentSubagentId: "p", agentType: "Explore" });
    expect(describeBriefSource(reader, [planner, reader])).toEqual({
      parent: "Plan the migration",
      agentType: "Explore",
    });
    expect(describeBriefSource(planner, [planner])).toEqual({
      parent: "the main agent",
      agentType: undefined,
    });
  });
});

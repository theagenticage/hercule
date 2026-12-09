/**
 * Tests `describeStatusCard`, the card a subagent's page shows in the
 * composer's place.
 */
import { describe, expect, it } from "vitest";
import { describeStatusCard } from "./status-card";
import { buildRequest, buildSubagent } from "./subagents.testing";

const NOW = new Date("2026-10-05T09:16:02.000Z");

const PARENT = buildSubagent({
  id: "a",
  description: "Check the iDEAL redirect",
  usage: { inputTokens: 6000, outputTokens: 200 },
});
const CHILD = buildSubagent({ id: "a1", parentSubagentId: "a", description: "Read the docs" });
const GRANDCHILD = buildSubagent({ id: "a1x", parentSubagentId: "a1" });
const SUBAGENTS = [PARENT, CHILD, GRANDCHILD];

describe("describeStatusCard", () => {
  it("describes running, waiting, and ended subagents with parent, tokens, and descendant stop counts", () => {
    expect(describeStatusCard(PARENT, SUBAGENTS, [], NOW)).toEqual({
      headline: "Working for 16m 2s",
      hue: "live",
      detail: "Subagent of the main agent · 6.2k tokens · takes no messages",
      stop: { label: "Stop with 2 below", title: "Also stops the 2 subagents below it" },
    });

    expect(describeStatusCard(CHILD, SUBAGENTS, [], NOW)).toMatchObject({
      detail: "Subagent of Check the iDEAL redirect · takes no messages",
      stop: { label: "Stop with 1 below", title: "Also stops the subagent below it" },
    });

    expect(describeStatusCard(GRANDCHILD, SUBAGENTS, [], NOW).stop).toEqual({
      label: "Stop",
      title: undefined,
    });

    expect(
      describeStatusCard(GRANDCHILD, SUBAGENTS, [buildRequest("r-1", "a1x")], NOW),
    ).toMatchObject({ headline: "Waiting on you", hue: "attn" });

    for (const [status, headline, hue] of [
      ["completed", "Done in 2m 20s", "muted"],
      ["failed", "Failed after 2m 20s", "fail"],
      ["stopped", "Stopped after 2m 20s", "muted"],
    ] as const) {
      const ended = { ...GRANDCHILD, status, endedAt: "2026-10-05T09:02:20.000Z" };
      expect(describeStatusCard(ended, SUBAGENTS, [], NOW), status).toMatchObject({
        headline,
        hue,
        stop: null,
      });
    }
  });
});

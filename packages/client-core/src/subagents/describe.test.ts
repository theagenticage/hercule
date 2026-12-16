/**
 * Tests the words a screen shows for one subagent: `nameSubagentParent`,
 * `isSubagentWaiting`, `decideSubagentMark`, `decideSubagentPose`,
 * `describeSubagentState`, `describeSubagentLine`, `formatTokenCount`,
 * `formatSubagentTokens`, `describeSubagentMeta`, `describeSubagentUse` and `describeSubagentStop`.
 */
import { describe, expect, it } from "vitest";
import type { SessionRequest } from "@hercule/contract";
import {
  decideSubagentMark,
  decideSubagentPose,
  describeSubagentLine,
  describeSubagentMeta,
  describeSubagentUse,
  describeSubagentState,
  describeSubagentStop,
  formatSubagentTokens,
  formatTokenCount,
  isSubagentWaiting,
  nameSubagentParent,
} from "./describe";
import { buildRequest, buildSubagent } from "./subagents.testing";

const NOW = new Date("2026-10-05T09:16:02.000Z");

describe("subagent description helpers", () => {
  it("names parents, detects waiting requests, and decides marks, poses, and state text", () => {
    const planner = buildSubagent({ id: "p", description: "Plan the migration" });
    const reader = buildSubagent({ id: "r", parentSubagentId: "p" });
    expect(nameSubagentParent(reader, [planner, reader])).toBe("Plan the migration");
    expect(nameSubagentParent(planner, [planner, reader])).toBe("the main agent");

    const requests = [buildRequest("r-1", "a"), buildRequest("r-2")];
    expect(isSubagentWaiting(buildSubagent({ id: "a" }), requests)).toBe(true);
    expect(isSubagentWaiting(buildSubagent({ id: "a", status: "stopped" }), requests)).toBe(true);
    expect(isSubagentWaiting(buildSubagent({ id: "b" }), requests)).toBe(false);

    expect(decideSubagentMark("running", false)).toBe("working");
    expect(decideSubagentMark("running", true)).toBe("waiting");
    expect(decideSubagentMark("completed", true)).toBe("done");
    expect(decideSubagentMark("failed", true)).toBe("failed");
    expect(decideSubagentMark("stopped", false)).toBe("stopped");

    expect(decideSubagentPose("running", false)).toBe("working");
    expect(decideSubagentPose("running", true)).toBe("waiting");
    expect(decideSubagentPose("completed", false)).toBe("done");
    expect(decideSubagentPose("failed", false)).toBe("failed");
    expect(decideSubagentPose("stopped", true)).toBe("idle");

    expect(describeSubagentState(buildSubagent({ id: "a" }), false, NOW)).toEqual({
      word: "working",
      hue: "live",
      duration: "16m 2s",
    });
    expect(describeSubagentState(buildSubagent({ id: "a" }), true, NOW)).toMatchObject({
      word: "waiting on you",
      hue: "attn",
    });
    for (const [status, word, hue] of [
      ["completed", "done", "muted"],
      ["failed", "failed", "fail"],
      ["stopped", "stopped", "muted"],
    ] as const) {
      const ended = buildSubagent({ id: "a", status, endedAt: "2026-10-05T09:02:20.000Z" });
      expect(describeSubagentState(ended, true, NOW), status).toEqual({
        word,
        hue,
        duration: "2m 20s",
      });
    }
  });

  it("describes activity, waiting requests of each kind, ended results, and empty lines", () => {
    const asked = { requestId: "r-1", itemId: "item-1", subagentId: "a" };
    const decisions = ["allow", "deny"] as const;
    const paths = { paths: ["checkout.ts"] };
    const question = { question: "Which bank?", header: "Bank", options: [], multiSelect: false };
    const requestCases: ReadonlyArray<readonly [string, SessionRequest]> = [
      ["Waiting on you to allow a command", buildRequest("r-1", "a")],
      [
        "Waiting on you to allow a file change",
        { ...asked, kind: "file_change_approval", decisions, detail: paths },
      ],
      [
        "Waiting on you to allow a file read",
        { ...asked, kind: "file_read_approval", decisions, detail: paths },
      ],
      [
        "Waiting on you to allow a tool",
        { ...asked, kind: "tool_approval", decisions, detail: { toolName: "WebFetch" } },
      ],
      [
        "Waiting on you to answer a question",
        { ...asked, kind: "question", detail: { questions: [question] } },
      ],
    ];
    for (const [text, request] of requestCases) {
      const subagent = buildSubagent({ id: "a", activity: "Reading checkout.ts" });
      expect(describeSubagentLine(subagent, [buildRequest("r-0"), request]), text).toEqual({
        text,
        hue: "attn",
      });
    }

    expect(
      describeSubagentLine(buildSubagent({ id: "a", activity: "Reading checkout.ts" }), []),
    ).toEqual({ text: "Reading checkout.ts", hue: "live" });

    const done = buildSubagent({ id: "a", status: "completed", result: "Found it" });
    expect(describeSubagentLine(done, [])).toEqual({ text: "Found it", hue: "muted" });
    expect(describeSubagentLine({ ...done, status: "failed" }, [])).toEqual({
      text: "Found it",
      hue: "fail",
    });

    expect(describeSubagentLine(buildSubagent({ id: "a" }), [])).toBeNull();
    expect(describeSubagentLine(buildSubagent({ id: "a", status: "stopped" }), [])).toBeNull();
  });

  it("formats token counts, subagent tokens, metadata lines, and stop button labels", () => {
    const tokenCases: ReadonlyArray<readonly [number, string]> = [
      [0, "0"],
      [950, "950"],
      [1000, "1k"],
      [1500, "1.5k"],
      [6200, "6.2k"],
      [41_700, "41.7k"],
      [100_000, "100k"],
      [150_000, "150k"],
      [182_000, "182k"],
      [999_949, "999.9k"],
      [999_950, "1M"],
      [999_999, "1M"],
      [1_200_000, "1.2M"],
      [1_500_000, "1.5M"],
      [2_000_000, "2M"],
    ];
    for (const [tokens, text] of tokenCases) {
      expect(formatTokenCount(tokens), String(tokens)).toBe(text);
    }

    const usage = { inputTokens: 40_000, outputTokens: 1_000, cacheReadTokens: 700 };
    expect(formatSubagentTokens(buildSubagent({ id: "a", usage }))).toBe("41.7k");
    expect(formatSubagentTokens(buildSubagent({ id: "a" }))).toBeUndefined();

    expect(
      describeSubagentMeta(
        buildSubagent({
          id: "a",
          agentType: "Explore",
          model: "claude-sonnet-5",
          usage,
          toolCalls: 5,
        }),
      ),
    ).toBe("Explore · claude-sonnet-5 · 41.7k tok · 5 tools");
    expect(describeSubagentMeta(buildSubagent({ id: "a", toolCalls: 1 }))).toBe("1 tool");
    expect(describeSubagentUse(buildSubagent({ id: "a", usage, toolCalls: 5 }))).toBe(
      "41.7k tok · 5 tools",
    );

    const planner = buildSubagent({ id: "p" });
    const reader = buildSubagent({ id: "r", parentSubagentId: "p" });
    const runner = buildSubagent({ id: "d", parentSubagentId: "r" });
    expect(describeSubagentStop(runner, [planner, reader, runner])).toEqual({
      label: "Stop",
      title: undefined,
    });
    expect(describeSubagentStop(reader, [planner, reader, runner])).toEqual({
      label: "Stop with 1 below",
      title: "Also stops the subagent below it",
    });
    expect(describeSubagentStop(planner, [planner, reader, runner])).toEqual({
      label: "Stop with 2 below",
      title: "Also stops the 2 subagents below it",
    });
    expect(describeSubagentStop({ ...planner, status: "completed" }, [planner])).toBeNull();
  });
});

/**
 * Tests `readCompactionDetail`, `describeCompactionTarget`,
 * `readUnknownLabel`, `readWaitDetail`, `describeWaitDuration`,
 * `readImageGenerationDetail` and `readToolCallName`, which read the details every
 * adapter shares. The todo list and page fetch readers are tested through the
 * projections that use them (`buildTurns`, `buildThreadBlocks`).
 */
import { describe, expect, it } from "vitest";
import {
  describeCompactionTarget,
  describeWaitDuration,
  readCompactionDetail,
  readImageGenerationDetail,
  readToolCallName,
  readUnknownLabel,
  readWaitDetail,
} from "./item-detail";

describe("item-detail", () => {
  it("formats compaction targets from token counts and trigger, and returns empty when no counts exist", () => {
    const formatted = [
      [{ trigger: "auto", tokensBefore: 182_000, tokensAfter: 31_000 }, "182k → 31k tokens (auto)"],
      [
        { trigger: "manual", tokensBefore: 21_326, tokensAfter: 6086 },
        "21.3k → 6.1k tokens (manual)",
      ],
      [{ tokensBefore: 1_200_000, tokensAfter: 950 }, "1.2M → 950 tokens"],
      [{ trigger: "auto", tokensBefore: 182_000 }, "from 182k tokens (auto)"],
      [{ tokensBefore: 182_000 }, "from 182k tokens"],
      [{ trigger: "manual", tokensAfter: 31_000 }, "to 31k tokens (manual)"],
    ] as const;
    for (const [detail, target] of formatted) {
      expect(describeCompactionTarget(detail), JSON.stringify(detail)).toBe(target);
    }

    const empty = [
      ["an empty detail", {}],
      ["a trigger alone", { trigger: "auto" }],
      ["a summary alone", { summary: "The user asked for a login fix." }],
    ] as const;
    for (const [name, detail] of empty) {
      expect(describeCompactionTarget(detail), name).toBe("");
    }
  });

  it("decodes compaction details, drops unknown legacy fields, and rejects invalid shapes", () => {
    expect(readCompactionDetail({ trigger: "auto", tokensBefore: 182_000 })).toEqual({
      trigger: "auto",
      tokensBefore: 182_000,
    });
    // The shape the runner wrote before the shared detail existed.
    expect(
      readCompactionDetail({ trigger: "auto", preTokens: 182_000, postTokens: 31_000 }),
    ).toEqual({ trigger: "auto" });

    const invalid = [
      ["no detail", undefined],
      ["a detail that is not an object", "compacted"],
      ["a count that is not a number", { tokensBefore: "182k" }],
      ["an unknown trigger", { trigger: "sometimes", tokensBefore: 182_000 }],
      ["a summary that is not text", { summary: 7 }],
    ] as const;
    for (const [name, detail] of invalid) {
      expect(readCompactionDetail(detail), name).toBeUndefined();
    }
  });

  it("reads unknown labels and returns empty for missing or non-string labels", () => {
    expect(readUnknownLabel({ label: "claude: system/foo_bar" })).toBe("claude: system/foo_bar");
    for (const detail of [undefined, {}, { label: 7 }, { note: "review mode" }]) {
      expect(readUnknownLabel(detail), JSON.stringify(detail)).toBe("");
    }
  });

  it("reads tool call names, qualifying API connector tools with their server", () => {
    const cases = [
      ["a local tool", { name: "Bash" }, "Bash"],
      [
        "a local MCP tool",
        { name: "mcp__github__create_issue", kind: "mcp" },
        "mcp__github__create_issue",
      ],
      [
        "an API connector tool",
        { name: "create_issue", kind: "mcp", server: "github" },
        "github/create_issue",
      ],
      ["an empty server", { name: "create_issue", server: "" }, "create_issue"],
      ["no name", { server: "github" }, ""],
      ["no detail", undefined, ""],
    ] as const;
    for (const [name, detail, expected] of cases) {
      expect(readToolCallName(detail), name).toBe(expected);
    }
  });

  it("formats wait durations and validates wait details", () => {
    const durations = [
      [0, "0ms"],
      [500, "500ms"],
      [999, "999ms"],
      [1000, "1s"],
      [30_000, "30s"],
      [90_000, "1m 30s"],
      [3_660_000, "1h 1m"],
    ] as const;
    for (const [durationMs, words] of durations) {
      expect(describeWaitDuration({ durationMs }), `${durationMs}ms`).toBe(words);
    }

    expect(readWaitDetail({ durationMs: 30_000 })).toEqual({ durationMs: 30_000 });
    const invalid = [
      ["no detail", undefined],
      ["a detail that is not an object", "30s"],
      ["a duration that is not a number", { durationMs: "30s" }],
      ["a negative duration", { durationMs: -1 }],
      ["no duration", {}],
    ] as const;
    for (const [name, detail] of invalid) {
      expect(readWaitDetail(detail), name).toBeUndefined();
    }
  });

  it("decodes image generation details and rejects non-string or empty paths", () => {
    expect(readImageGenerationDetail({ path: "/tmp/logo.png" })).toEqual({ path: "/tmp/logo.png" });
    expect(readImageGenerationDetail({})).toEqual({});

    const invalid = [
      ["no detail", undefined],
      ["a path that is not text", { path: 7 }],
      ["an empty path", { path: "" }],
    ] as const;
    for (const [name, detail] of invalid) {
      expect(readImageGenerationDetail(detail), name).toBeUndefined();
    }
  });
});

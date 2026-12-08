/** Tests the words of a stage cause: one row for each lifecycle change and each fallback. */
import { describe, expect, it } from "vitest";
import { MAX_STAGE_CAUSE_TEXT, type EntityLifecycle, type TaskStage } from "@hercule/contract";
import {
  describeStageCause,
  describeStageReport,
  MAX_STAGE_REPORT_TEXT,
  type StageCauseThing,
} from "./stage-cause";

const pullRequest = (overrides: Partial<StageCauseThing> = {}): StageCauseThing => ({
  noun: "Pull request",
  identifier: "#6221",
  lifecycle: "open",
  statusWord: "Open",
  ...overrides,
});

describe("describeStageCause", () => {
  it("formats every lifecycle change, fallback, and length cap", () => {
    const cases: ReadonlyArray<
      readonly [
        string,
        EntityLifecycle,
        EntityLifecycle | null,
        StageCauseThing | undefined,
        string,
      ]
    > = [
      ["a thing seen open", "open", null, pullRequest(), "Pull request #6221 opened"],
      ["a thing open again", "open", "completed", pullRequest(), "Pull request #6221 reopened"],
      [
        "a thing open after being abandoned",
        "open",
        "abandoned",
        pullRequest(),
        "Pull request #6221 reopened",
      ],
      [
        "a thing open again with nothing changed",
        "open",
        "open",
        pullRequest(),
        "Pull request #6221 opened",
      ],
      [
        "completed, with the status word the thing still holds",
        "completed",
        "open",
        pullRequest({ lifecycle: "completed", statusWord: "Merged" }),
        "Pull request #6221 merged",
      ],
      [
        "completed, but the thing moved on since",
        "completed",
        "open",
        pullRequest({ lifecycle: "open", statusWord: "Open" }),
        "Pull request #6221 completed",
      ],
      [
        "completed, with a thing that has no status",
        "completed",
        "open",
        pullRequest({ lifecycle: "completed", statusWord: null }),
        "Pull request #6221 completed",
      ],
      [
        "abandoned, with the status word the thing still holds",
        "abandoned",
        "open",
        pullRequest({ lifecycle: "abandoned", statusWord: "Closed" }),
        "Pull request #6221 closed",
      ],
      [
        "abandoned, but the thing moved on since",
        "abandoned",
        "open",
        pullRequest({ lifecycle: "completed", statusWord: "Merged" }),
        "Pull request #6221 closed",
      ],
      [
        "a thing without an identifier",
        "completed",
        null,
        pullRequest({ identifier: null, lifecycle: "completed", statusWord: "Done" }),
        "Pull request done",
      ],
      ["a thing whose record is gone", "completed", "open", undefined, "A linked thing completed"],
    ];
    for (const [name, lifecycle, previousLifecycle, thing, expected] of cases) {
      expect(describeStageCause({ lifecycle, previousLifecycle, thing }), name).toBe(expected);
    }

    const longText = describeStageCause({
      lifecycle: "open",
      previousLifecycle: null,
      thing: pullRequest({ identifier: `#${"word ".repeat(60)}` }),
    });
    expect(longText.length).toBeLessThanOrEqual(MAX_STAGE_CAUSE_TEXT);
    expect(longText.endsWith("…")).toBe(true);
  });
});

describe("describeStageReport", () => {
  it("formats every board stage, blank title fallback, and title truncation", () => {
    const stages: ReadonlyArray<readonly [TaskStage, string]> = [
      ["exploring", "Exploring"],
      ["planned", "Planned"],
      ["building", "Building"],
      ["in-review", "In review"],
      ["landed", "Landed"],
    ];
    for (const [stage, word] of stages) {
      expect(describeStageReport("Pricing", stage), stage).toBe(`\u201cPricing\u201d says ${word}`);
    }
    expect(describeStageReport("  ", "building")).toBe("\u201cUntitled thread\u201d says Building");

    const huge = describeStageReport("word ".repeat(60).trim(), "in-review");
    expect(huge.length).toBeLessThanOrEqual(MAX_STAGE_REPORT_TEXT);
    expect(huge.startsWith("\u201cword word")).toBe(true);
    expect(huge.endsWith("…\u201d says In review")).toBe(true);

    const cardLabel = describeStageReport("Search latency on slow phones", "in-review");
    expect(cardLabel).toBe("\u201cSearch latency\u2026\u201d says In review");
    expect(cardLabel.length).toBeLessThanOrEqual(32);
  });
});

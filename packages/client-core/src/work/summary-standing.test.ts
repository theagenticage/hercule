/** Tests the pane's "where it stands" and the quiet line under it. */
import { describe, expect, it } from "vitest";
import { buildSummary } from "./cards.testing";
import { describeSummaryStanding } from "./summary-standing";

const NOW = new Date("2026-11-07T12:12:00.000Z");
const ON = { unavailableReason: null };
const OFF = { unavailableReason: "Text generation is off." };
const WRITTEN_12_MIN_AGO = "2026-11-07T12:00:00.000Z";

describe("where a Task stands", () => {
  it("describes standing text, note, and text-generation link across fresh, stale, due, and off states", () => {
    const cases = [
      [
        "a fresh summary",
        buildSummary("Three designs", {
          standing: "Dana prefers B.",
          generatedAt: WRITTEN_12_MIN_AGO,
        }),
        ON,
        {
          standing: "Dana prefers B.",
          note: "Written 12 minutes ago",
          linksToTextGeneration: false,
        },
        false,
      ],
      [
        "a stale summary",
        buildSummary("Three designs", {
          standing: "Dana prefers B.",
          generatedAt: WRITTEN_12_MIN_AGO,
          stale: true,
        }),
        ON,
        {
          standing: "Dana prefers B.",
          note: "Written 12 minutes ago · newer work since",
          linksToTextGeneration: false,
        },
        false,
      ],
      [
        "a summary written less than a minute ago",
        buildSummary("x", { standing: "s", generatedAt: "2026-11-07T12:11:30.000Z" }),
        ON,
        { standing: "s", note: "Written just now", linksToTextGeneration: false },
        false,
      ],
      [
        "a summary with no standing text",
        buildSummary("x", { standing: " ", generatedAt: WRITTEN_12_MIN_AGO }),
        ON,
        { standing: null, note: "Written 12 minutes ago", linksToTextGeneration: false },
        false,
      ],
      [
        "a fresh summary while Text Generation is off",
        buildSummary("x", { standing: "s", generatedAt: WRITTEN_12_MIN_AGO }),
        OFF,
        { standing: "s", note: "Written 12 minutes ago", linksToTextGeneration: false },
        false,
      ],
      [
        "a stale summary while Text Generation is off",
        buildSummary("x", { standing: "s", generatedAt: WRITTEN_12_MIN_AGO, stale: true }),
        OFF,
        {
          standing: "s",
          note: "Written 12 minutes ago · newer work since · summaries are off",
          linksToTextGeneration: true,
        },
        false,
      ],
      [
        "no summary yet, while one is due",
        undefined,
        ON,
        { standing: null, note: "Writing a summary", linksToTextGeneration: false },
        true,
      ],
      [
        "no summary and none due",
        undefined,
        ON,
        { standing: null, note: null, linksToTextGeneration: false },
        false,
      ],
      [
        "no summary yet, while one is due and the controller is not read yet",
        undefined,
        undefined,
        { standing: null, note: null, linksToTextGeneration: false },
        true,
      ],
      [
        "a stale summary while the controller is not read yet",
        buildSummary("x", { standing: "s", generatedAt: WRITTEN_12_MIN_AGO, stale: true }),
        undefined,
        {
          standing: "s",
          note: "Written 12 minutes ago · newer work since",
          linksToTextGeneration: false,
        },
        false,
      ],
      [
        "no summary while Text Generation is off or unavailable",
        undefined,
        OFF,
        { standing: null, note: "Summaries are off", linksToTextGeneration: true },
        true,
      ],
    ] as const;

    for (const [label, summary, textGeneration, expected, summaryDue] of cases) {
      const card = { ...(summary === undefined ? {} : { summary }), summaryDue };
      expect(describeSummaryStanding(card, NOW, textGeneration), label).toEqual(expected);
    }
  });
});

/** Tests the wait that a row and the pane write: its text, its words and its level. */
import { describe, expect, it } from "vitest";
import { describeWaitSince } from "./card-wait";

const NOW = new Date("2026-11-07T12:00:00.000Z");
const hoursAgo = (hours: number): string =>
  new Date(NOW.getTime() - hours * 3_600_000).toISOString();

describe("describeWaitSince", () => {
  it("formats elapsed duration text and words across units and future timestamps", () => {
    const cases = [
      [0.0001, "now", "Waiting less than a minute"],
      [0.2, "12m", "Waiting 12 minutes"],
      [5.9, "5h", "Waiting 5 hours"],
      [23.9, "23h", "Waiting 23 hours"],
      [24, "1d", "Waiting 1 day"],
      [50, "2d", "Waiting 2 days"],
      [14 * 24, "2w", "Waiting 2 weeks"],
      [4 * 30 * 24, "4mo", "Waiting 4 months"],
    ] as const;
    for (const [hours, text, words] of cases) {
      expect(describeWaitSince(hoursAgo(hours), 10_000, NOW), `${String(hours)}h`).toMatchObject({
        text,
        words,
      });
    }

    expect(describeWaitSince(hoursAgo(-3), 24, NOW)).toMatchObject({ text: "now", level: "fresh" });
  });

  it("classifies urgency level against patience thresholds including zero patience", () => {
    const cases = [
      [11, "fresh"],
      [11.9, "fresh"],
      [12, "recent"],
      [23, "recent"],
      [24, "due"],
      [71, "due"],
      [72, "over"],
      [500, "over"],
    ] as const;
    for (const [hours, level] of cases) {
      expect(describeWaitSince(hoursAgo(hours), 24, NOW).level, `${String(hours)}h`).toBe(level);
    }

    expect(describeWaitSince(hoursAgo(12), 12, NOW).level).toBe("due");
    expect(describeWaitSince(hoursAgo(12), 336, NOW).level).toBe("fresh");
    expect(describeWaitSince(hoursAgo(4), 0, NOW).level).toBe("over");
  });
});

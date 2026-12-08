/**
 * Tests the age a card shows: its words at each age, and that the moment
 * `findNextDeskAgeChange` returns is the first one at which the words change.
 */
import { describe, expect, it } from "vitest";
import { describeDeskAge, findNextDeskAgeChange, formatDeskAge } from "./age";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-07T09:00:00.000Z");

/** Returns the moment `days` days (and `extraMs` more) before `NOW`. */
const before = (days: number, extraMs = 0): string =>
  new Date(NOW.getTime() - days * DAY_MS - extraMs).toISOString();

describe("desk age formatting and next-change timing", () => {
  it("formats short and long ages across days, weeks, sub-day, and future timestamps", () => {
    const cases = [
      { days: 0, short: "today", long: "today" },
      { days: 1, short: "1d", long: "1 day ago" },
      { days: 2, short: "2d", long: "2 days ago" },
      { days: 13, short: "13d", long: "13 days ago" },
      { days: 14, short: "2w", long: "2 weeks ago" },
      { days: 17, short: "2w", long: "2 weeks ago" },
      { days: 18, short: "3w", long: "3 weeks ago" },
      { days: 28, short: "4w", long: "4 weeks ago" },
      { days: 70, short: "10w", long: "10 weeks ago" },
    ] as const;
    for (const { days, short, long } of cases) {
      expect(formatDeskAge(before(days), NOW), `${String(days)}d short`).toBe(short);
      expect(describeDeskAge(before(days), NOW), `${String(days)}d long`).toBe(long);
    }

    expect(formatDeskAge(before(0, 23 * 60 * 60 * 1000), NOW)).toBe("today");
    expect(formatDeskAge(before(-3), NOW)).toBe("today");
    expect(describeDeskAge(before(-3), NOW)).toBe("today");
  });

  it("finds the exact first millisecond the age words change for past and future timestamps", () => {
    for (const days of [0, 1, 5, 12, 13, 14, 17, 18, 24, 25, 100]) {
      const at = before(days, 3_600_000);
      const next = findNextDeskAgeChange(at, NOW);
      const label = `${String(days)}d`;
      expect(next.getTime(), label).toBeGreaterThan(NOW.getTime());
      const justBefore = new Date(next.getTime() - 1);
      expect(formatDeskAge(at, justBefore), label).toBe(formatDeskAge(at, NOW));
      expect(formatDeskAge(at, next), label).not.toBe(formatDeskAge(at, NOW));
      expect(describeDeskAge(at, next), label).not.toBe(describeDeskAge(at, NOW));
    }

    const future = before(-3);
    expect(findNextDeskAgeChange(future, NOW).getTime()).toBe(Date.parse(future) + DAY_MS);
  });
});

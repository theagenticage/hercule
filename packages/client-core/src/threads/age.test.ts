/**
 * Tests `formatAge(at, now)`, which formats the time since `at` in the largest
 * unit that fits, `describeAge(at, now)`, which says the same age in words,
 * and `findNextAgeChange(at, now)`, which finds the moment both next change.
 */
import { describe, expect, it } from "vitest";
import { describeAge, findNextAgeChange, formatAge } from "./age";

const NOW = new Date("2026-09-08T12:00:00.000Z");

describe("age", () => {
  it("formats compact ages across minutes, hours, days, weeks, sub-minute, and future timestamps", () => {
    const cases = [
      ["2026-09-08T11:59:31.000Z", "now"],
      [NOW.toISOString(), "now"],
      ["2026-09-08T12:05:00.000Z", "now"],
      ["2026-09-08T11:55:59.000Z", "4m"],
      ["2026-09-08T11:55:00.000Z", "5m"],
      ["2026-09-08T11:01:00.000Z", "59m"],
      ["2026-09-08T09:00:00.000Z", "3h"],
      ["2026-09-07T13:00:00.000Z", "23h"],
      ["2026-09-06T12:00:00.000Z", "2d"],
      ["2026-09-02T00:00:00.000Z", "6d"],
      ["2026-09-01T12:00:00.000Z", "1w"],
      ["2026-08-18T12:00:00.000Z", "3w"],
    ] as const;
    for (const [at, expected] of cases) {
      expect(formatAge(at, NOW), at).toBe(expected);
    }
  });

  it("describes ages in singular and plural words matching formatAge", () => {
    const cases = [
      ["2026-09-08T11:59:31.000Z", "just now"],
      ["2026-09-08T12:05:00.000Z", "just now"],
      ["2026-09-08T11:59:00.000Z", "1 minute ago"],
      ["2026-09-08T11:55:59.000Z", "4 minutes ago"],
      ["2026-09-08T11:40:00.000Z", "20 minutes ago"],
      ["2026-09-08T11:00:00.000Z", "1 hour ago"],
      ["2026-09-08T09:00:00.000Z", "3 hours ago"],
      ["2026-09-07T12:00:00.000Z", "1 day ago"],
      ["2026-09-02T00:00:00.000Z", "6 days ago"],
      ["2026-09-01T12:00:00.000Z", "1 week ago"],
      ["2026-08-18T12:00:00.000Z", "3 weeks ago"],
    ] as const;
    for (const [at, expected] of cases) {
      expect(describeAge(at, NOW), at).toBe(expected);
    }
  });

  it("finds the exact next change boundary for every unit, future instants, and a walk over ten weeks", () => {
    const AT = "2026-09-08T12:00:00.000Z";
    const START = Date.parse(AT);
    const MINUTE = 60_000;
    const HOUR = 60 * MINUTE;
    const DAY = 24 * HOUR;
    const WEEK = 7 * DAY;
    const buildMoment = (offset: number): Date => new Date(START + offset);
    const findChangeOffset = (offset: number): number =>
      findNextAgeChange(AT, buildMoment(offset)).getTime() - START;

    const boundaries: readonly [number, string, string][] = [
      [MINUTE, "now", "1m"],
      [2 * MINUTE, "1m", "2m"],
      [HOUR, "59m", "1h"],
      [2 * HOUR, "1h", "2h"],
      [DAY, "23h", "1d"],
      [2 * DAY, "1d", "2d"],
      [WEEK, "6d", "1w"],
      [2 * WEEK, "1w", "2w"],
    ];
    for (const [boundary, before, after] of boundaries) {
      expect(formatAge(AT, buildMoment(boundary - 1))).toBe(before);
      expect(formatAge(AT, buildMoment(boundary))).toBe(after);
      expect(findChangeOffset(boundary - 1)).toBe(boundary);
      expect(findChangeOffset(boundary)).toBeGreaterThan(boundary);
    }

    expect(findChangeOffset(0)).toBe(MINUTE);
    expect(findChangeOffset(MINUTE)).toBe(2 * MINUTE);
    expect(findChangeOffset(HOUR)).toBe(2 * HOUR);
    expect(findChangeOffset(DAY)).toBe(2 * DAY);
    expect(findChangeOffset(WEEK)).toBe(2 * WEEK);

    expect(formatAge(AT, buildMoment(-5 * MINUTE))).toBe("now");
    expect(findChangeOffset(-5 * MINUTE)).toBe(MINUTE);

    const farAhead = 30 * DAY;
    expect(findChangeOffset(-farAhead)).toBe(MINUTE);
    expect(findChangeOffset(-farAhead) + farAhead).toBeGreaterThan(2_147_483_647);

    const offsets = [-1, 0, 1, MINUTE - 1, MINUTE, HOUR - 1, HOUR, DAY - 1, DAY, WEEK - 1, WEEK];
    for (let offset = 0; offset < 10 * WEEK; offset += 7_777_777) offsets.push(offset);
    for (let offset = 0; offset < 2 * HOUR; offset += 77_777) offsets.push(offset);

    for (const offset of offsets) {
      const now = buildMoment(offset);
      const next = findNextAgeChange(AT, now);
      const justBefore = new Date(next.getTime() - 1);
      const label = `at ${String(offset)}`;
      expect(next.getTime(), label).toBeGreaterThan(now.getTime());
      for (const format of [formatAge, describeAge]) {
        const shown = format(AT, now);
        expect(format(AT, next), label).not.toBe(shown);
        expect(format(AT, justBefore), label).toBe(shown);
      }
    }
  });
});

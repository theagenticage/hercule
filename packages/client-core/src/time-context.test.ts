import { assert, describe, it } from "vitest";
import {
  addCalendarDays,
  chooseStamps,
  computeMinutesOfDay,
  computeNextMidnight,
  computeWeekday,
  computeZonedInstant,
  formatClock,
  formatDay,
  formatDayStamp,
  formatDayStampWithWeekday,
  formatPreciseStamp,
  formatShortMoment,
  formatSince,
  formatStamp,
  formatTimeContext,
  isSameDay,
  readWallClock,
} from "./time-context";

/** Monday 2026-09-07, 07:14 UTC. */
const MONDAY_MORNING = new Date("2026-09-07T07:14:00Z");
// Sunday 11 October 2026, 10:00 in Amsterdam (UTC+2).
const SUNDAY_TEN = new Date("2026-10-11T08:00:00Z");
const AMSTERDAM = "Europe/Amsterdam";

describe("time-context formatting", () => {
  it("formats time context, since, stamps, days, and deduplicated stamp lists", () => {
    assert.strictEqual(formatTimeContext(MONDAY_MORNING, AMSTERDAM), "Monday 09:14");
    assert.strictEqual(formatTimeContext(MONDAY_MORNING, "UTC"), "Monday 07:14");
    // 23:40 Sunday in New York is already Monday in UTC.
    const lateSundayNy = new Date("2026-09-07T03:40:00Z");
    assert.strictEqual(formatTimeContext(lateSundayNy, "America/New_York"), "Sunday 23:40");
    assert.strictEqual(formatTimeContext(lateSundayNy, "UTC"), "Monday 03:40");
    // Midnight padded at 00.
    assert.strictEqual(
      formatTimeContext(new Date("2026-09-05T22:05:00Z"), AMSTERDAM),
      "Sunday 00:05",
    );
    assert.isUndefined(formatTimeContext(new Date("0000-00-00T00:00:00.000Z"), "UTC"));
    assert.isUndefined(formatTimeContext(new Date(Number.NaN), "UTC"));
    assert.isUndefined(formatTimeContext(MONDAY_MORNING, "Europe/Nowhere"));
    assert.isUndefined(formatTimeContext(MONDAY_MORNING, ""));

    assert.strictEqual(formatSince(MONDAY_MORNING, "UTC"), "since Monday 07:14");
    assert.isUndefined(formatSince(new Date("0000-00-00T00:00:00.000Z"), "UTC"));
    assert.isUndefined(formatSince(MONDAY_MORNING, "Europe/Nowhere"));

    const sep4 = new Date("2026-09-04T15:21:31.646Z");
    assert.strictEqual(formatStamp(sep4, AMSTERDAM), "4 Sep 17:21");
    assert.strictEqual(formatStamp(sep4, "UTC"), "4 Sep 15:21");
    assert.isUndefined(formatStamp(sep4, "Europe/Nowhere"));
    assert.isUndefined(formatStamp(new Date(Number.NaN), "UTC"));

    assert.deepStrictEqual(
      chooseStamps(["2026-09-04T15:21:00.000Z", "2026-09-04T16:00:00.000Z"], "UTC"),
      ["4 Sep 15:21", "4 Sep 16:00"],
    );
    assert.deepStrictEqual(
      chooseStamps(
        ["2026-09-04T15:21:05.000Z", "2026-09-04T15:21:50.000Z", "2026-09-04T15:22:00.000Z"],
        "UTC",
      ),
      ["4 Sep 15:21", undefined, "4 Sep 15:22"],
    );
    assert.deepStrictEqual(
      chooseStamps(["2026-09-04T15:21:05.000Z", null, "2026-09-04T15:21:50.000Z"], "UTC"),
      ["4 Sep 15:21", undefined, undefined],
    );

    // 23:30 on the eighth in UTC is already the ninth in Amsterdam.
    const oct8Late = new Date("2026-10-08T23:30:00Z");
    assert.strictEqual(formatDay(oct8Late, AMSTERDAM), "9 Oct");
    assert.strictEqual(formatDay(oct8Late, "UTC"), "8 Oct");
    assert.isUndefined(formatDay(MONDAY_MORNING, "Europe/Nowhere"));
    assert.isUndefined(formatDay(new Date(Number.NaN), "UTC"));
  });

  it("caches Intl.DateTimeFormat per zone and format and does not retry rejected zones", () => {
    const countFormattersBuilt = (run: () => void): number => {
      const original = Intl.DateTimeFormat;
      let count = 0;
      Intl.DateTimeFormat = new Proxy(original, {
        construct: (target, args: ConstructorParameters<typeof Intl.DateTimeFormat>) => {
          count += 1;
          return new target(...args);
        },
      });
      try {
        run();
      } finally {
        Intl.DateTimeFormat = original;
      }
      return count;
    };

    // A zone no other test here uses, so no formatter is cached for it yet.
    const zone = "Pacific/Auckland";
    const builtValid = countFormattersBuilt(() => {
      for (let row = 0; row < 50; row += 1) {
        formatStamp(new Date(MONDAY_MORNING.getTime() + row * 60_000), zone);
        formatTimeContext(MONDAY_MORNING, zone);
      }
    });
    assert.strictEqual(builtValid, 2);
    assert.strictEqual(formatStamp(MONDAY_MORNING, zone), "7 Sep 19:14");

    const builtInvalid = countFormattersBuilt(() => {
      assert.isUndefined(formatStamp(MONDAY_MORNING, "Europe/Atlantis"));
      assert.isUndefined(formatStamp(MONDAY_MORNING, "Europe/Atlantis"));
    });
    assert.strictEqual(builtInvalid, 1);
  });

  it("formats precise stamps, clock times, short moments, and checks same-day boundaries", () => {
    assert.strictEqual(
      formatPreciseStamp(new Date("2026-09-07T07:14:05Z"), AMSTERDAM),
      "7 Sep 09:14:05",
    );
    const ended = new Date("2026-09-07T07:14:09Z");
    const late = new Date("2026-09-06T23:30:00Z");
    assert.strictEqual(formatPreciseStamp(ended, "UTC", MONDAY_MORNING), "07:14:09");
    assert.strictEqual(formatPreciseStamp(ended, AMSTERDAM, late), "09:14:09");
    assert.strictEqual(formatPreciseStamp(ended, "UTC", late), "7 Sep 07:14:09");
    assert.strictEqual(
      formatPreciseStamp(ended, "UTC", new Date("2025-09-07T07:14:00Z")),
      "7 Sep 07:14:09",
    );

    assert.isTrue(isSameDay(late, MONDAY_MORNING, AMSTERDAM));
    assert.isFalse(isSameDay(late, MONDAY_MORNING, "UTC"));
    assert.isFalse(isSameDay(new Date("2025-09-07T07:14:00Z"), MONDAY_MORNING, "UTC"));
    assert.isFalse(isSameDay(new Date("not a date"), MONDAY_MORNING, "UTC"));
    assert.isFalse(isSameDay(MONDAY_MORNING, MONDAY_MORNING, "Not/A_Zone"));

    assert.strictEqual(formatClock(SUNDAY_TEN, AMSTERDAM), "10:00");
    assert.strictEqual(formatClock(new Date("2026-10-11T22:05:00Z"), AMSTERDAM), "00:05");
    assert.isUndefined(formatClock(SUNDAY_TEN, "Not/AZone"));

    const shortAt = (iso: string) => formatShortMoment(new Date(iso), SUNDAY_TEN, AMSTERDAM);
    assert.strictEqual(shortAt("2026-10-11T12:00:00Z"), "14:00");
    assert.strictEqual(shortAt("2026-10-12T07:00:00Z"), "Mon 09:00");
    assert.strictEqual(shortAt("2026-10-18T07:00:00Z"), "Sun 09:00");
    assert.strictEqual(shortAt("2026-11-04T08:00:00Z"), "4 Nov 09:00");
  });
});

describe("day stamps across zones, DST, and year boundaries", () => {
  it("formats day stamps and weekday day stamps across relative dates, DST, and year changes", () => {
    const now = new Date("2026-10-07T10:00:00Z");
    assert.strictEqual(formatDayStamp(new Date("2026-10-07T06:00:00Z"), "UTC", now), "Today");
    assert.strictEqual(formatDayStamp(new Date("2026-10-06T23:59:00Z"), "UTC", now), "Yesterday");
    assert.strictEqual(formatDayStamp(new Date("2026-10-06T00:00:00Z"), "UTC", now), "Yesterday");
    assert.strictEqual(formatDayStamp(new Date("2026-10-05T23:59:00Z"), "UTC", now), "5 Oct");
    assert.strictEqual(formatDayStamp(new Date("2026-09-04T12:00:00Z"), "UTC", now), "4 Sep");
    assert.strictEqual(formatDayStamp(new Date("2025-09-04T12:00:00Z"), "UTC", now), "4 Sep 2025");
    assert.strictEqual(formatDayStamp(new Date("2026-10-08T12:00:00Z"), "UTC", now), "8 Oct");

    const zonedInstant = new Date("2026-09-07T01:00:00Z");
    const zonedNow = new Date("2026-09-07T10:00:00Z");
    assert.strictEqual(formatDayStamp(zonedInstant, "Asia/Tokyo", zonedNow), "Today");
    assert.strictEqual(formatDayStamp(zonedInstant, "America/Los_Angeles", zonedNow), "Yesterday");

    // 25-hour fall-back day in Amsterdam (25 Oct 2026).
    const fallBackNow = new Date("2026-10-25T22:30:00Z");
    assert.strictEqual(
      formatDayStamp(new Date("2026-10-24T21:00:00Z"), AMSTERDAM, fallBackNow),
      "Yesterday",
    );
    assert.strictEqual(
      formatDayStamp(new Date("2026-10-24T22:10:00Z"), AMSTERDAM, fallBackNow),
      "Today",
    );

    // 23-hour spring-forward day in Amsterdam (29 Mar 2026).
    const springNow = new Date("2026-03-29T22:30:00Z");
    assert.strictEqual(
      formatDayStamp(new Date("2026-03-28T22:30:00Z"), AMSTERDAM, springNow),
      "28 Mar",
    );
    assert.strictEqual(
      formatDayStamp(new Date("2026-03-29T21:50:00Z"), AMSTERDAM, springNow),
      "Yesterday",
    );

    // New year boundary in Amsterdam vs UTC.
    const nye = new Date("2025-12-31T23:30:00Z");
    const newYearsMorning = new Date("2026-01-01T10:00:00Z");
    assert.strictEqual(formatDayStamp(nye, AMSTERDAM, newYearsMorning), "Today");
    assert.strictEqual(formatDayStamp(nye, "UTC", newYearsMorning), "Yesterday");
    assert.strictEqual(formatDayStamp(nye, AMSTERDAM, now), "1 Jan");
    assert.strictEqual(formatDayStamp(nye, "UTC", now), "31 Dec 2025");

    assert.isUndefined(formatDayStamp(new Date("not a date"), "UTC", now));
    assert.isUndefined(formatDayStamp(now, "UTC", new Date(Number.NaN)));
    assert.isUndefined(formatDayStamp(now, "Not/A_Zone", now));

    // formatDayStampWithWeekday
    const nov3 = new Date("2026-11-03T10:00:00Z");
    assert.strictEqual(
      formatDayStampWithWeekday(new Date("2026-11-03T06:00:00Z"), "UTC", nov3),
      "Today",
    );
    assert.strictEqual(
      formatDayStampWithWeekday(new Date("2026-11-02T23:59:00Z"), "UTC", nov3),
      "Yesterday",
    );
    assert.strictEqual(
      formatDayStampWithWeekday(new Date("2026-11-01T12:00:00Z"), "UTC", nov3),
      "Sun 1 Nov",
    );
    assert.strictEqual(
      formatDayStampWithWeekday(new Date("2025-12-29T12:00:00Z"), "UTC", nov3),
      "Mon 29 Dec 2025",
    );
    assert.strictEqual(
      formatDayStampWithWeekday(new Date("2026-11-03T03:30:00Z"), "America/Los_Angeles", nov3),
      "Yesterday",
    );
    assert.isUndefined(formatDayStampWithWeekday(new Date("not a date"), "UTC", nov3));
    assert.isUndefined(formatDayStampWithWeekday(nov3, "Not/A_Zone", nov3));
  });
});

describe("zoned wall-clock arithmetic", () => {
  it("computes minutes of day, wall-clock parts, calendar additions, and weekdays", () => {
    const at = new Date("2026-10-07T21:10:00Z");
    for (const [timezone, minutes] of [
      ["UTC", 21 * 60 + 10],
      [AMSTERDAM, 23 * 60 + 10],
      // Kolkata is UTC+05:30 and Kathmandu UTC+05:45; both are on the next day.
      ["Asia/Kolkata", 2 * 60 + 40],
      ["Asia/Kathmandu", 2 * 60 + 55],
      ["America/Los_Angeles", 14 * 60 + 10],
    ] as const) {
      assert.strictEqual(computeMinutesOfDay(at, timezone), minutes, timezone);
    }

    assert.strictEqual(computeMinutesOfDay(new Date("2026-10-07T00:00:00Z"), "UTC"), 0);
    assert.strictEqual(computeMinutesOfDay(new Date("2026-10-06T22:00:00Z"), AMSTERDAM), 0);
    assert.isUndefined(computeMinutesOfDay(at, "Mars/Olympus"));

    assert.deepStrictEqual(readWallClock(new Date("2026-10-11T22:05:09Z"), AMSTERDAM), {
      year: 2026,
      month: 10,
      day: 12,
      hour: 0,
      minute: 5,
      second: 9,
    });
    assert.isUndefined(readWallClock(new Date(Number.NaN), AMSTERDAM));
    assert.isUndefined(readWallClock(SUNDAY_TEN, "Not/AZone"));

    assert.deepStrictEqual(addCalendarDays({ year: 2026, month: 12, day: 30 }, 3), {
      year: 2027,
      month: 1,
      day: 2,
    });
    assert.strictEqual(computeWeekday({ year: 2026, month: 10, day: 11 }), 0);
    assert.strictEqual(computeWeekday({ year: 2026, month: 10, day: 12 }), 1);
  });

  it("computes zoned instants across DST transitions, skipped times, and next midnight", () => {
    const iso = (instant: number | undefined) =>
      instant === undefined ? undefined : new Date(instant).toISOString();

    assert.strictEqual(
      iso(computeZonedInstant({ year: 2026, month: 10, day: 12 }, 9, 0, AMSTERDAM)),
      "2026-10-12T07:00:00.000Z",
    );
    assert.strictEqual(
      iso(computeZonedInstant({ year: 2026, month: 10, day: 12 }, 9, 0, "Asia/Kolkata")),
      "2026-10-12T03:30:00.000Z",
    );
    // Offset after fall-back transition.
    assert.strictEqual(
      iso(computeZonedInstant({ year: 2026, month: 10, day: 25 }, 9, 0, AMSTERDAM)),
      "2026-10-25T08:00:00.000Z",
    );
    // Later instant of repeated hours.
    assert.strictEqual(
      iso(computeZonedInstant({ year: 2026, month: 11, day: 1 }, 1, 30, "America/New_York")),
      "2026-11-01T06:30:00.000Z",
    );
    assert.strictEqual(
      iso(computeZonedInstant({ year: 2026, month: 10, day: 25 }, 2, 30, AMSTERDAM)),
      "2026-10-25T01:30:00.000Z",
    );
    // Skipped times (DST spring-forward and Samoa date-line skip).
    assert.isUndefined(
      computeZonedInstant({ year: 2026, month: 3, day: 8 }, 2, 30, "America/New_York"),
    );
    assert.isUndefined(
      computeZonedInstant({ year: 2011, month: 12, day: 30 }, 9, 0, "Pacific/Apia"),
    );
    assert.isUndefined(computeZonedInstant({ year: 2026, month: 10, day: 12 }, 9, 0, "Not/AZone"));

    assert.strictEqual(
      computeNextMidnight(SUNDAY_TEN, AMSTERDAM)?.toISOString(),
      "2026-10-11T22:00:00.000Z",
    );
    assert.strictEqual(
      computeNextMidnight(new Date("2026-10-25T10:00:00Z"), AMSTERDAM)?.toISOString(),
      "2026-10-25T23:00:00.000Z",
    );
    assert.isUndefined(computeNextMidnight(SUNDAY_TEN, "Not/AZone"));
  });
});

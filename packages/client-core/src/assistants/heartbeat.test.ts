/**
 * Tests the heartbeat schedule functions:
 * - `parseHeartbeatWindow(schedule)` reads a cron expression as an interval
 *   and a window of hours, or returns null when it is not one.
 * - `buildHeartbeatSchedule(window)` writes the window back as a cron
 *   expression that parses to the same beats.
 * - `buildHeartbeatDay(window, nowMinutes)` places the window, its beats,
 *   "now" and the axis labels on one day.
 * - `fitHeartbeatWindow(window)` moves the window's end to its last beat.
 * - `changeHeartbeatInterval`, `moveHeartbeatStart` and `moveHeartbeatEnd`
 *   apply the section's edits, or refuse them with an error.
 * - `listHeartbeatIntervalChoices(stored)` lists the intervals offered.
 * - `computeHeartbeatNow(at, heartbeatZone, userZone)` places "now".
 */
import * as Cron from "effect/Cron";
import * as Result from "effect/Result";
import { describe, expect, it } from "vitest";
import {
  buildHeartbeatDay,
  buildHeartbeatSchedule,
  changeHeartbeatInterval,
  computeHeartbeatNow,
  fitHeartbeatWindow,
  listHeartbeatIntervalChoices,
  moveHeartbeatEnd,
  moveHeartbeatStart,
  parseHeartbeatWindow,
  type HeartbeatWindow,
} from "./heartbeat";

describe("parseHeartbeatWindow", () => {
  it("parses hourly, stepped, overnight, full-day, two-hour, and once-a-day cron windows", () => {
    const validCases: Array<[string, HeartbeatWindow]> = [
      ["0 7-23 * * *", { intervalHours: 1, minute: 0, fromHour: 7, toHour: 23 }],
      [
        "0 7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23 * * *",
        { intervalHours: 1, minute: 0, fromHour: 7, toHour: 23 },
      ],
      ["0 7-23/1 * * *", { intervalHours: 1, minute: 0, fromHour: 7, toHour: 23 }],
      ["15 * * * *", { intervalHours: 1, minute: 15, fromHour: 0, toHour: 23 }],
      ["0 9-17/2 * * *", { intervalHours: 2, minute: 0, fromHour: 9, toHour: 17 }],
      ["30 8-22/4 * * *", { intervalHours: 4, minute: 30, fromHour: 8, toHour: 20 }],
      ["0 0,5,10,15,20 * * *", { intervalHours: 5, minute: 0, fromHour: 0, toHour: 20 }],
      ["0 22-23,0-6 * * *", { intervalHours: 1, minute: 0, fromHour: 22, toHour: 6 }],
      ["0 22,0,2,4,6 * * *", { intervalHours: 2, minute: 0, fromHour: 22, toHour: 6 }],
      ["45 23,2,5 * * *", { intervalHours: 3, minute: 45, fromHour: 23, toHour: 5 }],
      ["0 * * * *", { intervalHours: 1, minute: 0, fromHour: 0, toHour: 23 }],
      ["0 */2 * * *", { intervalHours: 2, minute: 0, fromHour: 0, toHour: 22 }],
      ["0 1-23/2 * * *", { intervalHours: 2, minute: 0, fromHour: 1, toHour: 23 }],
      ["0 9,21 * * *", { intervalHours: 12, minute: 0, fromHour: 9, toHour: 21 }],
      ["0 9,17 * * *", { intervalHours: 8, minute: 0, fromHour: 9, toHour: 17 }],
      ["0 3,20 * * *", { intervalHours: 7, minute: 0, fromHour: 20, toHour: 3 }],
      ["0 0,23 * * *", { intervalHours: 1, minute: 0, fromHour: 23, toHour: 0 }],
      ["0 1,22 * * *", { intervalHours: 3, minute: 0, fromHour: 22, toHour: 1 }],
      ["30 9 * * *", { intervalHours: 24, minute: 30, fromHour: 9, toHour: 9 }],
    ];
    for (const [schedule, expected] of validCases) {
      expect(parseHeartbeatWindow(schedule), schedule).toEqual(expected);
    }
  });

  it("returns null for non-window or invalid cron expressions", () => {
    const invalidCases: Array<[string, string]> = [
      ["0 9 * * 1-5", "names days of the week"],
      ["0 9 * * 0-6", "names every day of the week"],
      ["0 9 1 * *", "names a day of the month"],
      ["0 9 1-31 * *", "names every day of the month"],
      ["0 9 * 1 *", "names a month"],
      ["0,30 9 * * *", "beats at two minutes past the hour"],
      ["*/5 * * * *", "beats every five minutes"],
      ["* 9 * * *", "beats every minute"],
      ["0 1,2,5 * * *", "has hours that are not evenly spaced"],
      ["0 1,3,4,6 * * *", "has two different gaps that repeat"],
      ["0 0 9 * * *", "has a field for seconds"],
      ["0 9 * *", "has four fields"],
      ["not a schedule", "is not cron"],
    ];
    for (const [schedule, reason] of invalidCases) {
      expect(parseHeartbeatWindow(schedule), `${schedule} (${reason})`).toBeNull();
    }
  });
});

describe("buildHeartbeatSchedule, fitHeartbeatWindow, and listHeartbeatIntervalChoices", () => {
  it("writes windows to cron expressions, truncating non-multiple ends and collapsing ranges", () => {
    const cases: Array<[HeartbeatWindow, string]> = [
      [{ intervalHours: 1, minute: 0, fromHour: 7, toHour: 23 }, "0 7-23 * * *"],
      [{ intervalHours: 2, minute: 15, fromHour: 9, toHour: 17 }, "15 9-17/2 * * *"],
      [{ intervalHours: 24, minute: 30, fromHour: 9, toHour: 9 }, "30 9 * * *"],
      [{ intervalHours: 2, minute: 0, fromHour: 22, toHour: 6 }, "0 0,2,4,6,22 * * *"],
      [{ intervalHours: 3, minute: 0, fromHour: 23, toHour: 5 }, "0 2,5,23 * * *"],
      [{ intervalHours: 3, minute: 0, fromHour: 7, toHour: 23 }, "0 7-22/3 * * *"],
      [{ intervalHours: 12, minute: 0, fromHour: 7, toHour: 9 }, "0 7 * * *"],
      [{ intervalHours: 5, minute: 0, fromHour: 22, toHour: 6 }, "0 3,22 * * *"],
    ];
    for (const [win, schedule] of cases) {
      expect(buildHeartbeatSchedule(win), schedule).toBe(schedule);
    }

    const parsed = parseHeartbeatWindow("0 7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23 * * *");
    expect(buildHeartbeatSchedule(parsed!)).toBe("0 7-23 * * *");
  });

  it("fits window end to its last beat and lists interval choices in order", () => {
    const fitCases: Array<[HeartbeatWindow, number]> = [
      [{ intervalHours: 3, minute: 0, fromHour: 7, toHour: 23 }, 22],
      [{ intervalHours: 4, minute: 15, fromHour: 7, toHour: 22 }, 19],
      [{ intervalHours: 2, minute: 0, fromHour: 8, toHour: 23 }, 22],
      [{ intervalHours: 12, minute: 0, fromHour: 7, toHour: 9 }, 7],
      [{ intervalHours: 5, minute: 0, fromHour: 22, toHour: 6 }, 3],
      [{ intervalHours: 1, minute: 0, fromHour: 7, toHour: 23 }, 23],
      [{ intervalHours: 6, minute: 0, fromHour: 9, toHour: 9 }, 9],
    ];
    for (const [win, toHour] of fitCases) {
      expect(fitHeartbeatWindow(win), `${win.fromHour}-${win.toHour}/${win.intervalHours}`).toEqual(
        {
          ...win,
          toHour,
        },
      );
    }

    expect(listHeartbeatIntervalChoices(2)).toEqual([1, 2, 3, 4, 6, 8, 12]);
    expect(listHeartbeatIntervalChoices(null)).toEqual([1, 2, 3, 4, 6, 8, 12]);
    expect(listHeartbeatIntervalChoices(5)).toEqual([1, 2, 3, 4, 5, 6, 8, 12]);
    expect(listHeartbeatIntervalChoices(24)).toEqual([1, 2, 3, 4, 6, 8, 12, 24]);
  });
});

/**
 * Lists every window whose last beat is a whole number of intervals after
 * its first, for every interval, start hour and end hour, at two minutes.
 */
const listEveryWindow = (): Array<HeartbeatWindow> =>
  [0, 45].flatMap((minute) =>
    Array.from({ length: 24 }, (_, fromHour) =>
      Array.from({ length: 24 }, (_, toHour) => {
        const length = (toHour - fromHour + 24) % 24;
        if (length === 0) return [{ intervalHours: 24, minute, fromHour, toHour }];
        return Array.from({ length: 23 }, (_, index) => index + 1)
          .filter((intervalHours) => length % intervalHours === 0)
          .map((intervalHours) => ({ intervalHours, minute, fromHour, toHour }));
      }).flat(),
    ).flat(),
  );

/** Returns the times of day, in minutes, `schedule` beats at. */
const listBeatMinutes = (schedule: string): Array<number> => {
  const cron = Result.getOrThrow(Cron.parse(schedule));
  const hours = cron.hours.size === 0 ? Array.from({ length: 24 }, (_, h) => h) : [...cron.hours];
  return hours
    .flatMap((hour) => [...cron.minutes].map((minute) => hour * 60 + minute))
    .sort((a, b) => a - b);
};

/**
 * Checks whether `window` is the reading `parseHeartbeatWindow` picks for
 * its beats:
 * - a window whose beats fill the day evenly is read from its earliest beat;
 * - a window with two beats is read with the shorter gap as its interval.
 */
const isCanonical = (window: HeartbeatWindow): boolean => {
  const length = (window.toHour - window.fromHour + 24) % 24;
  if (length === 0) return true;
  if (length + window.intervalHours === 24) return window.fromHour < window.intervalHours;
  if (length === window.intervalHours) return window.intervalHours < 24 - window.intervalHours;
  return true;
};

describe("the round trip", () => {
  it("writes every valid window to a 5-field cron that round-trips beats and canonical form", () => {
    const windows = listEveryWindow();
    expect(windows.length).toBeGreaterThan(1000);

    let canonicalCount = 0;
    for (const win of windows) {
      const schedule = buildHeartbeatSchedule(win);
      expect(schedule.split(" "), schedule).toHaveLength(5);
      expect(Result.isSuccess(Cron.parse(schedule)), schedule).toBe(true);
      const read = parseHeartbeatWindow(schedule);
      expect(read, schedule).not.toBeNull();
      expect(listBeatMinutes(buildHeartbeatSchedule(read!)), schedule).toEqual(
        listBeatMinutes(schedule),
      );
      if (isCanonical(win)) {
        canonicalCount += 1;
        expect(read, schedule).toEqual(win);
      }
    }
    expect(canonicalCount).toBeGreaterThan(windows.length / 2);
  });
});

describe("buildHeartbeatDay", () => {
  const hours = (hour: number, minute = 0): number => (hour * 60 + minute) / 1440;

  it("places spans, beats, now, and midnight crossings accurately", () => {
    const standard = buildHeartbeatDay(
      { intervalHours: 1, minute: 0, fromHour: 7, toHour: 23 },
      581,
    );
    expect(standard.spans).toEqual([{ from: hours(7), to: hours(23) }]);
    expect(standard.beats).toEqual(
      Array.from({ length: 17 }, (_, index) => ({ at: hours(7 + index), atEnd: index === 16 })),
    );
    expect(standard.now).toBe(581 / 1440);
    expect(standard.labels).toEqual([
      { at: 0, text: "00" },
      { at: hours(7), text: "07" },
      { at: 581 / 1440, text: "now" },
      { at: hours(12), text: "12" },
      { at: hours(18), text: "18" },
      { at: hours(23), text: "23" },
    ]);

    const halfPast = buildHeartbeatDay(
      { intervalHours: 4, minute: 30, fromHour: 8, toHour: 20 },
      0,
    );
    expect(halfPast.beats.map((beat) => beat.at)).toEqual([
      hours(8, 30),
      hours(12, 30),
      hours(16, 30),
      hours(20, 30),
    ]);
    expect(halfPast.spans).toEqual([{ from: hours(8, 30), to: hours(20, 30) }]);

    const overnight = buildHeartbeatDay(
      { intervalHours: 2, minute: 0, fromHour: 22, toHour: 6 },
      900,
    );
    expect(overnight.spans).toEqual([
      { from: 0, to: hours(6) },
      { from: hours(22), to: 1 },
    ]);
    expect(overnight.beats).toEqual([
      { at: 0, atEnd: false },
      { at: hours(2), atEnd: false },
      { at: hours(4), atEnd: false },
      { at: hours(6), atEnd: true },
      { at: hours(22), atEnd: false },
    ]);
    expect(overnight.labels.map((label) => label.text)).toEqual([
      "00",
      "06",
      "12",
      "now",
      "18",
      "22",
    ]);

    const singleBeat = buildHeartbeatDay(
      { intervalHours: 24, minute: 0, fromHour: 9, toHour: 9 },
      900,
    );
    expect(singleBeat.beats).toEqual([{ at: hours(9), atEnd: true }]);
    expect(singleBeat.labels.map((label) => label.text)).toEqual(["00", "09", "12", "now", "18"]);

    const endsAtMidnight = buildHeartbeatDay(
      { intervalHours: 1, minute: 0, fromHour: 7, toHour: 0 },
      600,
    );
    expect(endsAtMidnight.spans).toEqual([{ from: hours(7), to: 1 }]);
    expect(endsAtMidnight.beats.at(-1)).toEqual({ at: 1, atEnd: true });
    expect(endsAtMidnight.beats[0]).toEqual({ at: hours(7), atEnd: false });
    expect(endsAtMidnight.labels.map((label) => label.text)).toEqual([
      "00",
      "07",
      "now",
      "12",
      "18",
    ]);
  });

  it("drops colliding fixed and window axis labels and deduplicates midnight", () => {
    expect(
      buildHeartbeatDay({ intervalHours: 1, minute: 0, fromHour: 1, toHour: 17 }, 780).labels.map(
        (label) => label.text,
      ),
    ).toEqual(["01", "now", "17"]);
    expect(
      buildHeartbeatDay({ intervalHours: 1, minute: 30, fromHour: 1, toHour: 16 }, 0).labels.map(
        (label) => label.text,
      ),
    ).toEqual(["now", "01", "12", "16", "18"]);
    expect(
      buildHeartbeatDay({ intervalHours: 1, minute: 0, fromHour: 7, toHour: 23 }, 1360).labels.map(
        (label) => label.text,
      ),
    ).toEqual(["00", "07", "12", "18", "now"]);
    expect(
      buildHeartbeatDay({ intervalHours: 1, minute: 0, fromHour: 9, toHour: 13 }, 600).labels.map(
        (label) => label.text,
      ),
    ).toEqual(["00", "09", "now", "13", "18"]);
    expect(
      buildHeartbeatDay({ intervalHours: 6, minute: 0, fromHour: 0, toHour: 18 }, 600).labels,
    ).toEqual([
      { at: 0, text: "00" },
      { at: 600 / 1440, text: "now" },
      { at: hours(12), text: "12" },
      { at: hours(18), text: "18" },
    ]);
    expect(
      buildHeartbeatDay({ intervalHours: 1, minute: 0, fromHour: 7, toHour: 23 }, 420).labels.map(
        (label) => label.text,
      ),
    ).toEqual(["00", "now", "12", "18", "23"]);
  });
});

const window = (
  intervalHours: number,
  fromHour: number,
  toHour: number,
  minute = 0,
): HeartbeatWindow => ({ intervalHours, minute, fromHour, toHour });

describe("heartbeat window editing and timezone", () => {
  it("changes heartbeat intervals while preserving valid multi-beat or 24h windows", () => {
    expect(changeHeartbeatInterval(window(1, 7, 23), 3)).toEqual(window(3, 7, 22));
    expect(changeHeartbeatInterval(null, 2)).toEqual(window(2, 7, 23));
    expect(changeHeartbeatInterval(window(24, 9, 9, 30), 3)).toEqual(window(3, 9, 21, 30));
    expect(changeHeartbeatInterval(window(1, 7, 9), 12)).toEqual(window(12, 7, 19));
    expect(changeHeartbeatInterval(window(24, 9, 9), 24)).toEqual(window(24, 9, 9));

    for (const [fromHour, intervalHours, toHour] of [
      [22, 3, 19],
      [23, 1, 22],
      [23, 12, 11],
    ] as const) {
      expect(
        changeHeartbeatInterval(window(24, fromHour, fromHour), intervalHours),
        `${fromHour}/${intervalHours}`,
      ).toEqual(window(intervalHours, fromHour, toHour));
    }

    for (const intervalHours of [1, 2, 3, 4, 6, 8, 12]) {
      for (let fromHour = 0; fromHour < 24; fromHour += 1) {
        const next = changeHeartbeatInterval(window(24, fromHour, fromHour), intervalHours);
        expect(next.fromHour, `from ${String(fromHour)} every ${String(intervalHours)}h`).not.toBe(
          next.toHour,
        );
      }
    }
  });

  it("moves heartbeat start and end or returns specific validation errors", () => {
    expect(moveHeartbeatStart(window(3, 7, 22), "08:15")).toEqual({
      window: window(3, 8, 20, 15),
    });
    expect(moveHeartbeatStart(window(24, 9, 9), "10:30")).toEqual({
      window: window(24, 10, 10, 30),
    });
    expect(moveHeartbeatStart(window(1, 7, 23), "7")).toEqual({
      error: '"7" is not a time. Write it as HH:MM on a 24-hour clock, such as 07:00.',
    });
    expect(moveHeartbeatStart(window(3, 7, 22), "21:00")).toEqual({
      error:
        "A start at 21:00 leaves one beat a day before the window ends at 22:00. Start at least 3 h before 22:00.",
    });
    expect(moveHeartbeatStart(window(1, 7, 23), "23:00")).toHaveProperty("error");
    expect(moveHeartbeatStart(window(1, 7, 22), "23:00")).toEqual({
      error:
        "A start at 23:00 runs the window past midnight to 22:00, so it beats all day. Start before 22:00, or move the end first.",
    });
    expect(moveHeartbeatStart(window(1, 0, 23), "00:30")).toEqual({
      window: window(1, 0, 23, 30),
    });
    expect(moveHeartbeatStart(window(2, 4, 6), "22:00")).toEqual({ window: window(2, 22, 6) });

    expect(moveHeartbeatEnd(window(2, 7, 23), "21:00")).toEqual({ window: window(2, 7, 21) });
    expect(moveHeartbeatEnd(window(1, 7, 23), "25:00")).toHaveProperty("error");
    expect(moveHeartbeatEnd(window(1, 7, 23), "22:30")).toEqual({
      error:
        "The window ends at the same minute past the hour as it starts, so write 22:00. To change the minute, change the start.",
    });
    expect(moveHeartbeatEnd(window(3, 7, 22), "21:00")).toEqual({
      error:
        "A beat every 3 h from 07:00 does not land on 21:00. The last beat before it is at 19:00.",
    });
    expect(moveHeartbeatEnd(window(1, 7, 23), "07:00")).toEqual({
      error:
        "An end at 07:00 is the start, which leaves one beat a day. To beat once a day, choose a 24 h interval.",
    });
  });

  it("computes now in heartbeat zone, user zone, UTC fallback, or unknown zone", () => {
    const AT = new Date("2026-10-07T21:10:00Z");
    expect(computeHeartbeatNow(AT, "Europe/Amsterdam", "America/Los_Angeles")).toEqual({
      nowMinutes: 23 * 60 + 10,
      timezone: "Europe/Amsterdam",
      unknownTimezone: null,
    });
    expect(computeHeartbeatNow(AT, undefined, "America/Los_Angeles").nowMinutes).toBe(14 * 60 + 10);
    expect(computeHeartbeatNow(AT, undefined, undefined)).toEqual({
      nowMinutes: 21 * 60 + 10,
      timezone: "UTC",
      unknownTimezone: null,
    });
    expect(computeHeartbeatNow(AT, "Mars/Olympus", "Europe/Amsterdam")).toEqual({
      nowMinutes: 21 * 60 + 10,
      timezone: "UTC",
      unknownTimezone: "Mars/Olympus",
    });
  });
});

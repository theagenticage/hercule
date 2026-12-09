import { assert, describe, it } from "vitest";
import {
  computeDayStart,
  findNextListTimeChange,
  formatListTime,
  formatStartTime,
} from "./list-time";

const WEDNESDAY_NIGHT = new Date("2026-10-07T21:10:00Z");

describe("list-time", () => {
  it("computes local day start across zones, DST transitions, skipped/repeated midnights, and invalid inputs", () => {
    const readStart = (instant: string, timezone: string): string | undefined =>
      computeDayStart(new Date(instant), timezone)?.toISOString();

    assert.strictEqual(readStart("2026-10-07T21:10:42.5Z", "UTC"), "2026-10-07T00:00:00.000Z");
    assert.strictEqual(
      readStart("2026-10-07T21:10:00Z", "Europe/Amsterdam"),
      "2026-10-06T22:00:00.000Z",
    );
    assert.strictEqual(
      readStart("2026-10-07T21:10:00Z", "Asia/Kathmandu"),
      "2026-10-07T18:15:00.000Z",
    );
    assert.strictEqual(
      readStart("2026-10-06T22:00:00Z", "Europe/Amsterdam"),
      "2026-10-06T22:00:00.000Z",
    );
    assert.strictEqual(
      readStart("2026-03-29T08:00:00Z", "Europe/Amsterdam"),
      "2026-03-28T23:00:00.000Z",
    );
    assert.strictEqual(
      readStart("2026-10-25T09:00:00Z", "Europe/Amsterdam"),
      "2026-10-24T22:00:00.000Z",
    );
    assert.strictEqual(
      readStart("2026-10-25T01:30:00Z", "Europe/Amsterdam"),
      "2026-10-24T22:00:00.000Z",
    );
    assert.strictEqual(
      readStart("2026-09-06T13:00:00Z", "America/Santiago"),
      "2026-09-06T04:00:00.000Z",
    );
    assert.strictEqual(
      readStart("2026-10-25T16:00:00Z", "Atlantic/Azores"),
      "2026-10-25T00:00:00.000Z",
    );
    assert.strictEqual(
      readStart("2026-10-25T01:30:00Z", "Atlantic/Azores"),
      "2026-10-25T00:00:00.000Z",
    );
    assert.isUndefined(computeDayStart(new Date("not a date"), "UTC"));
    assert.isUndefined(computeDayStart(new Date("2026-10-07T21:10:00Z"), "Mars/Olympus"));
  });

  it("formats past/future list times and start times across zones and ranges", () => {
    const formatPast = (instant: string, timezone = "Europe/Amsterdam"): string | undefined =>
      formatListTime(new Date(instant), timezone, WEDNESDAY_NIGHT, "past");
    const formatFuture = (instant: string, timezone = "Europe/Amsterdam"): string | undefined =>
      formatListTime(new Date(instant), timezone, WEDNESDAY_NIGHT, "future");

    assert.strictEqual(formatPast("2026-10-07T08:31:00Z"), "10:31");
    assert.strictEqual(formatFuture("2026-10-07T21:40:00Z"), "23:40");
    assert.strictEqual(formatPast("2026-10-06T08:31:00Z"), "Tue");
    assert.strictEqual(formatPast("2026-10-01T08:31:00Z"), "Thu");
    assert.strictEqual(formatFuture("2026-10-09T12:00:00Z"), "Fri 14:00");
    assert.strictEqual(formatFuture("2026-10-13T12:00:00Z"), "Tue 14:00");
    assert.strictEqual(formatPast("2026-09-30T08:31:00Z"), "30 Sep");
    assert.strictEqual(formatFuture("2026-10-14T12:00:00Z"), "14 Oct");
    assert.strictEqual(formatPast("2025-10-01T08:31:00Z"), "1 Oct 2025");
    assert.strictEqual(formatFuture("2027-01-04T12:00:00Z"), "4 Jan 2027");
    assert.strictEqual(formatPast("2026-10-08T08:31:00Z"), "8 Oct");
    assert.strictEqual(formatFuture("2026-10-06T08:31:00Z"), "6 Oct");
    assert.strictEqual(formatFuture("2026-10-07T22:30:00Z", "UTC"), "22:30");
    assert.strictEqual(formatFuture("2026-10-07T22:30:00Z"), "Thu 00:30");
    assert.isUndefined(formatPast("not a date"));
    assert.isUndefined(formatPast("2026-10-07T08:31:00Z", "Europe/Nowhere"));

    const fridayNow = new Date("2026-09-25T12:00:00.000Z");
    const zone = "Europe/Amsterdam";
    assert.strictEqual(
      formatStartTime(new Date("2026-09-25T08:31:00.000Z"), zone, fridayNow),
      "Today 10:31",
    );
    assert.strictEqual(
      formatStartTime(new Date("2026-09-24T22:30:00.000Z"), zone, fridayNow),
      "Today 00:30",
    );
    assert.strictEqual(
      formatStartTime(new Date("2026-09-22T12:00:00.000Z"), zone, fridayNow),
      "Tue 14:00",
    );
    assert.strictEqual(
      formatStartTime(new Date("2026-09-11T12:00:00.000Z"), zone, fridayNow),
      "11 Sep 14:00",
    );
    assert.isUndefined(formatStartTime(new Date(Number.NaN), zone, fridayNow));
  });

  it("finds next list-time change across midnights, DST, repeated midnights, new years, future instants, and invalid inputs", () => {
    const findChange = (
      instant: string,
      now: string,
      direction: "past" | "future" = "past",
      timezone = "Europe/Amsterdam",
    ): string =>
      findNextListTimeChange(new Date(instant), timezone, new Date(now), direction).toISOString();

    const instant = new Date("2026-10-07T08:31:00Z");
    const change = findNextListTimeChange(instant, "Europe/Amsterdam", WEDNESDAY_NIGHT, "past");
    assert.strictEqual(change.toISOString(), "2026-10-07T22:00:00.000Z");
    assert.strictEqual(
      formatListTime(instant, "Europe/Amsterdam", WEDNESDAY_NIGHT, "past"),
      "10:31",
    );
    assert.strictEqual(formatListTime(instant, "Europe/Amsterdam", change, "past"), "Wed");

    assert.strictEqual(
      findChange("2026-10-07T08:31:00Z", "2026-10-07T22:05:00Z"),
      "2026-10-08T22:00:00.000Z",
    );
    assert.strictEqual(
      findChange("2026-10-07T08:31:00Z", "2026-10-07T22:00:00Z"),
      "2026-10-08T22:00:00.000Z",
    );
    assert.strictEqual(
      findChange("2026-03-29T06:00:00Z", "2026-03-29T08:00:00Z"),
      "2026-03-29T22:00:00.000Z",
    );
    assert.strictEqual(
      findChange("2026-10-25T06:00:00Z", "2026-10-25T01:30:00Z"),
      "2026-10-25T23:00:00.000Z",
    );
    assert.strictEqual(
      findChange("2026-10-24T12:00:00Z", "2026-10-24T22:00:00Z", "past", "Atlantic/Azores"),
      "2026-10-25T00:00:00.000Z",
    );
    assert.strictEqual(
      findChange("2026-12-31T08:00:00Z", "2026-12-31T15:00:00Z", "past", "UTC"),
      "2027-01-01T00:00:00.000Z",
    );
    assert.strictEqual(
      findChange("2026-10-07T21:30:00Z", "2026-10-07T21:10:00Z", "future"),
      "2026-10-07T21:30:00.000Z",
    );
    assert.strictEqual(
      findChange("2026-10-09T12:00:00Z", "2026-10-07T21:10:00Z", "future"),
      "2026-10-07T22:00:00.000Z",
    );
    assert.strictEqual(
      findChange("2026-10-07T21:00:00Z", "2026-10-07T21:10:00Z", "future"),
      "2026-10-07T22:00:00.000Z",
    );
    assert.strictEqual(
      findChange("not a date", "2026-10-07T21:10:00Z"),
      "+275760-09-13T00:00:00.000Z",
    );
    assert.strictEqual(
      findChange("2026-10-07T08:31:00Z", "2026-10-07T21:10:00Z", "past", "Europe/Nowhere"),
      "+275760-09-13T00:00:00.000Z",
    );
  });
});

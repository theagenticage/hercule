/**
 * How a snooze's end is written: in the Snoozed shelf's rows ("Tomorrow
 * 09:00") and beside the choices of the Snooze menu ("Sat 09:00"). The time
 * is the 24-hour clock the app writes everywhere (`formatClock`), in the
 * user's time zone.
 */
import { formatClock, formatDay, resolveBrowserTimezone } from "@hercule/client-core";

const DAY_MS = 86_400_000;

/** A snooze is written with a weekday up to this many days ahead, then with a date. */
const WEEKDAY_DAYS = 6;

/** Returns how many calendar days `at` is after `now`, in the local zone; DST days of 23 or 25 hours still count one. */
const countDaysAhead = (at: Date, now: Date): number => {
  const midnight = (date: Date): number =>
    new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  return Math.round((midnight(at) - midnight(now)) / DAY_MS);
};

/**
 * Returns when a snooze ends, written for `now`: "18:00" today, "Tomorrow
 * 09:00" the next day (`nameTomorrow`, else the weekday, "Sat 09:00"), "Mon
 * 09:00" within the week, and "14 Dec 09:00" further off. Returns "Until
 * news" for a snooze with no end (`until` is `null`).
 */
export const formatWake = (until: Date | null, now: Date, nameTomorrow: boolean): string => {
  if (until === null) return "Until news";
  const timezone = resolveBrowserTimezone();
  const clock = formatClock(until, timezone) ?? "";
  const days = countDaysAhead(until, now);
  if (days <= 0) return clock;
  if (days === 1 && nameTomorrow) return `Tomorrow ${clock}`;
  const day =
    days <= WEEKDAY_DAYS
      ? until.toLocaleDateString("en-US", { weekday: "short" })
      : (formatDay(until, timezone) ?? "");
  return `${day} ${clock}`;
};

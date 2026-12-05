/**
 * What it means to be snoozed: the user hid a Thread, and the hiding has not
 * ended. The controller keeps `snoozedAt` and `snoozedUntil` on the session
 * and clears both when news arrives (a turn ends, a Request opens), but never
 * when `snoozedUntil` passes, so this module reads that end.
 *
 * - A session is snoozed per `isSessionSnoozed`; a row, per `isRowSnoozed`:
 *   every counted member is snoozed (`GroupRow.snooze`), nothing waits on the
 *   user, and the row wakes when its first member does.
 * - `selectSidebar` puts a snoozed row in the Snoozed shelf. Each shelf row
 *   carries its `RowSnooze`, which `buildRowSecondLine` takes to draw the
 *   wake time on line 2.
 * - `nextSnoozeWakeAt` tells the desktop when to select again, and
 *   `listSnoozeChoices` what the Snooze menu offers.
 */
import type { Session } from "@hercule/contract";
import type { GroupRow } from "./group-row";

/** The snooze of a row whose counted sessions are all snoozed. Times are ISO strings. */
export interface RowSnooze {
  /** The earliest `snoozedUntil` among the members, or `null` when every member snoozes until news. */
  readonly until: string | null;
  /** The `snoozedAt` of the members' call. */
  readonly at: string;
}

/**
 * Returns the snooze of a row from its counted sessions, or `null` when there
 * is none, one of them is not snoozed, or they were not snoozed together. The
 * controller wakes the sessions of one `session.snooze` call (one `snoozeId`)
 * together, so sessions snoozed in separate calls would not wake together:
 * one's news could leave the row hidden by the other alone.
 */
export const describeRowSnooze = (counted: readonly Session[]): RowSnooze | null => {
  const first = counted[0];
  if (
    first?.snoozedAt === undefined ||
    first.snoozeId === undefined ||
    counted.some((session) => session.snoozeId !== first.snoozeId)
  ) {
    return null;
  }
  const at = first.snoozedAt;
  const untils = counted.flatMap((session) =>
    session.snoozedUntil === undefined ? [] : [session.snoozedUntil],
  );
  return {
    until:
      untils.length === 0 ? null : untils.toSorted((a, b) => Date.parse(a) - Date.parse(b))[0]!,
    at,
  };
};

/**
 * Checks whether the session is snoozed at `now` (epoch milliseconds): it has
 * a `snoozedAt`, and its `snoozedUntil` is absent (until news) or later than
 * `now`. A snooze whose end has passed is over, though the controller still
 * stores it.
 */
export const isSessionSnoozed = (session: Session, now: number): boolean =>
  session.snoozedAt !== undefined &&
  (session.snoozedUntil === undefined || Date.parse(session.snoozedUntil) > now);

/** Checks whether a row has a snooze that holds at `now`, as far as its snooze goes. */
const holdsSnooze = (row: Pick<GroupRow, "snooze" | "ask" | "doneAt">): boolean =>
  row.snooze !== null && row.ask === null && row.doneAt === null;

/**
 * Checks whether `row` is snoozed at `now`: every counted member is snoozed,
 * the snooze has not ended, nothing waits on the user, and the row is not
 * done. A row that waits is never snoozed, so a question is never hidden.
 */
export const isRowSnoozed = (
  row: Pick<GroupRow, "snooze" | "ask" | "doneAt">,
  now: number,
): boolean =>
  holdsSnooze(row) && (row.snooze!.until === null || Date.parse(row.snooze!.until) > now);

/**
 * Returns when the first snooze of `rows` ends after `now`, in epoch
 * milliseconds, or `null` when none ends at a time. A snoozed row is awake
 * from that moment, so the desktop selects the sidebar again then.
 */
export const nextSnoozeWakeAt = (rows: readonly GroupRow[], now: number): number | null => {
  const wakes = rows.flatMap((row) =>
    holdsSnooze(row) && row.snooze!.until !== null ? [Date.parse(row.snooze!.until)] : [],
  );
  const future = wakes.filter((wake) => wake > now);
  return future.length === 0 ? null : Math.min(...future);
};

/** One way to snooze: `until` is when it ends, or `null` for until there is news. */
export interface SnoozeChoice {
  readonly id: "news" | "hour" | "threeHours" | "evening" | "tomorrow" | "nextWeek";
  readonly until: Date | null;
}

const HOUR = 3_600_000;

/**
 * Returns the ways to snooze at `now`, in the order the menu lists them:
 * until news, in 1 hour, in 3 hours, this evening (18:00 today), tomorrow
 * (9:00) and next week (Monday 9:00). The evening is left out once 18:00 has
 * passed or is under an hour away. A choice that ends in the same minute as
 * an earlier one is left out, so on a Sunday "Next week" is not offered next
 * to "Tomorrow". Times are local, and days are counted on the calendar, so a
 * clock change does not move 9:00.
 */
export const listSnoozeChoices = (now: Date): readonly SnoozeChoice[] => {
  const at = (daysAhead: number, hour: number): Date =>
    new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysAhead, hour);
  const evening = at(0, 18);
  const daysToMonday = (8 - now.getDay()) % 7 || 7;
  const all: readonly SnoozeChoice[] = [
    { id: "news", until: null },
    { id: "hour", until: new Date(now.getTime() + HOUR) },
    { id: "threeHours", until: new Date(now.getTime() + 3 * HOUR) },
    ...(evening.getTime() - now.getTime() >= HOUR
      ? [{ id: "evening", until: evening } as const]
      : []),
    { id: "tomorrow", until: at(1, 9) },
    { id: "nextWeek", until: at(daysToMonday, 9) },
  ];
  const seen = new Set<number>();
  return all.filter(({ until }) => {
    if (until === null) return true;
    const minute = Math.floor(until.getTime() / 60_000);
    if (seen.has(minute)) return false;
    seen.add(minute);
    return true;
  });
};

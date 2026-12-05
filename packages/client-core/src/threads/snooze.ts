/**
 * What it means for a session to be snoozed: the user hid it, and the hiding
 * has not ended. The controller keeps `snoozedAt` and `snoozedUntil` on the
 * session and clears both when news arrives (a turn ends, a Request opens),
 * but never when `snoozedUntil` passes, so this module reads that end.
 */
import type { Session } from "@hercule/contract";

/**
 * Checks whether the session is snoozed at `now` (epoch milliseconds): it has
 * a `snoozedAt`, and its `snoozedUntil` is absent (until news) or later than
 * `now`. A snooze whose end has passed is over, though the controller still
 * stores it.
 */
export const isSessionSnoozed = (session: Session, now: number): boolean =>
  session.snoozedAt !== undefined &&
  (session.snoozedUntil === undefined || Date.parse(session.snoozedUntil) > now);

/**
 * What it means for a session to be unread: its agent ended a turn that the
 * user has not seen yet. The controller keeps two times on each session,
 * `lastTurnEndedAt` (when its own agent last ended a turn) and `seenThroughAt`
 * (how far the user has seen it); this module compares them.
 */
import type { Session } from "@hercule/contract";

/**
 * Checks whether the session's agent ended a turn after the user last saw it.
 * A session the user never saw (no `seenThroughAt`) is never unread. Unread is
 * a fact of its own: a session that works or waits now can be unread too.
 */
export const isSessionUnread = (session: Session): boolean =>
  session.seenThroughAt !== undefined &&
  session.lastTurnEndedAt !== undefined &&
  Date.parse(session.lastTurnEndedAt) > Date.parse(session.seenThroughAt);

/**
 * Returns the `seenThroughAt` to send to `session.markSeen` while the session
 * is on screen, or `null` when nothing needs writing. The point is the end of
 * the latest turn, or the session's creation when it has none. The
 * controller treats a point before the creation as the creation.
 *
 * It returns `null` once `seenThroughAt` has reached that point, so a session
 * the user has already seen costs no write, and the write can never repeat.
 */
export const decideMarkSeenThrough = (session: Session): string | null => {
  const latestSeeablePoint = session.lastTurnEndedAt ?? session.createdAt;
  return session.seenThroughAt === undefined ||
    Date.parse(session.seenThroughAt) < Date.parse(latestSeeablePoint)
    ? latestSeeablePoint
    : null;
};

/**
 * Checks whether the user can mark the session unread: a turn has ended, the
 * controller can put the mark one millisecond before it without going before
 * the session's creation, and the session does not read unread already. A
 * Thread marked Done never draws the mark, so it is not offered either.
 */
export const canMarkUnread = (session: Session): boolean =>
  session.lastTurnEndedAt !== undefined &&
  Date.parse(session.lastTurnEndedAt) - 1 >= Date.parse(session.createdAt) &&
  session.done === undefined &&
  !isSessionUnread(session);

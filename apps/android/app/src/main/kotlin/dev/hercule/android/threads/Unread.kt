package dev.hercule.android.threads

import dev.hercule.android.wire.Session
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Instant

/**
 * Checks whether the session's agent ended a turn after the user last saw it. A session the
 * user never saw (no `seenThroughAt`) is never unread. Unread is a fact of its own: a session
 * that works or waits now can be unread too.
 *
 * Ported from `isSessionUnread` in packages/client-core/src/threads/unread.ts.
 */
fun isSessionUnread(session: Session): Boolean {
    val seenThroughAt = session.seenThroughAt ?: return false
    val lastTurnEndedAt = session.lastTurnEndedAt ?: return false
    return lastTurnEndedAt > seenThroughAt
}

/**
 * Returns the `seenThroughAt` to send to `session.markSeen` while the session is on screen, or
 * null when nothing needs writing. The point is the end of the latest turn, or the session's
 * creation when it has none. The controller treats a point before the creation as the creation.
 *
 * It returns null once `seenThroughAt` has reached that point, so a session the user has
 * already seen costs no write, and the write can never repeat.
 *
 * Ported from `decideMarkSeenThrough` in packages/client-core/src/threads/unread.ts.
 */
fun decideMarkSeenThrough(session: Session): Instant? {
    val latestSeeablePoint = session.lastTurnEndedAt ?: session.createdAt
    val seenThroughAt = session.seenThroughAt
    return if (seenThroughAt == null || seenThroughAt < latestSeeablePoint) latestSeeablePoint else null
}

/**
 * Checks whether the user can mark the session unread: a turn has ended, the controller can put
 * the mark one millisecond before it without going before the session's creation, and the
 * session does not read unread already. A Thread marked Done never draws the mark, so it is not
 * offered either.
 *
 * Ported from `canMarkUnread` in packages/client-core/src/threads/unread.ts.
 */
fun canMarkUnread(session: Session): Boolean {
    val lastTurnEndedAt = session.lastTurnEndedAt ?: return false
    return lastTurnEndedAt - 1.milliseconds >= session.createdAt &&
        session.done == null &&
        !isSessionUnread(session)
}

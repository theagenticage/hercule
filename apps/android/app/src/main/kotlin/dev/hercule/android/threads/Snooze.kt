package dev.hercule.android.threads

import dev.hercule.android.wire.Session
import kotlin.time.Instant

/**
 * The snooze of a row whose counted sessions are all snoozed.
 *
 * Ported from `RowSnooze` in packages/client-core/src/threads/snooze.ts.
 */
data class RowSnooze(
    /** The `snoozedUntil` the members share (one call set it), or null when they snooze until news. */
    val until: Instant?,
    /** The `snoozedAt` of the members' call. */
    val at: Instant,
)

/**
 * Returns the snooze of a row from its [counted] sessions, or null when there is none, one of
 * them is not snoozed, or they were not snoozed together. The controller wakes the sessions of
 * one `session.snooze` call (one `snoozeId`) together, so sessions snoozed in separate calls
 * would not wake together: one's news could leave the row hidden by the other alone.
 *
 * Ported from `describeRowSnooze` in packages/client-core/src/threads/snooze.ts.
 */
fun describeRowSnooze(counted: List<Session>): RowSnooze? {
    val first = counted.firstOrNull() ?: return null
    val snoozedAt = first.snoozedAt ?: return null
    if (counted.any { it.snoozeId != first.snoozeId }) return null
    return RowSnooze(first.snoozedUntil, snoozedAt)
}

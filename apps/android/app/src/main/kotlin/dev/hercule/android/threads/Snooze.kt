package dev.hercule.android.threads

import dev.hercule.android.wire.Session
import java.time.DayOfWeek
import java.time.LocalDate
import java.time.ZoneId
import java.time.temporal.TemporalAdjusters
import kotlin.time.Duration.Companion.hours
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

/**
 * Checks whether the user may snooze [row]: nothing waits on them, because a question is never
 * hidden, and the row is not done.
 *
 * Ported from `canSnoozeRow` in packages/client-core/src/threads/snooze.ts.
 */
fun canSnoozeRow(row: GroupRow): Boolean = row.ask == null && row.doneAt == null

/** Checks whether a row has a snooze that holds, whatever the clock says of its end. */
private fun holdsSnooze(row: GroupRow): Boolean = row.snooze != null && canSnoozeRow(row)

/**
 * Checks whether [row] is snoozed at [now]: every counted member is snoozed, the snooze has not
 * ended, nothing waits on the user, and the row is not done. A row that waits is never snoozed,
 * so a question is never hidden.
 *
 * Ported from `isRowSnoozed` in packages/client-core/src/threads/snooze.ts.
 */
fun isRowSnoozed(row: GroupRow, now: Instant): Boolean =
    holdsSnooze(row) && row.snooze?.until.let { it == null || it > now }

/**
 * Returns when the first snooze of [rows] ends after [now], or null when none ends at a time. A
 * snoozed row is awake from that moment, so the list is selected again then.
 *
 * Ported from `nextSnoozeWakeAt` in packages/client-core/src/threads/snooze.ts.
 */
fun nextSnoozeWakeAt(rows: List<GroupRow>, now: Instant): Instant? =
    rows.filter(::holdsSnooze).mapNotNull { it.snooze?.until }.filter { it > now }.minOrNull()

/**
 * The ways to snooze, in the order the choices list them.
 *
 * Ported from `SnoozeChoice["id"]` in packages/client-core/src/threads/snooze.ts.
 */
enum class SnoozeChoiceId { News, Hour, ThreeHours, Evening, Tomorrow, NextWeek }

/**
 * One way to snooze: [until] is when it ends, or null for until there is news.
 *
 * Ported from `SnoozeChoice` in packages/client-core/src/threads/snooze.ts.
 */
data class SnoozeChoice(val id: SnoozeChoiceId, val until: Instant?)

/**
 * Returns the ways to snooze at [now], in the order the choices list them: until news, in 1
 * hour, in 3 hours, this evening (18:00 today), tomorrow (9:00) and next week (Monday 9:00).
 * The evening is left out once 18:00 has passed or is under an hour away. A choice that ends in
 * the same minute as an earlier one is left out, so on a Sunday "Next week" is not offered next
 * to "Tomorrow". Times are on the clock of [zone], and days are counted on the calendar, so a
 * clock change does not move 9:00.
 *
 * Ported from `listSnoozeChoices` in packages/client-core/src/threads/snooze.ts.
 */
fun listSnoozeChoices(now: Instant, zone: ZoneId): List<SnoozeChoice> {
    val today = java.time.Instant.ofEpochMilli(now.toEpochMilliseconds()).atZone(zone).toLocalDate()
    fun at(day: LocalDate, hour: Int): Instant =
        Instant.fromEpochMilliseconds(day.atTime(hour, 0).atZone(zone).toInstant().toEpochMilli())
    val evening = at(today, 18)
    return listOfNotNull(
        SnoozeChoice(SnoozeChoiceId.News, null),
        SnoozeChoice(SnoozeChoiceId.Hour, now + 1.hours),
        SnoozeChoice(SnoozeChoiceId.ThreeHours, now + 3.hours),
        if (evening - now >= 1.hours) SnoozeChoice(SnoozeChoiceId.Evening, evening) else null,
        SnoozeChoice(SnoozeChoiceId.Tomorrow, at(today.plusDays(1), 9)),
        SnoozeChoice(SnoozeChoiceId.NextWeek, at(today.with(TemporalAdjusters.next(DayOfWeek.MONDAY)), 9)),
    ).distinctBy { choice -> choice.until?.toEpochMilliseconds()?.floorDiv(60_000) }
}

package dev.hercule.android.threads

import dev.hercule.android.office.buildCommandRequest
import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.ThreadDone
import java.time.LocalDateTime
import java.time.ZoneId
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests [describeRowSnooze] through `GroupRow.snooze`, and [isRowSnoozed], [canSnoozeRow],
 * [nextSnoozeWakeAt] and [listSnoozeChoices]: the "GroupRow.snooze", "isRowSnoozed and
 * nextSnoozeWakeAt" and "listSnoozeChoices" blocks of
 * packages/client-core/src/threads/snooze.test.ts, copied one for one.
 */
class SnoozeTest {
    private val created = Instant.parse("2026-09-10T09:00:00.000Z")
    private val snoozed = Instant.parse("2026-09-10T10:00:00.000Z")
    private val now = Instant.parse("2026-09-10T12:00:00.000Z")
    private val until = Instant.parse("2026-09-10T18:00:00.000Z")

    /** Returns a Thread of workspace `w-1`, so the sessions of one test form one group. */
    private fun grouped(id: String): Session = buildSession(id).copy(createdAt = created, workspaceId = "w-1")

    private fun Session.snoozedIn(snoozeId: String, snoozedUntil: Instant? = null): Session =
        copy(snoozedAt = snoozed, snoozeId = snoozeId, snoozedUntil = snoozedUntil)

    @Test
    fun `is null for a row nobody snoozed`() {
        assertNull(describeRows(listOf(grouped("a"))).single().snooze)
    }

    @Test
    fun `is the one member's snooze for a row of one session`() {
        val row = describeRows(listOf(grouped("a").snoozedIn("call-1", until))).single()

        assertEquals(RowSnooze(until, snoozed), row.snooze)
    }

    @Test
    fun `is null while one counted member is awake`() {
        assertNull(describeRows(listOf(grouped("a").snoozedIn("call-1"), grouped("b"))).single().snooze)
    }

    @Test
    fun `shares the call's end, and ignores a Thread marked Done`() {
        val row = describeRows(
            listOf(
                grouped("a").snoozedIn("call-1", until),
                grouped("b").snoozedIn("call-1", until),
                grouped("c").copy(done = ThreadDone(snoozed, "user")),
            ),
        ).single()

        assertEquals(RowSnooze(until, snoozed), row.snooze)
    }

    @Test
    fun `is null for members snoozed in separate calls, though both are snoozed`() {
        val row = describeRows(listOf(grouped("a").snoozedIn("call-1"), grouped("b").snoozedIn("call-2"))).single()

        assertNull(row.snooze)
    }

    @Test
    fun `has no end when the members snooze until news`() {
        val row = describeRows(listOf(grouped("a").snoozedIn("call-1"), grouped("b").snoozedIn("call-1"))).single()

        assertNull(row.snooze!!.until)
    }

    private val ask = buildCommandRequest("r-1", "git push")

    /** Returns the row of the one Thread `a`, snoozed in `call-1`, with [change] made to it. */
    private fun row(change: Session.() -> Session = { this }): GroupRow =
        describeRows(listOf(grouped("a").snoozedIn("call-1").change())).single()

    @Test
    fun `holds for a snooze until news and for one that has not ended`() {
        assertTrue(isRowSnoozed(row(), now))
        assertTrue(isRowSnoozed(row { copy(snoozedUntil = until) }, now))
    }

    @Test
    fun `is over once the end passed`() {
        assertFalse(isRowSnoozed(row { copy(snoozedUntil = Instant.parse("2026-09-10T11:00:00.000Z")) }, now))
    }

    @Test
    fun `never holds for a row that waits on the user, nor for a done row`() {
        assertFalse(isRowSnoozed(row { copy(openRequests = listOf(ask)) }, now))
        assertFalse(isRowSnoozed(row { copy(done = ThreadDone(snoozed, "user")) }, now))
    }

    @Test
    fun `can be snoozed unless it waits on the user or is done`() {
        assertTrue(canSnoozeRow(row()))
        assertFalse(canSnoozeRow(row { copy(openRequests = listOf(ask)) }))
        assertFalse(canSnoozeRow(row { copy(done = ThreadDone(snoozed, "user")) }))
    }

    @Test
    fun `names the earliest end still ahead, and none when no end is ahead`() {
        val ended = row { copy(snoozedUntil = Instant.parse("2026-09-10T11:00:00.000Z")) }
        val rows = listOf(
            ended,
            row { copy(snoozedUntil = Instant.parse("2026-09-10T20:00:00.000Z")) },
            describeRows(listOf(grouped("b").copy(workspaceId = null).snoozedIn("call-1", until))).single(),
            row(),
        )

        assertEquals(until, nextSnoozeWakeAt(rows, now))
        assertNull(nextSnoozeWakeAt(listOf(row(), ended), now))
        assertNull(nextSnoozeWakeAt(emptyList(), now))
    }

    @Test
    fun `leaves out a row that waits, whose snooze can no longer wake it`() {
        assertNull(nextSnoozeWakeAt(listOf(row { copy(snoozedUntil = until, openRequests = listOf(ask)) }), now))
    }

    private val amsterdam = ZoneId.of("Europe/Amsterdam")

    /** Returns the choices at [local] in Amsterdam, each written "Id:M-d H:mm" on Amsterdam's clock. */
    private fun list(local: String): List<String> {
        val now = Instant.fromEpochMilliseconds(LocalDateTime.parse(local).atZone(amsterdam).toInstant().toEpochMilli())
        return listSnoozeChoices(now, amsterdam).map { (id, until) ->
            if (until == null) {
                id.name
            } else {
                val end = java.time.Instant.ofEpochMilli(until.toEpochMilliseconds()).atZone(amsterdam)
                "${id.name}:${end.monthValue}-${end.dayOfMonth} ${end.hour}:${"%02d".format(end.minute)}"
            }
        }
    }

    private fun ids(local: String): List<String> = list(local).map { it.substringBefore(":") }

    @Test
    fun `lists snooze choices across times of day, deduplication, weekends, Mondays, and DST transitions`() {
        // Thursday 2026-09-10 09:30
        assertEquals(
            listOf("News", "Hour:9-10 10:30", "ThreeHours:9-10 12:30", "Evening:9-10 18:00", "Tomorrow:9-11 9:00", "NextWeek:9-14 9:00"),
            list("2026-09-10T09:30"),
        )

        // Evening cutoff & deduplication with ThreeHours at 15:00
        assertTrue("Evening" in ids("2026-09-10T16:59"))
        assertFalse("Evening" in ids("2026-09-10T17:01"))
        assertFalse("Evening" in ids("2026-09-10T20:00"))
        assertEquals(listOf("News", "Hour", "ThreeHours", "Tomorrow", "NextWeek"), ids("2026-09-10T15:00"))

        // Sunday omits NextWeek; Monday targets next Monday
        assertEquals(listOf("News", "Hour", "ThreeHours", "Evening", "Tomorrow"), ids("2026-09-13T10:00"))
        assertEquals("NextWeek:9-21 9:00", list("2026-09-14T10:00").last())

        // DST forward & backward keep 9:00 local time
        assertTrue("Tomorrow:3-29 9:00" in list("2026-03-28T10:00"))
        assertTrue("Tomorrow:10-25 9:00" in list("2026-10-24T10:00"))
        assertEquals("NextWeek:3-30 9:00", list("2026-03-25T10:00").last())
    }
}

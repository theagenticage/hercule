package dev.hercule.android.threads

import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.Session
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests [describeRowSnooze]. client-core tests it through `GroupRow.snooze`: the cases are copied
 * one for one from the "GroupRow.snooze" block of
 * packages/client-core/src/threads/snooze.test.ts, passing the counted sessions straight in. So
 * the Thread marked Done in "shares the call's end, and ignores a Thread marked Done" is left
 * out here: which sessions count is the row's rule, not this function's.
 */
class SnoozeTest {
    private val snoozed = Instant.parse("2026-09-10T10:00:00.000Z")
    private val until = Instant.parse("2026-09-10T18:00:00.000Z")

    private fun buildSnoozed(id: String, snoozeId: String, snoozedUntil: Instant? = null): Session =
        buildSession(id).copy(snoozedAt = snoozed, snoozeId = snoozeId, snoozedUntil = snoozedUntil)

    @Test
    fun `is null for a row nobody snoozed`() {
        assertNull(describeRowSnooze(listOf(buildSession("a"))))
    }

    @Test
    fun `is the one member's snooze for a row of one session`() {
        assertEquals(RowSnooze(until, snoozed), describeRowSnooze(listOf(buildSnoozed("a", "call-1", until))))
    }

    @Test
    fun `is null while one counted member is awake`() {
        assertNull(describeRowSnooze(listOf(buildSnoozed("a", "call-1"), buildSession("b"))))
    }

    @Test
    fun `shares the call's end`() {
        val counted = listOf(buildSnoozed("a", "call-1", until), buildSnoozed("b", "call-1", until))

        assertEquals(RowSnooze(until, snoozed), describeRowSnooze(counted))
    }

    @Test
    fun `is null for members snoozed in separate calls, though both are snoozed`() {
        assertNull(describeRowSnooze(listOf(buildSnoozed("a", "call-1"), buildSnoozed("b", "call-2"))))
    }

    @Test
    fun `has no end when the members snooze until news`() {
        assertNull(describeRowSnooze(listOf(buildSnoozed("a", "call-1"), buildSnoozed("b", "call-1")))!!.until)
    }
}

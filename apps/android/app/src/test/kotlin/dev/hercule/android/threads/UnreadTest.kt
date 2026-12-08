package dev.hercule.android.threads

import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionStatus
import dev.hercule.android.wire.ThreadDone
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests [isSessionUnread], [decideMarkSeenThrough] and [canMarkUnread]. The cases are copied one
 * for one from packages/client-core/src/threads/unread.test.ts.
 */
class UnreadTest {
    private val created = Instant.parse("2026-09-10T09:00:00.000Z")
    private val early = Instant.parse("2026-09-10T09:05:00.000Z")
    private val late = Instant.parse("2026-09-10T09:10:00.000Z")

    private fun buildSeen(
        seenThroughAt: Instant? = null,
        lastTurnEndedAt: Instant? = null,
        status: SessionStatus = SessionStatus.Idle,
    ): Session = buildSession("s", status = status)
        .copy(createdAt = created, seenThroughAt = seenThroughAt, lastTurnEndedAt = lastTurnEndedAt)

    @Test
    fun `isSessionUnread is true when the last turn ended after the user saw the session`() {
        assertTrue(isSessionUnread(buildSeen(seenThroughAt = early, lastTurnEndedAt = late)))
    }

    @Test
    fun `isSessionUnread is false when the user saw through the turn's end, or later`() {
        assertFalse(isSessionUnread(buildSeen(seenThroughAt = late, lastTurnEndedAt = late)))
        assertFalse(isSessionUnread(buildSeen(seenThroughAt = late, lastTurnEndedAt = early)))
    }

    @Test
    fun `isSessionUnread is false for a session no turn has ended in`() {
        assertFalse(isSessionUnread(buildSeen(seenThroughAt = early)))
    }

    @Test
    fun `isSessionUnread is false for a session the user never saw, however many turns it ended`() {
        assertFalse(isSessionUnread(buildSeen(lastTurnEndedAt = late)))
    }

    @Test
    fun `isSessionUnread compares the times, not the text, so two spellings of one instant are equal`() {
        val session = buildSeen(
            seenThroughAt = Instant.parse("2026-09-10T09:05:00.000Z"),
            lastTurnEndedAt = Instant.parse("2026-09-10T11:05:00.000+02:00"),
        )
        assertFalse(isSessionUnread(session))
    }

    @Test
    fun `isSessionUnread stays true while the session works or waits`() {
        for (status in listOf(SessionStatus.Busy, SessionStatus.Queued, SessionStatus.Idle)) {
            assertTrue(isSessionUnread(buildSeen(seenThroughAt = early, lastTurnEndedAt = late, status = status)))
        }
    }

    @Test
    fun `decideMarkSeenThrough returns the end of the latest turn when the session was never seen`() {
        assertEquals(late, decideMarkSeenThrough(buildSeen(lastTurnEndedAt = late)))
    }

    @Test
    fun `decideMarkSeenThrough returns the creation time when the session was never seen and has no turn`() {
        assertEquals(created, decideMarkSeenThrough(buildSeen()))
    }

    @Test
    fun `decideMarkSeenThrough returns the end of the latest turn when the user saw only an earlier part`() {
        assertEquals(late, decideMarkSeenThrough(buildSeen(seenThroughAt = early, lastTurnEndedAt = late)))
    }

    @Test
    fun `decideMarkSeenThrough returns null when the user has seen through the latest turn, so nothing is written`() {
        assertNull(decideMarkSeenThrough(buildSeen(seenThroughAt = late, lastTurnEndedAt = late)))
        assertNull(decideMarkSeenThrough(buildSeen(seenThroughAt = created)))
    }

    @Test
    fun `canMarkUnread is true for a session seen through its latest turn end`() {
        assertTrue(canMarkUnread(buildSeen(seenThroughAt = late, lastTurnEndedAt = late)))
    }

    @Test
    fun `canMarkUnread is true for a session the user never saw, which a mark makes unread`() {
        assertTrue(canMarkUnread(buildSeen(lastTurnEndedAt = late)))
    }

    @Test
    fun `canMarkUnread is false when no turn has ended`() {
        assertFalse(canMarkUnread(buildSeen(seenThroughAt = created)))
    }

    @Test
    fun `canMarkUnread is false when the session is unread already`() {
        assertFalse(canMarkUnread(buildSeen(seenThroughAt = early, lastTurnEndedAt = late)))
    }

    @Test
    fun `canMarkUnread is false when the turn ended less than a millisecond after the creation`() {
        assertFalse(canMarkUnread(buildSeen(seenThroughAt = created, lastTurnEndedAt = created)))
    }

    @Test
    fun `canMarkUnread is false for a Thread marked Done, which never draws the mark`() {
        val done = buildSeen(seenThroughAt = late, lastTurnEndedAt = late).copy(done = ThreadDone(late, "user"))
        assertFalse(canMarkUnread(done))
    }

    @Test
    fun `canMarkUnread is true when the turn ended one millisecond after the creation`() {
        val oneMillisecondIn = Instant.parse("2026-09-10T09:00:00.001Z")
        assertTrue(canMarkUnread(buildSeen(seenThroughAt = oneMillisecondIn, lastTurnEndedAt = oneMillisecondIn)))
    }
}

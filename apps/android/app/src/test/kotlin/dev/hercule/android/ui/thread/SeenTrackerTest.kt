package dev.hercule.android.ui.thread

import dev.hercule.android.controller.advanceTime
import dev.hercule.android.office.buildSession
import dev.hercule.android.threads.decideMarkSeenThrough
import dev.hercule.android.wire.Session
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Test

/**
 * Tests when [SeenTracker] marks the session on screen seen, on virtual time. The rules are the
 * desktop's, from apps/desktop/src/renderer/screens/thread/seen-tracker.tsx.
 */
class SeenTrackerTest {
    private val firstTurnEnd = Instant.parse("2026-09-10T09:05:00Z")
    private val secondTurnEnd = Instant.parse("2026-09-10T09:10:00Z")

    private val tracker = SeenTracker()
    private val written = mutableListOf<Instant>()

    private fun buildShown(lastTurnEndedAt: Instant, seenThroughAt: Instant? = null): Session =
        buildSession("s1").copy(lastTurnEndedAt = lastTurnEndedAt, seenThroughAt = seenThroughAt)

    /**
     * Shows [sessions] on screen until the returned job is cancelled, as the screen in front
     * does, each drawn with its seen point as [observeThreadState] works it out.
     */
    private fun TestScope.show(sessions: Flow<Session>): Job =
        backgroundScope.launch { tracker.follow(sessions.map(::decideMarkSeenThrough)) { written += it } }

    @Test
    fun `a session on screen for 250 ms is marked seen through the end of its last turn`() = runTest {
        show(MutableStateFlow(buildShown(lastTurnEndedAt = firstTurnEnd)))

        advanceTime(250.milliseconds)

        assertEquals(listOf(Instant.parse("2026-09-10T09:05:00Z")), written)
    }

    @Test
    fun `leaving the screen at 200 ms writes nothing`() = runTest {
        val shown = show(MutableStateFlow(buildShown(lastTurnEndedAt = firstTurnEnd)))

        advanceTime(200.milliseconds)
        shown.cancel()
        advanceTime(10.seconds)

        assertEquals(emptyList(), written)
    }

    @Test
    fun `a session already seen through its last turn writes nothing`() = runTest {
        show(MutableStateFlow(buildShown(lastTurnEndedAt = firstTurnEnd, seenThroughAt = firstTurnEnd)))

        advanceTime(10.seconds)

        assertEquals(emptyList(), written)
    }

    @Test
    fun `a turn that ends while the session is on screen is marked seen once more`() = runTest {
        val session = MutableStateFlow(buildShown(lastTurnEndedAt = firstTurnEnd))
        show(session)
        advanceTime(250.milliseconds)

        session.value = buildShown(lastTurnEndedAt = secondTurnEnd, seenThroughAt = firstTurnEnd)
        advanceTime(250.milliseconds)

        assertEquals(listOf(Instant.parse("2026-09-10T09:05:00Z"), Instant.parse("2026-09-10T09:10:00Z")), written)
    }

    @Test
    fun `a point written once is not written again, after a stale read or when the screen comes back`() = runTest {
        val unseen = buildShown(lastTurnEndedAt = firstTurnEnd)
        val session = MutableStateFlow(unseen)
        val firstShow = show(session)
        advanceTime(250.milliseconds)

        // The mark is read back, then a read that started before it brings the session back unseen.
        session.value = buildShown(lastTurnEndedAt = firstTurnEnd, seenThroughAt = firstTurnEnd)
        advanceTime(250.milliseconds)
        session.value = unseen
        advanceTime(250.milliseconds)
        // The app goes to the background and comes back, the session still read unseen.
        firstShow.cancel()
        show(session)
        advanceTime(250.milliseconds)

        assertEquals(listOf(Instant.parse("2026-09-10T09:05:00Z")), written)
    }
}

package dev.hercule.android.office

import kotlin.test.assertEquals
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests [listWaiting]. The cases are copied one for one from the `listWaiting` cases in
 * packages/client-core/src/waiting.test.ts. The source passes assistant rows; here each
 * assistant's session is its entry in the map of current sessions instead. client-core tests
 * `listWaitingSessions` through `prepareSessionPresentation`, so its cases are in
 * [dev.hercule.android.threads.SessionPresentationTest].
 */
class WaitingTest {
    private val early = Instant.parse("2026-09-10T09:00:00.000Z")
    private val middle = Instant.parse("2026-09-10T09:05:00.000Z")
    private val late = Instant.parse("2026-09-10T09:10:00.000Z")

    /** Returns an assistant's session that asks to run [command], last active at [lastActivityAt]. */
    private fun buildAsking(id: String, lastActivityAt: Instant, command: String = "ls") =
        buildSession(id, lastActivityAt = lastActivityAt, openRequests = listOf(buildCommandRequest("r-$id", command)))

    /** Returns the entry of a Thread that waits, last active at [activityAt]. */
    private fun buildWaitingSession(sessionId: String, activityAt: Instant) = WaitingSession(
        sessionId = sessionId,
        requestId = "r-$sessionId",
        title = "A thread",
        groupName = "A thread",
        groupKey = "session:$sessionId",
        askerLabel = null,
        question = "Run ls?",
        newestRequestId = "r-$sessionId",
        openRequestIds = listOf("r-$sessionId"),
        alertBody = "Run ls?",
        activityAt = activityAt,
    )

    @Test
    fun `lists the assistants whose session has an open Request, and skips the rest`() {
        val waiting = listWaiting(
            emptyList(),
            listOf(buildAssistant("a-ada", "Ada"), buildAssistant("a-bob", "Bob"), buildAssistant("a-cy", "Cy")),
            mapOf("a-ada" to buildAsking("s-ada", middle, "git push"), "a-bob" to buildSession("s-bob")),
        )
        assertEquals(
            listOf(WaitingAssistant("a-ada", "Ada", "s-ada", "r-s-ada", "Run git push?", "r-s-ada", listOf("r-s-ada"), "Run git push?", middle)),
            waiting,
        )
    }

    @Test
    fun `mixes sessions and assistants, the most recently active first, and ties by session id`() {
        val sessions = listOf(buildWaitingSession("s-old", early), buildWaitingSession("s-new", late))
        val ada = buildAssistant("a-ada", "Ada")
        val tied = listOf(buildWaitingSession("s-c", middle), buildWaitingSession("s-a", middle))
        val bob = buildAssistant("a-bob", "Bob")

        assertEquals(
            listOf("s-new", "s-ada", "s-old"),
            listWaiting(sessions, listOf(ada), mapOf("a-ada" to buildAsking("s-ada", middle))).map { it.sessionId },
        )
        assertEquals(
            listOf("s-a", "s-b", "s-c"),
            listWaiting(tied, listOf(bob), mapOf("a-bob" to buildAsking("s-b", middle))).map { it.sessionId },
        )
    }
}

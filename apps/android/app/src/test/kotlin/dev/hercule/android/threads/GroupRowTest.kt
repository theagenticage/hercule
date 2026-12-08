package dev.hercule.android.threads

import dev.hercule.android.office.AT
import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.minutes
import org.junit.Test

/**
 * Tests [labelWorkspaceSessions] and [formatSessionCount], from
 * packages/client-core/src/threads/siblings.test.ts:
 *
 * - the "labelWorkspaceSessions" cases are copied one for one, except "labels a run's step
 *   session by its step id, not its title or role", whose rule the port leaves out;
 * - client-core tests `formatSessionCount` through `describeHiddenTabs`, which adds "more" and the
 *   waiting count to it; its "describeHiddenTabs" cases are copied for the count and the noun.
 */
class GroupRowTest {
    private fun buildLabelled(id: String, role: String?, minute: Int, title: String = "A thread"): Session =
        buildSession(id, title = title).copy(role = role, createdAt = AT + minute.minutes)

    private fun listLabels(sessions: List<Session>): List<String> {
        val labels = labelWorkspaceSessions(sessions)
        return sessions.map { labels[it.id] ?: "missing" }
    }

    @Test
    fun `labels a session with its role, a Thread included`() {
        val sessions = listOf(
            buildLabelled("s-lead", "build", 0),
            buildSession("s-agent", title = "Check the diff", agentId = "a-1", kind = SessionKind.Agent)
                .copy(role = "review", createdAt = AT + 1.minutes),
        )

        assertEquals(listOf("build", "review"), listLabels(sessions))
    }

    @Test
    fun `numbers a role that repeats, ignoring case, by when each session was created`() {
        val sessions = listOf(
            buildLabelled("s-late", "Review", 3),
            buildLabelled("s-first", "review", 1),
            buildLabelled("s-other", "tests", 2),
            buildLabelled("s-third", "REVIEW", 4),
        )

        assertEquals(listOf("Review 2", "review", "tests", "REVIEW 3"), listLabels(sessions))
    }

    @Test
    fun `numbers sessions created at the same moment by session id, whatever the list order`() {
        val first = buildLabelled("s-a", "review", 1)
        val second = buildLabelled("s-b", "review", 1)

        assertEquals(listOf("review 2", "review"), listLabels(listOf(second, first)))
        assertEquals(listOf("review", "review 2"), listLabels(listOf(first, second)))
    }

    @Test
    fun `labels a session with no role by its full title, and does not number titles`() {
        val sessions = listOf(
            buildLabelled("s-1", null, 0, title = "Fix flaky webhook tests"),
            buildLabelled("s-2", "  ", 0, title = "Fix flaky webhook tests"),
        )

        assertEquals(listOf("Fix flaky webhook tests", "Fix flaky webhook tests"), listLabels(sessions))
    }

    @Test
    fun `counts one Thread in the singular`() {
        assertEquals("1 thread", formatSessionCount(listOf(SessionKind.Thread)))
    }

    @Test
    fun `counts Threads in the plural`() {
        assertEquals("6 threads", formatSessionCount(List(6) { SessionKind.Thread }))
    }

    @Test
    fun `says sessions as soon as one is not a Thread`() {
        assertEquals("3 sessions", formatSessionCount(listOf(SessionKind.Thread, SessionKind.Thread, SessionKind.Agent)))
        assertEquals("1 session", formatSessionCount(listOf(SessionKind.Agent)))
    }
}

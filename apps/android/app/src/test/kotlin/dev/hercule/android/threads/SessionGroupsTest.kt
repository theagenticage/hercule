package dev.hercule.android.threads

import dev.hercule.android.office.AT
import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionStatus
import dev.hercule.android.wire.ThreadDone
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests [buildSessionGroups]. client-core tests it through `prepareSessionPresentation`: the
 * cases are copied one for one from the "the groups" block of
 * packages/client-core/src/threads/session-presentation.test.ts, read from the groups rather
 * than from the rows built on them.
 */
class SessionGroupsTest {
    /** Returns a time [minute] minutes after 09:00. */
    private fun at(minute: Int): Instant = AT + minute.minutes

    /** Returns a Thread of workspace `w-1`, created at minute 0. */
    private fun thread(id: String): Session =
        buildSession(id, title = "Thread $id").copy(workspaceId = "w-1", createdAt = at(0))

    /** Returns an Agent's session of workspace `w-1`, created at minute 1. */
    private fun agent(id: String, status: SessionStatus = SessionStatus.Idle): Session =
        buildSession(id, title = "Agent $id", status = status, agentId = "a-1", kind = SessionKind.Agent)
            .copy(workspaceId = "w-1", createdAt = at(1))

    private fun Session.markedDone(minute: Int): Session = copy(done = ThreadDone(at(minute), "user"))

    /** Returns the one group [sessions] form. */
    private fun buildOnlyGroup(sessions: List<Session>): SessionGroup = buildSessionGroups(sessions).single()

    @Test
    fun `makes a lone Thread with no workspace a group of its own`() {
        val group = buildOnlyGroup(listOf(thread("s-1").copy(workspaceId = null)))

        assertEquals(listOf("session:s-1", "s-1", listOf("s-1")), listOf(group.key, group.lead.id, group.sessions.map { it.id }))
    }

    @Test
    fun `holds the Threads and Agent sessions of a workspace, oldest first and ties by id, led by the oldest Thread even when it is Done`() {
        val group = buildOnlyGroup(
            listOf(
                agent("s-agent"),
                thread("s-partner").copy(createdAt = at(2)),
                thread("s-also").copy(createdAt = at(2)),
                thread("s-lead").markedDone(9),
            ),
        )

        assertEquals(listOf("workspace:w-1", "s-lead", "Thread s-lead"), listOf(group.key, group.lead.id, group.lead.title))
        assertEquals(listOf("s-lead", "s-agent", "s-also", "s-partner"), group.sessions.map { it.id })
    }

    @Test
    fun `makes no group of an Agent session with no workspace, or of a workspace that holds only Agent sessions`() {
        assertEquals(emptyList(), buildSessionGroups(listOf(agent("s-1"), agent("s-2").copy(workspaceId = null))))
    }

    @Test
    fun `lists the group that started last first, and groups that started together by key`() {
        val groups = buildSessionGroups(
            listOf(
                thread("s-old").copy(workspaceId = "w-old"),
                thread("s-b").copy(workspaceId = "w-b", createdAt = at(5)),
                thread("s-a").copy(workspaceId = "w-a", createdAt = at(5)),
            ),
        )

        assertEquals(listOf("workspace:w-a", "workspace:w-b", "workspace:w-old"), groups.map { it.key })
    }

    @Test
    fun `starts at the lead's creation, whatever a partner's`() {
        val group = buildOnlyGroup(listOf(thread("s-lead"), thread("s-partner").copy(createdAt = at(7))))

        assertEquals(at(0), group.lastStartedAt)
    }

    @Test
    fun `starts at the latest reopen of any Thread, a partner's included`() {
        val group = buildOnlyGroup(
            listOf(
                thread("s-lead").copy(reopenedAt = at(3)),
                thread("s-partner").copy(createdAt = at(2), reopenedAt = at(6)),
            ),
        )

        assertEquals(at(6), group.lastStartedAt)
    }

    @Test
    fun `goes to the Done shelf - it is not set while one Thread is not Done`() {
        assertNull(buildOnlyGroup(listOf(thread("s-1").markedDone(4), thread("s-2"))).doneAt)
    }

    @Test
    fun `goes to the Done shelf - it is not set while an Agent session is live`() {
        assertNull(buildOnlyGroup(listOf(thread("s-1").markedDone(4), agent("s-agent", SessionStatus.Busy))).doneAt)
    }

    @Test
    fun `goes to the Done shelf - it is the latest Done time once every Thread is Done and every Agent session has ended`() {
        val group = buildOnlyGroup(
            listOf(
                thread("s-1").markedDone(8),
                thread("s-2").copy(createdAt = at(2)).markedDone(4),
                agent("s-agent", SessionStatus.Exited),
            ),
        )

        assertEquals(at(8), group.doneAt)
    }
}

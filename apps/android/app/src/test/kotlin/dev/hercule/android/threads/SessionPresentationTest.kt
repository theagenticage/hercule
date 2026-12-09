package dev.hercule.android.threads

import dev.hercule.android.office.AT
import dev.hercule.android.office.WaitingSession
import dev.hercule.android.office.buildCommandRequest
import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.ThreadDone
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests [prepareSessionPresentation]'s waiting sessions. The "the sessions that wait on the
 * user" block of packages/client-core/src/threads/session-presentation.test.ts is copied case by
 * case. The rows it prepares are tested through `describeRows` in [GroupRowTest] and
 * [SnoozeTest], and the groups in [SessionGroupsTest]. Left out, because the port leaves out what
 * they test: "the foot's counts and the Office's seats" and "the open session".
 */
class SessionPresentationTest {
    /** Returns a time [minute] minutes after 09:00. */
    private fun at(minute: Int): Instant = AT + minute.minutes

    private fun prepare(sessions: List<Session>): List<WaitingSession> =
        prepareSessionPresentation(sessions, listOf(WEBSHOP_PROJECT, OPS_PROJECT), listOf(MOSS)).waitingSessions

    /** Returns a Thread of workspace `w-1`, created at minute 0. */
    private fun thread(id: String, title: String = "Thread $id"): Session =
        buildSession(id, title = title).copy(workspaceId = "w-1", createdAt = at(0))

    /** Returns an Agent's session of workspace `w-1`, created at minute 1. */
    private fun agent(id: String, title: String = "Agent $id"): Session =
        buildSession(id, title = title, agentId = "a-1", kind = SessionKind.Agent).copy(workspaceId = "w-1", createdAt = at(1))

    /** Returns a Thread in no workspace, so a group of its own, in webshop, started at minute [minute]. */
    private fun lone(id: String, minute: Int): Session =
        buildSession(id, projectId = WEBSHOP_PROJECT.id, lastActivityAt = at(minute)).copy(createdAt = at(minute))

    private fun lead(): Session = thread("s-lead", title = "Fix checkout")

    private fun reviewer(): Session =
        agent("s-review", title = "Adversarial review of the 3-D Secure fix").copy(role = "review", createdAt = at(5))

    @Test
    fun `lists a Thread with its Requests, the oldest in the row, the newest in the notification, and a subagent's name`() {
        val waiting = prepare(
            listOf(
                lone("s-idle", 0),
                lone("s-1", 1).copy(
                    title = "Fix the login bug",
                    lastActivityAt = at(7),
                    openRequests = listOf(
                        buildCommandRequest("r-1", "git push", subagentId = "agent-1"),
                        buildCommandRequest("r-2", "pnpm test"),
                        buildCommandRequest("r-3", "make deploy", subagentId = "agent-2", subagentName = "Review the diff"),
                    ),
                ),
            ),
        )

        assertEquals(
            listOf(
                WaitingSession(
                    sessionId = "s-1",
                    requestId = "r-1",
                    title = "Fix the login bug",
                    groupName = "Fix the login bug",
                    groupKey = "session:s-1",
                    askerLabel = null,
                    question = "Run git push?",
                    newestRequestId = "r-3",
                    openRequestIds = listOf("r-1", "r-2", "r-3"),
                    alertBody = "Review the diff asks: Run make deploy?\n+2 more waiting",
                    activityAt = at(7),
                ),
            ),
            waiting,
        )
    }

    @Test
    fun `starts the notification with A subagent asks when the subagent has no name yet`() {
        val waiting = prepare(listOf(thread("s-1").copy(openRequests = listOf(buildCommandRequest("r-1", "pnpm test", subagentId = "agent-1")))))

        assertEquals("A subagent asks: Run pnpm test?", waiting.single().alertBody)
    }

    @Test
    fun `names the group by its lead, and the asker by its role, numbered when the role repeats, unless the lead asks`() {
        val secondReviewer = reviewer().copy(
            id = "s-review-2",
            role = "Review",
            createdAt = at(6),
            openRequests = listOf(buildCommandRequest("r-2", "git push")),
        )
        val numbered = prepare(listOf(lead(), reviewer(), secondReviewer))
        val byReviewer = prepare(listOf(lead(), reviewer().copy(openRequests = listOf(buildCommandRequest("r-1", "git push")))))
        val byLead = prepare(listOf(lead().copy(openRequests = listOf(buildCommandRequest("r-1", "git push"))), reviewer()))

        assertEquals(
            listOf(listOf("s-review", "workspace:w-1", "Fix checkout", "review")),
            byReviewer.map { listOf(it.sessionId, it.groupKey, it.groupName, it.askerLabel) },
        )
        assertEquals(listOf(listOf("s-lead", "Fix checkout", null)), byLead.map { listOf(it.sessionId, it.groupName, it.askerLabel) })
        assertEquals(listOf(listOf("s-review-2", "Review 2")), numbered.map { listOf(it.sessionId, it.askerLabel) })
    }

    @Test
    fun `lists a Thread marked Done while it waits, and an Agent session no group holds by its own title`() {
        val waiting = prepare(
            listOf(
                lead().copy(done = ThreadDone(at(9), "user"), openRequests = listOf(buildCommandRequest("r-1", "git push"))),
                reviewer(),
                agent("s-loose").copy(workspaceId = null, openRequests = listOf(buildCommandRequest("r-2", "ls"))),
            ),
        )

        assertEquals(
            listOf(listOf("s-lead", "workspace:w-1", "Fix checkout"), listOf("s-loose", "session:s-loose", "Agent s-loose")),
            waiting.map { listOf(it.sessionId, it.groupKey, it.groupName) },
        )
    }
}

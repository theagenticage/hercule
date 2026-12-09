package dev.hercule.android.threads

import dev.hercule.android.faces.Pose
import dev.hercule.android.office.AT
import dev.hercule.android.office.MOSS_ID
import dev.hercule.android.office.buildCommandRequest
import dev.hercule.android.office.buildProject
import dev.hercule.android.office.buildRunner
import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.CommandApproval
import dev.hercule.android.wire.Project
import dev.hercule.android.wire.Question
import dev.hercule.android.wire.QuestionRequest
import dev.hercule.android.wire.RunnerConnectivity
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionStatus
import dev.hercule.android.wire.ThreadDone
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests [labelWorkspaceSessions], [formatSessionCount] and [describeGroupRows]:
 *
 * - the "labelWorkspaceSessions" cases of packages/client-core/src/threads/siblings.test.ts are
 *   copied one for one, except "labels a run's step session by its step id, not its title or
 *   role", whose rule the port leaves out;
 * - client-core tests `formatSessionCount` through `describeHiddenTabs` (siblings.test.ts), which
 *   adds "more" and the waiting count to it; its cases are copied for the count and the noun;
 * - the "a group's row" block of packages/client-core/src/threads/session-presentation.test.ts
 *   is copied case by case, but for the place (`branch`, `machine`), which the port leaves out,
 *   and "lists every session, the most urgent first, for the hover card", whose
 *   `membersByUrgency` the port leaves out;
 * - the "describeSessionTab" cases of siblings.test.ts, for the fields a member keeps of a tab,
 *   are copied through the rows, which pass each session its label and pose; "counts a run's
 *   step id as a role" is left out, as the phone reads no run's step session;
 * - the "a row's attention" block of packages/client-core/src/threads/sidebar-order.test.ts is
 *   copied one for one.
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

    // describeGroupRows: the "a group's row" block of session-presentation.test.ts.

    /** Returns a time [minute] minutes after 09:00. */
    private fun at(minute: Int): Instant = AT + minute.minutes

    private fun ask(requestId: String, command: String = "git push"): CommandApproval =
        buildCommandRequest(requestId, command)

    /** Returns a Thread of workspace `w-1`, created at minute 0. */
    private fun thread(id: String): Session =
        buildSession(id, title = "Thread $id").copy(workspaceId = "w-1", createdAt = at(0))

    /** Returns an Agent's session of workspace `w-1`, created at minute 1. */
    private fun agent(id: String, status: SessionStatus = SessionStatus.Idle): Session =
        buildSession(id, title = "Agent $id", status = status, agentId = "a-1", kind = SessionKind.Agent)
            .copy(workspaceId = "w-1", createdAt = at(1))

    private fun Session.markedDone(minute: Int): Session = copy(done = ThreadDone(at(minute), "user"))

    /** Marks the session's agent as having ended a turn after the user last saw it. */
    private fun Session.unread(): Session = copy(seenThroughAt = at(2), lastTurnEndedAt = at(3))

    /** Returns the row of the one group [sessions] form. */
    private fun describeOnly(sessions: List<Session>, projects: List<Project> = listOf(WEBSHOP_PROJECT, OPS_PROJECT)): GroupRow =
        describeRows(sessions, projects).single()

    @Test
    fun `is a lone Thread's own, its title and status, with no dots`() {
        val row = describeOnly(listOf(thread("s-1").copy(status = SessionStatus.Busy, lastActivityAt = at(5))))

        assertEquals(
            listOf("s-1", "Thread s-1", Pose.Working, ThreadRowStatus.Working, at(5), null, null, listOf("s-1")),
            listOf(row.leadId, row.title, row.pose, row.status, row.activityAt, row.ask, row.summary, row.threadIds),
        )
    }

    @Test
    fun `asks the question alone when a lone Thread waits, and shows the lead's status when the group is done`() {
        val asking = describeOnly(listOf(thread("s-1").copy(openRequests = listOf(ask("r-1")))))
        val finished = describeOnly(listOf(thread("s-1").markedDone(30)))

        assertEquals(ThreadRowStatus.Approval to GroupAsk(null, "Run git push?"), asking.status to asking.ask)
        assertEquals(ThreadRowStatus.Age to at(30), finished.status to finished.doneAt)
    }

    @Test
    fun `is the most urgent counted session's status, waiting, then working, then queued, then the rest`() {
        fun statusOf(vararg partners: Session): ThreadRowStatus = describeOnly(listOf(thread("s-1")) + partners).status
        fun partner(index: Int): Session = thread("s-p$index").copy(createdAt = at(index + 1))

        assertEquals(ThreadRowStatus.Queued, statusOf(partner(0).copy(status = SessionStatus.Queued)))
        assertEquals(
            ThreadRowStatus.Working,
            statusOf(partner(0).copy(status = SessionStatus.Queued), partner(1).copy(status = SessionStatus.Busy)),
        )
        assertEquals(
            ThreadRowStatus.Approval,
            statusOf(partner(0).copy(status = SessionStatus.Busy), partner(1).copy(openRequests = listOf(ask("r-1")))),
        )
    }

    @Test
    fun `is the asker's status, with the asker's second line, when several sessions wait`() {
        val question = QuestionRequest(
            "r-q",
            "tool-2",
            QuestionRequest.Detail(listOf(Question("Which storage?", "Storage", emptyList(), multiSelect = false))),
        )
        val partnerFirst = describeOnly(
            listOf(
                thread("s-lead").copy(lastActivityAt = at(9), openRequests = listOf(question)),
                thread("s-partner").copy(createdAt = at(2), lastActivityAt = at(0), openRequests = listOf(ask("r-1"))),
            ),
        )
        val leadFirst = describeOnly(
            listOf(
                thread("s-lead").copy(lastActivityAt = at(0), openRequests = listOf(question)),
                thread("s-partner").copy(createdAt = at(2), lastActivityAt = at(9), openRequests = listOf(ask("r-1"))),
            ),
        )

        assertEquals(
            Triple(ThreadRowStatus.Approval, at(0), GroupAsk("Thread s-partner", "Run git push?")),
            Triple(partnerFirst.status, partnerFirst.activityAt, partnerFirst.ask),
        )
        assertEquals(
            Triple(ThreadRowStatus.Question, at(0), GroupAsk(null, "Which storage?")),
            Triple(leadFirst.status, leadFirst.activityAt, leadFirst.ask),
        )
    }

    @Test
    fun `takes the most recently active session among equals, then the group's order`() {
        fun sessions(partnerActivity: Int): List<Session> = listOf(
            thread("s-1").copy(lastActivityAt = at(2)),
            thread("s-2").copy(lastActivityAt = at(partnerActivity), createdAt = at(1)),
        )

        assertEquals(at(9), describeOnly(sessions(9)).activityAt)
        assertEquals(at(2), describeOnly(sessions(2)).activityAt)
    }

    @Test
    fun `ignores a Done lead and an ended Agent session, which stay among the members as quiet`() {
        val row = describeOnly(
            listOf(
                thread("s-lead").markedDone(30).copy(openRequests = listOf(ask("r-1"))),
                thread("s-partner").copy(createdAt = at(2), status = SessionStatus.Busy),
                agent("s-gone", SessionStatus.Exited).copy(exitedAt = at(5)),
            ),
        )

        assertEquals(
            Triple("Thread s-lead", ThreadRowStatus.Working, null),
            Triple(row.title, row.status, row.ask),
        )
        assertEquals(
            listOf(
                Triple("s-lead", false, SessionDot.Quiet),
                Triple("s-gone", false, SessionDot.Quiet),
                Triple("s-partner", true, SessionDot.Working),
            ),
            row.members.map { Triple(it.sessionId, it.counted, it.dot) },
        )
    }

    @Test
    fun `makes the row wait when an Agent session waits`() {
        val row = describeOnly(listOf(thread("s-1"), agent("s-agent").copy(openRequests = listOf(ask("r-1")))))

        assertEquals(Pose.Waiting to ThreadRowStatus.Approval, row.pose to row.status)
        assertEquals(listOf(SessionDot.Waiting, SessionDot.Quiet), row.summary?.dots)
    }

    // Only the phone's: `statusSessionId` is the member the status is taken from.
    @Test
    fun `decides the status from the asker, else the most urgent counted session, else the lead`() {
        val asked = describeOnly(
            listOf(
                thread("s-lead").copy(status = SessionStatus.Busy),
                thread("s-late").copy(createdAt = at(1), lastActivityAt = at(5), openRequests = listOf(ask("r-1"))),
                thread("s-early").copy(createdAt = at(2), lastActivityAt = at(3), openRequests = listOf(ask("r-2"))),
            ),
        )
        val working = describeOnly(
            listOf(
                thread("s-lead").copy(lastActivityAt = at(9)),
                thread("s-busy").copy(createdAt = at(1), status = SessionStatus.Busy),
            ),
        )
        val tied = describeOnly(listOf(thread("s-1"), thread("s-2").copy(createdAt = at(1))))
        val allDone = describeOnly(
            listOf(
                thread("s-lead").markedDone(30),
                thread("s-partner").markedDone(31).copy(createdAt = at(2), status = SessionStatus.Busy),
            ),
        )

        assertEquals("s-early", asked.statusSessionId)
        assertEquals("s-busy", working.statusSessionId)
        assertEquals("s-1", tied.statusSessionId)
        assertEquals("s-lead", allDone.statusSessionId)
    }

    @Test
    fun `is unread when a counted session is unread, and that changes neither the status nor the dots`() {
        val read = describeOnly(listOf(thread("s-1"), thread("s-2").copy(createdAt = at(2))))
        val row = describeOnly(listOf(thread("s-1"), thread("s-2").copy(createdAt = at(2)).unread()))

        assertFalse(read.unread)
        assertTrue(row.unread)
        assertEquals(listOf(false, true), row.members.map { it.unread })
        assertEquals(
            listOf(read.pose, read.status, read.ask, read.summary?.dots),
            listOf(row.pose, row.status, row.ask, row.summary?.dots),
        )
    }

    @Test
    fun `ignores an unread Done Thread`() {
        val row = describeOnly(listOf(thread("s-1").markedDone(30).unread(), thread("s-2")))

        assertEquals(false to false, row.members[0].counted to row.members[0].unread)
        assertFalse(row.unread)
    }

    @Test
    fun `counts an unread ended Agent session while the row still has a counted session`() {
        val row = describeOnly(listOf(thread("s-1"), agent("s-gone", SessionStatus.Exited).copy(exitedAt = at(5)).unread()))

        assertTrue(row.unread)
        assertEquals(listOf(false, true), row.members.map { it.unread })
    }

    @Test
    fun `does not count an unread ended Agent session when no session of the row is counted`() {
        val row = describeOnly(
            listOf(thread("s-1").markedDone(30), agent("s-gone", SessionStatus.Exited).copy(exitedAt = at(5)).unread()),
        )

        assertFalse(row.unread)
    }

    @Test
    fun `lists the Threads a Done press marks, those not yet Done, never an Agent session`() {
        val row = describeOnly(
            listOf(
                thread("s-lead").markedDone(30),
                thread("s-partner").copy(createdAt = at(2)),
                agent("s-agent", SessionStatus.Busy),
            ),
        )

        assertEquals(listOf("s-partner"), row.doneIds)
        assertEquals(listOf("s-lead", "s-partner"), row.threadIds)
    }

    private fun reviewer(): Session = agent("s-review").copy(role = "review")

    @Test
    fun `names the asking session by its role`() {
        val row = describeOnly(listOf(thread("s-1"), reviewer().copy(openRequests = listOf(ask("r-1")))))

        assertEquals(GroupAsk("review", "Run git push?"), row.ask)
    }

    @Test
    fun `asks the question alone when the lead asks`() {
        val row = describeOnly(
            listOf(
                thread("s-1").copy(openRequests = listOf(ask("r-1"))),
                reviewer().copy(openRequests = listOf(ask("r-2", "ls")), lastActivityAt = at(9)),
            ),
        )

        assertEquals(GroupAsk(null, "Run git push?"), row.ask)
    }

    @Test
    fun `is the lead's project`() {
        val row = describeOnly(listOf(thread("s-1").copy(projectId = WEBSHOP_PROJECT.id)), listOf(WEBSHOP_PROJECT))

        assertEquals(WEBSHOP_PROJECT.id, row.projectId)
    }

    @Test
    fun `is no project when the lead has none`() {
        assertNull(describeOnly(listOf(thread("s-1")), listOf(WEBSHOP_PROJECT)).projectId)
    }

    @Test
    fun `is no project when the lead's project is not listed any more`() {
        val row = describeOnly(listOf(thread("s-1").copy(projectId = "p-deleted")), listOf(buildProject("p-other", "other")))

        assertNull(row.projectId)
    }

    @Test
    fun `is the lead's project even when a partner works in another project`() {
        val row = describeOnly(
            listOf(
                thread("s-1").copy(projectId = WEBSHOP_PROJECT.id),
                thread("s-2").copy(projectId = OPS_PROJECT.id, createdAt = at(2)),
            ),
        )

        assertEquals(WEBSHOP_PROJECT.id, row.projectId)
    }

    /** Returns [count] Threads of one group: the first idle, then [busy] working and [waiting] waiting ones. */
    private fun buildCrew(count: Int, busy: Int, waiting: Int): List<Session> = List(count) { index ->
        thread("s-$index").copy(
            createdAt = at(index),
            status = if (index in 1..busy) SessionStatus.Busy else SessionStatus.Idle,
            openRequests = if (index > busy && index <= busy + waiting) listOf(ask("r-$index")) else emptyList(),
        )
    }

    @Test
    fun `shows one dot per session for 2 sessions`() {
        assertEquals(
            GroupSummary(listOf(SessionDot.Working, SessionDot.Quiet), 0, "2 threads: 1 working, 1 quiet"),
            describeOnly(buildCrew(2, 1, 0)).summary,
        )
    }

    @Test
    fun `shows one dot per session for 3, the most urgent first`() {
        val summary = describeOnly(buildCrew(3, 1, 1)).summary!!

        assertEquals(listOf(SessionDot.Waiting, SessionDot.Working, SessionDot.Quiet) to 0, summary.dots to summary.hiddenCount)
    }

    @Test
    fun `shows the three most urgent and the rest as +n for more than 3 sessions`() {
        assertEquals(
            GroupSummary(
                listOf(SessionDot.Waiting, SessionDot.Working, SessionDot.Working),
                7,
                "10 threads: 1 waiting on you, 3 working, 6 quiet",
            ),
            describeOnly(buildCrew(10, 3, 1)).summary,
        )
    }

    @Test
    fun `shows queued as working, and no dot for a Done Thread or an ended Agent session`() {
        val summary = describeOnly(
            listOf(
                thread("s-1").copy(status = SessionStatus.Queued),
                thread("s-2").markedDone(30).copy(createdAt = at(2)),
                agent("s-agent", SessionStatus.Exited).copy(exitedAt = at(5)),
            ),
        ).summary

        assertEquals(GroupSummary(listOf(SessionDot.Working), 0, "3 sessions: 1 working, 1 done, 1 ended"), summary)
    }

    @Test
    fun `shows one quiet dot for a Done lead that waits and an idle partner`() {
        val summary = describeOnly(
            listOf(
                thread("s-lead").markedDone(30).copy(openRequests = listOf(ask("r-1"))),
                thread("s-partner").copy(createdAt = at(2)),
            ),
        ).summary

        assertEquals(GroupSummary(listOf(SessionDot.Quiet), 0, "2 threads: 1 quiet, 1 done"), summary)
    }

    @Test
    fun `shows no Done Thread in the +n`() {
        val done = listOf(5, 6, 7).map { thread("s-$it").markedDone(30).copy(createdAt = at(it)) }

        assertEquals(
            GroupSummary(
                listOf(SessionDot.Working, SessionDot.Working, SessionDot.Working),
                1,
                "7 threads: 3 working, 1 quiet, 3 done",
            ),
            describeOnly(buildCrew(4, 3, 0) + done).summary,
        )
    }

    @Test
    fun `shows no dot, yet a summary, when nothing is counted, so the row still unfolds`() {
        val summary = describeOnly(
            listOf(thread("s-1").markedDone(30), thread("s-2").markedDone(31).copy(createdAt = at(2))),
        ).summary

        assertEquals(GroupSummary(emptyList(), 0, "2 threads: 2 done"), summary)
    }

    // A member's tab fields: the "describeSessionTab" block of siblings.test.ts.

    /** Returns the members of the one group [sessions] form. */
    private fun describeMembers(vararg sessions: Session): List<GroupMember> = describeOnly(sessions.toList()).members

    /** Returns a Thread of `w-1` with [role] and [title], created at [minute]. */
    private fun titled(id: String, role: String?, title: String, minute: Int = 0): Session =
        thread(id).copy(role = role, title = title, createdAt = at(minute))

    @Test
    fun `reads a role from the session, and a title that repeats the label as no role`() {
        val members = describeMembers(
            titled("s-1", "review", "Check"),
            titled("s-2", "  ", "Same", minute = 1),
            titled("s-3", null, "Same", minute = 2),
        )

        assertEquals(listOf(true, false, false), members.map { it.hasRoleLabel })
    }

    @Test
    fun `does not mistake a role for the title when the two are spelled alike`() {
        assertTrue(describeMembers(titled("s-1", "build", "build")).single().hasRoleLabel)
    }

    @Test
    fun `names a session with a role by label, title and state`() {
        val members = describeMembers(
            titled("s-0", "review", "Check the tests"),
            titled("s-1", "review", "Check the diff", minute = 1).copy(openRequests = listOf(ask("r-1"))),
        )

        assertEquals("review 2, Check the diff, waiting on you", members[1].accessibleName)
    }

    @Test
    fun `names a session with no role by title and state`() {
        val member = describeMembers(titled("s-1", null, "Fix tests").copy(status = SessionStatus.Exited, resumable = true)).single()

        assertEquals("Fix tests, asleep", member.accessibleName)
    }

    @Test
    fun `says done for a Thread marked Done, whatever its pose`() {
        val member = describeMembers(titled("s-1", null, "Fix tests").markedDone(30)).single()

        assertEquals(true to "Fix tests, done", member.done to member.accessibleName)
    }

    @Test
    fun `keeps the session's kind`() {
        assertEquals(listOf(SessionKind.Thread, SessionKind.Agent), describeMembers(thread("s-0"), agent("s-1")).map { it.kind })
    }

    // A row's attention: the "a row's attention" block of sidebar-order.test.ts, whose rows are
    // Threads in no workspace, so each is a row of its own, unless put in `w-1` together.

    /** Returns a Thread in no workspace, created and last active at [created] minutes. */
    private fun lone(id: String, created: Int): Session =
        buildSession(id, projectId = WEBSHOP_PROJECT.id, lastActivityAt = at(created)).copy(createdAt = at(created))

    /** Marks the session's agent as having ended a turn at minute [ended], which the user saw through minute [seen]. */
    private fun Session.turn(ended: Int, seen: Int): Session = copy(lastTurnEndedAt = at(ended), seenThroughAt = at(seen))

    private fun Session.sameGroup(): Session = copy(workspaceId = "w-1")

    private fun tierOf(vararg sessions: Session): AttentionTier = describeRows(sessions.toList()).first().attention.tier

    @Test
    fun `puts a row that waits on the user in the waiting tier, even when it is unread`() {
        assertEquals(AttentionTier.Waiting, tierOf(lone("s", 0).copy(openRequests = listOf(ask("r-1"))).turn(5, 2)))
    }

    @Test
    fun `puts a row with a result the user has not seen in the unread tier`() {
        assertEquals(AttentionTier.Unread, tierOf(lone("s", 0).turn(5, 2)))
    }

    @Test
    fun `puts a working row with an unread member in the unread tier, not the working one`() {
        assertEquals(
            AttentionTier.Unread,
            tierOf(lone("lead", 0).copy(status = SessionStatus.Busy).sameGroup(), lone("partner", 1).turn(5, 2).sameGroup()),
        )
    }

    @Test
    fun `puts a row whose agent is queued, starting or busy in the working tier`() {
        for (status in listOf(SessionStatus.Queued, SessionStatus.Starting, SessionStatus.Busy)) {
            assertEquals(AttentionTier.Working, tierOf(lone("s", 0).copy(status = status)))
        }
    }

    @Test
    fun `puts an idle row, a read row and a row of an offline or ended session in the rest tier`() {
        assertEquals(AttentionTier.Rest, tierOf(lone("s", 0)))
        assertEquals(AttentionTier.Rest, tierOf(lone("s", 0).turn(5, 5)))
        assertEquals(AttentionTier.Rest, tierOf(lone("s", 0).copy(status = SessionStatus.Exited)))
    }

    @Test
    fun `puts a busy row on an offline machine in the rest tier, because nothing works there now`() {
        val offline = buildRunner(MOSS_ID, "moss", connectivity = RunnerConnectivity.Offline)
        val row = describeRows(listOf(lone("s", 0).copy(status = SessionStatus.Busy)), runners = listOf(offline)).first()

        assertEquals(Pose.Away to AttentionTier.Rest, row.pose to row.attention.tier)
    }

    @Test
    fun `dates the row by the later of its start and its counted sessions' turn ends`() {
        assertEquals(at(3), describeRows(listOf(lone("s", 0).turn(3, 5))).first().attention.recencyAt)
        assertEquals(at(8), describeRows(listOf(lone("s", 0).turn(8, 5))).first().attention.recencyAt)
        assertEquals(at(4), describeRows(listOf(lone("s", 4))).first().attention.recencyAt)
    }

    @Test
    fun `dates the unread time by the newest turn end among the sessions that make the row unread`() {
        val row = describeRows(
            listOf(lone("lead", 0).turn(9, 9), lone("a", 1).turn(5, 2), lone("b", 2).turn(7, 2)).map { it.sameGroup() },
        ).first()

        assertEquals(at(7) to at(9), row.attention.unreadAt to row.attention.recencyAt)
    }

    @Test
    fun `has no unread time for a row that is not unread`() {
        assertNull(describeRows(listOf(lone("s", 0))).first().attention.unreadAt)
    }

    @Test
    fun `counts an ended Agent session while the row is live, and leaves it out of a row with none counted`() {
        val ended = buildSession("reviewer", status = SessionStatus.Exited, agentId = "a-1", kind = SessionKind.Agent)
            .copy(workspaceId = "w-1", createdAt = at(1), exitedAt = at(6))
            .turn(6, 2)
        val live = describeRows(listOf(lone("lead", 0).sameGroup(), ended)).first()
        val gone = describeRows(listOf(lone("lead", 0).sameGroup().markedDone(3), ended)).first()

        assertEquals(RowAttention(AttentionTier.Unread, at(6), at(6)), live.attention)
        assertEquals(RowAttention(AttentionTier.Rest, at(0), null), gone.attention)
    }

    // buildRowSecondLine: packages/client-core/src/threads/group-row.test.ts, case by case. The
    // port draws no place, so where a case expects the place, the line here lacks it.

    private val activityAt = Instant.parse("2026-11-19T09:00:00.000Z")

    /** Returns a lone Thread's row with [status], last active at [activityAt], asking [ask]. */
    private fun rowOf(status: ThreadRowStatus, ask: GroupAsk? = null): GroupRow =
        describeOnly(listOf(thread("s-1"))).copy(status = status, activityAt = activityAt, ask = ask)

    @Test
    fun `starts a working row's line with its state and leaves the age out`() {
        // Adapted: the source's line ends with the place, which the port leaves out.
        assertEquals(
            listOf(RowLinePart.State(ThreadRowStatus.Working, "Working")),
            buildRowSecondLine(rowOf(ThreadRowStatus.Working)),
        )
    }

    @Test
    fun `starts a waiting row's line with its state, then the question`() {
        val ask = GroupAsk(null, "Keep the old Grafana folder?")

        assertEquals(
            listOf(RowLinePart.State(ThreadRowStatus.Question, "Question"), RowLinePart.Ask(ask)),
            buildRowSecondLine(rowOf(ThreadRowStatus.Question, ask)),
        )
        assertEquals(
            RowLinePart.State(ThreadRowStatus.Approval, "Approval"),
            buildRowSecondLine(rowOf(ThreadRowStatus.Approval, ask)).first(),
        )
    }

    @Test
    fun `names a queued or offline row's state in words`() {
        // Adapted: the source's line ends with the place, which the port leaves out.
        for ((state, word) in listOf(ThreadRowStatus.Queued to "Queued", ThreadRowStatus.Offline to "Offline")) {
            assertEquals(listOf(RowLinePart.State(state, word)), buildRowSecondLine(rowOf(state)))
        }
    }

    @Test
    fun `reads a row with no state as its age`() {
        // Adapted: the source's line starts with the place, which the port leaves out.
        assertEquals(listOf(RowLinePart.Age(activityAt)), buildRowSecondLine(rowOf(ThreadRowStatus.Age)))
    }

    @Test
    fun `shortens the line to the state and the project when the project's name is given, leaving the question out`() {
        val ask = GroupAsk(null, "Keep the old Grafana folder?")

        assertEquals(
            listOf(RowLinePart.State(ThreadRowStatus.Working, "Working"), RowLinePart.Project("webshop")),
            buildRowSecondLine(rowOf(ThreadRowStatus.Working), "webshop"),
        )
        assertEquals(
            listOf(RowLinePart.State(ThreadRowStatus.Approval, "Approval"), RowLinePart.Project("payments-api")),
            buildRowSecondLine(rowOf(ThreadRowStatus.Approval, ask), "payments-api"),
        )
    }

    @Test
    fun `puts the project last, after the age, on a row with no state when the project's name is given`() {
        assertEquals(
            listOf(RowLinePart.Age(activityAt), RowLinePart.Project("No project")),
            buildRowSecondLine(rowOf(ThreadRowStatus.Age), "No project"),
        )
    }

    @Test
    fun `reads a snoozed row's wake time, then its project, or the wake alone without a project`() {
        // Adapted: without a project, the source reads the place after the wake; the port reads the wake alone.
        val row = rowOf(ThreadRowStatus.Age)
        val until = Instant.parse("2026-11-19T18:00:00.000Z")

        assertEquals(
            listOf(RowLinePart.Wake(until), RowLinePart.Project("webshop")),
            buildRowSecondLine(row, "webshop", RowSnooze(until, activityAt)),
        )
        assertEquals(listOf(RowLinePart.Wake(null)), buildRowSecondLine(row, snooze = RowSnooze(null, activityAt)))
    }
}

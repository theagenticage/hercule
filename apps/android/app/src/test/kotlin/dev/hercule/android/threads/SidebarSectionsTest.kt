package dev.hercule.android.threads

import dev.hercule.android.office.AT
import dev.hercule.android.office.WaitingSession
import dev.hercule.android.office.buildCommandRequest
import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionStatus
import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.SidebarShow
import dev.hercule.android.wire.ThreadDone
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests [selectSidebar]. The cases are copied case by case from:
 *
 * - packages/client-core/src/threads/sidebar-sections.test.ts, every block;
 * - the `selectSidebar` blocks of packages/client-core/src/threads/session-presentation.test.ts:
 *   "Waiting on you", "the project sections", "the rows", "the lines of an unfolded row", "the
 *   unread marks of the sidebar" and "the Done shelf".
 *
 * A case whose point is the open session, the unread latch, the draft or the Office's seats is
 * left out, as the port has none of them; a case that checks one of them beside a rule the port
 * keeps is copied for that rule alone. Rows come from [prepareSessionPresentation], as the
 * Threads tab gets them.
 */
class SidebarSectionsTest {
    /** Returns a time [minute] minutes after 09:00. */
    private fun at(minute: Int): Instant = AT + minute.minutes

    private fun ask(requestId: String = "r-1") = buildCommandRequest(requestId, "git push")

    /** Returns a Thread in no workspace, so a group of its own, in webshop, started at minute [minute]. */
    private fun lone(id: String, minute: Int, status: SessionStatus = SessionStatus.Idle): Session =
        buildSession(id, status = status, projectId = WEBSHOP_PROJECT.id, lastActivityAt = at(minute)).copy(createdAt = at(minute))

    /** Returns a Thread of workspace `w-1`, created at minute 0. */
    private fun thread(id: String, status: SessionStatus = SessionStatus.Idle): Session =
        buildSession(id, title = "Thread $id", status = status).copy(workspaceId = "w-1", createdAt = at(0))

    /** Returns an Agent's session of workspace `w-1`, created at minute 1. */
    private fun agent(id: String, status: SessionStatus = SessionStatus.Idle): Session =
        buildSession(id, title = "Agent $id", status = status, agentId = "a-1", kind = SessionKind.Agent)
            .copy(workspaceId = "w-1", createdAt = at(1))

    /** The session, its agent having ended a turn at minute [ended], which the user saw through minute [seen]. */
    private fun Session.turn(ended: Int, seen: Int): Session = copy(lastTurnEndedAt = at(ended), seenThroughAt = at(seen))

    private fun Session.waiting(requestId: String = "r-1"): Session = copy(openRequests = listOf(ask(requestId)))

    private fun Session.markedDone(minute: Int): Session = copy(done = ThreadDone(at(minute), "user"))

    private val byState = DEFAULT_SIDEBAR_PREFERENCES
    private val byProject = byState.copy(grouping = SidebarGrouping.Project)

    private val collapsed = ExpandedSections(waiting = false, projectIds = emptySet())

    /** The choices of a user who chose nothing, at 10:00. */
    private val choices = SidebarChoices(
        now = at(60),
        waiting = emptyList(),
        expanded = collapsed,
        doneShelfLimit = null,
        unfolded = emptySet(),
        quietShown = emptySet(),
        lastOpen = emptyMap(),
        preferences = byState,
    )

    private val byProjectChoices = choices.copy(preferences = byProject)

    /** Returns the view of [sessions] under [choices]. */
    private fun select(sessions: List<Session>, choices: SidebarChoices = this.choices): SidebarView =
        selectSidebar(prepareSessionPresentation(sessions, listOf(WEBSHOP_PROJECT, OPS_PROJECT), listOf(MOSS)), choices)

    private fun readStateBody(view: SidebarView): SidebarBody.State = view.body as SidebarBody.State

    private fun readProjects(view: SidebarView): List<ProjectSection> = (view.body as SidebarBody.Project).projects

    private fun leads(rows: List<SidebarRow>): List<String> = rows.map { it.row.leadId }

    private fun waitingEntry(sessionId: String) = WaitingSession(
        sessionId = sessionId,
        requestId = "r-$sessionId",
        title = "A thread",
        groupName = "A thread",
        groupKey = "session:$sessionId",
        askerLabel = null,
        question = "Run git push?",
        newestRequestId = "r-$sessionId",
        openRequestIds = listOf("r-$sessionId"),
        alertBody = "Run git push?",
        activityAt = at(1),
    )

    @Test
    fun `keeps pinned groups in Pinned, in the order they were pinned, until they are snoozed or done`() {
        fun Session.pinned(minute: Int) = copy(pinnedAt = at(minute))
        fun listBody(view: SidebarView): List<String> = when (val body = view.body) {
            is SidebarBody.State -> leads(body.threads) + leads(body.working?.rows.orEmpty())
            is SidebarBody.Project -> body.projects.flatMap { leads(it.rows) }
        }
        val sessions = listOf(
            lone("newest-pin", 0).pinned(9),
            lone("busy", 1, SessionStatus.Busy).pinned(7),
            lone("waits", 2).waiting().pinned(8),
            lone("asleep", 3).pinned(1).copy(snoozedAt = at(10), snoozeId = "call-1"),
            lone("gone", 4).pinned(2).markedDone(10),
            lone("loose", 5),
        )

        for (grouping in listOf(SidebarGrouping.State, SidebarGrouping.Project)) {
            val open = byState.copy(grouping = grouping, workingOpen = true, snoozedOpen = true)
            val view = select(sessions, choices.copy(preferences = open, doneShelfLimit = 10))
            assertEquals(listOf("busy", "waits", "newest-pin"), leads(view.pinned))
            assertEquals(listOf("loose"), listBody(view))
            assertEquals(listOf("asleep"), leads(checkNotNull(view.snoozed).rows))
            assertEquals(listOf("gone"), leads(view.doneShelf.rows))

            for (show in listOf(SidebarShow.HideWorking, SidebarShow.NeedsMe)) {
                assertEquals(listOf("busy", "waits", "newest-pin"), leads(select(sessions, choices.copy(preferences = open.copy(show = show))).pinned))
            }
        }

        // One pinned Thread pins the row it shares, and the earliest pin places it.
        val grouped = select(listOf(thread("lead"), thread("early").pinned(3), thread("late").pinned(9), lone("alone", 3).pinned(5)))
        assertEquals(listOf("workspace:w-1", "session:alone"), grouped.pinned.map { it.row.key })
    }

    // sidebar-sections.test.ts: "By state". Left out: "holds the draft in the list, whichever
    // project it is for", and the open row of "leaves a row that waits to Waiting on you".

    private fun threadsOf(sessions: List<Session>): List<String> = leads(readStateBody(select(sessions)).threads)

    @Test
    fun `dates a row that waits and is also unread by its unseen turn end, so a newer read row does not outrank it`() {
        val sessions = listOf(
            lone("lead", 0, SessionStatus.Busy).copy(workspaceId = "w-1").waiting(),
            lone("partner", 1).copy(workspaceId = "w-1").turn(5, 2),
            lone("newer-read", 30),
        )

        assertEquals(listOf("lead", "newer-read"), threadsOf(sessions))
    }

    @Test
    fun `lists unread rows first, newest unseen turn end first, then every other row by when it last ended a turn or started`() {
        val sessions = listOf(
            lone("rest-new", 9),
            lone("unread-old", 0).turn(10, 1),
            lone("rest-turn", 1).turn(12, 12),
            lone("unread-new", 2).turn(20, 1),
            lone("rest-old", 3),
        )

        assertEquals(listOf("unread-new", "unread-old", "rest-turn", "rest-new", "rest-old"), threadsOf(sessions))
    }

    @Test
    fun `leaves a row that waits to Waiting on you, unless it is unread`() {
        assertEquals(listOf("new-idle"), threadsOf(listOf(lone("old-waiting", 0).waiting(), lone("new-idle", 5))))
    }

    @Test
    fun `breaks a tie by key, whatever order the sessions were listed in`() {
        val sessions = listOf(lone("b", 0), lone("a", 0), lone("c", 0))

        assertEquals(threadsOf(sessions.reversed()), threadsOf(sessions))
        assertEquals(listOf("a", "b", "c"), threadsOf(sessions))
    }

    @Test
    fun `shows every row of the list, with no cap`() {
        assertEquals(12, threadsOf(List(12) { lone("s-$it", it) }).size)
    }

    @Test
    fun `keeps working rows and done rows out of the list`() {
        val sessions = listOf(lone("idle", 0), lone("working", 1, SessionStatus.Busy), lone("gone", 2).markedDone(5))

        assertEquals(listOf("idle"), threadsOf(sessions))
    }

    @Test
    fun `lists a working row that holds an unseen result in the list, and one that waits in neither list`() {
        val sessions = listOf(
            lone("working-unread", 0, SessionStatus.Busy).turn(5, 1),
            lone("working-waiting", 1, SessionStatus.Busy).waiting(),
        )

        assertEquals(listOf("working-unread"), threadsOf(sessions))
        assertNull(readStateBody(select(sessions)).working)
    }

    // sidebar-sections.test.ts: "the Working shelf". Left out: "shows only the open row while folded".

    private val workingSessions = listOf(
        lone("idle", 0),
        lone("older", 1, SessionStatus.Busy),
        lone("newer", 5, SessionStatus.Busy),
        lone("turned", 2, SessionStatus.Busy).copy(lastTurnEndedAt = at(9)),
    )

    @Test
    fun `the Working shelf is not drawn when no row works`() {
        assertNull(readStateBody(select(listOf(lone("idle", 0)))).working)
    }

    @Test
    fun `the Working shelf starts folded, showing nothing but always carrying how many rows work`() {
        assertEquals(WorkingShelf(count = 3, open = false, rows = emptyList()), readStateBody(select(workingSessions)).working)
    }

    @Test
    fun `the Working shelf lists its rows by recency while unfolded, whichever way they became recent`() {
        val working = readStateBody(select(workingSessions, choices.copy(preferences = byState.copy(workingOpen = true)))).working!!

        assertTrue(working.open)
        assertEquals(listOf("turned", "newer", "older"), leads(working.rows))
    }

    // sidebar-sections.test.ts: "By project". Left out: "draws the open row in its place in the
    // order, even when the pick would drop it".

    private fun shownIn(sections: List<ProjectSection>, projectId: String?): List<String> =
        leads(sections.find { it.projectId == projectId }?.rows.orEmpty())

    @Test
    fun `picks its five rows and draws them by attention - waiting, unread, the rest, working, newest first`() {
        val sessions = listOf(
            lone("idle-1", 1),
            lone("idle-2", 2),
            lone("idle-3", 3),
            lone("idle-4", 4),
            lone("idle-5", 5),
            lone("working", 9, SessionStatus.Busy),
            lone("unread-old", 0).turn(7, 1),
            lone("waiting-old", 0).waiting(),
        )

        val sections = readProjects(select(sessions, byProjectChoices))

        assertEquals(listOf("waiting-old", "unread-old", "idle-5", "idle-4", "idle-3"), shownIn(sections, WEBSHOP_PROJECT.id))
        assertEquals(3, sections[0].hiddenCount)
    }

    @Test
    fun `keeps the projects in the order of their newest group, whatever the Show choice drops`() {
        // webshop's newest group works, so Hide working drops it; its older group is older than ops'.
        val sessions = listOf(
            lone("webshop-working", 9, SessionStatus.Busy),
            lone("webshop-idle", 0),
            lone("ops-idle", 5).copy(projectId = OPS_PROJECT.id),
        )
        fun order(show: SidebarShow) =
            readProjects(select(sessions, choices.copy(preferences = byProject.copy(show = show)))).map { it.projectId }

        assertEquals(listOf(WEBSHOP_PROJECT.id, OPS_PROJECT.id), order(SidebarShow.All))
        assertEquals(listOf(WEBSHOP_PROJECT.id, OPS_PROJECT.id), order(SidebarShow.HideWorking))
    }

    @Test
    fun `lists no project that the Show choice leaves without a row`() {
        val sessions = listOf(lone("webshop-idle", 0), lone("ops-unread", 1).copy(projectId = OPS_PROJECT.id).turn(5, 1))

        val sections = readProjects(select(sessions, choices.copy(preferences = byProject.copy(show = SidebarShow.NeedsMe))))

        assertEquals(listOf(OPS_PROJECT.id), sections.map { it.projectId })
    }

    // sidebar-sections.test.ts: "the Show choice". Left out: "always shows the open row, in a
    // shelf of its own when it is a working one", and "keeps only the open row for Only what
    // needs me, and closes the shelf the user had opened", whose closing the case after it checks.

    private val showSessions = listOf(
        lone("waiting", 1).waiting(),
        lone("unread", 2).turn(5, 1),
        lone("rest", 3),
        lone("working", 4, SessionStatus.Busy),
        lone("working-unread", 5, SessionStatus.Busy).turn(6, 1),
    )

    private fun withShow(grouping: SidebarGrouping, show: SidebarShow) = choices.copy(preferences = byState.copy(grouping = grouping, show = show))

    private fun shownLeads(view: SidebarView): List<String> = when (val body = view.body) {
        is SidebarBody.State -> leads(body.threads) + leads(body.working?.rows.orEmpty())
        is SidebarBody.Project -> body.projects.flatMap { leads(it.rows) }
    }

    @Test
    fun `drops the working rows for Hide working, in both groupings, and the shelf with them`() {
        val byState = select(showSessions, withShow(SidebarGrouping.State, SidebarShow.HideWorking))
        val byProject = select(showSessions, withShow(SidebarGrouping.Project, SidebarShow.HideWorking))

        // By state lists the waiting row in Waiting on you only.
        assertEquals(listOf("rest", "unread", "working-unread"), shownLeads(byState).sorted())
        assertNull(readStateBody(byState).working)
        assertEquals(listOf("rest", "unread", "waiting", "working-unread"), shownLeads(byProject).sorted())
    }

    @Test
    fun `keeps only the rows that wait or hold an unseen result for Only what needs me, in both groupings`() {
        val byState = select(showSessions, withShow(SidebarGrouping.State, SidebarShow.NeedsMe))
        val byProject = select(showSessions, withShow(SidebarGrouping.Project, SidebarShow.NeedsMe))

        assertEquals(listOf("unread", "working-unread"), shownLeads(byState).sorted())
        assertNull(readStateBody(byState).working)
        assertEquals(listOf("unread", "waiting", "working-unread"), shownLeads(byProject).sorted())
    }

    private val doneSessions = listOf(lone("gone-1", 0).markedDone(10), lone("gone-2", 1).markedDone(11), lone("idle", 2))

    @Test
    fun `leaves the Done shelf as it is for Hide working`() {
        val shelf = select(doneSessions, withShow(SidebarGrouping.State, SidebarShow.HideWorking).copy(doneShelfLimit = 10)).doneShelf

        assertEquals(listOf(2, true), listOf(shelf.count, shelf.open))
        assertEquals(listOf("gone-2", "gone-1"), leads(shelf.rows))
    }

    @Test
    fun `keeps a done group that still runs on the Done shelf for Hide working, whose pose is working`() {
        val view = select(
            listOf(lone("gone-busy", 0, SessionStatus.Busy).markedDone(10)),
            withShow(SidebarGrouping.State, SidebarShow.HideWorking).copy(doneShelfLimit = 10),
        )

        assertEquals(listOf("gone-busy"), leads(view.doneShelf.rows))
    }

    @Test
    fun `draws no Done shelf for Only what needs me`() {
        val view = select(doneSessions, withShow(SidebarGrouping.State, SidebarShow.NeedsMe).copy(doneShelfLimit = 10))

        assertEquals(DoneShelf(count = 0, open = false, rows = emptyList(), hiddenCount = 0), view.doneShelf)
    }

    @Test
    fun `leaves Waiting on you as it is, whichever choice is made`() {
        val entry = waitingEntry("waiting")

        for (show in listOf(SidebarShow.All, SidebarShow.HideWorking, SidebarShow.NeedsMe)) {
            val view = select(showSessions, withShow(SidebarGrouping.State, show).copy(waiting = listOf(entry)))

            assertEquals(listOf(entry), view.waiting?.rows)
        }
    }

    // Only the phone's: the wire's open strings can hold a value a newer client set.
    @Test
    fun `reads a grouping it does not know as By state`() {
        val view = select(showSessions, withShow(SidebarGrouping("byRunner"), SidebarShow.All))

        assertIs<SidebarBody.State>(view.body)
    }

    // sidebar-sections.test.ts: "the order".

    @Test
    fun `does not move a row when only a session's activity time changes, as it does while an agent streams`() {
        val sessions = listOf(lone("a", 0), lone("b", 1), lone("c", 2))
        val streaming = sessions.map { if (it.id == "a") it.copy(lastActivityAt = at(60)) else it }
        fun listOrders(sessions: List<Session>) = listOf(
            leads(readStateBody(select(sessions)).threads),
            readProjects(select(sessions, byProjectChoices)).flatMap { leads(it.rows) },
        )

        assertEquals(listOrders(sessions), listOrders(streaming))
        assertEquals(listOf("c", "b", "a"), listOrders(sessions)[0])
    }

    // sidebar-sections.test.ts: "the Snoozed shelf". Left out: "keeps the open row out of the
    // body when the open thread is snoozed", and the open row of "is folded at first" and of "is
    // kept by hideWorking and closed by needsMe".

    /** The session, snoozed at minute [snoozedAt] in `call-1`, until minute [until] or until news. */
    private fun Session.snoozed(snoozedAt: Int, until: Int? = null): Session =
        copy(snoozedAt = at(snoozedAt), snoozeId = "call-1", snoozedUntil = until?.let(::at))

    @Test
    fun `takes a snoozed row out of the body and into the shelf, in both groupings`() {
        val sessions = listOf(lone("awake", 0), lone("asleep", 1).snoozed(5), lone("busy", 2, SessionStatus.Busy))

        for (preferences in listOf(byState, byProject)) {
            val view = select(sessions, choices.copy(preferences = preferences.copy(snoozedOpen = true, workingOpen = true)))

            assertEquals(listOf("awake", "busy"), shownLeads(view).sorted())
            val shelf = view.snoozed!!
            assertEquals(listOf("asleep"), leads(shelf.rows))
            assertEquals(1, shelf.count)
        }
    }

    @Test
    fun `the Snoozed shelf is absent when no row is snoozed`() {
        assertNull(select(listOf(lone("a", 0))).snoozed)
    }

    @Test
    fun `orders the Snoozed shelf - the soonest wake first, then until news, the latest snoozed first, ties by key`() {
        val view = select(
            listOf(
                lone("news-old", 0).snoozed(5),
                lone("late", 1).snoozed(5, 200),
                lone("news-new", 2).snoozed(8),
                lone("soon-b", 3).snoozed(5, 100),
                lone("soon-a", 4).snoozed(5, 100),
            ),
            choices.copy(preferences = byState.copy(snoozedOpen = true)),
        )

        assertEquals(listOf("soon-a", "soon-b", "late", "news-new", "news-old"), leads(view.snoozed!!.rows))
    }

    @Test
    fun `the Snoozed shelf is folded at first, and then shows no row but counts them all`() {
        val sessions = listOf(lone("a", 0).snoozed(5), lone("b", 1).snoozed(5))

        assertEquals(SnoozedShelf(count = 2, open = false, rows = emptyList()), select(sessions).snoozed)
    }

    @Test
    fun `the Snoozed shelf is kept by hideWorking and closed by needsMe`() {
        val sessions = listOf(lone("a", 0).snoozed(5), lone("b", 1).snoozed(5))
        val open = byState.copy(snoozedOpen = true)

        assertEquals(listOf("a", "b"), leads(select(sessions, choices.copy(preferences = open.copy(show = SidebarShow.HideWorking))).snoozed!!.rows))
        assertNull(select(sessions, choices.copy(preferences = open.copy(show = SidebarShow.NeedsMe))).snoozed)
    }

    // session-presentation.test.ts: "Waiting on you".

    @Test
    fun `Waiting on you is not there when nothing waits`() {
        assertNull(select(listOf(lone("s-1", 0)), byProjectChoices).waiting)
    }

    @Test
    fun `Waiting on you shows the first 3 entries and counts the rest, or all of them when expanded`() {
        val entries = listOf("a", "b", "c", "d", "e").map(::waitingEntry)

        val collapsed = select(emptyList(), byProjectChoices.copy(waiting = entries)).waiting!!
        val expanded = select(emptyList(), byProjectChoices.copy(waiting = entries, expanded = this.collapsed.copy(waiting = true))).waiting!!

        assertEquals(listOf("a", "b", "c"), collapsed.rows.map { it.sessionId })
        assertEquals(2, collapsed.hiddenCount)
        assertFalse(collapsed.canCollapse)
        assertEquals(listOf(0, true, 5), listOf(expanded.hiddenCount, expanded.canCollapse, expanded.rows.size))
    }

    @Test
    fun `Waiting on you cannot collapse when expanded but the cap hides nothing`() {
        val entries = listOf("a", "b", "c").map(::waitingEntry)

        val view = select(emptyList(), byProjectChoices.copy(waiting = entries, expanded = collapsed.copy(waiting = true)))

        assertFalse(view.waiting!!.canCollapse)
    }

    // session-presentation.test.ts: "the project sections". Left out: "lists the project that
    // holds the draft first, even with no group, and no project last".

    /** Returns the leads of the rows each project shows, by project id (`none` for no project). */
    private fun listShown(view: SidebarView): Map<String, List<String>> =
        readProjects(view).associate { (it.projectId ?: "none") to leads(it.rows) }

    @Test
    fun `puts a group under its lead's project, and the groups of a deleted project or of none under no project, last`() {
        val view = select(
            listOf(
                lone("s-lead", 0).copy(workspaceId = "w-1"),
                lone("s-partner", 1).copy(workspaceId = "w-1", projectId = OPS_PROJECT.id),
                lone("s-gone", 5).copy(projectId = "p-deleted"),
                lone("s-none", 4).copy(projectId = null),
            ),
            byProjectChoices,
        )

        assertEquals(mapOf(WEBSHOP_PROJECT.id to listOf("s-lead"), "none" to listOf("s-gone", "s-none")), listShown(view))
        assertEquals(listOf(WEBSHOP_PROJECT.id, null), readProjects(view).map { it.projectId })
    }

    @Test
    fun `sorts a project's rows by when the group last started - a new partner does not move a group, a reopened one does`() {
        val sessions = listOf(
            lone("s-old", 0).copy(workspaceId = "w-old"),
            lone("s-new", 5),
            // Spawned after s-new started, but it is a partner of s-old, so s-old keeps its place.
            lone("s-partner", 9).copy(workspaceId = "w-old"),
        )
        val reopened = sessions.map { if (it.id == "s-partner") it.copy(reopenedAt = at(12)) else it }

        assertEquals(listOf("s-new", "s-old"), listShown(select(sessions, byProjectChoices))[WEBSHOP_PROJECT.id])
        assertEquals(listOf("s-old", "s-new"), listShown(select(reopened, byProjectChoices))[WEBSHOP_PROJECT.id])
    }

    // session-presentation.test.ts: "the cap". Left out: "adds the group that holds the open
    // session as a sixth, found in a partner too", and "cannot collapse when the open group is
    // the sixth and so the cap hides nothing".

    /** Returns [count] idle groups, the lead `s-<n>` started at minute `n`, so `s-0` is the oldest. */
    private fun buildIdle(count: Int): List<Session> = List(count) { lone("s-$it", it) }

    private fun firstSection(sessions: List<Session>, choices: SidebarChoices = byProjectChoices): ProjectSection =
        readProjects(select(sessions, choices))[0]

    @Test
    fun `shows 5 groups and counts the rest behind its more row`() {
        val section = firstSection(buildIdle(8))

        assertEquals(listOf("s-7", "s-6", "s-5", "s-4", "s-3"), leads(section.rows))
        assertEquals(3, section.hiddenCount)
    }

    @Test
    fun `picks and draws waiting groups first, then the rest, and a working group last, so it is the first the cap drops`() {
        val sessions = buildIdle(8).map {
            when (it.id) {
                "s-0" -> it.waiting("r-0")
                "s-1" -> it.copy(status = SessionStatus.Busy)
                else -> it
            }
        }

        assertEquals(listOf("s-0", "s-7", "s-6", "s-5", "s-4"), leads(firstSection(sessions).rows))
    }

    @Test
    fun `counts a working Agent session as working for its group`() {
        // The newest group would be picked first if it were idle.
        val sessions = (buildIdle(7) + agent("s-agent", SessionStatus.Busy).copy(createdAt = at(0)))
            .map { if (it.id == "s-6") it.copy(workspaceId = "w-1") else it }

        assertEquals(listOf("s-5", "s-4", "s-3", "s-2", "s-1"), leads(firstSection(sessions).rows))
    }

    @Test
    fun `shows every group of an expanded section, and caps the groups of no project too`() {
        val expanded = firstSection(buildIdle(8), byProjectChoices.copy(expanded = collapsed.copy(projectIds = setOf(WEBSHOP_PROJECT.id))))
        val none = firstSection(buildIdle(7).map { it.copy(projectId = null) })

        assertEquals(8, expanded.rows.size)
        assertEquals(0, expanded.hiddenCount)
        assertEquals(listOf(null, 2), listOf(none.projectId, none.hiddenCount))
    }

    private val expandWebshop = byProjectChoices.copy(expanded = collapsed.copy(projectIds = setOf(WEBSHOP_PROJECT.id)))

    @Test
    fun `can collapse once expanded, and not before`() {
        assertFalse(firstSection(buildIdle(8)).canCollapse)
        assertTrue(firstSection(buildIdle(8), expandWebshop).canCollapse)
    }

    @Test
    fun `cannot collapse a section the cap hides nothing of, expanded or not`() {
        assertFalse(firstSection(buildIdle(5), expandWebshop).canCollapse)
    }

    @Test
    fun `can collapse the groups of no project too`() {
        val section = firstSection(
            buildIdle(7).map { it.copy(projectId = null) },
            byProjectChoices.copy(expanded = collapsed.copy(projectIds = setOf(null))),
        )

        assertEquals(listOf(null, true), listOf(section.projectId, section.canCollapse))
    }

    @Test
    fun `counts every counted session that waits in a project, shown or hidden, and not a Done Thread's`() {
        val waitingTwo = buildIdle(8).map { if (it.id == "s-0" || it.id == "s-1") it.waiting("r-${it.id}") else it }
        val withAgent = (waitingTwo + agent("s-agent").waiting("r-agent").copy(createdAt = at(20)))
            .map { if (it.id == "s-3") it.copy(workspaceId = "w-1") else it }
        val withDoneWaiting = waitingTwo + listOf(
            lone("s-done", 30).markedDone(31).copy(workspaceId = "w-9").waiting("r-done"),
            lone("s-partner", 31).copy(workspaceId = "w-9"),
        )

        assertEquals(2, firstSection(waitingTwo).waitingCount)
        assertEquals(3, firstSection(withAgent).waitingCount)
        assertEquals(2, firstSection(withDoneWaiting).waitingCount)
    }

    // session-presentation.test.ts: "the rows". Left out: "say whether the Office seats the
    // session they open", and the open session of "open the session last open in the group".

    private val crew = listOf(
        thread("s-lead"),
        thread("s-second").copy(createdAt = at(2)),
        agent("s-review", SessionStatus.Busy).copy(role = "review"),
    )

    @Test
    fun `open the session last open in the group, else the lead`() {
        fun openIdOf(lastOpen: Map<String, String>) = firstSection(crew, byProjectChoices.copy(lastOpen = lastOpen)).rows[0].openId

        assertEquals("s-lead", openIdOf(emptyMap()))
        assertEquals("s-review", openIdOf(mapOf("workspace:w-1" to "s-review")))
        // A session no longer in the group is not opened.
        assertEquals("s-lead", openIdOf(mapOf("workspace:w-1" to "s-gone")))
    }

    @Test
    fun `unfold only a group of several sessions that the user unfolded`() {
        fun unfolded(sessions: List<Session>, keys: Set<String>) = firstSection(sessions, byProjectChoices.copy(unfolded = keys)).rows[0].unfolded

        assertTrue(unfolded(crew, setOf("workspace:w-1")))
        assertFalse(unfolded(crew, emptySet()))
        assertFalse(unfolded(listOf(thread("s-1")), setOf("workspace:w-1")))
    }

    // session-presentation.test.ts: "the lines of an unfolded row". Left out: "always draws the
    // open session, and leaves it out of the quiet count", and "folds the quiet sessions when the
    // open one is the only other line".

    /** Returns a working lead, [quiet] idle partners, then [extra]. */
    private fun buildRow(quiet: Int, extra: List<Session> = emptyList()): List<Session> =
        listOf(thread("s-lead", SessionStatus.Busy)) + List(quiet) { thread("s-q$it").copy(createdAt = at(it + 1)) } + extra

    /** Returns the lines the one group [sessions] draws once unfolded: session ids, then "quiet:n" for the folded line. */
    private fun listLines(sessions: List<Session>, quietShown: Boolean = false): List<String> {
        val view = select(
            sessions,
            byProjectChoices.copy(
                unfolded = setOf("workspace:w-1"),
                quietShown = if (quietShown) setOf("workspace:w-1") else emptySet(),
                doneShelfLimit = DONE_SHELF_LIMIT,
            ),
        )
        val row = readProjects(view).firstOrNull()?.rows?.first() ?: view.doneShelf.rows.first()
        return row.lines.map {
            when (it) {
                is SidebarLine.Member -> it.member.sessionId
                is SidebarLine.Quiet -> "quiet:${it.count}"
            }
        }
    }

    @Test
    fun `draws no lines for a row of one session`() {
        assertEquals(emptyList(), listLines(buildRow(0)))
    }

    @Test
    fun `draws one line per session in the group's order, lead first`() {
        val sessions = listOf(
            thread("s-lead", SessionStatus.Busy),
            agent("s-agent", SessionStatus.Busy),
            thread("s-partner", SessionStatus.Busy).copy(createdAt = at(2)),
        )

        assertEquals(listOf("s-lead", "s-agent", "s-partner"), listLines(sessions))
    }

    @Test
    fun `draws two quiet sessions as lines, and folds three or more into one`() {
        assertEquals(listOf("s-lead", "s-q0", "s-q1"), listLines(buildRow(2)))
        assertEquals(listOf("s-lead", "quiet:3"), listLines(buildRow(3)))
    }

    @Test
    fun `draws every line of a group whose sessions are all quiet, so the quiet line is never alone`() {
        val idle = buildRow(3).map { it.copy(status = SessionStatus.Idle) }
        val shelf = idle.mapIndexed { index, session -> session.markedDone(10 + index) }

        for (sessions in listOf(idle, shelf)) {
            assertEquals(listOf("s-lead", "s-q0", "s-q1", "s-q2"), listLines(sessions))
        }
    }

    @Test
    fun `counts a Done Thread and an ended Agent session among the quiet ones, and draws them once the quiet line is pressed`() {
        val sessions = buildRow(
            1,
            listOf(
                thread("s-done").copy(createdAt = at(5)).markedDone(30),
                agent("s-ended", SessionStatus.Exited).copy(exitedAt = at(6), createdAt = at(6)),
            ),
        )

        assertEquals(listOf("s-lead", "quiet:3"), listLines(sessions))
        assertEquals(listOf("s-lead", "s-q0", "s-done", "s-ended"), listLines(sessions, quietShown = true))
    }

    // session-presentation.test.ts: "the unread marks of the sidebar". With no open session, a row
    // is drawn unread by GroupRow.unread and a line by GroupMember.unread. Left out: "never marks
    // the open session, but an unread partner marks the open row".

    private fun Session.unread(): Session = copy(seenThroughAt = at(2), lastTurnEndedAt = at(3))

    /** Returns the one row [sessions] draw, unfolded. */
    private fun selectRow(sessions: List<Session>): SidebarRow =
        firstSection(sessions, byProjectChoices.copy(unfolded = setOf("workspace:w-1"))).rows[0]

    /** Returns the ids of the lines drawn unread. */
    private fun unreadLines(row: SidebarRow): List<String> =
        row.lines.filterIsInstance<SidebarLine.Member>().filter { it.member.unread }.map { it.member.sessionId }

    @Test
    fun `marks the row and the line of an unread session`() {
        val row = selectRow(listOf(thread("s-lead"), thread("s-partner").copy(createdAt = at(1)), thread("s-unread").copy(createdAt = at(1)).unread()))

        assertTrue(row.row.unread)
        assertEquals(listOf("s-unread"), unreadLines(row))
    }

    @Test
    fun `marks the line of an ended Agent session while the row still has a counted session`() {
        val row = selectRow(listOf(thread("s-lead"), agent("s-gone", SessionStatus.Exited).copy(exitedAt = at(5)).unread()))

        assertTrue(row.row.unread)
        assertEquals(listOf("s-gone"), unreadLines(row))
    }

    @Test
    fun `never marks a Done Thread, nor the row for it`() {
        val row = selectRow(listOf(thread("s-lead"), thread("s-done").markedDone(30).unread()))

        assertFalse(row.row.unread)
        assertEquals(emptyList(), unreadLines(row))
    }

    @Test
    fun `never folds an unread session into the quiet line`() {
        val quiet = List(3) { thread("s-q$it").copy(createdAt = at(it + 1)).let { session -> if (it == 1) session.unread() else session } }
        val row = selectRow(listOf(thread("s-lead", SessionStatus.Busy)) + quiet)

        assertTrue(row.lines.none { it is SidebarLine.Quiet })
        assertEquals(listOf("s-q1"), unreadLines(row))
    }

    // session-presentation.test.ts: "the Done shelf". Left out: "always shows the group that holds
    // the open session, closed or beyond the limit".

    @Test
    fun `holds a group once every Thread is Done and every Agent session has ended, and counts groups`() {
        fun lead(id: String, minute: Int) = lone(id, minute).copy(workspaceId = "w-$id")
        val sessions = listOf(
            // Done with its ended Agent session: on the shelf as one group of 3 sessions.
            lead("s-a", 0).markedDone(20),
            lone("s-a2", 1).copy(workspaceId = "w-s-a").markedDone(21),
            agent("s-agent", SessionStatus.Exited).copy(workspaceId = "w-s-a", createdAt = at(2)),
            // A partner is still live: the group stays in its project.
            lead("s-b", 3).markedDone(22),
            lone("s-b2", 4).copy(workspaceId = "w-s-b"),
            // A live Agent session keeps the group in its project too.
            lead("s-c", 5).markedDone(23),
            agent("s-c-agent", SessionStatus.Busy).copy(workspaceId = "w-s-c", createdAt = at(6)),
            // A lone Done Thread.
            lone("s-d", 7).markedDone(24),
        )

        val view = select(sessions, byProjectChoices.copy(doneShelfLimit = DONE_SHELF_LIMIT))

        assertEquals(2, view.doneShelf.count)
        assertEquals(listOf("s-d", "s-a"), leads(view.doneShelf.rows))
        val shelved = view.doneShelf.rows[1].row
        assertEquals(listOf(at(21), "A thread", listOf("s-a", "s-a2")), listOf(shelved.doneAt, shelved.title, shelved.threadIds))
        assertEquals(listOf("s-a", "s-a2", "s-agent"), shelved.members.map { it.sessionId })
        // s-c has a live Agent session at work, so it is drawn after s-b.
        assertEquals(listOf("s-b", "s-c"), listShown(view)[WEBSHOP_PROJECT.id])
    }

    @Test
    fun `lists no project that holds only done groups`() {
        assertEquals(emptyList(), readProjects(select(listOf(lone("s-1", 0).markedDone(9)), byProjectChoices)))
    }

    @Test
    fun `orders the groups by when they were done, newest first, ties by key`() {
        val sessions = listOf(lone("s-1", 0).markedDone(10), lone("s-2", 1).markedDone(30), lone("s-3", 2).markedDone(30))

        val rows = select(sessions, byProjectChoices.copy(doneShelfLimit = DONE_SHELF_LIMIT)).doneShelf.rows

        assertEquals(listOf("s-2", "s-3", "s-1"), leads(rows))
    }

    @Test
    fun `shows nothing while closed, and limit groups with the rest counted when open`() {
        val sessions = List(5) { lone("s-$it", it).markedDone(10 + it) }

        val closed = select(sessions, byProjectChoices).doneShelf
        val open = select(sessions, byProjectChoices.copy(doneShelfLimit = 2)).doneShelf

        assertEquals(DoneShelf(count = 5, open = false, rows = emptyList(), hiddenCount = 0), closed)
        assertEquals(listOf("s-4", "s-3"), leads(open.rows))
        assertEquals(3, open.hiddenCount)
    }
}

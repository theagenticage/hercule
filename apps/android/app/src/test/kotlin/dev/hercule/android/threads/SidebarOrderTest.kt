package dev.hercule.android.threads

import dev.hercule.android.office.AT
import dev.hercule.android.office.buildCommandRequest
import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionStatus
import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.SidebarShow
import dev.hercule.android.wire.UserSettings
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests [orderByTier], [filterRowsByShow] and [readSidebarPreferences]: the "orderByTier",
 * "filterRowsByShow" and "readSidebarPreferences" blocks of
 * packages/client-core/src/threads/sidebar-order.test.ts, copied case by case, but for
 * "keeps the open row whatever the choice": the port has no `openKey`, as the phone's Threads
 * tab has no open row. "keeps the order of the rows it keeps" is copied without it.
 *
 * Its "a row's attention" block is copied in [GroupRowTest]. Rows are described by
 * [prepareSessionPresentation] from sessions in no workspace, so each session is a row of its own.
 */
class SidebarOrderTest {
    /** Returns a time [minute] minutes after 09:00. */
    private fun at(minute: Int): Instant = AT + minute.minutes

    private val ask = buildCommandRequest("r-1", "git push")

    /** Returns a Thread in no workspace, so a group of its own, in webshop, created at [created] minutes. */
    private fun thread(id: String, created: Int, status: SessionStatus = SessionStatus.Idle): Session =
        buildSession(id, status = status, projectId = WEBSHOP_PROJECT.id, lastActivityAt = at(created)).copy(createdAt = at(created))

    /** The session, its agent having ended a turn at minute [ended], which the user saw through minute [seen]. */
    private fun Session.turn(ended: Int, seen: Int): Session = copy(lastTurnEndedAt = at(ended), seenThroughAt = at(seen))

    private fun Session.waiting(): Session = copy(openRequests = listOf(ask))

    private fun leads(rows: List<GroupRow>): List<String> = rows.map { it.leadId }

    @Test
    fun `orders waiting, then unread, then rest, then working`() {
        val rows = describeRows(
            listOf(
                thread("working", 4, SessionStatus.Busy),
                thread("rest", 3),
                thread("unread", 2).turn(5, 1),
                thread("waiting", 1).waiting(),
            ),
        )

        assertEquals(listOf("waiting", "unread", "rest", "working"), leads(orderByTier(rows)))
    }

    @Test
    fun `orders unread rows by their newest unseen turn end, whatever else happened`() {
        val rows = describeRows(
            listOf(thread("older", 9).turn(10, 1), thread("newer", 0).turn(20, 1), thread("middle", 5).turn(15, 1)),
        )

        assertEquals(listOf("newer", "middle", "older"), leads(orderByTier(rows)))
    }

    @Test
    fun `orders the other tiers by recency, from a start or from a turn end`() {
        val rows = describeRows(listOf(thread("started", 10), thread("ended-later", 0).turn(12, 12), thread("oldest", 1)))

        assertEquals(listOf("ended-later", "started", "oldest"), leads(orderByTier(rows)))
    }

    @Test
    fun `does not reorder rows when an agent streams, which moves only its activity time`() {
        val sessions = listOf(thread("a", 0), thread("b", 1), thread("c", 2))
        val before = leads(orderByTier(describeRows(sessions)))
        val streaming = sessions.map {
            if (it.id == "a") it.copy(status = SessionStatus.Busy, lastActivityAt = at(60)) else it
        }
        val after = leads(orderByTier(describeRows(streaming)))

        assertEquals(listOf("c", "b", "a"), before)
        assertEquals(listOf("c", "b", "a"), after)
    }

    @Test
    fun `breaks a tie by key, so the order never depends on the input order`() {
        val sessions = listOf(thread("b", 0), thread("a", 0), thread("c", 0))
        val forward = leads(orderByTier(describeRows(sessions)))
        val backward = leads(orderByTier(describeRows(sessions.reversed())))

        assertEquals(backward, forward)
        assertEquals(describeRows(sessions).sortedBy { it.key }.map { it.leadId }, forward)
    }

    @Test
    fun `returns the rows it was given, leaving the input as it was`() {
        val rows = describeRows(listOf(thread("a", 0), thread("b", 1, SessionStatus.Busy)))
        val copy = rows.toList()

        assertEquals(listOf("a", "b"), leads(orderByTier(rows)))
        assertEquals(copy, rows)
    }

    private val showRows = orderByTier(
        describeRows(
            listOf(
                thread("waiting", 1).waiting(),
                thread("unread", 2).turn(5, 1),
                thread("rest", 3),
                thread("working", 4, SessionStatus.Busy),
                thread("working-unread", 5, SessionStatus.Busy).turn(6, 1),
            ),
        ),
    )

    @Test
    fun `keeps every row for all`() {
        assertEquals(leads(showRows), leads(filterRowsByShow(showRows, SidebarShow.All)))
    }

    @Test
    fun `drops only working rows for hideWorking, and keeps a working row that is unread`() {
        assertEquals(
            listOf("rest", "unread", "waiting", "working-unread"),
            leads(filterRowsByShow(showRows, SidebarShow.HideWorking)).sorted(),
        )
    }

    @Test
    fun `keeps only waiting and unread rows for needsMe`() {
        assertEquals(listOf("unread", "waiting", "working-unread"), leads(filterRowsByShow(showRows, SidebarShow.NeedsMe)).sorted())
    }

    @Test
    fun `keeps the order of the rows it keeps`() {
        val kept = leads(filterRowsByShow(showRows, SidebarShow.NeedsMe))

        assertEquals(leads(showRows).filter { it in kept }, kept)
    }

    // Only the phone's: the wire's open strings can hold a value a newer client set.
    @Test
    fun `keeps every row for a Show value it does not know, as for all`() {
        assertEquals(leads(showRows), leads(filterRowsByShow(showRows, SidebarShow("starred"))))
    }

    @Test
    fun `reads each unset choice as its default`() {
        assertEquals(
            SidebarPreferences(SidebarGrouping.State, SidebarShow.All, workingOpen = false, snoozedOpen = false),
            readSidebarPreferences(UserSettings()),
        )
    }

    @Test
    fun `reads the explicit values, a false workingOpen included`() {
        val user = UserSettings(
            sidebarGrouping = SidebarGrouping.Project,
            sidebarShow = SidebarShow.NeedsMe,
            sidebarWorkingOpen = true,
            sidebarSnoozedOpen = true,
        )

        assertEquals(
            SidebarPreferences(SidebarGrouping.Project, SidebarShow.NeedsMe, workingOpen = true, snoozedOpen = true),
            readSidebarPreferences(user),
        )
        assertEquals(
            SidebarPreferences(SidebarGrouping.State, SidebarShow.HideWorking, workingOpen = false, snoozedOpen = false),
            readSidebarPreferences(UserSettings(sidebarShow = SidebarShow.HideWorking, sidebarWorkingOpen = false)),
        )
    }

    // Only the phone's: the wire's open strings can hold a value a newer client set.
    @Test
    fun `keeps a grouping or Show value it does not know as it is`() {
        val user = UserSettings(sidebarGrouping = SidebarGrouping("byRunner"), sidebarShow = SidebarShow("starred"))

        assertEquals(
            SidebarPreferences(SidebarGrouping("byRunner"), SidebarShow("starred"), workingOpen = false, snoozedOpen = false),
            readSidebarPreferences(user),
        )
    }
}

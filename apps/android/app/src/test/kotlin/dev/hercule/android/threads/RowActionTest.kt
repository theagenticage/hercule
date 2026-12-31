package dev.hercule.android.threads

import dev.hercule.android.office.AT
import dev.hercule.android.office.buildCommandRequest
import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionStatus
import dev.hercule.android.wire.ThreadDone
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.minutes
import org.junit.Test

/**
 * Tests [listRowActions], [pickRowSwipes] and [listThreadMenuActions] against the long-press
 * sheet's, the swipes' and the Thread screen's ⋮ menu's columns of the placement table: one case per row of the table, and the rule of the entries marked *
 * (Mark as unread is for the session the surface opens, while the user can mark it unread).
 */
class RowActionTest {
    private val done = ThreadDone(AT, "user")
    private val now = AT + 2.hours

    /** A Thread of workspace `w-1` whose turn ended at [AT] + 1 h, after the user last saw it at [AT]: it can be marked unread. */
    private fun seenThread(id: String): Session =
        buildSession(id).copy(workspaceId = "w-1", lastTurnEndedAt = AT + 1.hours, seenThroughAt = AT + 1.hours)

    /** A Thread of workspace `w-1` whose turn ended unseen: it reads unread, so it cannot be marked unread again. */
    private fun unreadThread(id: String): Session =
        buildSession(id).copy(workspaceId = "w-1", lastTurnEndedAt = AT + 1.hours, seenThroughAt = AT)

    private fun rowOf(vararg sessions: Session): GroupRow = describeRows(sessions.toList()).single()

    @Test
    fun `a live row with a Thread not yet Done offers Mark done, Pin, Mark as unread and Snooze`() {
        val row = rowOf(seenThread("s-1"))

        assertEquals(listOf(RowAction.MarkDone, RowAction.Pin, RowAction.MarkUnread("s-1"), RowAction.Snooze), listRowActions(row, "s-1", now))
    }

    @Test
    fun `a live row whose Threads are all Done while an Agent session runs offers Pin, Mark as unread and Snooze`() {
        val row = rowOf(
            buildSession("s-lead").copy(workspaceId = "w-1", done = done),
            buildSession("s-review", agentId = "a-1", kind = SessionKind.Agent, status = SessionStatus.Busy)
                .copy(workspaceId = "w-1", lastTurnEndedAt = AT + 1.hours, seenThroughAt = AT + 1.hours),
        )

        assertEquals(listOf(RowAction.Pin, RowAction.MarkUnread("s-review"), RowAction.Snooze), listRowActions(row, "s-review", now))
    }

    @Test
    fun `a waiting row offers Mark done, Pin and Mark as unread`() {
        val row = rowOf(seenThread("s-1").copy(openRequests = listOf(buildCommandRequest("r-1", "git push"))))

        assertEquals(listOf(RowAction.MarkDone, RowAction.Pin, RowAction.MarkUnread("s-1")), listRowActions(row, "s-1", now))
    }

    @Test
    fun `a snoozed row offers Mark done, Pin, Mark as unread and Unsnooze`() {
        val row = rowOf(seenThread("s-1").copy(snoozedAt = AT, snoozedUntil = now + 1.hours, snoozeId = "z-1"))

        assertEquals(listOf(RowAction.MarkDone, RowAction.Pin, RowAction.MarkUnread("s-1"), RowAction.Unsnooze), listRowActions(row, "s-1", now))
    }

    @Test
    fun `a row whose snooze has ended offers Snooze again`() {
        val row = rowOf(seenThread("s-1").copy(snoozedAt = AT, snoozedUntil = now - 1.minutes, snoozeId = "z-1"))

        assertEquals(listOf(RowAction.MarkDone, RowAction.Pin, RowAction.MarkUnread("s-1"), RowAction.Snooze), listRowActions(row, "s-1", now))
    }

    @Test
    fun `a row on the Done shelf offers Reopen and Archive…, even when its ended Agent session could be marked unread`() {
        val row = rowOf(
            buildSession("s-lead").copy(workspaceId = "w-1", done = done),
            buildSession("s-review", agentId = "a-1", kind = SessionKind.Agent, status = SessionStatus.Exited)
                .copy(workspaceId = "w-1", lastTurnEndedAt = AT + 1.hours, seenThroughAt = AT + 1.hours),
        )

        assertEquals(listOf(RowAction.Reopen, RowAction.Archive(blockReason = null)), listRowActions(row, "s-review", now))
    }

    @Test
    fun `a row on the Done shelf that works offers Archive… with why it cannot be archived`() {
        val row = rowOf(buildSession("s-1", title = "Ship v2.4", status = SessionStatus.Busy).copy(workspaceId = "w-1", done = done))

        assertEquals(
            listOf(RowAction.Reopen, RowAction.Archive("Ship v2.4 is working. Stop it first.")),
            listRowActions(row, "s-1", now),
        )
    }

    @Test
    fun `Mark as unread is left out while the session the surface opens reads unread, even when another could be marked`() {
        val row = rowOf(unreadThread("s-1"), seenThread("s-2"))

        assertEquals(listOf(RowAction.MarkDone, RowAction.Pin, RowAction.Snooze), listRowActions(row, "s-1", now))
        assertEquals(listOf(RowAction.MarkDone, RowAction.Pin, RowAction.MarkUnread("s-2"), RowAction.Snooze), listRowActions(row, "s-2", now))
    }

    @Test
    fun `a live row with a Thread not yet Done swipes left to Mark done and right to Snooze`() {
        val row = rowOf(seenThread("s-1"))

        assertEquals(RowSwipes(left = RowAction.MarkDone, right = RowAction.Snooze), pickRowSwipes(row, now))
    }

    @Test
    fun `a live row whose Threads are all Done while an Agent session runs swipes only right, to Snooze`() {
        val row = rowOf(
            buildSession("s-lead").copy(workspaceId = "w-1", done = done),
            buildSession("s-review", agentId = "a-1", kind = SessionKind.Agent, status = SessionStatus.Busy).copy(workspaceId = "w-1"),
        )

        assertEquals(RowSwipes(left = null, right = RowAction.Snooze), pickRowSwipes(row, now))
    }

    @Test
    fun `a waiting row swipes only left, to Mark done`() {
        val row = rowOf(seenThread("s-1").copy(openRequests = listOf(buildCommandRequest("r-1", "git push"))))

        assertEquals(RowSwipes(left = RowAction.MarkDone, right = null), pickRowSwipes(row, now))
    }

    @Test
    fun `a snoozed row swipes left to Mark done and right to Unsnooze`() {
        val row = rowOf(seenThread("s-1").copy(snoozedAt = AT, snoozedUntil = now + 1.hours, snoozeId = "z-1"))

        assertEquals(RowSwipes(left = RowAction.MarkDone, right = RowAction.Unsnooze), pickRowSwipes(row, now))
    }

    @Test
    fun `a row on the Done shelf swipes only left, to Reopen`() {
        val row = rowOf(buildSession("s-1").copy(workspaceId = "w-1", done = done))

        assertEquals(RowSwipes(left = RowAction.Reopen, right = null), pickRowSwipes(row, now))
    }

    @Test
    fun `the menu of a live row with a Thread not yet Done offers Mark done, Pin, Mark as unread, Snooze and Archive…`() {
        val session = seenThread("s-1")

        assertEquals(
            listOf(RowAction.MarkDone, RowAction.Pin, RowAction.MarkUnread("s-1"), RowAction.Snooze, RowAction.Archive(blockReason = null)),
            listThreadMenuActions(rowOf(session), session, now),
        )
    }

    @Test
    fun `the menu of a live row whose Threads are all Done while an Agent session runs offers Reopen, Pin, Mark as unread, Snooze and a blocked Archive…`() {
        val agent = buildSession("s-review", agentId = "a-1", kind = SessionKind.Agent, status = SessionStatus.Busy)
            .copy(workspaceId = "w-1", lastTurnEndedAt = AT + 1.hours, seenThroughAt = AT + 1.hours)
        val row = rowOf(buildSession("s-lead", title = "Ship v2.4").copy(workspaceId = "w-1", done = done), agent)

        assertEquals(
            listOf(RowAction.Reopen, RowAction.Pin, RowAction.MarkUnread("s-review"), RowAction.Snooze, RowAction.Archive("Ship v2.4 is working. Stop it first.")),
            listThreadMenuActions(row, agent, now),
        )
    }

    @Test
    fun `the menu of a waiting row offers Mark done, Pin, Mark as unread and Archive…`() {
        val session = seenThread("s-1").copy(openRequests = listOf(buildCommandRequest("r-1", "git push")))

        assertEquals(
            listOf(RowAction.MarkDone, RowAction.Pin, RowAction.MarkUnread("s-1"), RowAction.Archive(blockReason = null)),
            listThreadMenuActions(rowOf(session), session, now),
        )
    }

    @Test
    fun `the menu of a snoozed row offers Mark done, Pin, Mark as unread, Unsnooze and Archive…`() {
        val session = seenThread("s-1").copy(snoozedAt = AT, snoozedUntil = now + 1.hours, snoozeId = "z-1")

        assertEquals(
            listOf(RowAction.MarkDone, RowAction.Pin, RowAction.MarkUnread("s-1"), RowAction.Unsnooze, RowAction.Archive(blockReason = null)),
            listThreadMenuActions(rowOf(session), session, now),
        )
    }

    @Test
    fun `the menu of a row on the Done shelf offers Reopen, Mark as unread for its ended Agent session, and Archive…`() {
        val agent = buildSession("s-review", agentId = "a-1", kind = SessionKind.Agent, status = SessionStatus.Exited)
            .copy(workspaceId = "w-1", lastTurnEndedAt = AT + 1.hours, seenThroughAt = AT + 1.hours)
        val lead = buildSession("s-lead").copy(workspaceId = "w-1", done = done)
        val row = rowOf(lead, agent)

        assertEquals(listOf(RowAction.Reopen, RowAction.MarkUnread("s-review"), RowAction.Archive(blockReason = null)), listThreadMenuActions(row, agent, now))
        assertEquals(listOf(RowAction.Reopen, RowAction.Archive(blockReason = null)), listThreadMenuActions(row, lead, now))
    }

    @Test
    fun `the menu of a waiting row whose doneIds is empty offers Reopen in place of Mark done`() {
        val agent = buildSession("s-review", agentId = "a-1", kind = SessionKind.Agent, status = SessionStatus.Idle)
            .copy(workspaceId = "w-1", openRequests = listOf(buildCommandRequest("r-1", "git push")))
        val row = rowOf(buildSession("s-lead").copy(workspaceId = "w-1", done = done), agent)

        assertEquals(listOf(RowAction.Reopen, RowAction.Pin, RowAction.Archive(blockReason = null)), listThreadMenuActions(row, agent, now))
    }

    @Test
    fun `the menu leaves Mark as unread out while the session on screen reads unread`() {
        val session = unreadThread("s-1")

        assertEquals(
            listOf(RowAction.MarkDone, RowAction.Pin, RowAction.Snooze, RowAction.Archive(blockReason = null)),
            listThreadMenuActions(rowOf(session, seenThread("s-2")), session, now),
        )
    }

    @Test
    fun `a pinned row offers Unpin in place of Pin, in the sheet and the menu, and swipes as before`() {
        val session = unreadThread("s-1").copy(pinnedAt = AT)
        val row = rowOf(session)

        assertEquals(listOf(RowAction.MarkDone, RowAction.Unpin, RowAction.Snooze), listRowActions(row, "s-1", now))
        assertEquals(
            listOf(RowAction.MarkDone, RowAction.Unpin, RowAction.Snooze, RowAction.Archive(blockReason = null)),
            listThreadMenuActions(row, session, now),
        )
        assertEquals(RowSwipes(left = RowAction.MarkDone, right = RowAction.Snooze), pickRowSwipes(row, now))
    }
}

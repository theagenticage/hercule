package dev.hercule.android.threads

import dev.hercule.android.office.AT
import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionStatus
import dev.hercule.android.wire.ThreadDone
import kotlin.test.assertEquals
import org.junit.Test

/**
 * Tests [listRowActions] against the long-press sheet's column of the placement table in spec 18
 * §Threads, "Row actions", one case per kind of row that differs in Mark done and Reopen.
 */
class RowActionTest {
    private val done = ThreadDone(AT, "user")

    @Test
    fun `offers Mark done on a live row with a Thread not yet Done`() {
        val row = describeRows(listOf(buildSession("s-1"))).single()

        assertEquals(listOf(RowAction.MarkDone), listRowActions(row))
    }

    @Test
    fun `offers nothing on a live row whose Threads are all Done while an Agent session runs`() {
        val sessions = listOf(
            buildSession("s-lead").copy(workspaceId = "w-1", done = done),
            buildSession("s-review", agentId = "a-1", kind = SessionKind.Agent, status = SessionStatus.Busy).copy(workspaceId = "w-1"),
        )
        val row = describeRows(sessions).single()

        assertEquals(emptyList(), listRowActions(row))
    }

    @Test
    fun `offers Reopen on a row of the Done shelf`() {
        val row = describeRows(listOf(buildSession("s-1").copy(done = done))).single()

        assertEquals(listOf(RowAction.Reopen), listRowActions(row))
    }
}

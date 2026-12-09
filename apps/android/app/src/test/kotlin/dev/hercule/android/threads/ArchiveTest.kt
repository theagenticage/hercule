package dev.hercule.android.threads

import dev.hercule.android.office.AT
import dev.hercule.android.office.buildCommandRequest
import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionStatus
import dev.hercule.android.wire.ThreadDone
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests [findArchiveBlockReason], [planArchiveAll], [buildArchiveTitle] and [planArchiveCall]:
 * the cases of packages/client-core/src/threads/archive.test.ts, copied case by case. Of its
 * `archiveRows` block only the packing, the completion with the workspace's Threads, the
 * oversized first row and the notice are here; the workspace read and the archive call are
 * the caller's.
 */
class ArchiveTest {
    /** Returns the time [minute] minutes after 09:00. */
    private fun at(minute: Double): Instant = AT + minute.minutes

    /** Returns a Thread in no workspace, so a row of its own, marked Done at minute [doneMinute]. */
    private fun doneThread(id: String, doneMinute: Double, change: Session.() -> Session = { this }): Session =
        buildSession(id, title = "Thread $id", projectId = WEBSHOP_PROJECT.id)
            .copy(done = ThreadDone(at(doneMinute), "user"))
            .change()

    private fun describeRow(sessions: List<Session>): GroupRow = describeRows(sessions).first()

    @Test
    fun `blocks archiving rows with working or waiting sessions, and allows idle or exited ones`() {
        assertNull(findArchiveBlockReason(describeRow(listOf(doneThread("t-1", 5.0)))))
        assertNull(findArchiveBlockReason(describeRow(listOf(doneThread("t-1", 5.0) { copy(status = SessionStatus.Exited) }))))

        for (status in listOf(SessionStatus.Queued, SessionStatus.Starting, SessionStatus.Busy)) {
            val row = describeRow(listOf(doneThread("t-1", 5.0) { copy(title = "Ship v2.4", status = status) }))
            assertEquals("Ship v2.4 is working. Stop it first.", findArchiveBlockReason(row), status.toString())
        }

        val waiting = doneThread("t-1", 5.0) {
            copy(status = SessionStatus.Busy, openRequests = listOf(buildCommandRequest("r-1", "git push")))
        }
        assertNotNull(findArchiveBlockReason(describeRow(listOf(waiting))))
    }

    @Test
    fun `plans Done rows oldest first, skipping non-Done and working rows and keeping multi-thread rows together`() {
        val ordered = planArchiveAll(describeRows(listOf(doneThread("t-new", 30.0), doneThread("t-old", 10.0), doneThread("t-mid", 20.0))))
        assertEquals(listOf("t-old", "t-mid", "t-new"), ordered.rows.map { it.leadId })
        assertEquals(0 to 0, ordered.skippedWorking to ordered.leftOver)

        val open = buildSession("t-open", projectId = WEBSHOP_PROJECT.id)
        val filtered = planArchiveAll(describeRows(listOf(open, doneThread("t-1", 5.0))))
        assertEquals(listOf("t-1"), filtered.rows.map { it.leadId })
        assertEquals(0, filtered.skippedWorking)

        val skipped = planArchiveAll(
            describeRows(
                listOf(
                    doneThread("t-1", 5.0),
                    doneThread("t-busy", 6.0) { copy(status = SessionStatus.Busy) },
                    doneThread("t-queued", 7.0) { copy(status = SessionStatus.Queued) },
                ),
            ),
        )
        assertEquals(listOf("t-1"), skipped.rows.map { it.leadId })
        assertEquals(2, skipped.skippedWorking)

        val grouped = planArchiveAll(
            describeRows(
                listOf(
                    doneThread("t-1", 5.0) { copy(workspaceId = "w-1") },
                    doneThread("t-2", 6.0) { copy(workspaceId = "w-1", createdAt = at(1.0)) },
                ),
            ),
        )
        assertEquals(listOf(listOf("t-1", "t-2")), grouped.rows.map { it.threadIds })

        val allWorking = planArchiveAll(describeRows(listOf(doneThread("t-1", 5.0) { copy(status = SessionStatus.Busy) })))
        assertEquals(ArchivePlan(emptyList(), skippedWorking = 1, leftOver = 0), allWorking)
    }

    @Test
    fun `caps planArchiveAll at 500 threads across whole rows and formats archive confirmation titles`() {
        val older = List(498) { index -> doneThread("t-$index", 1 + index / 1000.0) }
        val big = listOf(
            doneThread("big-1", 50.0) { copy(workspaceId = "w-big") },
            doneThread("big-2", 50.0) { copy(workspaceId = "w-big", createdAt = at(1.0)) },
            doneThread("big-3", 50.0) { copy(workspaceId = "w-big", createdAt = at(2.0)) },
        )
        val newest = doneThread("t-newest", 60.0)
        // 498 Threads fit; the 3 of the big row would make 501, and the newest row waits behind it.
        val wholeRowCap = planArchiveAll(describeRows(older + big + newest))
        assertEquals(498, wholeRowCap.rows.size)
        assertEquals(2, wholeRowCap.leftOver)

        val exactCap = planArchiveAll(describeRows(List(501) { index -> doneThread("t-$index", index.toDouble()) }))
        assertEquals(500, exactCap.rows.size)
        assertEquals(1, exactCap.leftOver)
        assertEquals("t-499", exactCap.rows.last().leadId)

        assertEquals("Archive Ship v2.4?", buildArchiveTitle(listOf(describeRow(listOf(doneThread("t-1", 5.0) { copy(title = "Ship v2.4") })))))
        assertEquals("Archive 2 rows?", buildArchiveTitle(describeRows(listOf(doneThread("t-1", 5.0), doneThread("t-2", 6.0)))))
    }

    /** Returns the call [planArchiveCall] makes of [plan] and [workspaceThreads], failing the test when it makes none. */
    private fun ready(plan: ArchivePlan, workspaceThreads: List<Session>): ArchiveCall.Ready =
        assertIs<ArchiveCall.Ready>(planArchiveCall(plan, workspaceThreads))

    private fun plan(rows: List<GroupRow>, skippedWorking: Int = 0, leftOver: Int = 0) = ArchivePlan(rows, skippedWorking, leftOver)

    @Test
    fun `archives workspace-less rows as they are, completes workspace threads, and formats notices`() {
        assertEquals(
            ArchiveCall.Ready(listOf("t-11"), "Archived"),
            planArchiveCall(plan(listOf(describeRow(listOf(doneThread("t-11", 5.0))))), emptyList()),
        )

        val recent = doneThread("t-1", 20.0) { copy(workspaceId = "w-1") }
        val old = doneThread("t-2", 1.0) { copy(workspaceId = "w-1", createdAt = at(-1.0)) }
        assertEquals(listOf("t-1", "t-2"), ready(plan(listOf(describeRow(listOf(recent)))), listOf(old, recent)).sessionIds)

        val first = doneThread("t-11", 5.0) { copy(workspaceId = "w-1") }
        val second = doneThread("t-12", 6.0) { copy(workspaceId = "w-2") }
        val hidden = doneThread("t-13", 1.0) { copy(workspaceId = "w-2", createdAt = at(-1.0)) }
        val multi = ready(plan(describeRows(listOf(first, second))), listOf(first, second, hidden))
        assertEquals(listOf("t-11", "t-12", "t-13"), multi.sessionIds.sorted())
        assertEquals("Archived 2", multi.notice)

        val skippedNotice = ready(
            plan(describeRows(listOf(doneThread("t-11", 5.0), doneThread("t-12", 6.0))), skippedWorking = 2, leftOver = 1),
            emptyList(),
        )
        assertEquals("Archived 2. 2 working rows skipped. 1 row left.", skippedNotice.notice)
    }

    @Test
    fun `trims rows that exceed 500 threads after expansion`() {
        val fullPlanRows = planArchiveAll(
            describeRows(List(499) { index -> doneThread("t-$index", index.toDouble()) } + doneThread("t-w1", 600.0) { copy(workspaceId = "w-1") }),
        ).rows
        // The list holds one Thread of the last row, so the plan fits: 500. Its workspace holds a
        // second Thread the list did not hold, which makes 501.
        val extraHidden = doneThread("t-hidden", 1.0) { copy(workspaceId = "w-1", createdAt = at(-1.0)) }
        val trimmed = ready(plan(fullPlanRows), listOf(extraHidden))
        assertEquals(500, fullPlanRows.size)
        assertEquals(499, trimmed.sessionIds.size)
        assertEquals("Archived 499. 1 row left.", trimmed.notice)
    }

    @Test
    fun `fails when the first row exceeds 500 threads`() {
        val lead = doneThread("t-lead", 5.0) { copy(workspaceId = "w-1") }
        val hidden = List(500) { index -> doneThread("t-$index", 1.0) { copy(workspaceId = "w-1") } }
        assertEquals(ArchiveCall.TooLarge, planArchiveCall(plan(listOf(describeRow(listOf(lead)))), hidden))
    }
}

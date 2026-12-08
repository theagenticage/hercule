package dev.hercule.android.ui

import dev.hercule.android.office.MOSS_ID
import dev.hercule.android.office.buildCommandRequest
import dev.hercule.android.office.buildRunner
import dev.hercule.android.office.buildSession
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind
import kotlin.test.assertEquals
import org.junit.Test

/**
 * Tests [selectThreads], which keeps the Threads for the lists and the alerts, and
 * [StoreLists.countWaitingThreads], the Waiting on you badge on the tab bar and the back button.
 */
class StoreListsTest {
    /** Returns [session] waiting on the user to approve `git push`. */
    private fun markWaiting(session: Session): Session =
        session.copy(openRequests = listOf(buildCommandRequest("q-${session.id}", "git push")))

    private val sessions = listOf(
        markWaiting(buildSession("s-fix")),
        buildSession("s-idle"),
        // A Thread a run started is still a Thread.
        markWaiting(buildSession("s-from-run", runId = "run-1")),
        markWaiting(buildSession("s-agent", agentId = "ag-triage", kind = SessionKind.Agent)),
        markWaiting(buildSession("s-run", agentId = "ag-release", runId = "run-2", kind = SessionKind.Run)),
        markWaiting(buildSession("s-ada", agentId = "a-ada", conversationId = "c-ada", kind = SessionKind.Assistant)),
    )

    @Test
    fun `keeps the Threads, a Thread a run started among them, and leaves out every other kind`() {
        assertEquals(listOf("s-fix", "s-idle", "s-from-run"), selectThreads(sessions).map { it.id })
    }

    @Test
    fun `counts the waiting Threads only`() {
        val lists = StoreLists(
            selectThreads(sessions),
            assistants = emptyList(),
            currentSessions = emptyMap(),
            runners = listOf(buildRunner(MOSS_ID, "moss")),
            projects = emptyList(),
        )

        assertEquals(2, lists.countWaitingThreads())
    }
}

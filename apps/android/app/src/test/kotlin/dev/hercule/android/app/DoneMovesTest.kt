package dev.hercule.android.app

import dev.hercule.android.controller.ChangeOutcome
import dev.hercule.android.office.AT
import dev.hercule.android.office.buildSession
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.threads.RowAction
import dev.hercule.android.threads.describeRows
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.ThreadDone
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.time.Duration
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Test

/**
 * Tests [DoneMoves] in virtual time: the ids each move and its Undo send, the snackbar's texts,
 * how long a message shows, and which message replaces which.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class DoneMovesTest {
    /** One call the moves made: its name, its Threads, and the outcome a test completes. */
    private class Call(val name: String, val sessionIds: List<String>, val outcome: CompletableDeferred<ChangeOutcome>)

    private val calls = mutableListOf<Call>()

    private fun record(name: String, sessionIds: List<String>) = CompletableDeferred<ChangeOutcome>().also { calls += Call(name, sessionIds, it) }

    /** Returns moves whose calls are recorded in [calls] and never answer until a test says, with messages shown for [recommendTimeout]. */
    private fun TestScope.buildMoves(recommendTimeout: (Duration, Boolean) -> Duration = { base, _ -> base }) =
        DoneMoves(backgroundScope, { record("markDone", it) }, { record("reopen", it) }, recommendTimeout)

    private val done = ThreadDone(AT, "user")

    private fun buildThread(id: String): Session = buildSession(id).copy(workspaceId = "w-1")

    /** A live row of the Threads s-1, s-2 and s-3, of which s-2 is Done. */
    private val liveRow: GroupRow = describeRows(listOf(buildThread("s-1"), buildThread("s-2").copy(done = done), buildThread("s-3"))).single()

    /** A row of the Done shelf, of the Done Threads d-1 and d-2. */
    private val doneRow: GroupRow = describeRows(listOf(buildThread("d-1").copy(done = done), buildThread("d-2").copy(done = done))).single()

    /** A row of the one Thread s-1. */
    private val loneRow: GroupRow = describeRows(listOf(buildSession("s-1"))).single()

    private fun DoneMoves.readText(): String? = message.value?.text

    @Test
    fun `Mark done sends the row's Threads not yet Done and says so with Undo at once`() = runTest {
        val moves = buildMoves()

        moves.takeAction(liveRow, RowAction.MarkDone)

        assertEquals(listOf("markDone" to listOf("s-1", "s-3")), calls.map { it.name to it.sessionIds })
        assertEquals("Marked 2 done", moves.readText())
        assertEquals(DoneUndo(DoneMove.Reopen, listOf("s-1", "s-3")), moves.message.value?.undo)
    }

    @Test
    fun `Reopen sends every Thread of the row and says so with Undo at once`() = runTest {
        val moves = buildMoves()

        moves.takeAction(doneRow, RowAction.Reopen)

        assertEquals(listOf("reopen" to listOf("d-1", "d-2")), calls.map { it.name to it.sessionIds })
        assertEquals("Reopened 2", moves.readText())
        assertEquals(DoneUndo(DoneMove.MarkDone, listOf("d-1", "d-2")), moves.message.value?.undo)
    }

    @Test
    fun `a move on one Thread says so without a count`() = runTest {
        val moves = buildMoves()

        moves.takeAction(loneRow, RowAction.MarkDone)
        val markedDone = moves.readText()
        moves.takeAction(loneRow, RowAction.Reopen)

        assertEquals("Marked done" to "Reopened", markedDone to moves.readText())
    }

    @Test
    fun `Undo reverses exactly the move's Threads before the move is answered, and shows nothing when it works`() = runTest {
        val moves = buildMoves()
        moves.takeAction(liveRow, RowAction.MarkDone)

        moves.undo(checkNotNull(moves.message.value))
        assertNull(moves.message.value)
        calls.forEach { it.outcome.complete(ChangeOutcome.Worked) }
        runCurrent()

        assertEquals(listOf("markDone" to listOf("s-1", "s-3"), "reopen" to listOf("s-1", "s-3")), calls.map { it.name to it.sessionIds })
        assertNull(moves.message.value)
    }

    @Test
    fun `a second Undo of the same message sends nothing`() = runTest {
        val moves = buildMoves()
        moves.takeAction(loneRow, RowAction.MarkDone)
        val message = checkNotNull(moves.message.value)

        moves.undo(message)
        moves.undo(message)

        assertEquals(listOf("markDone", "reopen"), calls.map { it.name })
    }

    @Test
    fun `an Undo of a message that timed out sends nothing`() = runTest {
        val moves = buildMoves()
        moves.takeAction(loneRow, RowAction.MarkDone)
        val message = checkNotNull(moves.message.value)
        advanceTimeBy(5.seconds)
        runCurrent()

        moves.undo(message)

        assertEquals(listOf("markDone"), calls.map { it.name })
    }

    @Test
    fun `an Undo of a message a newer move replaced sends nothing and leaves the newer one showing`() = runTest {
        val moves = buildMoves()
        moves.takeAction(loneRow, RowAction.MarkDone)
        val replaced = checkNotNull(moves.message.value)
        moves.takeAction(doneRow, RowAction.Reopen)

        moves.undo(replaced)

        assertEquals(listOf("markDone", "reopen"), calls.map { it.name })
        assertEquals("Reopened 2", moves.readText())
    }

    @Test
    fun `a failed move replaces its own message with why, and no Undo`() = runTest {
        val moves = buildMoves()
        moves.takeAction(loneRow, RowAction.MarkDone)

        calls.single().outcome.complete(ChangeOutcome.Failed("The controller is down."))
        runCurrent()

        assertEquals("Couldn't mark the thread done: The controller is down.", moves.readText())
        assertNull(moves.message.value?.undo)
    }

    @Test
    fun `a failed Reopen of several Threads says why`() = runTest {
        val moves = buildMoves()
        moves.takeAction(doneRow, RowAction.Reopen)

        calls.single().outcome.complete(ChangeOutcome.Failed("The controller is down."))
        runCurrent()

        assertEquals("Couldn't reopen 2 threads: The controller is down.", moves.readText())
    }

    @Test
    fun `a failed Undo of a Reopen says why`() = runTest {
        val moves = buildMoves()
        moves.takeAction(doneRow, RowAction.Reopen)
        moves.undo(checkNotNull(moves.message.value))

        calls.last().outcome.complete(ChangeOutcome.Failed("The controller is down."))
        runCurrent()

        assertEquals("Couldn't mark 2 threads done: The controller is down.", moves.readText())
    }

    @Test
    fun `a failed Undo of a Mark done says why`() = runTest {
        val moves = buildMoves()
        moves.takeAction(loneRow, RowAction.MarkDone)
        moves.undo(checkNotNull(moves.message.value))

        calls.last().outcome.complete(ChangeOutcome.Failed("The controller is down."))
        runCurrent()

        assertEquals("Couldn't reopen the thread: The controller is down.", moves.readText())
    }

    @Test
    fun `a message closes after 5 seconds`() = runTest {
        val moves = buildMoves()
        moves.takeAction(loneRow, RowAction.MarkDone)

        advanceTimeBy(4_999.milliseconds)
        val beforeTimeout = moves.readText()
        advanceTimeBy(1.milliseconds)
        runCurrent()

        assertEquals("Marked done", beforeTimeout)
        assertNull(moves.message.value)
    }

    @Test
    fun `a message with Undo shows as long as the accessibility settings ask`() = runTest {
        val moves = buildMoves { base, hasUndo -> if (hasUndo) base * 4 else base }
        moves.takeAction(loneRow, RowAction.MarkDone)

        advanceTimeBy(19_999.milliseconds)
        val beforeTimeout = moves.readText()
        advanceTimeBy(1.milliseconds)
        runCurrent()

        assertEquals("Marked done", beforeTimeout)
        assertNull(moves.message.value)
    }

    @Test
    fun `an older move's failure waits behind a newer move's Undo, then shows for its own full time`() = runTest {
        val moves = buildMoves()
        moves.takeAction(loneRow, RowAction.MarkDone)
        advanceTimeBy(1.seconds)
        moves.takeAction(doneRow, RowAction.Reopen)

        calls.first().outcome.complete(ChangeOutcome.Failed("The controller is down."))
        advanceTimeBy(4.seconds)
        val whileUndoShows = moves.readText()
        advanceTimeBy(1.seconds)
        runCurrent()
        val onceUndoClosed = moves.readText()
        advanceTimeBy(4_999.milliseconds)
        val beforeOwnTimeout = moves.readText()
        advanceTimeBy(1.milliseconds)
        runCurrent()

        assertEquals("Reopened 2", whileUndoShows)
        assertEquals("Couldn't mark the thread done: The controller is down.", onceUndoClosed)
        assertEquals(onceUndoClosed, beforeOwnTimeout)
        assertNull(moves.message.value)
    }

    @Test
    fun `a failure waiting behind an Undo shows once that Undo is used`() = runTest {
        val moves = buildMoves()
        moves.takeAction(loneRow, RowAction.MarkDone)
        moves.takeAction(doneRow, RowAction.Reopen)
        calls.first().outcome.complete(ChangeOutcome.Failed("The controller is down."))
        runCurrent()

        moves.undo(checkNotNull(moves.message.value))

        assertEquals("Couldn't mark the thread done: The controller is down.", moves.readText())
    }

    @Test
    fun `a newer move replaces a failure`() = runTest {
        val moves = buildMoves()
        moves.takeAction(loneRow, RowAction.MarkDone)
        calls.single().outcome.complete(ChangeOutcome.Failed("The controller is down."))
        runCurrent()

        moves.takeAction(doneRow, RowAction.Reopen)

        assertEquals("Reopened 2", moves.readText())
    }
}

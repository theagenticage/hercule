package dev.hercule.android.app

import dev.hercule.android.controller.ArchiveOutcome
import dev.hercule.android.controller.ChangeOutcome
import dev.hercule.android.controller.describeCallFailure
import dev.hercule.android.controller.isCallFailure
import dev.hercule.android.threads.ArchivePlan
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.threads.RowAction
import dev.hercule.android.threads.RowChange
import dev.hercule.android.threads.SnoozeUntil
import dev.hercule.android.wire.SettingsState
import kotlin.time.Duration
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** A move on whether Threads are Done: mark them Done, or reopen them. */
enum class DoneMove { MarkDone, Reopen }

/** The move an Undo makes: [move] on exactly the Threads [sessionIds] of the move it reverses. */
data class DoneUndo(val move: DoneMove, val sessionIds: List<String>)

/**
 * One message of the app's snackbar: its [text], and the [undo] it offers, or null for none, as
 * a failure has none. Two messages are never equal, even with the same text, so a newer one
 * always replaces the one showing.
 */
class SnackbarMessage(val text: String, val undo: DoneUndo?)

/**
 * Runs the row actions (Mark done, Reopen, Mark as unread, Snooze, Unsnooze, Pin, Unpin and
 * Archive) and the Undo of the first two, and holds the app's one snackbar, which says what they did ([message]).
 * The phone's form of the desktop's `DoneMovesProvider` and its toast store
 * (apps/desktop/src/renderer/app/done-moves.tsx, done-toast-store.ts), with the failures of its
 * `useMarkUnread`, `useSnooze` and `useTogglePin` (mark-unread.ts, snooze.ts, pin.ts) and the settings read of its
 * `ArchiveDialog` (archive-dialog.tsx).
 *
 * There is one for each signed-in [ControllerClient], made with its store and dropped with it, so
 * signing out drops a pending Undo and no Undo ever runs through another sign-in's store. It
 * waits for each call's answer itself, in [scope], so a failure still shows after the screen that
 * asked for the change has gone. Each call lays its change over the sessions and queues the call.
 *
 * - A Done move ([takeAction] with Mark done or Reopen) shows its snackbar at once, with Undo,
 *   while its call is on its way.
 * - Mark as unread, Snooze, Unsnooze, Pin and Unpin show nothing when they work.
 * - [archive] shows nothing until it is answered, then its notice, with no Undo.
 * - [undo] reverses exactly the move's Threads in one call, queued after the move's, so it works
 *   before the move is answered. It shows nothing unless it fails, and only the message showing
 *   can be undone.
 * - A failed call shows why, with no Undo. It replaces the message showing, except another move's
 *   Undo, which it never takes away: it waits until that message closes, then shows.
 * - A message shows for 5 s, or for as long as [recommendTimeout] asks given those 5 s and whether
 *   it offers Undo; a message that waited gets its full time once it shows.
 *
 * [markUnread] returns null, and sends nothing, while an earlier mark of the session is pending.
 */
class RowActions(
    private val scope: CoroutineScope,
    private val markDone: (sessionIds: List<String>) -> Deferred<ChangeOutcome>,
    private val reopen: (sessionIds: List<String>) -> Deferred<ChangeOutcome>,
    private val markUnread: (sessionId: String) -> Deferred<ChangeOutcome>?,
    private val snooze: (sessionIds: List<String>, until: Instant?) -> Deferred<ChangeOutcome>,
    private val unsnooze: (sessionIds: List<String>) -> Deferred<ChangeOutcome>,
    private val pin: (sessionIds: List<String>) -> Deferred<ChangeOutcome>,
    private val unpin: (sessionIds: List<String>) -> Deferred<ChangeOutcome>,
    private val archiveRows: (plan: ArchivePlan) -> Deferred<ArchiveOutcome>,
    private val readSettings: suspend () -> SettingsState,
    private val recommendTimeout: (base: Duration, hasUndo: Boolean) -> Duration,
) {
    // Guards [shown], [heldFailures] and [timeout]: moves arrive from the screens, and answers
    // from [scope].
    private val lock = Any()
    private val shown = MutableStateFlow<SnackbarMessage?>(null)
    private val heldFailures = ArrayDeque<SnackbarMessage>()
    private var timeout: Job? = null

    /** The message the snackbar shows, or null when it shows none. */
    val message: StateFlow<SnackbarMessage?> = shown.asStateFlow()

    /**
     * Makes [change] on [row] as it is now: Mark done sends its [GroupRow.doneIds], Reopen its
     * [GroupRow.threadIds], Mark as unread its one session, a snooze or Unsnooze its counted
     * sessions, and Pin or Unpin its [GroupRow.threadIds]. Returns the outcome of the call it sent, or null when it sent none.
     */
    fun takeAction(row: GroupRow, change: RowChange): Deferred<ChangeOutcome>? {
        val counted = row.members.filter { it.counted }.map { it.sessionId }
        return when (change) {
            RowAction.MarkDone -> move(DoneMove.MarkDone, row.doneIds)
            RowAction.Reopen -> move(DoneMove.Reopen, row.threadIds)
            is RowAction.MarkUnread -> markUnread(change.sessionId)?.also { reportFailure("Couldn't mark as unread", it, own = null) }
            is SnoozeUntil -> snooze(counted, change.until).also { reportFailure("Couldn't snooze", it, own = null) }
            RowAction.Unsnooze -> unsnooze(counted).also { reportFailure("Couldn't unsnooze", it, own = null) }
            RowAction.Pin -> pin(row.threadIds).also { reportFailure("Couldn't pin", it, own = null) }
            RowAction.Unpin -> unpin(row.threadIds).also { reportFailure("Couldn't unpin", it, own = null) }
        }
    }

    /** Archives the rows of [plan], and once it is answered shows its notice, such as "Archived 12", or "Couldn't archive: …". */
    fun archive(plan: ArchivePlan) {
        val outcome = archiveRows(plan)
        scope.launch {
            when (val answered = outcome.await()) {
                is ArchiveOutcome.Archived -> synchronized(lock) { show(SnackbarMessage(answered.notice, undo = null)) }
                is ChangeOutcome.Failed -> showFailure("Couldn't archive: ${answered.message}", own = null)
            }
        }
    }

    /**
     * Returns how many days the controller keeps an archived workspace that nobody uses
     * (`workspace.archivedTtlDays`, 7 when unset), which the Archive confirmation states, or null
     * when the settings could not be read: it then shows "Couldn't archive: …", and no
     * confirmation is to open.
     */
    suspend fun readArchiveKeptDays(): Int? = try {
        readSettings().controller.workspaceArchivedTtlDays ?: DEFAULT_KEPT_DAYS
    } catch (e: Exception) {
        if (!isCallFailure(e)) throw e
        showFailure("Couldn't archive: ${describeCallFailure(e)}", own = null)
        null
    }

    /**
     * Closes [message] and makes its Undo, if [message] still shows. A message that has timed
     * out, been replaced or been undone already sends nothing, so one Undo is sent at most once.
     * Call it only for a message whose [SnackbarMessage.undo] is set.
     */
    fun undo(message: SnackbarMessage) {
        val undo = checkNotNull(message.undo)
        val claimed = synchronized(lock) { (shown.value === message).also { if (it) close(message) } }
        if (!claimed) return
        reportFailure(describeDoneFailure(undo.move, undo.sessionIds.size), send(undo.move, undo.sessionIds), own = null)
    }

    /** Makes [move] on [sessionIds], shows its message with the Undo that reverses it, and returns the call's outcome. */
    private fun move(move: DoneMove, sessionIds: List<String>): Deferred<ChangeOutcome> {
        val outcome = send(move, sessionIds)
        val reverse = if (move == DoneMove.MarkDone) DoneMove.Reopen else DoneMove.MarkDone
        val message = SnackbarMessage(describeDoneMove(move, sessionIds.size), DoneUndo(reverse, sessionIds))
        synchronized(lock) { show(message) }
        reportFailure(describeDoneFailure(move, sessionIds.size), outcome, own = message)
        return outcome
    }

    private fun send(move: DoneMove, sessionIds: List<String>): Deferred<ChangeOutcome> = when (move) {
        DoneMove.MarkDone -> markDone(sessionIds)
        DoneMove.Reopen -> reopen(sessionIds)
    }

    /**
     * Waits for [outcome], and when it failed, shows why: [failureStart], then the controller's
     * message. [own] is the message the call showed, which its failure replaces; an Undo and the
     * changes other than the Done moves showed none.
     */
    private fun reportFailure(failureStart: String, outcome: Deferred<ChangeOutcome>, own: SnackbarMessage?) {
        scope.launch {
            val failed = outcome.await() as? ChangeOutcome.Failed ?: return@launch
            showFailure("$failureStart: ${failed.message}", own)
        }
    }

    /**
     * Shows the failure [text] with no Undo in place of the message showing, unless that one is
     * another move's Undo: then it waits until that message closes. [own] is the message the failed
     * call showed, if any.
     */
    private fun showFailure(text: String, own: SnackbarMessage?) {
        val failure = SnackbarMessage(text, undo = null)
        synchronized(lock) {
            val current = shown.value
            if (current?.undo != null && current !== own) heldFailures.addLast(failure) else show(failure)
        }
    }

    /** Shows [message] in place of the one showing, for its full time. Call it holding [lock]. */
    private fun show(message: SnackbarMessage) {
        shown.value = message
        timeout?.cancel()
        val shownFor = recommendTimeout(SHOWN_FOR, message.undo != null)
        timeout = scope.launch {
            delay(shownFor)
            synchronized(lock) { close(message) }
        }
    }

    /** Closes [message] if it is the one showing, and shows the oldest failure held back, if any. Call it holding [lock]. */
    private fun close(message: SnackbarMessage) {
        if (shown.value !== message) return
        val next = heldFailures.removeFirstOrNull()
        if (next != null) {
            show(next)
        } else {
            timeout?.cancel()
            shown.value = null
        }
    }

    private companion object {
        /** How long a message shows when the accessibility settings ask for no more. */
        val SHOWN_FOR = 5.seconds

        /** How many days the controller keeps an archived workspace when its settings do not say: the controller's default. */
        const val DEFAULT_KEPT_DAYS = 7
    }
}

/** Returns the message of a move on [count] Threads that was sent: "Marked done", "Marked 3 done", "Reopened" or "Reopened 3". */
private fun describeDoneMove(move: DoneMove, count: Int): String = when (move) {
    DoneMove.MarkDone -> if (count == 1) "Marked done" else "Marked $count done"
    DoneMove.Reopen -> if (count == 1) "Reopened" else "Reopened $count"
}

/** Returns the start of the message of a move on [count] Threads that failed: "Couldn't mark the thread done", "Couldn't reopen 3 threads". */
private fun describeDoneFailure(move: DoneMove, count: Int): String {
    val threads = if (count == 1) "the thread" else "$count threads"
    return when (move) {
        DoneMove.MarkDone -> "Couldn't mark $threads done"
        DoneMove.Reopen -> "Couldn't reopen $threads"
    }
}

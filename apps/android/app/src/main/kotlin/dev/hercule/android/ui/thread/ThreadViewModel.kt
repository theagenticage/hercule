package dev.hercule.android.ui.thread

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.hercule.android.app.ControllerClient
import dev.hercule.android.controller.ChangeOutcome
import dev.hercule.android.controller.ControllerStore
import dev.hercule.android.markdown.DocumentKey
import dev.hercule.android.office.OfficeFace
import dev.hercule.android.office.decideThreadPose
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.threads.MessageSender
import dev.hercule.android.threads.RowAction
import dev.hercule.android.threads.RowChange
import dev.hercule.android.threads.decideMarkSeenThrough
import dev.hercule.android.threads.describeSender
import dev.hercule.android.threads.findResumeBlockedReason
import dev.hercule.android.threads.listThreadMenuActions
import dev.hercule.android.ui.AnsweredRequests
import dev.hercule.android.ui.CallFailures
import dev.hercule.android.ui.STOP_AFTER_MILLIS
import dev.hercule.android.ui.StoreLists
import dev.hercule.android.ui.markdown.MessageAuthor
import dev.hercule.android.ui.markdown.MessageDocuments
import dev.hercule.android.ui.markdown.ParsedMessage
import dev.hercule.android.ui.markdown.buildDocumentKey
import dev.hercule.android.ui.observeLists
import dev.hercule.android.ui.readFromClient
import dev.hercule.android.ui.throttleToFrames
import dev.hercule.android.ui.tickEveryMinute
import dev.hercule.android.wire.ApprovalDecision
import dev.hercule.android.wire.AttentionTarget
import dev.hercule.android.wire.QuestionAnswers
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionInputPayload
import dev.hercule.android.wire.SessionKind
import java.time.ZoneId
import kotlin.coroutines.cancellation.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

/** Holds the state of the thread whose session is [sessionId], and sends its answers and messages. */
class ThreadViewModel(
    private val client: StateFlow<ControllerClient?>,
    private val sessionId: String,
    /** Where [state] is worked out; tests pass a dispatcher on their virtual clock, so the frame throttle waits virtual frames. */
    private val dispatcher: CoroutineDispatcher = Dispatchers.Default,
) : ViewModel() {
    /** The failures of the calls this screen makes, for the screen to show. */
    val calls = CallFailures()

    private val answered = AnsweredRequests()

    // The visit's: a new one starts when the screen comes back after another screen was over it.
    private var seen = SeenTracker()

    /** The thread, or null while it has not been read. See [observeThreadState]. */
    val state: StateFlow<ThreadUiState?> = client
        .readFromClient { observeThreadState(it.store, sessionId, answered.ids).flowOn(dispatcher) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_AFTER_MILLIS), null)

    /** Answers the approval Request [requestId] with [decision], unless it is answered already. */
    fun decide(requestId: String, decision: ApprovalDecision) {
        answered.launchAnswer(calls, viewModelScope, client.value, requestId) {
            it.respondToApprovalRequest(sessionId, requestId, decision)
        }
    }

    /** Answers the question Request [requestId] with [answers], unless it is answered already. */
    fun answer(requestId: String, answers: QuestionAnswers) {
        answered.launchAnswer(calls, viewModelScope, client.value, requestId) {
            it.respondToQuestion(sessionId, requestId, answers)
        }
    }

    /**
     * Reports attention to the thread now and every 45 seconds, until the returned job is
     * cancelled, so the things its Task links and the pull requests of its branches are read
     * again at their source, even when the thread is archived. Start it while the screen is
     * in front, and cancel it when it is not.
     */
    fun startAttentionReports(): Job = viewModelScope.launch {
        repeatAttentionReports { client.value?.api?.reportAttention(AttentionTarget("thread", sessionId)) }
    }

    /**
     * Marks the thread's session seen while it is drawn ([SeenTracker] over
     * [ThreadUiState.seenThrough]), until the returned job is cancelled. Start it while the
     * screen is in front, and cancel it when it is not.
     */
    fun startMarkingSeen(): Job {
        val tracker = seen
        return viewModelScope.launch {
            tracker.follow(state.map { it?.seenThrough }) { client.value?.store?.markSeen(sessionId, it) }
        }
    }

    /**
     * Ends the visit to the screen, when the screen closes or another screen opens over it: the
     * next visit marks the session seen again, even through the point written in this one, and
     * an unread latch ends. The app going to the background ends no visit.
     */
    fun endVisit() {
        seen = SeenTracker()
    }

    /**
     * Makes [change] on [row], the row that holds the session, as the ⋮ menu asks. Mark as unread
     * latches the visit's [SeenTracker] as the mark is queued, in the same step on the main
     * thread, so no seen write can come between them; the screen then marks nothing seen for the
     * rest of the visit, unless the mark fails. A mark that is not sent, because an earlier one
     * is still pending, leaves the latch as it is.
     */
    fun takeAction(row: GroupRow, change: RowChange) {
        val rowActions = client.value?.rowActions ?: return
        val outcome = rowActions.takeAction(row, change)
        if (change !is RowAction.MarkUnread || outcome == null) return
        val tracker = seen
        val mark = tracker.latch()
        viewModelScope.launch { if (outcome.await() is ChangeOutcome.Failed) tracker.release(mark) }
    }

    /** Sends [text] to the thread's session, and calls [onFailure] when it was not sent. */
    fun send(text: String, onFailure: () -> Unit) {
        calls.launchCall(viewModelScope, client.value, onFailure) { it.sendSessionInput(sessionId, SessionInputPayload(text)) }
    }
}

/** How often a screen in front reports attention again, as the desktop and web apps do. */
internal const val ATTENTION_RENEW_INTERVAL_MILLIS = 45_000L

/**
 * Calls [report] now and every [ATTENTION_RENEW_INTERVAL_MILLIS] until the coroutine is
 * cancelled. A report that fails in any way, a reply that does not decode included, is
 * dropped without a word: it only asks for fresher data, the screen already shows what is
 * stored, and the next report asks again. Cancellation still ends the loop.
 */
internal suspend fun repeatAttentionReports(report: suspend () -> Unit): Nothing {
    while (true) {
        try {
            report()
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: Exception) {
        }
        delay(ATTENTION_RENEW_INTERVAL_MILLIS)
    }
}

/**
 * Reads the parsed markdown of each message of [blocks], the newest first, from [documents], and
 * returns it by block key. A message with no document ready yet is left out, and its row parses
 * it itself.
 */
internal fun readThreadDocuments(documents: MessageDocuments, sessionId: String, blocks: List<ThreadBlock>): Map<String, ParsedMessage> {
    documents.startPass()
    val parsed = HashMap<String, ParsedMessage>()
    val kept = HashSet<DocumentKey>()
    for (block in blocks.asReversed()) {
        val (author, text, writing) = when (block) {
            is AgentBlock -> if (block.text.isEmpty()) continue else Triple(MessageAuthor.Agent, block.text, block.open)
            is UserBlock -> Triple(if (block.senderSessionId == null) MessageAuthor.User else MessageAuthor.AnotherAgent, block.text, false)
            else -> continue
        }
        kept += buildDocumentKey(sessionId, block.key, author)
        documents.read(sessionId, block.key, author, text, writing)?.let { parsed[block.key] = it }
    }
    documents.finishPass(sessionId, kept)
    return parsed
}

/**
 * Decides how each bubble of [blocks] that another session's agent sent shows its sender, by
 * sender session id. A sender's session comes from [lists] when they hold it, so a title that
 * changes shows at once, and otherwise from [senderSessions], which holds the sessions read
 * once for this. A sender found in neither is [MessageSender.Unread], and its caller reads it.
 * A sender the store lists, a Thread or an Agent session, links to its Thread screen.
 */
internal fun decideMessageSenders(blocks: List<ThreadBlock>, lists: StoreLists, senderSessions: Map<String, Session?>): Map<String, MessageSender> {
    val senders = HashMap<String, MessageSender>()
    for (block in blocks) {
        val senderSessionId = (block as? UserBlock)?.senderSessionId ?: continue
        if (senderSessionId in senders) continue
        val listed = lists.sessions.find { it.id == senderSessionId }
        val session = listed ?: lists.currentSessions.values.find { it.id == senderSessionId }
        senders[senderSessionId] = when {
            session != null -> MessageSender.Agent(describeSender(senderSessionId, session, lists.assistants, opensAsThread = listed != null))
            senderSessionId in senderSessions ->
                MessageSender.Agent(describeSender(senderSessionId, senderSessions[senderSessionId], lists.assistants, opensAsThread = false))
            else -> MessageSender.Unread
        }
    }
    return senders
}

/**
 * Returns the state of the thread whose session is [sessionId], kept current from [store] while
 * the flow is collected. Its session is the one [ControllerStore.presentation] lists, or, once it
 * has left that list, the one [ControllerStore.observeKeptSession] keeps: its own read, the
 * list's last copy standing in until that read answers. The listed session, the badge and the sessions a sender is looked
 * up in come from one presentation, so a Request never shows beside a badge that does not count
 * it. It holds null until the store has read the lists, prepared its presentation and read the
 * session.
 * [answeredRequestIds] holds the Requests answered from the screen, as [AnsweredRequests.ids]
 * does.
 *
 * The bar is drawn as soon as the lists are read: until the transcript has been read too, the
 * state has no blocks, so a long transcript does not keep the whole screen blank.
 *
 * It runs on its collector's dispatcher, and [ThreadViewModel] collects it on
 * [Dispatchers.Default], so everything is worked out off the main thread: the blocks, and the
 * markdown of each message, which [MessageDocuments] parses, the newest first. The transcript
 * is read at most once a frame ([throttleToFrames]), so a burst of tokens builds one state, and
 * no token waits longer than a frame.
 */
internal fun observeThreadState(store: ControllerStore, sessionId: String, answeredRequestIds: Flow<Set<String>>): Flow<ThreadUiState?> =
    channelFlow {
        val blockBuilder = ThreadBlockBuilder()
        val documents = MessageDocuments(store.documentCache, this)
        // A session that left the store's list while open, such as one archived elsewhere, is
        // read on its own while it is not listed.
        launch {
            store.presentation
                .map { presentation -> presentation != null && presentation.sessions.none { it.id == sessionId } }
                .distinctUntilChanged()
                .collectLatest { unlisted -> if (unlisted) store.observeSession(sessionId).collect {} }
        }
        // The presentation with the session to draw. A listed session is taken from that same
        // presentation, so its record, the badge and the senders' sessions are one snapshot. Once
        // it has left the list, the store's kept copy stands in: its own read or, until that
        // answers, the list's last copy, each with its pending changes. Only a Thread or an
        // Agent session opens here. The row that holds it is looked up only when the
        // presentation changes, never per streamed token.
        val presented = combine(store.presentation, store.observeKeptSession(sessionId)) { presentation, kept ->
            val session = presentation?.sessions?.find { it.id == sessionId } ?: kept
            val row = presentation?.groupRows?.find { row -> row.members.any { it.sessionId == sessionId } }
            Triple(presentation, session?.takeIf { it.kind == SessionKind.Thread || it.kind == SessionKind.Agent }, row)
        }
        combine(
            combine(store.observeLists(), store.senderSessions, presented, ::Triple),
            store.observeTranscript(sessionId).throttleToFrames(),
            tickEveryMinute(),
            answeredRequestIds,
            documents.parsed,
        ) { (lists, senderSessions, presented), transcript, now, answeredIds, _ ->
            val (presentation, session, row) = presented
            if (lists == null || presentation == null || session == null) return@combine null
            val runner = lists.runners.find { it.id == session.runnerId }
            val blocks = transcript?.let { blockBuilder.build(it.rows, session.openRequests, it.tails) }.orEmpty()
            // The lists give the assistants, runners and projects; the sessions are the presentation's.
            val senders = decideMessageSenders(blocks, lists.copy(sessions = presentation.sessions), senderSessions)
            senders.forEach { (senderSessionId, sender) -> if (sender == MessageSender.Unread) store.readSenderSession(senderSessionId) }
            ThreadUiState(
                kind = session.kind,
                title = session.title,
                face = OfficeFace(session.id, decideThreadPose(session, runner), isAssistant = false),
                projectName = lists.projects.find { it.id == session.projectId }?.name,
                blocks = blocks,
                openRequest = session.openRequests.firstOrNull(),
                openRequestAnswered = session.openRequests.firstOrNull()?.requestId in answeredIds,
                waitingCount = presentation.waitingSessions.size,
                resumeBlockedReason = findResumeBlockedReason(session),
                now = now,
                zone = ZoneId.systemDefault(),
                documents = readThreadDocuments(documents, sessionId, blocks),
                documentCache = store.documentCache,
                sessionId = sessionId,
                senders = senders,
                seenThrough = decideMarkSeenThrough(session),
                row = row,
                menuActions = row?.let { listThreadMenuActions(it, session, now) }.orEmpty(),
            )
        }.collect { send(it) }
    }

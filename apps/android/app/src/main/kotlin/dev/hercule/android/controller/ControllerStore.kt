package dev.hercule.android.controller

import dev.hercule.android.markdown.DocumentCache
import dev.hercule.android.threads.ArchiveCall
import dev.hercule.android.threads.ArchivePlan
import dev.hercule.android.threads.SessionPresentation
import dev.hercule.android.threads.planArchiveCall
import dev.hercule.android.threads.prepareSessionPresentation
import dev.hercule.android.wire.Assistant
import dev.hercule.android.wire.ConversationMessage
import dev.hercule.android.wire.Invalidate
import dev.hercule.android.wire.InvalidateKind
import dev.hercule.android.wire.Project
import dev.hercule.android.wire.HarnessEvent
import dev.hercule.android.wire.Runner
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionArchived
import dev.hercule.android.wire.TapItem
import dev.hercule.android.wire.ThreadDone
import dev.hercule.android.wire.TranscriptRow
import dev.hercule.android.wire.WireJson
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.time.Clock
import kotlin.time.Duration.Companion.days
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ProducerScope
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.channelFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.getAndUpdate
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.mapNotNull
import kotlinx.coroutines.flow.onCompletion
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.JsonElement

/** A thread's transcript as the screens draw it: the stored rows, and the streaming tails. */
data class ThreadTranscript(
    /** The rows held, ordered by position. */
    val rows: List<TranscriptRow>,
    /** For each assistant message still streaming, the text no row holds yet, by item id. */
    val tails: Map<String, String>,
)

/**
 * The app's in-memory view of the controller, shared by the screens and the background
 * service. Each list is null until its first read answers, so "not read yet" and "empty" look
 * different.
 *
 * The lists are read again when the live connection reports a change, following the topics
 * the desktop app uses:
 *
 * - `session`: [sessions], when the push names a session in no conversation (or names
 *   nothing, which means everything); an assistant's current session, when the push names a
 *   session of the assistant's main conversation. A push that names a session without saying
 *   its conversation re-reads both, for every assistant. Every push but a counts-only one
 *   ([Invalidate.countsOnly]) re-reads [liveSessions] while a screen collects it.
 * - `assistant`: the assistants.
 * - `runner`: the runners.
 * - Projects have no topic, so they are read each time the connection comes up: changes made
 *   while it was down would otherwise go unseen.
 *
 * Pushes that arrive while a read is running are merged into one read after it.
 *
 * A read that fails keeps what the list held, is reported in [readFailures] when it is one of
 * the lists [StoreList] names, and is written to [log] with the controller's error code and
 * message, never with the body of its answer.
 */
class ControllerStore(
    private val api: ControllerApi,
    private val live: LiveConnection,
    private val scope: CoroutineScope,
    private val log: (String) -> Unit = {},
) {
    private val sessionReads = MutableStateFlow(SessionReads(list = null, records = emptyMap(), changes = emptyList()))
    private val mutableCurrentAssistantSessions = MutableStateFlow<Map<String, Session?>>(emptyMap())
    private val mutableAssistants = MutableStateFlow<List<Assistant>?>(null)
    private val mutableRunners = MutableStateFlow<List<Runner>?>(null)
    private val mutableProjects = MutableStateFlow<List<Project>?>(null)
    private val mutableSenderSessions = MutableStateFlow<Map<String, Session?>>(emptyMap())
    private val mutableReadFailures = MutableStateFlow<Map<StoreList, String>>(emptyMap())
    private val mutableLiveSessions = MutableStateFlow<List<Session>?>(null)

    // Set by each `session` push, and taken by the read of [liveSessions] that follows it.
    private val liveSessionsStale = AtomicBoolean(false)

    // Keeps the reads of [liveSessions] one at a time, so an older read never lands last.
    private val liveSessionsLock = Mutex()

    /**
     * The Threads and the Agent sessions, as the desktop sidebar reads them: not the archived
     * ones, nor the Threads marked Done before [doneSince], with the pending changes of
     * sessions ([markDone] and the others) laid over them, so an [archive] answered leaves
     * its Threads out at once. Read [Session.kind] to keep the Threads alone.
     */
    val sessions: StateFlow<List<Session>?> = sessionReads
        .map { reads -> reads.list?.let { applyPendingChanges(it.value, reads.changes) } }
        .stateIn(scope, SharingStarted.Eagerly, null)

    /**
     * Each assistant's current session: the newest session of its main conversation, by
     * assistant id. An assistant is absent until its session is read, and null when its
     * conversation has no session yet.
     */
    val currentAssistantSessions: StateFlow<Map<String, Session?>> = mutableCurrentAssistantSessions.asStateFlow()

    /** Every assistant. */
    val assistants: StateFlow<List<Assistant>?> = mutableAssistants.asStateFlow()

    /** Every runner. */
    val runners: StateFlow<List<Runner>?> = mutableRunners.asStateFlow()

    /** Every project. */
    val projects: StateFlow<List<Project>?> = mutableProjects.asStateFlow()

    /**
     * Every session that has not exited, of every kind and on every runner
     * ([ControllerApi.listLiveSessions]), for the runners' capacity lines. Unlike the other
     * lists, it is read only while collected: once per burst of `session` pushes while a screen
     * collects it, and once when a screen starts collecting it after a push it missed. So the
     * app makes no read for it while the Office is not on screen, and a screen that comes back
     * draws the last read at once, then the new one.
     */
    val liveSessions: StateFlow<List<Session>?> = mutableLiveSessions.asStateFlow()

    /**
     * The lists whose latest read failed, each with the sentence that tells the user why
     * ([describeReadFailure]). A list that fails keeps what it held, so a failure leaves a
     * screen empty only while that list has never been read. A list leaves the map when a read
     * of it succeeds, and when [retryFailedReads] reads it again.
     */
    val readFailures: StateFlow<Map<StoreList, String>> = mutableReadFailures.asStateFlow()

    /**
     * Why the live connection's latest attempt to connect failed ([LiveConnection.failure]).
     * Until a connection comes up, no list is read at all, so no read can fail: this is what a
     * screen that has nothing yet shows instead.
     */
    val connectionFailure: StateFlow<String?> = live.failure

    /**
     * The presentation of [sessions] ([prepareSessionPresentation]), the one result the Threads
     * tab and the Office are to read, so they agree on what exists and what each session is doing. It
     * is null until [sessions], [projects] and [runners] have all been read.
     *
     * It is prepared from those three lists alone because the presentation depends on nothing
     * else: not on the assistants, nor on a session's streamed text. Each list is a
     * [StateFlow], which emits nothing when a re-read stores a list equal to the one it holds,
     * so while this flow is collected it is prepared again only when one of the three changes.
     *
     * The preparation runs in this store's scope, which [dev.hercule.android.app.ControllerClient]
     * puts on `Dispatchers.Default`, never on a collector's thread: [stateIn] runs the upstream
     * in the scope it is given. It is shared like the store's other flows, while collected and
     * for 5 s after, so a screen that comes back quickly finds it prepared; a collector after
     * that prepares it once again.
     */
    val presentation: StateFlow<SessionPresentation?> =
        combine(sessions, projects, runners) { sessions, projects, runners ->
            if (sessions == null || projects == null || runners == null) null else prepareSessionPresentation(sessions, projects, runners)
        }.stateIn(scope, SharingStarted.WhileSubscribed(KEEP_ALIVE_MILLIS), null)

    /**
     * The sessions [readSenderSession] read, by session id: null for one that could not be
     * read. A session is absent until its read answers.
     */
    val senderSessions: StateFlow<Map<String, Session?>> = mutableSenderSessions.asStateFlow()

    /**
     * The time before which a Thread marked Done leaves [sessions]: 14 days before this store
     * first reads them. Reading every Thread ever grew without bound. It is fixed for the life
     * of the store, as the desktop fixes it per client, so the Threads marked Done while the
     * app runs stay listed instead of dropping out under the user. The next sign-in makes a
     * new store and a fresh cutoff.
     */
    private val doneSince by lazy { Clock.System.now() - DONE_THREAD_WINDOW }

    /** The parsed documents of the messages the screens draw, kept while this store lives. */
    val documentCache = DocumentCache()

    private val conversationMessageFlows = ConcurrentHashMap<String, StateFlow<List<ConversationMessage>?>>()
    private val sessionFlows = ConcurrentHashMap<String, StateFlow<Session?>>()
    private val transcriptFlows = ConcurrentHashMap<String, StateFlow<ThreadTranscript?>>()
    private val runningTurnFlows = ConcurrentHashMap<String, StateFlow<ThreadTranscript?>>()

    // The ids of the sessions [readSenderSession] has started to read, so each is read once.
    private val senderSessionReads = ConcurrentHashMap.newKeySet<String>()

    // Holds the writes ([markSeen] and the changes of sessions) to one at a time, in call order.
    private val writes = Mutex()

    // The number of the reads of sessions ([sessions] and [observeSession]) started so far, so
    // a pending change can tell the reads that started after its answer.
    private val readsStarted = AtomicLong()

    // How to read each list again: hands a read to the list's follower, so it runs after the
    // read in progress, never beside it, and cannot land after a newer one.
    private val listRereads = ConcurrentHashMap<StoreList, () -> Unit>()

    // The re-read queues of the coroutines following the `session` topic: an answered change
    // puts its sessions on each, to be read again as a push naming them would have them.
    private val sessionFollowers = ConcurrentHashMap.newKeySet<Channel<Invalidate>>()

    // The session push and the assistants push are followed by two coroutines, and both read
    // assistants' current sessions. This lock makes "is this read still the newest one, and is
    // its assistant still there?" and the write that follows one step. It is never held
    // across a read.
    private val currentSessionLock = Any()
    private var lastSessionRead = 0L

    // For each assistant, the number of the newest read of its current session that started.
    private val newestSessionReads = HashMap<String, Long>()

    // For each read of an assistant's current session in flight, by its number: the last
    // activity counts-only pushes wrote while it ran, by session id. The read may have been
    // answered before those times, so they are laid over its result. Each map lives only as
    // long as its read.
    private val activityDuringSessionReads = HashMap<Long, MutableMap<String, Instant>>()

    /**
     * Subscribes to the topics above and starts the live connection. Call it once. The first
     * push of every subscription names nothing, so it triggers the first read of every list.
     */
    fun start() {
        scope.launch { followInvalidates("session", StoreList.Sessions) { rereadSessions(it) } }
        scope.launch { followInvalidates("assistant", StoreList.Assistants) { rereadAssistants() } }
        scope.launch {
            followInvalidates("runner", StoreList.Runners) { readList(StoreList.Runners) { api.listRunners() }?.let { mutableRunners.value = it } }
        }
        scope.launch { followProjects() }
        scope.launch { followLiveSessions() }
        live.start()
    }

    /**
     * Reads every list in [readFailures] again, through its follower, as a push naming
     * everything would, and takes the lists out of [readFailures] until their reads answer.
     * When the live connection's latest attempt failed ([connectionFailure]), it also ends the
     * connection's wait, so the next attempt starts at once ([LiveConnection.retryNow]).
     */
    fun retryFailedReads() {
        if (live.failure.value != null) live.retryNow()
        val failed = mutableReadFailures.getAndUpdate { emptyMap() }
        for (list in failed.keys) listRereads[list]?.invoke()
    }

    /**
     * Reads session [sessionId] into [senderSessions], for naming the agent that sent a message
     * into a thread, unless it was read before. A session no list holds is read this way: a
     * step session, an Agent's session, or an assistant's earlier session.
     *
     * Each session is read at most once while this store lives, which is while its client is
     * signed in. A read that fails stores null and is not made again, so a sender that cannot
     * be read costs one request. The name comes from the session's title, Agent and
     * conversation, so no push reads it again; a title that changes later shows only where the
     * session is in a list.
     */
    fun readSenderSession(sessionId: String) {
        if (!senderSessionReads.add(sessionId)) return
        scope.launch {
            val session = readOrNull("session $sessionId") { api.readSession(sessionId) }
            mutableSenderSessions.update { it + (sessionId to session) }
        }
    }

    /**
     * Tells the controller the user has seen session [sessionId] through [seenThroughAt]
     * (`session.markSeen`). The write runs in this store's scope, so it goes out even when the
     * screen that asked for it has gone, as on the desktop: the user did see the session.
     *
     * Writes run one at a time, in the order they were asked for, with the changes of sessions
     * ([markUnread] and the others), so a later point never overtakes an earlier one and a mark
     * as unread follows the seen mark before it. A write that fails is dropped and shows
     * nothing, which is the desktop's rule: the next turn that ends writes again. The new mark
     * reaches [sessions] through the controller's `session` push, as every other change of a
     * session does.
     */
    fun markSeen(sessionId: String, seenThroughAt: Instant) {
        // Started undispatched, so the write queues on the lock, which is fair, before this
        // returns: the writes keep the order of the calls.
        scope.launch(start = CoroutineStart.UNDISPATCHED) {
            writes.withLock {
                try {
                    api.markSeen(sessionId, seenThroughAt)
                } catch (e: Exception) {
                    if (!isCallFailure(e)) throw e
                }
            }
        }
    }

    /** Marks the Threads [sessionIds] Done (`session.markDone`), as [change] says. */
    fun markDone(sessionIds: List<String>): Deferred<ChangeOutcome> {
        val done = ThreadDone(Clock.System.now(), by = "user")
        return change(sessionIds, PatchedFields.Done, { it.copy(done = done) }) { api.markDone(sessionIds) }
    }

    /** Reopens the Done Threads [sessionIds] (`session.reopen`), as [change] says. */
    fun reopen(sessionIds: List<String>): Deferred<ChangeOutcome> {
        val at = Clock.System.now()
        return change(sessionIds, PatchedFields.Done, { it.copy(done = null, reopenedAt = at) }) { api.reopen(sessionIds) }
    }

    /**
     * Marks [session] unread (`session.markUnread`), as [change] says: until the controller's
     * answer is read, it shows seen through 1 ms before its last turn ended. Call it only while
     * [dev.hercule.android.threads.canMarkUnread] holds. Returns null, and sends nothing, while
     * an earlier mark of the session is pending, as the desktop does.
     */
    fun markUnread(session: Session): Deferred<ChangeOutcome>? {
        val seenThroughAt = checkNotNull(session.lastTurnEndedAt) - 1.milliseconds
        val ids = listOf(session.id)
        val token = Any()
        var added = false
        sessionReads.update { reads ->
            added = reads.changes.none { it.sessionId == session.id && it.fields == PatchedFields.Seen }
            if (added) reads.add(ids, PatchedFields.Seen, token) { it.copy(seenThroughAt = seenThroughAt) } else reads
        }
        return if (added) send(token, ids) { api.markUnread(session.id) } else null
    }

    /**
     * Snoozes the sessions [sessionIds] until [until], or until they have news when it is null
     * (`session.snooze`), as [change] says. Until the controller's answer is read, they share a
     * snooze id of their own.
     */
    fun snooze(sessionIds: List<String>, until: Instant?): Deferred<ChangeOutcome> {
        val at = Clock.System.now()
        val snoozeId = "pending-${UUID.randomUUID()}"
        return change(sessionIds, PatchedFields.Snooze, { it.copy(snoozedAt = at, snoozedUntil = until, snoozeId = snoozeId) }) {
            api.snooze(sessionIds, until)
        }
    }

    /** Ends the snooze of the sessions [sessionIds] (`session.unsnooze`), as [change] says. */
    fun unsnooze(sessionIds: List<String>): Deferred<ChangeOutcome> =
        change(sessionIds, PatchedFields.Snooze, { it.copy(snoozedAt = null, snoozedUntil = null, snoozeId = null) }) {
            api.unsnooze(sessionIds)
        }

    /** Pins the Threads [sessionIds] (`session.pin`), as [change] says. */
    fun pin(sessionIds: List<String>): Deferred<ChangeOutcome> {
        val at = Clock.System.now()
        return change(sessionIds, PatchedFields.Pin, { it.copy(pinnedAt = at) }) { api.pin(sessionIds) }
    }

    /** Unpins the Threads [sessionIds] (`session.unpin`), as [change] says. */
    fun unpin(sessionIds: List<String>): Deferred<ChangeOutcome> =
        change(sessionIds, PatchedFields.Pin, { it.copy(pinnedAt = null) }) { api.unpin(sessionIds) }

    /**
     * Archives the rows of [plan] (`session.archive`), with every unarchived Thread of their
     * workspaces the list does not hold, as [planArchiveCall] packs them into one call. The
     * workspaces' Threads are read, and the call sent, in the queue of [send], so a change asked
     * for later never overtakes the archive. Returns the notice the archive ends with, or why it
     * failed: the read or the call refused, or a first row too large for one call.
     *
     * Nothing shows before the controller answers, because it can refuse. At the answer, an
     * answered change marks the sent Threads archived, so they leave [sessions] at once, and a
     * record of one shows it archived; it retires as [send] says.
     */
    fun archive(plan: ArchivePlan): Deferred<ArchiveOutcome> =
        // Started undispatched, so the call queues on the lock before this returns.
        scope.async(start = CoroutineStart.UNDISPATCHED) {
            val call = writes.withLock {
                try {
                    // A Thread with no workspace is a row of its own, so there is nothing to read for it.
                    val workspaceIds = plan.rows.mapNotNull { it.workspaceId }.distinct()
                    val call = planArchiveCall(plan, api.listUnarchivedWorkspaceThreads(workspaceIds))
                    if (call is ArchiveCall.Ready) api.archive(call.sessionIds)
                    call
                } catch (e: Exception) {
                    if (!isCallFailure(e)) throw e
                    return@async ChangeOutcome.Failed(describeCallFailure(e))
                }
            }
            when (call) {
                ArchiveCall.TooLarge -> ChangeOutcome.Failed(ArchiveCall.TooLarge.MESSAGE)
                is ArchiveCall.Ready -> {
                    val archived = SessionArchived(Clock.System.now(), by = "user")
                    val token = Any()
                    sessionReads.update { it.add(call.sessionIds, PatchedFields.Archived, token) { session -> session.copy(archived = archived) } }
                    retireOnceRead(token, call.sessionIds)
                    ArchiveOutcome.Archived(call.notice)
                }
            }
        }

    /**
     * Lays [patch] over the sessions [sessionIds] at once, as a pending change of [fields]
     * ([SessionReads.add]), and then makes [call] as [send] says.
     */
    private fun change(
        sessionIds: List<String>,
        fields: PatchedFields,
        patch: (Session) -> Session,
        call: suspend () -> Unit,
    ): Deferred<ChangeOutcome> {
        val token = Any()
        sessionReads.update { it.add(sessionIds, fields, token, patch) }
        return send(token, sessionIds, call)
    }

    /**
     * Makes [call], the call of the pending change [token] of the sessions [sessionIds], in this
     * store's scope, so it goes out even when the screen that asked for it has gone. Returns
     * how the call ended.
     *
     * The call waits behind every write asked for before it ([markSeen] included), so an Undo
     * follows its move. A call that fails removes the change at once. Once the call is answered,
     * its sessions are read again, and the change stays until it retires
     * ([SessionReads.retire]) or for 15 s, whichever ends first. A read that fails does not
     * count. The change goes with the read that retires it in one step, so no moment shows the
     * old session without it.
     */
    private fun send(token: Any, sessionIds: List<String>, call: suspend () -> Unit): Deferred<ChangeOutcome> =
        // Started undispatched, so the call queues on the lock before this returns.
        scope.async(start = CoroutineStart.UNDISPATCHED) {
            val outcome = writes.withLock {
                try {
                    call()
                    ChangeOutcome.Worked
                } catch (e: Exception) {
                    if (!isCallFailure(e)) throw e
                    ChangeOutcome.Failed(describeCallFailure(e))
                }
            }
            if (outcome is ChangeOutcome.Failed) removeChange(token) else retireOnceRead(token, sessionIds)
            outcome
        }

    /**
     * Marks the pending change [token] of the sessions [sessionIds] answered, and reads them
     * again, so it retires ([SessionReads.retire]) once read after the answer, or 15 s after it.
     */
    private fun retireOnceRead(token: Any, sessionIds: List<String>) {
        val answeredAfterRead = readsStarted.get()
        sessionReads.update { reads ->
            reads.copy(changes = reads.changes.map { if (it.token == token) it.copy(answeredAfterRead = answeredAfterRead) else it }).retire()
        }
        val reread = Invalidate(sessionIds, InvalidateKind.Updated, sessionIds.associateWith { null })
        sessionFollowers.forEach { it.trySend(reread) }
        scope.launch {
            delay(PENDING_CHANGE_LIFETIME)
            removeChange(token)
        }
    }

    /** Removes the pending changes [token] added. Those that replaced them stay. */
    private fun removeChange(token: Any) =
        sessionReads.update { reads -> reads.copy(changes = reads.changes.filterNot { it.token == token }) }

    /**
     * Returns the session [sessionId] (`session.read`), read again on every `session` push that
     * names it or names nothing, kept current while the flow is collected. It is for a session
     * [sessions] does not hold, such as an archived one or one marked Done before [doneSince].
     * Holds null until the first read answers; a read that fails keeps what the flow held.
     * The pending changes of the session are laid over it.
     */
    fun observeSession(sessionId: String): StateFlow<Session?> =
        shareWhileCollected(sessionFlows, sessionId) {
            channelFlow {
                // The record is kept with the list, so a pending change of the session waits
                // for a read of it too, and goes in the same step as that read is stored.
                sessionReads.update { it.copy(records = it.records + (sessionId to null)) }
                try {
                    val publishing = launch {
                        sessionReads
                            .mapNotNull { reads -> reads.records[sessionId]?.let { applyPendingChanges(it.value, reads.changes) } }
                            .distinctUntilChanged()
                            .collect { send(it) }
                    }
                    followInvalidates("session") { invalidate ->
                        if (invalidate.ids.isNotEmpty() && sessionId !in invalidate.ids) return@followInvalidates
                        val read = readsStarted.incrementAndGet()
                        val session = readOrNull("session $sessionId") { api.readSession(sessionId) } ?: return@followInvalidates
                        sessionReads.update { it.copy(records = it.records + (sessionId to HeldRead(session, read))).retire() }
                    }
                    publishing.cancel()
                } finally {
                    sessionReads.update { it.copy(records = it.records - sessionId).retire() }
                }
            }
        }

    /**
     * Returns session [sessionId] as this store last held it, with its pending changes laid over
     * it: the record [observeSession] holds, or else the last copy of it the list held while
     * this flow was collected. The session and its changes come from one state of the store,
     * so a read that retires a change never shows the session without it. Emits null until
     * either holds the session. It reads nothing itself: collect [observeSession] too, for a
     * session the list does not hold.
     */
    fun observeKeptSession(sessionId: String): Flow<Session?> = flow {
        var lastListed: Session? = null
        sessionReads.collect { reads ->
            reads.list?.value?.find { it.id == sessionId }?.let { lastListed = it }
            emit((reads.records[sessionId]?.value ?: lastListed)?.let { applyPendingChanges(it, reads.changes) })
        }
    }.distinctUntilChanged()

    /**
     * Returns the messages of a conversation, oldest first, kept current while the flow is
     * collected. Holds the newest 50 messages read, plus every message that arrived since.
     */
    fun observeConversationMessages(conversationId: String): StateFlow<List<ConversationMessage>?> =
        shareWhileCollected(conversationMessageFlows, conversationId) {
            channelFlow {
                var held = emptyList<ConversationMessage>()
                followInvalidates("conversation") { invalidate ->
                    if (invalidate.ids.isNotEmpty() && conversationId !in invalidate.ids) return@followInvalidates
                    val newest = readOrNull("the messages of conversation $conversationId") {
                        api.readNewestConversationMessages(conversationId, CONVERSATION_PAGE_LIMIT)
                    } ?: return@followInvalidates
                    held = mergeConversationMessages(held, newest)
                    send(held)
                }
            }
        }

    /**
     * Returns the transcript of the session [sessionId], with its streaming tails, kept
     * current while the flow is collected. When the session no longer exists, the flow stops
     * updating and keeps the last transcript it held.
     */
    fun observeTranscript(sessionId: String): StateFlow<ThreadTranscript?> =
        shareWhileCollected(transcriptFlows, sessionId) {
            channelFlow { followTranscript(sessionId, { api.readTranscript(sessionId) }, trimRows = { it }) }
        }

    /**
     * Returns the running turn of the session [sessionId]: its rows from the newest
     * `turn.started` on, with its streaming tails, kept current while the flow is collected.
     * When the next turn starts, the rows of the turn before it are dropped. So an assistant's
     * session, which runs a turn per message, costs only its running turn, however long it runs.
     */
    fun observeRunningTurn(sessionId: String): StateFlow<ThreadTranscript?> =
        shareWhileCollected(runningTurnFlows, sessionId) {
            channelFlow { followTranscript(sessionId, { api.readRunningTurn(sessionId) }, ::trimToRunningTurn) }
        }

    /**
     * Returns the shared flow for [key] in [flows], creating it from [produce] when there is
     * none. The flow runs [produce]'s flow while it is collected and for 5 s after, so a screen
     * that comes back quickly finds it still current. Once that flow ends, the entry is removed:
     * a key nobody watches holds no memory, and the next call reads afresh.
     *
     * Each flow is shared in a scope of its own, cancelled with its entry. The sharing keeps
     * running after its flow ends, waiting for the next collector, so without that a removed
     * entry would leave a coroutine behind, and a late collector of the removed flow would
     * start a second copy beside the entry that replaced it.
     */
    private fun <T> shareWhileCollected(
        flows: ConcurrentHashMap<String, StateFlow<T?>>,
        key: String,
        produce: () -> Flow<T>,
    ): StateFlow<T?> = flows.computeIfAbsent(key) {
        val sharing = CoroutineScope(scope.coroutineContext + Job(scope.coroutineContext.job))
        lateinit var shared: StateFlow<T?>
        shared = produce()
            .onCompletion {
                flows.remove(key, shared)
                sharing.cancel()
            }
            .stateIn(sharing, SharingStarted.WhileSubscribed(KEEP_ALIVE_MILLIS), null)
        shared
    }

    /**
     * Reads the rows with [readRows], then follows the stream from the last row and the tap.
     * [trimRows] cuts the rows held after each change, oldest first, to those the caller keeps.
     * Every change sends a fresh [ThreadTranscript].
     */
    private suspend fun ProducerScope<ThreadTranscript>.followTranscript(
        sessionId: String,
        readRows: suspend () -> List<TranscriptRow>,
        trimRows: (List<TranscriptRow>) -> List<TranscriptRow>,
    ) {
        // The stream and the tap are collected by two coroutines, so changes take turns.
        val lock = Mutex()
        val tails = TailBuffer()
        var rows = readOrNull("a transcript") { readRows() }.orEmpty()
        suspend fun publish() = send(ThreadTranscript(rows, tails.copyTails()))

        lock.withLock {
            // Taps sent before the subscription are lost, so items already open are skipped.
            tails.skipOpenItems(rows)
            publish()
        }
        launch {
            live.subscribe("session:$sessionId:tap").collect { message ->
                lock.withLock {
                    when (message) {
                        is LiveMessage.Appended ->
                            message.delta.items.mapNotNull { decodeOrNull(it, TapItem.serializer()) }.forEach(tails::appendTap)
                        LiveMessage.Reset -> tails.skipOpenItems(rows)
                        is LiveMessage.Invalidated -> Unit
                    }
                    publish()
                }
            }
        }
        // Cursor 0 replays the whole log for a transcript with no rows yet. Without a cursor,
        // rows written between the read and the subscription would be missing.
        val cursor = (rows.lastOrNull()?.position ?: 0).toString()
        live.subscribe("session:$sessionId:stream", cursor).collect { message ->
            when (message) {
                is LiveMessage.Appended -> lock.withLock {
                    val incoming = message.delta.items.mapNotNull { decodeOrNull(it, TranscriptRow.serializer()) }
                    val fresh = findNewRows(rows, incoming)
                    if (fresh.isEmpty()) return@withLock
                    tails.applyRows(fresh)
                    rows = trimRows((rows + fresh).sortedBy { it.position })
                    publish()
                }
                LiveMessage.Reset -> {
                    // The stream lost its place, so rows may be missing: read them all again.
                    val reread = readOrNull("a transcript") { readRows() }
                    lock.withLock {
                        if (reread != null) rows = reread
                        tails.skipOpenItems(rows)
                        publish()
                    }
                }
                is LiveMessage.Invalidated -> Unit
            }
        }
        // The stream ended because the session no longer exists.
        channel.close()
    }

    /**
     * Re-reads what a `session` push may have changed:
     *
     * - [sessions], when it names a session in no conversation or one whose conversation it
     *   does not say;
     * - the current session of each assistant whose main conversation it names;
     * - both, for every assistant, when it names nothing or a session whose conversation it
     *   does not say, because that session could be any assistant's;
     * - [liveSessions], while a screen collects it.
     *
     * A counts-only push ([Invalidate.countsOnly]) re-reads none of them: no list draws the
     * counts, and the push carries the one other field that changed, the last activity, which
     * [writeSessionActivity] writes into the sessions held. A burst is counts-only only when
     * every push in it is ([mergeInvalidates]).
     */
    private suspend fun rereadSessions(invalidate: Invalidate): Unit = coroutineScope {
        if (invalidate.countsOnly) {
            writeSessionActivity(invalidate.lastActivityAt.orEmpty())
            return@coroutineScope
        }
        // Any session that changed may have taken or freed a runner's slot.
        liveSessionsStale.set(true)
        if (mutableLiveSessions.subscriptionCount.value > 0) launch { readLiveSessions() }
        val conversationIds = invalidate.conversationIds.orEmpty()
        val everything = invalidate.ids.isEmpty() || invalidate.ids.any { it !in conversationIds }
        if (everything || invalidate.ids.any { conversationIds[it] == null }) {
            val read = readsStarted.incrementAndGet()
            readList(StoreList.Sessions) { api.listThreadAndAgentSessions(doneSince) }?.let { sessions ->
                sessionReads.update { it.copy(list = HeldRead(sessions, read)).retire() }
            }
        }
        val named = conversationIds.values.filterNotNull().toSet()
        val affected = mutableAssistants.value.orEmpty().filter { everything || it.mainConversationId in named }
        readCurrentSessions(affected)
    }

    /**
     * Writes [activity], each session's new last activity by id, into the sessions [sessions]
     * and [currentAssistantSessions] hold, and into each read of a current session in flight,
     * since an assistant may have none held yet. A held last activity only moves forward,
     * because the read that stored it can be newer than the push. The list keeps the number of
     * its read, so the pending changes it retires are the same.
     */
    private fun writeSessionActivity(activity: Map<String, Instant>) {
        if (activity.isEmpty()) return
        sessionReads.update { reads ->
            val list = reads.list ?: return@update reads
            val moved = list.value.map { moveActivity(it, activity) }
            if (moved == list.value) reads else reads.copy(list = HeldRead(moved, list.read))
        }
        synchronized(currentSessionLock) {
            mutableCurrentAssistantSessions.update { sessions -> sessions.mapValues { (_, session) -> session?.let { moveActivity(it, activity) } } }
            for (written in activityDuringSessionReads.values) activity.forEach { (id, at) -> written.merge(id, at, ::maxOf) }
        }
    }

    /**
     * Re-reads the assistants, then reads the current session of every assistant that has
     * none read yet, and forgets the sessions of assistants that are gone.
     */
    private suspend fun rereadAssistants() {
        val assistants = readList(StoreList.Assistants) { api.listAssistants() } ?: return
        val ids = assistants.map { it.id }.toSet()
        val known = synchronized(currentSessionLock) {
            mutableAssistants.value = assistants
            mutableCurrentAssistantSessions.update { sessions -> sessions.filterKeys { it in ids } }
            newestSessionReads.keys.retainAll(ids)
            mutableCurrentAssistantSessions.value.keys
        }
        readCurrentSessions(assistants.filter { it.id !in known })
    }

    /**
     * Reads the current session of each of [assistants] and stores it, with the last activity
     * counts-only pushes wrote while it ran laid over it; when it is the session already held,
     * its last activity does not move back either. A read's result is dropped when a
     * newer read of the same assistant started meanwhile, because the newer one saw a later
     * state, or when the assistant was deleted meanwhile.
     */
    private suspend fun readCurrentSessions(assistants: List<Assistant>) {
        for (assistant in assistants) {
            val read = synchronized(currentSessionLock) {
                (++lastSessionRead).also {
                    newestSessionReads[assistant.id] = it
                    activityDuringSessionReads[it] = HashMap()
                }
            }
            val session = try {
                api.readCurrentConversationSession(assistant.mainConversationId)
            } catch (e: Exception) {
                synchronized(currentSessionLock) { activityDuringSessionReads -= read }
                if (!isCallFailure(e)) throw e
                logReadFailure("the current session of assistant ${assistant.id}", e)
                continue
            }
            synchronized(currentSessionLock) {
                val written = activityDuringSessionReads.remove(read).orEmpty()
                val stillListed = mutableAssistants.value.orEmpty().any { it.id == assistant.id }
                if (newestSessionReads[assistant.id] == read && stillListed) {
                    mutableCurrentAssistantSessions.update { sessions ->
                        val held = sessions[assistant.id]?.let { mapOf(it.id to it.lastActivityAt) }.orEmpty()
                        sessions + (assistant.id to session?.let { moveActivity(moveActivity(it, written), held) })
                    }
                }
            }
        }
    }

    /**
     * Collects the invalidates of [topic] and calls [reread] once per burst: the invalidates
     * that arrive while a re-read runs are merged into one, so a burst costs one more read.
     * The `session` topic also takes the sessions of each answered change ([change]), and the
     * follower of [list] takes [retryFailedReads]'s read of it as an invalidate naming
     * everything. One follower's re-reads run one at a time, so a read never lands after a
     * newer one.
     */
    private suspend fun followInvalidates(topic: String, list: StoreList? = null, reread: suspend (Invalidate) -> Unit) {
        val pending = Channel<Invalidate>(Channel.UNLIMITED)
        if (topic == "session") sessionFollowers += pending
        if (list != null) listRereads[list] = { pending.trySend(Invalidate(emptyList(), InvalidateKind.Updated)) }
        try {
            coroutineScope {
                launch {
                    live.subscribe(topic).filterIsInstance<LiveMessage.Invalidated>().collect { pending.send(it.invalidate) }
                    pending.close()
                }
                for (first in pending) {
                    var merged = first
                    while (true) merged = mergeInvalidates(merged, pending.tryReceive().getOrNull() ?: break)
                    reread(merged)
                }
            }
        } finally {
            sessionFollowers -= pending
            if (list != null) listRereads -= list
        }
    }

    /**
     * Reads the projects each time the live connection comes up, and when [retryFailedReads]
     * asks, one read at a time.
     */
    private suspend fun followProjects(): Unit = coroutineScope {
        val pending = Channel<Unit>(Channel.CONFLATED)
        listRereads[StoreList.Projects] = { pending.trySend(Unit) }
        launch { live.state.collect { if (it is LiveConnectionState.Connected) pending.send(Unit) } }
        pending.receiveAsFlow().collect { readList(StoreList.Projects) { api.listProjects() }?.let { mutableProjects.value = it } }
    }

    /**
     * Reads [liveSessions] when a screen starts collecting it after a `session` push it missed,
     * and when [retryFailedReads] asks. The pushes made while it is collected read it themselves
     * ([rereadSessions]).
     */
    private suspend fun followLiveSessions() {
        listRereads[StoreList.LiveSessions] = {
            liveSessionsStale.set(true)
            scope.launch { readLiveSessions() }
        }
        mutableLiveSessions.subscriptionCount.map { it > 0 }.distinctUntilChanged().collect { collected ->
            if (collected) readLiveSessions()
        }
    }

    /**
     * Reads [liveSessions] if a push has made it out of date since its last read. A read that
     * fails leaves it out of date, so the next push, collector or [retryFailedReads] reads it
     * again.
     */
    private suspend fun readLiveSessions() = liveSessionsLock.withLock {
        if (!liveSessionsStale.getAndSet(false)) return@withLock
        val sessions = readList(StoreList.LiveSessions) { api.listLiveSessions() }
        if (sessions != null) mutableLiveSessions.value = sessions else liveSessionsStale.set(true)
    }

    /**
     * Runs a read and returns its result, or null when the controller could not be reached or
     * refused the read, which goes to [log]. The next push or reconnect reads again.
     */
    private suspend fun <T> readOrNull(what: String, read: suspend () -> T): T? = try {
        read()
    } catch (e: Exception) {
        if (!isCallFailure(e)) throw e
        logReadFailure(what, e)
        null
    }

    /** Reads [list] as [readOrNull] does, and keeps [readFailures] up to date with how the read ended. */
    private suspend fun <T> readList(list: StoreList, read: suspend () -> T): T? = try {
        read().also { mutableReadFailures.update { it - list } }
    } catch (e: Exception) {
        if (!isCallFailure(e)) throw e
        logReadFailure(list.words, e)
        mutableReadFailures.update { it + (list to describeReadFailure(e)) }
        null
    }

    /** Writes to [log] that reading [what] failed with [e], a call failure ([isCallFailure]), without the body of any answer. */
    private fun logReadFailure(what: String, e: Exception) = log("Reading $what failed: ${describeReadFailureForLog(e)}")

    private companion object {
        const val CONVERSATION_PAGE_LIMIT = 50
        const val KEEP_ALIVE_MILLIS = 5_000L
        val DONE_THREAD_WINDOW = 14.days

        // How long a pending change outlives its answer when no read of its sessions lands.
        val PENDING_CHANGE_LIFETIME = 15.seconds
    }
}

/** How a change of sessions ([ControllerStore.markDone] and the others) ended. */
sealed interface ChangeOutcome {
    /** The controller made the change. */
    data object Worked : ChangeOutcome

    /** The controller refused the change or could not be reached; [message] says why, to show as it is. */
    data class Failed(val message: String) : ChangeOutcome, ArchiveOutcome
}

/** How an archive ([ControllerStore.archive]) ended: [Archived], or [ChangeOutcome.Failed]. */
sealed interface ArchiveOutcome {
    /** The controller archived the rows; [notice] says so, such as "Archived 12. 3 rows left." */
    data class Archived(val notice: String) : ArchiveOutcome
}

/** The fields of a session one kind of change sets. A change replaces only one over the same fields. */
private enum class PatchedFields {
    /** `done` and `reopenedAt`: Mark done and Reopen. */
    Done,

    /** `seenThroughAt`: Mark as unread. */
    Seen,

    /** `snoozedAt`, `snoozedUntil` and `snoozeId`: Snooze and Unsnooze. */
    Snooze,

    /** `pinnedAt`: Pin and Unpin. */
    Pin,

    /** `archived`: Archive, added once the controller has answered. */
    Archived,
}

/**
 * A change of one session the user has made that the store lays over what it read: [patch] over [fields] of session [sessionId]. One call adds
 * a change per session, all with one [token], which removes them together and never removes a
 * change that replaced one of them. [answeredAfterRead] is null until the controller answers,
 * then the number of the last read of sessions started before the answer.
 */
private data class PendingChange(
    val sessionId: String,
    val fields: PatchedFields,
    val token: Any,
    val patch: (Session) -> Session,
    val answeredAfterRead: Long?,
)

/** What a read of sessions stored: [value], and the number of the read, in the order reads started. */
private class HeldRead<T>(val value: T, val read: Long)

/**
 * The sessions the store holds, as read and with no change applied, and the pending changes
 * laid over them. They are kept in one value so a read is stored with the changes it retires
 * in one step. [records] holds a record per session [ControllerStore.observeSession] follows,
 * null until its first read is stored.
 */
private data class SessionReads(
    val list: HeldRead<List<Session>>?,
    val records: Map<String, HeldRead<Session>?>,
    val changes: List<PendingChange>,
) {
    /**
     * Returns these reads with [patch] added over [fields] of each of [sessionIds], as the
     * change [token]. A pending change of the same session over the same fields is replaced;
     * one over other fields stays.
     */
    fun add(sessionIds: List<String>, fields: PatchedFields, token: Any, patch: (Session) -> Session): SessionReads = copy(
        changes = changes.filterNot { it.sessionId in sessionIds && it.fields == fields } +
            sessionIds.map { PendingChange(it, fields, token, patch, answeredAfterRead = null) },
    )

    /**
     * Returns these reads without the answered changes they retire. A change's sessions go
     * together, once each of them has been read after the answer: the list by a read that
     * started after it, and, when [records] holds a record of the session, that record too.
     * A session the list does not hold waits for its record, so a screen that keeps it never
     * shows it without the change.
     */
    fun retire(): SessionReads {
        val waiting = changes.filterNot(::isReadAfterAnswer).mapTo(HashSet()) { it.token }
        return copy(changes = changes.filter { it.token in waiting })
    }

    private fun isReadAfterAnswer(change: PendingChange): Boolean {
        val answeredAfterRead = change.answeredAfterRead ?: return false
        if (list == null || list.read <= answeredAfterRead) return false
        if (change.sessionId !in records) return list.value.any { it.id == change.sessionId }
        val record = records[change.sessionId]
        return record != null && record.read > answeredAfterRead
    }
}

/** Returns [session] with each of [changes] that is its own laid over it, oldest first. */
private fun applyPendingChanges(session: Session, changes: List<PendingChange>): Session =
    changes.fold(session) { patched, change -> if (change.sessionId == session.id) change.patch(patched) else patched }

/**
 * Returns [sessions] with [changes] laid over them, without the sessions a change archived;
 * [sessions] itself when there are none.
 */
private fun applyPendingChanges(sessions: List<Session>, changes: List<PendingChange>): List<Session> =
    if (changes.isEmpty()) sessions else sessions.map { applyPendingChanges(it, changes) }.filter { it.archived == null }

/**
 * Merges two invalidates of one topic into one that covers both: one that names nothing
 * covers everything, otherwise the ids and the conversations of the sessions are combined. The
 * merged one is counts-only only when both are, and then carries the later last activity of
 * each session either names.
 */
internal fun mergeInvalidates(first: Invalidate, second: Invalidate): Invalidate {
    val conversationIds = if (first.conversationIds == null && second.conversationIds == null) {
        null
    } else {
        first.conversationIds.orEmpty() + second.conversationIds.orEmpty()
    }
    val ids = if (first.ids.isEmpty() || second.ids.isEmpty()) emptyList() else (first.ids + second.ids).distinct()
    val countsOnly = first.countsOnly && second.countsOnly
    val lastActivityAt = if (!countsOnly) {
        null
    } else {
        (first.lastActivityAt.orEmpty().asSequence() + second.lastActivityAt.orEmpty().asSequence())
            .groupingBy { it.key }
            .fold(Instant.DISTANT_PAST) { latest, entry -> maxOf(latest, entry.value) }
    }
    return Invalidate(ids, InvalidateKind.Updated, conversationIds, countsOnly, lastActivityAt)
}

/** Returns [session] with its last activity from [activity], or [session] itself when that would not move it forward. */
private fun moveActivity(session: Session, activity: Map<String, Instant>): Session {
    val at = activity[session.id] ?: return session
    return if (at > session.lastActivityAt) session.copy(lastActivityAt = at) else session
}

/**
 * Merges the newest page of a conversation's messages ([newest], newest first, as
 * `conversation.queryMessages` returns it) into [held] (oldest first) and returns the result,
 * oldest first. When the page does not reach back to the newest held message, messages are
 * missing between the two, so the held messages are dropped rather than shown with a gap.
 */
internal fun mergeConversationMessages(
    held: List<ConversationMessage>,
    newest: List<ConversationMessage>,
): List<ConversationMessage> {
    val fresh = newest.sortedBy { it.position }
    val oldestFresh = fresh.firstOrNull()?.position ?: return held
    val newestHeld = held.lastOrNull()?.position
    val kept = if (newestHeld != null && oldestFresh > newestHeld + 1) emptyList() else held
    return (kept.associateBy { it.position } + fresh.associateBy { it.position }).values.sortedBy { it.position }
}

/**
 * Returns the rows of a session's running turn: the rows of [rows] from the newest
 * `turn.started` on, oldest first, as [rows] are. Returns [rows] itself when they hold no
 * `turn.started` or already start with the newest one. A port of client-core's
 * `trimToRunningTurn`.
 */
internal fun trimToRunningTurn(rows: List<TranscriptRow>): List<TranscriptRow> {
    val start = rows.indexOfLast { it.event is HarnessEvent.TurnStarted }
    return if (start <= 0) rows else rows.subList(start, rows.size).toList()
}

/** Returns the rows of [incoming] whose position [held] does not hold, in arrival order. */
internal fun findNewRows(held: List<TranscriptRow>, incoming: List<TranscriptRow>): List<TranscriptRow> {
    val positions = held.mapTo(HashSet()) { it.position }
    return incoming.filter { it.position !in positions }
}

/** Checks whether [e] is a failed call to the controller rather than a bug or a cancellation. */
internal fun isCallFailure(e: Exception): Boolean =
    e is IOException || e is ControllerApiException || e is SerializationException

/** Returns the sentence that tells the user why a call failed with [e], a call failure ([isCallFailure]). */
internal fun describeCallFailure(e: Exception): String = when (e) {
    is ControllerApiException -> e.error.message
    is IOException -> "The controller could not be reached. Nothing was sent."
    else -> "The controller's answer could not be read."
}

/** The lists [ControllerStore] reads whole and reports in [ControllerStore.readFailures]; [words] names one in the log. */
enum class StoreList(val words: String) {
    Sessions("the sessions"),
    Assistants("the assistants"),
    Runners("the runners"),
    Projects("the projects"),
    LiveSessions("the sessions that have not exited"),
}

/** What the user is told when the controller could not be reached at all. */
internal const val CONTROLLER_UNREACHABLE = "The controller could not be reached."

/** Returns the sentence that tells the user why a read failed with [e], a call failure ([isCallFailure]). */
internal fun describeReadFailure(e: Exception): String = when (e) {
    is ControllerApiException -> e.error.message
    is IOException -> CONTROLLER_UNREACHABLE
    else -> "The controller's answer could not be read. Updating the app may help."
}

/**
 * Returns what the log says about a read that failed with [e], a call failure: the error's code
 * and message, or the exception's type. Never the message of a decode failure, which quotes the
 * answer it could not read, nor the error's details, which can hold what was sent.
 */
internal fun describeReadFailureForLog(e: Exception): String = when (e) {
    is ControllerApiException -> "${e.error.code.wire}: ${e.error.message}"
    is IOException -> listOfNotNull(e::class.java.simpleName, e.message).joinToString(": ")
    else -> "${e::class.java.simpleName}, the answer did not decode"
}

/**
 * Decodes one item of a delta, or returns null when it does not decode, so one bad item does
 * not drop the rest.
 */
private fun <T> decodeOrNull(item: JsonElement, serializer: KSerializer<T>): T? = try {
    WireJson.decodeFromJsonElement(serializer, item)
} catch (_: SerializationException) {
    null
}

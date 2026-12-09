package dev.hercule.android.alerts

import dev.hercule.android.office.buildAlertBody
import dev.hercule.android.threads.WORKING_STATUSES
import dev.hercule.android.wire.Assistant
import dev.hercule.android.wire.ConversationMessage
import dev.hercule.android.wire.ConversationSenderRole
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.TranscriptRow
import kotlin.time.Instant
import kotlinx.serialization.Serializable

/** What the app knows now that the alerts are decided from. */
data class AlertSnapshot(
    /** The Threads the store lists ([selectThreads]), a Thread a run started among them. */
    val threads: List<Session>,
    /** The Agent sessions the store lists, waiting on the user or not. */
    val agentSessions: List<Session>,
    val assistants: List<AssistantAlertSource>,
    /**
     * The transcript of each thread that may show a Live Update, by session id, in position
     * order, from at least its latest `turn.started` on: the thread [decideFollowedSessionId]
     * names and every thread with an open Request. A thread missing here counts no steps.
     */
    val liveUpdateTranscripts: Map<String, List<TranscriptRow>>,
    /** The destination on screen now, or null when the app is in the background or elsewhere. */
    val keyOnScreen: AlertKey?,
)

/** One assistant and what its alert is built from. */
data class AssistantAlertSource(
    val assistant: Assistant,
    /** The newest session of the assistant's main Conversation, or null when it has none. */
    val currentSession: Session?,
    /** The newest messages of the main Conversation, in any order. */
    val recentMessages: List<ConversationMessage>,
)

/**
 * What the alert rules remember between lists. It is persisted, so that Android killing the
 * process causes neither an alert storm nor alerts posted twice.
 */
@Serializable
data class AlertMemory(
    /** The open Request ids of each destination in the last list, oldest first, by key id. Only destinations with one. */
    val openRequestIds: Map<String, List<String>> = emptyMap(),
    /** The alerts posted now, by key id. */
    val shownAlerts: Map<String, ShownAlert> = emptyMap(),
    /**
     * The highest message position seen in each assistant's main Conversation, by assistant
     * id. Positions, not message ids, because a position orders messages: an id that has
     * scrolled out of the recent messages could not be placed.
     */
    val lastMessagePositions: Map<String, Long> = emptyMap(),
    /** The session id of the followed thread, whose Live Update shows also while it works, or null. */
    val followedSessionId: String? = null,
)

/**
 * A posted alert, an assistant's or a waiting Agent session's. [requestId] is the Request it
 * shows, or null when it shows an assistant's messages only.
 */
@Serializable
data class ShownAlert(val requestId: String?)

/** What to change on screen, and what to remember for the next list. */
data class AlertDecision(
    val memory: AlertMemory,
    val changes: List<AlertChange>,
    /** The Live Updates to show, at most one per thread. Every other Live Update ends. */
    val liveUpdates: List<LiveUpdate>,
)

/** One change to one destination's alert. */
sealed interface AlertChange {
    val key: AlertKey

    /** Posts [alert], replacing the destination's alert, with sound or silently. */
    data class Post(val alert: Alert, val withSound: Boolean) : AlertChange {
        override val key: AlertKey get() = alert.key
    }

    /**
     * Replaces the destination's alert with [alert] silently, but only while the alert is
     * still on screen. An alert the user swiped away stays away: its content changed, but
     * nothing new happened.
     */
    data class Refresh(val alert: Alert) : AlertChange {
        override val key: AlertKey get() = alert.key
    }

    /** Removes the destination's alert. */
    data class Remove(override val key: AlertKey) : AlertChange
}

/**
 * An alert about one destination: an assistant's, or a waiting Agent session's. A Thread has
 * no alert: its Live Update is its one notification.
 */
sealed interface Alert {
    val key: AlertKey
}

/**
 * An assistant's alert, drawn as a conversation notification: its recent messages and,
 * while one is open, its newest Request as the newest message. Its buttons are the
 * Request's while one is open, and Reply otherwise.
 */
data class AssistantAlert(
    val assistantId: String,
    val assistantName: String,
    val messages: List<AlertMessage>,
    /** The open Request shown as the newest message, or null. */
    val requestId: String?,
    val actions: AlertActions,
) : Alert {
    override val key: AssistantAlertKey get() = AssistantAlertKey(assistantId)
}

/**
 * A waiting Agent session's alert, a plain notification: the session's own title, the text of
 * its newest open Request ([dev.hercule.android.office.WaitingSession.alertBody]), and that
 * Request's buttons. It opens the session in the Thread screen, as the desktop's notification
 * for it does.
 */
data class AgentSessionAlert(
    val sessionId: String,
    val title: String,
    val text: String,
    /** The newest open Request, the one the alert shows. */
    val requestId: String,
    val actions: AlertActions,
) : Alert {
    override val key: ThreadAlertKey get() = ThreadAlertKey(sessionId)
}

/** One message of an [AssistantAlert]. */
data class AlertMessage(val text: String, val fromOwner: Boolean, val at: Instant)

/**
 * Returns the session id of the thread to follow: the thread on screen when there is one,
 * otherwise the one followed before. The followed thread is the thread the user opened last.
 * One of [agentSessions], the listed Agent sessions, on screen follows nothing and leaves the
 * follow as it was. [decideAlerts] may still end the follow.
 */
fun decideFollowedSessionId(memory: AlertMemory, keyOnScreen: AlertKey?, agentSessions: List<Session>): String? =
    (keyOnScreen as? ThreadAlertKey)?.sessionId?.takeIf { id -> agentSessions.none { it.id == id } } ?: memory.followedSessionId

/**
 * Decides which alerts to post, re-post and remove, and which Live Updates to show, for
 * [snapshot], given [memory] from the last list. [isFirstList] is true only for the first
 * list with no stored memory, which is right after sign-in: that list records what is open
 * and alerts for nothing, but still removes alerts whose Request was answered meanwhile.
 * After an app start or a reconnect the memory is stored, so the first list is compared
 * against it and alerts as any other.
 *
 * - A thread's one notification is its Live Update. Every thread with an open Request shows
 *   one, and so does the followed thread while it works. The Live Update alerts once when
 *   the thread's newest open Request was not open in the last list.
 * - An assistant alerts on a new open Request of its current session, and on a new message
 *   from it in its main Conversation. When the Request it shows closes, the alert is shown
 *   again silently, with Reply.
 * - A waiting Agent session alerts on a new open Request, under the key `thread:<sessionId>`,
 *   with an [AgentSessionAlert]. Its alert is removed once it waits on nothing.
 * - When another of a destination's Requests opens or closes without alerting, or the one its
 *   alert shows closes and another is left, its alert is shown again silently, so that
 *   "+N more waiting" stays true. Showing an alert again never brings back one the user swiped
 *   away.
 * - Nothing alerts while its destination is on screen, and its alert is removed.
 * - A permission request never alerts.
 */
fun decideAlerts(snapshot: AlertSnapshot, memory: AlertMemory, isFirstList: Boolean): AlertDecision {
    val threads = snapshot.threads
    val followed = decideFollowedThread(threads, snapshot.agentSessions, memory, snapshot.keyOnScreen)
    val changes = mutableListOf<AlertChange>()
    val openRequestIds = mutableMapOf<String, List<String>>()
    val shownAlerts = mutableMapOf<String, ShownAlert>()
    val lastMessagePositions = mutableMapOf<String, Long>()
    val liveUpdates = mutableListOf<LiveUpdate>()

    for (session in threads) {
        // A thread waiting on the user shows its Live Update whether or not it is followed.
        if (session.openRequests.isEmpty() && !(session.id == followed?.id && isLive(session))) continue
        val key = ThreadAlertKey(session.id)
        val newest = session.openRequests.lastOrNull()
        if (newest != null) openRequestIds[key.id] = session.openRequests.map { it.requestId }
        val isNew = !isFirstList && newest != null &&
            newest.requestId !in memory.openRequestIds[key.id].orEmpty()
        val transcript = snapshot.liveUpdateTranscripts[session.id].orEmpty()
        liveUpdates += buildLiveUpdate(session, transcript, alert = isNew && snapshot.keyOnScreen != key)
    }

    /**
     * Decides the change to the alert of [key], whose newest open Request is [newestRequestId],
     * or null when none is open. [alerts] is true when something new happened that alerts.
     * Call it once [key]'s open Requests are in [openRequestIds].
     */
    fun decideChange(key: AlertKey, alerts: Boolean, newestRequestId: String?, buildAlert: () -> Alert) {
        val shown = memory.shownAlerts[key.id]
        when {
            alerts && snapshot.keyOnScreen != key -> {
                changes += AlertChange.Post(buildAlert(), withSound = true)
                shownAlerts[key.id] = ShownAlert(newestRequestId)
            }
            // The user sees the destination, so its alert has nothing left to tell.
            snapshot.keyOnScreen == key -> if (shown != null) changes += AlertChange.Remove(key)
            // The Request the alert shows has closed, another took its place, or another
            // opened or closed and the count is out of date: show the alert again without
            // sound, with what is open now.
            shown != null && (shown.requestId != newestRequestId || openRequestIds[key.id] != memory.openRequestIds[key.id]) -> {
                changes += AlertChange.Refresh(buildAlert())
                shownAlerts[key.id] = ShownAlert(newestRequestId)
            }
            shown != null -> shownAlerts[key.id] = shown
        }
    }

    val waitingAgentSessions = snapshot.agentSessions.filter { it.openRequests.isNotEmpty() }
    for (session in waitingAgentSessions) {
        val key = ThreadAlertKey(session.id)
        val newest = session.openRequests.last()
        openRequestIds[key.id] = session.openRequests.map { it.requestId }
        val isNewRequest = !isFirstList && newest.requestId !in memory.openRequestIds[key.id].orEmpty()
        decideChange(key, isNewRequest, newest.requestId) {
            AgentSessionAlert(session.id, session.title, buildAlertBody(session.openRequests), newest.requestId, decideAlertActions(session.id, newest))
        }
    }

    for (source in snapshot.assistants) {
        val key = AssistantAlertKey(source.assistant.id)
        val requests = source.currentSession?.openRequests.orEmpty()
        val newest = requests.lastOrNull()
        val isNewRequest = !isFirstList && newest != null &&
            newest.requestId !in memory.openRequestIds[key.id].orEmpty()
        if (requests.isNotEmpty()) openRequestIds[key.id] = requests.map { it.requestId }

        // An assistant seen for the first time after the first list is new: its messages are new too.
        val lastPosition = memory.lastMessagePositions[source.assistant.id] ?: 0
        val hasNewMessage = !isFirstList && source.recentMessages.any {
            it.senderRole == ConversationSenderRole.Assistant && it.position > lastPosition
        }
        lastMessagePositions[source.assistant.id] =
            maxOf(lastPosition, source.recentMessages.maxOfOrNull { it.position } ?: 0)

        // With no Request open, the alert shows Reply.
        decideChange(key, isNewRequest || hasNewMessage, newest?.requestId) { buildAssistantAlert(source) }
    }

    // A destination that left the lists loses its alert: an assistant that was deleted, or an
    // Agent session that waits on nothing or left the list. A memory stored by an earlier
    // version of the app may still name a Thread's alert under its `thread:` key: it is
    // removed as an Agent session's alert would be, which ends no Live Update, and forgotten.
    val listedKeys = snapshot.assistants.map { AssistantAlertKey(it.assistant.id).id } +
        waitingAgentSessions.map { ThreadAlertKey(it.id).id }
    for (keyId in memory.shownAlerts.keys - listedKeys.toSet()) {
        AlertKey.parse(keyId)?.let { changes += AlertChange.Remove(it) }
    }

    return AlertDecision(
        memory = AlertMemory(openRequestIds, shownAlerts, lastMessagePositions, followed?.id),
        changes = changes,
        liveUpdates = liveUpdates,
    )
}

/**
 * Returns the followed thread, or null when none is followed. A thread stays followed while
 * it works or waits on the user, and while it is on screen. It stops being followed when it
 * goes idle or ends off screen, or when the user opens another thread.
 */
private fun decideFollowedThread(threads: List<Session>, agentSessions: List<Session>, memory: AlertMemory, keyOnScreen: AlertKey?): Session? {
    val sessionId = decideFollowedSessionId(memory, keyOnScreen, agentSessions) ?: return null
    val session = threads.find { it.id == sessionId } ?: return null
    return session.takeIf { isLive(it) || keyOnScreen == ThreadAlertKey(sessionId) }
}

/** Checks whether [session] works or waits on the user: only then does it show a Live Update. */
private fun isLive(session: Session): Boolean =
    session.openRequests.isNotEmpty() || session.status in WORKING_STATUSES

/**
 * Builds an assistant's alert: its last [MAX_ALERT_MESSAGES] messages, owner and assistant,
 * in order, then its newest open Request as the newest message.
 */
private fun buildAssistantAlert(source: AssistantAlertSource): AssistantAlert {
    val messages = source.recentMessages
        .filter { it.senderRole == ConversationSenderRole.Owner || it.senderRole == ConversationSenderRole.Assistant }
        .sortedBy { it.position }
        .takeLast(MAX_ALERT_MESSAGES)
        .map { AlertMessage(it.text, fromOwner = it.senderRole == ConversationSenderRole.Owner, at = it.createdAt) }
    val session = source.currentSession
    val newest = session?.openRequests?.lastOrNull()
    if (session == null || newest == null) {
        return AssistantAlert(
            assistantId = source.assistant.id,
            assistantName = source.assistant.name,
            messages = messages,
            requestId = null,
            actions = AlertActions.Reply(
                source.assistant.mainConversationId,
                source.recentMessages.filter { it.senderRole == ConversationSenderRole.Assistant }.maxOfOrNull { it.position },
            ),
        )
    }
    val requestMessage = AlertMessage(
        text = buildAlertBody(session.openRequests),
        fromOwner = false,
        // The Request is the newest message, so it never sorts before the last one.
        at = maxOf(session.lastActivityAt, messages.lastOrNull()?.at ?: session.lastActivityAt),
    )
    return AssistantAlert(
        assistantId = source.assistant.id,
        assistantName = source.assistant.name,
        messages = messages + requestMessage,
        requestId = newest.requestId,
        actions = decideAlertActions(session.id, newest),
    )
}

/** An assistant alert shows this many recent messages at most. */
private const val MAX_ALERT_MESSAGES = 6

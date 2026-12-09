package dev.hercule.android.office

import dev.hercule.android.threads.GroupRow
import dev.hercule.android.wire.Assistant
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionRequest
import kotlin.time.Instant

/**
 * A Thread, an Agent's session or an assistant waiting on the user, and the Requests its session
 * waits on. Every place that shows what waits (Waiting on you, the alerts and the Live Updates)
 * reads one list of these, so they always agree.
 *
 * Each entry carries two views of the open Requests:
 *
 * - a row shows the oldest Request ([requestId], [question]);
 * - an alert shows the newest, the one that just opened ([newestRequestId], [alertBody]), and
 *   counts the others.
 *
 * Ported from `Waiting` in packages/client-core/src/waiting.ts, where [alertBody] is called
 * `notificationBody`.
 */
sealed interface Waiting {
    /** The session that asks: the session's own, or the assistant's current session. */
    val sessionId: String

    /** The oldest open Request's id. When it is answered, the next oldest takes its place. */
    val requestId: String

    /** What the oldest Request asks, in one line, such as "Run git push?". */
    val question: String

    /** The newest open Request's id: the Request the alert shows. */
    val newestRequestId: String

    /** The ids of every open Request, oldest first. */
    val openRequestIds: List<String>

    /**
     * The text of the alert, built from the newest Request, such as "Run git push?" or
     * "Review the diff asks: Run pnpm test?\n+1 more waiting".
     */
    val alertBody: String

    /** When the session was last active. */
    val activityAt: Instant
}

/**
 * A Thread or an Agent's session waiting on the user. Both open in the Thread screen, so both
 * are entries of this kind.
 *
 * Ported from `WaitingSession` in packages/client-core/src/waiting.ts.
 */
data class WaitingSession(
    override val sessionId: String,
    override val requestId: String,
    /** The session's own title. */
    val title: String,
    /** The name of the row that holds the session: the title of its group's lead. */
    val groupName: String,
    /**
     * The key of the group that holds the session ([dev.hercule.android.threads.GroupRow.key]),
     * or `session:<id>` with the session's own id when no group holds it, so a session in no
     * group is its own group.
     */
    val groupKey: String,
    /**
     * What the session is called in its group, such as "review", or null when it is the lead or
     * alone in its group, so nothing needs telling apart.
     */
    val askerLabel: String?,
    override val question: String,
    override val newestRequestId: String,
    override val openRequestIds: List<String>,
    override val alertBody: String,
    override val activityAt: Instant,
) : Waiting

/** An assistant waiting on the user. */
data class WaitingAssistant(
    val assistantId: String,
    val name: String,
    override val sessionId: String,
    override val requestId: String,
    override val question: String,
    override val newestRequestId: String,
    override val openRequestIds: List<String>,
    override val alertBody: String,
    override val activityAt: Instant,
) : Waiting

/**
 * Returns every session in [sessions] that has an open Request, each with its open Requests.
 * [sessions] holds each session once.
 *
 * - [rows] are the rows of those sessions. A session's entry names the row that holds it, and
 *   what the session is called there. A session no row holds, such as an Agent's session in a
 *   workspace where no Thread works, is named by its own title and keyed by its own id.
 * - A Thread marked Done is listed while it waits, because a question must never hide.
 *
 * The entries are in the order of [sessions]; [listWaiting] sorts them.
 *
 * Ported from `listWaitingSessions` in packages/client-core/src/waiting.ts.
 */
fun listWaitingSessions(sessions: List<Session>, rows: List<GroupRow>): List<WaitingSession> {
    val asking = sessions.filter { it.openRequests.isNotEmpty() }
    if (asking.isEmpty()) return emptyList()
    val places = rows.flatMap { row -> row.members.map { member -> member.sessionId to (row to member) } }.toMap()
    return asking.map { session ->
        val (row, member) = places[session.id] ?: (null to null)
        val oldest = session.openRequests.first()
        WaitingSession(
            sessionId = session.id,
            requestId = oldest.requestId,
            title = session.title,
            groupName = row?.title ?: session.title,
            groupKey = row?.key ?: "session:${session.id}",
            askerLabel = member?.askerLabel,
            question = formatRequestQuestion(oldest),
            newestRequestId = session.openRequests.last().requestId,
            openRequestIds = session.openRequests.map { it.requestId },
            alertBody = buildAlertBody(session.openRequests),
            activityAt = session.lastActivityAt,
        )
    }
}

/**
 * Returns [waitingSessions] and every assistant in [assistants] whose session has an open
 * Request, each with its open Requests. An assistant's session is its entry in
 * [currentSessions], keyed by assistant id: the current session of its main conversation. An
 * assistant missing from the map has no session and waits on nothing.
 *
 * The list is sorted with the most recently active first, sessions and assistants mixed, and two
 * entries active at the same moment by session id.
 *
 * Ported from `listWaiting` in packages/client-core/src/waiting.ts. The source takes the
 * sidebar's assistant rows; this port takes the assistants and their sessions instead.
 */
fun listWaiting(
    waitingSessions: List<WaitingSession>,
    assistants: List<Assistant>,
    currentSessions: Map<String, Session>,
): List<Waiting> {
    val waitingAssistants = assistants.mapNotNull { assistant ->
        val session = currentSessions[assistant.id] ?: return@mapNotNull null
        val oldest = session.openRequests.firstOrNull() ?: return@mapNotNull null
        WaitingAssistant(
            assistantId = assistant.id,
            name = assistant.name,
            sessionId = session.id,
            requestId = oldest.requestId,
            question = formatRequestQuestion(oldest),
            newestRequestId = session.openRequests.last().requestId,
            openRequestIds = session.openRequests.map { it.requestId },
            alertBody = buildAlertBody(session.openRequests),
            activityAt = session.lastActivityAt,
        )
    }
    return (waitingSessions + waitingAssistants).sortedWith(
        compareByDescending<Waiting> { it.activityAt }.thenBy { it.sessionId },
    )
}

/**
 * Returns the text of the alert about the newest of [openRequests], which is never empty:
 *
 * - the Request's question, such as "Run git push?";
 * - starting with the subagent's name, such as "Review the diff asks: ", when a subagent asked
 *   it, or "A subagent asks: " while the subagent has no name yet;
 * - followed by a second line, "+N more waiting", when others are open.
 *
 * Fails when [openRequests] is empty. An assistant's alert shows this text too, so it words a
 * Request as Waiting on you does. A thread's Live Update shows [buildRequestSummary] instead.
 *
 * Ported from `formatNotificationBody` in packages/client-core/src/waiting.ts.
 */
fun buildAlertBody(openRequests: List<SessionRequest>): String {
    val newest = openRequests.last()
    val asker = if (newest.subagentId == null) "" else "${newest.subagentName ?: "A subagent"} asks: "
    return asker + buildRequestSummary(openRequests)
}

/**
 * Returns the newest of [openRequests] as its question, followed by a second line,
 * "+N more waiting", when others are open: [buildAlertBody] without the subagent's name.
 * Fails when [openRequests] is empty.
 */
fun buildRequestSummary(openRequests: List<SessionRequest>): String {
    val others = openRequests.size - 1
    val more = if (others == 0) "" else "\n+$others more waiting"
    return formatRequestQuestion(openRequests.last()) + more
}

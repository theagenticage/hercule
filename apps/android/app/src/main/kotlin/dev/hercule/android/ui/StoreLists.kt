package dev.hercule.android.ui

import dev.hercule.android.app.ControllerClient
import dev.hercule.android.controller.ControllerStore
import dev.hercule.android.wire.Assistant
import dev.hercule.android.wire.Project
import dev.hercule.android.wire.Runner
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf

/**
 * The store's lists once every one of them has been read: the [sessions] it lists (Threads and
 * Agent sessions, [ControllerStore.sessions]) and the [threads] among them, the [assistants] and
 * each one's current session in [currentSessions] (an assistant with no session is left out),
 * the [runners] and the [projects]. The Office and the Thread screen both build from them.
 */
data class StoreLists(
    val sessions: List<Session>,
    val assistants: List<Assistant>,
    val currentSessions: Map<String, Session>,
    val runners: List<Runner>,
    val projects: List<Project>,
) {
    /** The Threads among [sessions] ([selectThreads]). */
    val threads: List<Session> = selectThreads(sessions)
}

/**
 * Counts the Threads among [sessions] that wait on the user: the badge on the Threads tab and on
 * a thread's back button. An Agent session's question and an assistant's are left out; an
 * assistant's shows in the Office's Waiting on you lane.
 */
fun countWaitingThreads(sessions: List<Session>): Int = sessions.count { it.kind == SessionKind.Thread && it.openRequests.isNotEmpty() }

/**
 * Keeps the Threads among [sessions], a Thread a run started among them. The screens and the
 * alerts that mean Threads read only these.
 */
fun selectThreads(sessions: List<Session>): List<Session> = sessions.filter { it.kind == SessionKind.Thread }

/** Returns the store's lists, or null while any of them has not been read yet. */
fun ControllerStore.observeLists(): Flow<StoreLists?> =
    combine(sessions, assistants, currentAssistantSessions, runners, projects) { sessions, assistants, current, runners, projects ->
        if (sessions == null || assistants == null || runners == null || projects == null) {
            null
        } else {
            val currentSessions = buildMap { current.forEach { (assistantId, session) -> if (session != null) put(assistantId, session) } }
            StoreLists(sessions, assistants, currentSessions, runners, projects)
        }
    }

/**
 * Returns what [read] reads from the open client, read again whenever a client opens or closes.
 * The flow holds null while no client is open: the phone is signed out, or the controller
 * watch service has not started yet.
 */
@OptIn(ExperimentalCoroutinesApi::class)
fun <T> StateFlow<ControllerClient?>.readFromClient(read: (ControllerClient) -> Flow<T?>): Flow<T?> =
    flatMapLatest { client -> if (client == null) flowOf(null) else read(client) }

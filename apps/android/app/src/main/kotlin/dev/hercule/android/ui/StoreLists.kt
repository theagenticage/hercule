package dev.hercule.android.ui

import dev.hercule.android.app.ControllerClient
import dev.hercule.android.controller.ControllerStore
import dev.hercule.android.controller.StoreList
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
import kotlinx.coroutines.flow.scan

/**
 * The store's lists once every one of them has been read: the [sessions] it lists (Threads and
 * Agent sessions, [ControllerStore.sessions]), the [assistants] and each one's current session
 * in [currentSessions] (an assistant with no session is left out), the [runners] and the
 * [projects]. The Office and the Thread screen both build from them.
 */
data class StoreLists(
    val sessions: List<Session>,
    val assistants: List<Assistant>,
    val currentSessions: Map<String, Session>,
    val runners: List<Runner>,
    val projects: List<Project>,
)

/**
 * Keeps the Threads among [sessions], a Thread a run started among them. The alerts and the Live
 * Updates, which mean Threads, read only these.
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
 * Why a screen's lists could not be read, as [dev.hercule.android.ui.ReadFailedScreen] shows it:
 * the [reason] the first of them failed, and whether a retry of the reads is running
 * ([retrying]).
 */
data class ReadFailure(val reason: String, val retrying: Boolean)

/**
 * Returns why [lists] could not be read, for a screen to show while it has nothing to draw:
 * null until a read of one of them fails, or the live connection fails to come up, which keeps
 * every list from being read ([ControllerStore.connectionFailure]). A failed read's reason comes
 * first. A failure that clears before the screen can draw, as [ControllerStore.retryFailedReads]
 * clears it, keeps its reason with [ReadFailure.retrying] set, so the page waits for the reads
 * rather than going blank and coming back.
 */
fun ControllerStore.observeReadFailure(lists: List<StoreList>): Flow<ReadFailure?> =
    combine(readFailures, connectionFailure) { failures, connection -> lists.firstNotNullOfOrNull { failures[it] } ?: connection }
        .scan(null) { shown: ReadFailure?, reason -> if (reason != null) ReadFailure(reason, retrying = false) else shown?.copy(retrying = true) }

/**
 * Returns what [read] reads from the open client, read again whenever a client opens or closes.
 * The flow holds null while no client is open: the phone is signed out, or the controller
 * watch service has not started yet.
 */
@OptIn(ExperimentalCoroutinesApi::class)
fun <T> StateFlow<ControllerClient?>.readFromClient(read: (ControllerClient) -> Flow<T?>): Flow<T?> =
    flatMapLatest { client -> if (client == null) flowOf(null) else read(client) }

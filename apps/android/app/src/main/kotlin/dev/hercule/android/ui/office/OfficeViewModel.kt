package dev.hercule.android.ui.office

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.hercule.android.app.AppGraph
import dev.hercule.android.controller.StoreList
import dev.hercule.android.office.OfficeRow
import dev.hercule.android.office.buildOffice
import dev.hercule.android.ui.AnsweredRequests
import dev.hercule.android.ui.CallFailures
import dev.hercule.android.ui.ReadFailure
import dev.hercule.android.ui.STOP_AFTER_MILLIS
import dev.hercule.android.ui.observeLists
import dev.hercule.android.ui.observeReadFailure
import dev.hercule.android.ui.readFromClient
import dev.hercule.android.ui.tickEveryMinute
import dev.hercule.android.wire.ApprovalDecision
import java.time.ZoneId
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn

/** Holds the Office screen's state, built from the store, and answers its ask card. */
class OfficeViewModel(private val graph: AppGraph) : ViewModel() {
    /** The failures of [decide], for the screen to show. */
    val calls = CallFailures()

    private val answered = AnsweredRequests()

    /**
     * The Office, or null until the store has read every list. Its ages are redone each minute.
     * Collecting it keeps the store reading [dev.hercule.android.controller.ControllerStore.liveSessions].
     */
    val state: StateFlow<OfficeUiState?> = graph.client
        .readFromClient { client ->
            val store = client.store
            combine(store.presentation, store.observeLists(), store.liveSessions, tickEveryMinute(), answered.ids) { presentation, lists, liveSessions, now, answeredRequestIds ->
                if (presentation == null || lists == null || liveSessions == null) return@combine null
                OfficeUiState(
                    buildOffice(presentation, lists.assistants, lists.currentSessions, lists.runners, lists.projects, liveSessions, now),
                    lists.projects,
                    answeredRequestIds,
                    presentation.waitingSessions.size,
                    presentation.groupRows.associateBy { it.key },
                    now,
                    ZoneId.systemDefault(),
                )
            }
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_AFTER_MILLIS), null)

    /** Why the Office's lists could not be read, for the screen to show while [state] is null: null until a read fails. It reads every list. */
    val readFailure: StateFlow<ReadFailure?> = graph.client
        .readFromClient { client -> client.store.observeReadFailure(StoreList.entries) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_AFTER_MILLIS), null)

    /** Reads the lists that failed again. */
    fun retry() {
        graph.client.value?.store?.retryFailedReads()
    }

    /** Answers the Request of [row], the ask card's, with [decision], unless it is answered already. */
    fun decide(row: OfficeRow, decision: ApprovalDecision) {
        // The ask card is drawn only for a row with a session and an approval Request.
        val sessionId = row.sessionId ?: return
        val requestId = row.request?.requestId ?: return
        answered.launchAnswer(calls, viewModelScope, graph.client.value, requestId) {
            it.respondToApprovalRequest(sessionId, requestId, decision)
        }
    }
}


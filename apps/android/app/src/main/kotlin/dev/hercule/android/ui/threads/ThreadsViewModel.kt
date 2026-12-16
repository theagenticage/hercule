package dev.hercule.android.ui.threads

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.hercule.android.app.ControllerClient
import dev.hercule.android.controller.ControllerApiException
import dev.hercule.android.controller.StoreList
import dev.hercule.android.office.listWaiting
import dev.hercule.android.threads.DEFAULT_SIDEBAR_PREFERENCES
import dev.hercule.android.threads.DONE_SHELF_LIMIT
import dev.hercule.android.threads.DONE_SHELF_STEP
import dev.hercule.android.threads.ExpandedSections
import dev.hercule.android.threads.SessionPresentation
import dev.hercule.android.threads.SidebarChoices
import dev.hercule.android.threads.SidebarPreferences
import dev.hercule.android.threads.nextSnoozeWakeAt
import dev.hercule.android.threads.readSidebarPreferences
import dev.hercule.android.threads.selectSidebar
import dev.hercule.android.ui.CallFailures
import dev.hercule.android.ui.ReadFailure
import dev.hercule.android.ui.STOP_AFTER_MILLIS
import dev.hercule.android.ui.observeReadFailure
import dev.hercule.android.ui.readFromClient
import dev.hercule.android.ui.tickEveryMinute
import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.SidebarShow
import dev.hercule.android.wire.UserSettings
import java.io.IOException
import java.time.ZoneId
import kotlin.time.Clock
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.SerializationException

/**
 * The choices of the Threads tab kept in memory only: which sections are [expanded], the session
 * last opened from each row ([lastOpen], by row key), how many rows the Done shelf shows
 * ([doneShelfLimit], null while it is closed), the rows the user [unfolded], and the rows whose
 * "n quiet" line the user pressed ([quietShown]), both by row key.
 */
private data class TabMemory(
    val expanded: ExpandedSections,
    val lastOpen: Map<String, String>,
    val doneShelfLimit: Int?,
    val unfolded: Set<String>,
    val quietShown: Set<String>,
)

/**
 * One of the sidebar preferences, which is one user setting: [read] returns its value from the
 * preferences, [write] returns the preferences with it set, and [patch] returns the settings
 * write of a value.
 */
private class SidebarSetting<T>(
    val read: (SidebarPreferences) -> T,
    val write: (SidebarPreferences, T) -> SidebarPreferences,
    val patch: (T) -> UserSettings,
)

/** Whether the Working shelf is unfolded: `ui.sidebar.workingOpen`. */
private val WorkingOpenSetting = SidebarSetting({ it.workingOpen }, { preferences, open -> preferences.copy(workingOpen = open) }) {
    UserSettings(sidebarWorkingOpen = it)
}

/** Whether the Snoozed shelf is unfolded: `ui.sidebar.snoozedOpen`. */
private val SnoozedOpenSetting = SidebarSetting({ it.snoozedOpen }, { preferences, open -> preferences.copy(snoozedOpen = open) }) {
    UserSettings(sidebarSnoozedOpen = it)
}

/** How the rows are grouped: `ui.sidebar.grouping`. */
private val GroupingSetting = SidebarSetting({ it.grouping }, { preferences, grouping -> preferences.copy(grouping = grouping) }) {
    UserSettings(sidebarGrouping = it)
}

/** Which rows show: `ui.sidebar.show`. */
private val ShowSetting = SidebarSetting({ it.show }, { preferences, show -> preferences.copy(show = show) }) { UserSettings(sidebarShow = it) }

/**
 * Holds the Threads tab's state: the store's presentation with the user's choices applied
 * ([selectSidebar]), selected again on each change of either, each minute, and when a snoozed
 * row wakes.
 *
 * - The sidebar preferences are the user settings, read once when this ViewModel first has a
 *   [client]. No live topic covers settings, so the tab reads them each time it opens, which is
 *   a new ViewModel. A choice is drawn at once and then written.
 * - The other choices live here and nowhere else: they last while a session opened from the list
 *   is on top, and are forgotten when the user switches tabs, which drops this ViewModel.
 *
 * [clock] is the time every selection, the minute tick and the snooze wake read.
 */
class ThreadsViewModel(private val client: StateFlow<ControllerClient?>, private val clock: Clock) : ViewModel() {
    /** The failures of the settings read and writes, for the screen to show. */
    val calls = CallFailures()

    /**
     * Why the tab's lists could not be read, for the screen to show while [state] is null: null
     * until a read fails. The tab reads the lists its presentation is prepared from.
     */
    val readFailure: StateFlow<ReadFailure?> = client
        .readFromClient { open -> open.store.observeReadFailure(listOf(StoreList.Sessions, StoreList.Projects, StoreList.Runners)) }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_AFTER_MILLIS), null)

    /** Reads the lists that failed again. */
    fun retry() {
        client.value?.store?.retryFailedReads()
    }

    private val memory = MutableStateFlow(
        TabMemory(
            ExpandedSections(waiting = false, projectIds = emptySet()),
            lastOpen = emptyMap(),
            doneShelfLimit = null,
            unfolded = emptySet(),
            quietShown = emptySet(),
        ),
    )

    /** The user's sidebar preferences as drawn, a choice not yet written included, or null until they are read. */
    private val preferences = MutableStateFlow<SidebarPreferences?>(null)

    /**
     * The preferences as the controller last confirmed them: the read's, then each successful
     * write's. When the read failed, the defaults the list shows. Set with [preferences].
     */
    private var confirmed = DEFAULT_SIDEBAR_PREFERENCES

    /** Each setting's latest write, by its number, so an older write's failure undoes nothing. */
    private val latestWrites = HashMap<SidebarSetting<*>, Int>()
    private var writeCount = 0

    /** Makes the settings writes run one after another, in the order they were made, so the controller ends on the last choice. */
    private val writes = Mutex()

    init {
        viewModelScope.launch {
            val api = client.filterNotNull().first().api
            fun fallBackToDefaults(): SidebarPreferences {
                calls.report("The Threads choices could not be read, so the list shows the defaults.")
                return DEFAULT_SIDEBAR_PREFERENCES
            }
            confirmed = try {
                readSidebarPreferences(api.readSettings().user)
            } catch (_: ControllerApiException) {
                fallBackToDefaults()
            } catch (_: IOException) {
                fallBackToDefaults()
            } catch (_: SerializationException) {
                fallBackToDefaults()
            }
            preferences.value = confirmed
        }
    }

    /** The Threads tab, or null until the store's presentation and the preferences are read. */
    val state: StateFlow<ThreadsUiState?> = client
        .readFromClient { open ->
            val store = open.store
            combine(wakeAtSnoozeEnds(store.presentation), store.projects, tickEveryMinute(clock), memory, preferences) { presentation, projects, _, memory, preferences ->
                if (presentation == null || projects == null || preferences == null) return@combine null
                val now = clock.now()
                val choices = SidebarChoices(
                    now = now,
                    // The assistants are the Office's: the tab lists Threads and Agent sessions only.
                    waiting = listWaiting(presentation.waitingSessions, emptyList(), emptyMap()),
                    expanded = memory.expanded,
                    doneShelfLimit = memory.doneShelfLimit,
                    unfolded = memory.unfolded,
                    quietShown = memory.quietShown,
                    lastOpen = memory.lastOpen,
                    preferences = preferences,
                )
                ThreadsUiState(
                    selectSidebar(presentation, choices),
                    preferences,
                    projects,
                    now,
                    ZoneId.systemDefault(),
                    presentation.waitingSessions.size,
                    presentation.groupRows.associateBy { it.key },
                    memory.lastOpen,
                )
            }
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_AFTER_MILLIS), null)

    /**
     * Emits each of [presentation]'s values, and emits it again when the first timed snooze of
     * its rows ends and for each one after it. The timer is set again whenever the presentation
     * changes, and none runs while no row is snoozed until a time.
     *
     * The tab reads the presentation only through this flow, never through a second
     * subscription to the store. The store's thread resumes each subscription on its own, so a
     * second one could get the presentation only after the tab has drawn it, miss a snooze that
     * ended in between, and leave its row asleep until the next minute tick.
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    private fun wakeAtSnoozeEnds(presentation: Flow<SessionPresentation?>): Flow<SessionPresentation?> = presentation.transformLatest { current ->
        emit(current)
        while (current != null) {
            val now = clock.now()
            val wakeAt = nextSnoozeWakeAt(current.groupRows, now) ?: break
            delay(wakeAt - now)
            emit(current)
        }
    }

    /** Records that the session [sessionId] was opened from the row [rowKey], by the row or one of its lines, so the row opens it next. */
    fun recordOpen(rowKey: String, sessionId: String) {
        memory.update { it.copy(lastOpen = it.lastOpen + (rowKey to sessionId)) }
    }

    /** Unfolds the row [rowKey] to show a line per session, or folds it again. Its "n quiet" choice stays. */
    fun toggleUnfolded(rowKey: String) {
        memory.update { it.copy(unfolded = if (rowKey in it.unfolded) it.unfolded - rowKey else it.unfolded + rowKey) }
    }

    /** Shows every quiet session of the row [rowKey], which its "n quiet" line stood for. */
    fun showQuiet(rowKey: String) {
        memory.update { it.copy(quietShown = it.quietShown + rowKey) }
    }

    /** Shows every entry of Waiting on you, or only the first few again. */
    fun setWaitingExpanded(expanded: Boolean) {
        memory.update { it.copy(expanded = it.expanded.copy(waiting = expanded)) }
    }

    /** Shows every row of the project [projectId] (null for no project), or only the first few again. */
    fun setProjectExpanded(projectId: String?, expanded: Boolean) {
        memory.update {
            val ids = it.expanded.projectIds
            it.copy(expanded = it.expanded.copy(projectIds = if (expanded) ids + projectId else ids - projectId))
        }
    }

    /** Opens the Done shelf on its newest rows, or closes it. */
    fun toggleDone() {
        memory.update { it.copy(doneShelfLimit = if (it.doneShelfLimit == null) DONE_SHELF_LIMIT else null) }
    }

    /** Shows more of the open Done shelf. */
    fun showMoreDone() {
        memory.update { it.copy(doneShelfLimit = it.doneShelfLimit?.plus(DONE_SHELF_STEP)) }
    }

    /** Unfolds or folds the Working shelf, and saves the choice. */
    fun setWorkingOpen(open: Boolean) = savePreference(WorkingOpenSetting, open)

    /** Unfolds or folds the Snoozed shelf, and saves the choice. */
    fun setSnoozedOpen(open: Boolean) = savePreference(SnoozedOpenSetting, open)

    /** Groups the rows by state or by project, and saves the choice. */
    fun setGrouping(grouping: SidebarGrouping) = savePreference(GroupingSetting, grouping)

    /** Sets which rows show, and saves the choice. */
    fun setShow(show: SidebarShow) = savePreference(ShowSetting, show)

    /**
     * Sets [setting] to [value] at once, so it is drawn before the controller answers, then
     * writes that one setting, after every earlier write. When the write fails, the failure is
     * reported and, if it is the setting's latest write, the setting goes back to the value the
     * controller last confirmed. An older write's failure changes nothing, so a newer choice is
     * never undone, and another setting is never touched.
     */
    private fun <T> savePreference(setting: SidebarSetting<T>, value: T) {
        writeCount += 1
        val write = writeCount
        latestWrites[setting] = write
        preferences.update { it?.let { setting.write(it, value) } }
        calls.launchCall(
            viewModelScope,
            client.value,
            onFailure = {
                if (latestWrites[setting] == write) preferences.update { it?.let { setting.write(it, setting.read(confirmed)) } }
            },
        ) { api ->
            writes.withLock {
                api.updateUserSettings(setting.patch(value))
                confirmed = setting.write(confirmed, value)
            }
        }
    }
}

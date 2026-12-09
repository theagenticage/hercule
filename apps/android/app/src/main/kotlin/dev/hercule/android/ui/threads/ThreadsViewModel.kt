package dev.hercule.android.ui.threads

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.hercule.android.app.ControllerClient
import dev.hercule.android.controller.ControllerApiException
import dev.hercule.android.office.listWaiting
import dev.hercule.android.threads.DEFAULT_SIDEBAR_PREFERENCES
import dev.hercule.android.threads.DONE_SHELF_LIMIT
import dev.hercule.android.threads.DONE_SHELF_STEP
import dev.hercule.android.threads.ExpandedSections
import dev.hercule.android.threads.SessionPresentation
import dev.hercule.android.threads.SidebarChoices
import dev.hercule.android.threads.SidebarPreferences
import dev.hercule.android.threads.SidebarRow
import dev.hercule.android.threads.nextSnoozeWakeAt
import dev.hercule.android.threads.readSidebarPreferences
import dev.hercule.android.threads.selectSidebar
import dev.hercule.android.ui.CallFailures
import dev.hercule.android.ui.STOP_AFTER_MILLIS
import dev.hercule.android.ui.countWaitingThreads
import dev.hercule.android.ui.readFromClient
import dev.hercule.android.ui.tickEveryMinute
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
import kotlinx.coroutines.flow.merge
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.transformLatest
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.SerializationException

/**
 * The choices of the Threads tab kept in memory only: which sections are [expanded], the session
 * last opened from each row ([lastOpen], by row key), and how many rows the Done shelf shows
 * ([doneShelfLimit], null while it is closed).
 */
private data class TabMemory(val expanded: ExpandedSections, val lastOpen: Map<String, String>, val doneShelfLimit: Int?)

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

    private val memory = MutableStateFlow(TabMemory(ExpandedSections(waiting = false, projectIds = emptySet()), emptyMap(), doneShelfLimit = null))

    /** The user's sidebar preferences, or null until they are read. */
    private val preferences = MutableStateFlow<SidebarPreferences?>(null)

    init {
        viewModelScope.launch {
            val api = client.filterNotNull().first().api
            fun fallBackToDefaults(): SidebarPreferences {
                calls.report("The Threads choices could not be read, so the list shows the defaults.")
                return DEFAULT_SIDEBAR_PREFERENCES
            }
            preferences.value = try {
                readSidebarPreferences(api.readUserSettings())
            } catch (_: ControllerApiException) {
                fallBackToDefaults()
            } catch (_: IOException) {
                fallBackToDefaults()
            } catch (_: SerializationException) {
                fallBackToDefaults()
            }
        }
    }

    /** The Threads tab, or null until the store's presentation and the preferences are read. */
    val state: StateFlow<ThreadsUiState?> = client
        .readFromClient { open ->
            val store = open.store
            val ticks = merge(tickEveryMinute(clock), wakeAtSnoozeEnds(store.presentation))
            combine(store.presentation, store.projects, ticks, memory, preferences) { presentation, projects, _, memory, preferences ->
                if (presentation == null || projects == null || preferences == null) return@combine null
                val now = clock.now()
                val choices = SidebarChoices(
                    now = now,
                    // The assistants are the Office's: the tab lists Threads and Agent sessions only.
                    waiting = listWaiting(presentation.waitingSessions, emptyList(), emptyMap()),
                    expanded = memory.expanded,
                    doneShelfLimit = memory.doneShelfLimit,
                    unfolded = emptySet(),
                    quietShown = emptySet(),
                    lastOpen = memory.lastOpen,
                    preferences = preferences,
                )
                ThreadsUiState(selectSidebar(presentation, choices), projects, now, ZoneId.systemDefault(), countWaitingThreads(presentation.sessions))
            }
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_AFTER_MILLIS), null)

    /**
     * Emits when the first timed snooze of [presentation]'s rows ends, and again for each one
     * after it. The timer is set again whenever the presentation changes, and none runs while
     * no row is snoozed until a time.
     */
    @OptIn(ExperimentalCoroutinesApi::class)
    private fun wakeAtSnoozeEnds(presentation: Flow<SessionPresentation?>): Flow<Unit> = presentation.transformLatest { current ->
        while (current != null) {
            val now = clock.now()
            val wakeAt = nextSnoozeWakeAt(current.groupRows, now) ?: break
            delay(wakeAt - now)
            emit(Unit)
        }
    }

    /** Records that [row] was opened at [SidebarRow.openId], so the row opens that session again. */
    fun recordOpen(row: SidebarRow) {
        memory.update { it.copy(lastOpen = it.lastOpen + (row.row.key to row.openId)) }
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
    fun setWorkingOpen(open: Boolean) {
        savePreference(open, { it.workingOpen }, { preferences, value -> preferences.copy(workingOpen = value) }) { UserSettings(sidebarWorkingOpen = it) }
    }

    /** Unfolds or folds the Snoozed shelf, and saves the choice. */
    fun setSnoozedOpen(open: Boolean) {
        savePreference(open, { it.snoozedOpen }, { preferences, value -> preferences.copy(snoozedOpen = value) }) { UserSettings(sidebarSnoozedOpen = it) }
    }

    /**
     * Sets one preference to [value] at once, so it is drawn before the controller answers, then
     * writes that one setting, [patch] of it. When the write fails, the failure is reported and
     * the preference goes back to the value it had, unless it no longer holds [value]: a newer
     * choice, or another preference's write, is never undone. [read] and [write] are the
     * preference's getter and setter.
     */
    private fun <T> savePreference(
        value: T,
        read: (SidebarPreferences) -> T,
        write: (SidebarPreferences, T) -> SidebarPreferences,
        patch: (T) -> UserSettings,
    ) {
        // The screen draws nothing, so offers no choice, until the preferences are read.
        val previous = read(checkNotNull(preferences.value))
        preferences.update { it?.let { write(it, value) } }
        calls.launchCall(
            viewModelScope,
            client.value,
            onFailure = { preferences.update { it?.let { if (read(it) == value) write(it, previous) else it } } },
        ) { it.updateUserSettings(patch(value)) }
    }
}

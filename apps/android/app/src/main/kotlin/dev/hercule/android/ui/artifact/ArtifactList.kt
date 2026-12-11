package dev.hercule.android.ui.artifact

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.hercule.android.app.ControllerClient
import dev.hercule.android.controller.LiveMessage
import dev.hercule.android.office.formatAge
import dev.hercule.android.theme.BoldWeight
import dev.hercule.android.ui.Hairline
import dev.hercule.android.ui.LaneHead
import dev.hercule.android.ui.LaneTitle
import dev.hercule.android.ui.NavBar
import dev.hercule.android.ui.STOP_AFTER_MILLIS
import dev.hercule.android.ui.buildUiTextStyle
import dev.hercule.android.ui.bureauColors
import dev.hercule.android.ui.tickEveryMinute
import dev.hercule.android.wire.ArtifactSummary
import kotlin.time.Instant
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.filterIsInstance
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn

/**
 * The artifacts of a thread, for its Artifacts screen: the thread's own ([own]) and those of the
 * workspace's other threads ([others]), each newest first, with the titles of the threads that put
 * them ([threadTitles]) as the phone's lists hold them.
 */
data class ArtifactList(val own: List<ArtifactSummary>, val others: List<ArtifactSummary>, val threadTitles: Map<String, String>)

/**
 * Reads the artifacts of the thread whose session is [sessionId] for [ArtifactListScreen], and
 * again on each push of the `artifact` topic, which names sessions, so every push reads the list.
 */
class ArtifactListViewModel(client: StateFlow<ControllerClient?>, sessionId: String) : ViewModel() {
    /** The list, or why it could not be read, with the time its ages are written at; null until read. */
    val state: StateFlow<Pair<ArtifactRead<ArtifactList>, Instant>?> =
        combine(
            client.readArtifacts(again = { open -> open.live.subscribe("artifact").filterIsInstance<LiveMessage.Invalidated>().map {} }) { open ->
                val workspaceId = open.api.readSession(sessionId).workspaceId
                val (own, others) = open.api.listArtifacts(sessionId, workspaceId).partition { it.sessionId == sessionId }
                ArtifactList(own, others, open.store.sessions.value.orEmpty().associate { it.id to it.title })
            },
            tickEveryMinute(),
        ) { read, now -> read?.let { it to now } }
            .stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_AFTER_MILLIS), null)
}

/**
 * Draws a thread's Artifacts screen, reached from its ⋮ menu: "This thread", then "Other threads
 * in this workspace", each row with its title, revision, thread and age. A row opens its newest
 * revision with [onOpen]. [read] is the list or why it failed, and [now] writes the ages.
 */
@Composable
fun ArtifactListScreen(read: ArtifactRead<ArtifactList>, now: Instant, onBack: () -> Unit, onOpen: (ArtifactSummary) -> Unit) {
    val colors = bureauColors
    Column(Modifier.fillMaxSize().background(colors.bg).windowInsetsPadding(WindowInsets.safeDrawing)) {
        NavBar(onBack, "Back to the thread", head = { Text("Artifacts", style = buildUiTextStyle(15.sp, BoldWeight), color = colors.ink) })
        when (read) {
            is ArtifactRead.Failed -> Notice(read.reason)
            is ArtifactRead.Done -> {
                val list = read.value
                if (list.own.isEmpty() && list.others.isEmpty()) {
                    Notice("No artifacts in this thread or its workspace yet.")
                } else {
                    LazyColumn(Modifier.fillMaxSize().background(colors.surface), contentPadding = PaddingValues(horizontal = 8.dp, vertical = 4.dp)) {
                        // A row of the thread's own names no thread.
                        section("This thread", list.own, emptyMap(), now, onOpen)
                        section("Other threads in this workspace", list.others, list.threadTitles, now, onOpen)
                    }
                }
            }
        }
    }
}

/**
 * Adds a section headed [title] with one row per artifact of [artifacts], naming the thread that
 * put it by [threadTitles] when they hold it, or nothing when there are none.
 */
private fun LazyListScope.section(title: String, artifacts: List<ArtifactSummary>, threadTitles: Map<String, String>, now: Instant, onOpen: (ArtifactSummary) -> Unit) {
    if (artifacts.isEmpty()) return
    item(key = title) { LaneHead { LaneTitle(title) } }
    items(artifacts, key = { it.id }) { artifact ->
        val newest = artifact.newest
        val thread = threadTitles[artifact.sessionId]
        Column(Modifier.fillMaxWidth().clickable(role = Role.Button) { onOpen(artifact) }.padding(horizontal = 8.dp, vertical = 10.dp)) {
            Text(newest.title, style = buildUiTextStyle(15.sp, BoldWeight, lineHeight = 1.3f), color = bureauColors.ink, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Text(
                listOfNotNull("Revision ${newest.revision}", thread, formatAge(newest.at, now)).joinToString(" · "),
                style = buildUiTextStyle(12.sp),
                color = bureauColors.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Hairline(Modifier.padding(horizontal = 8.dp))
    }
}

/** Draws [text] muted, where the list would be: why it could not be read, or that it is empty. */
@Composable
private fun Notice(text: String) {
    Text(text, Modifier.fillMaxSize().background(bureauColors.surface).padding(24.dp), style = buildUiTextStyle(14.sp), color = bureauColors.muted)
}

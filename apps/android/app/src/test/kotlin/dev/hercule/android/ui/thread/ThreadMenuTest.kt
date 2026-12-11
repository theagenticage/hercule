package dev.hercule.android.ui.thread

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureScreenRoboImage
import dev.hercule.android.office.AT
import dev.hercule.android.office.buildSession
import dev.hercule.android.threads.ArchivePlan
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.threads.RowAction
import dev.hercule.android.threads.RowChange
import dev.hercule.android.threads.describeRows
import dev.hercule.android.threads.listThreadMenuActions
import dev.hercule.android.ui.BureauTheme
import dev.hercule.android.ui.fixtures.buildBookThreadState
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.ThreadDone
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.hours
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Tests the Thread screen's ⋮ menu (spec 18 §Thread, "The ⋮ menu"): it lists the actions of the
 * row that holds the session on screen, a tap takes one on that row, its Snooze shows the choices
 * under a Back row, its Archive… asks about the row as it was at the tap, and Artifacts opens
 * the thread's artifacts, also for a session no row holds. Draws the book's Fix thread with its menu open.
 */
@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
class ThreadMenuTest {
    @get:Rule
    val compose = createComposeRule()

    private val now = AT + 2.hours

    /** The changes asked for, each with the title of its row. */
    private val taken = mutableListOf<Pair<String, RowChange>>()

    /** The plans the Archive dialog sent. */
    private val archived = mutableListOf<ArchivePlan>()

    /** How many times Artifacts was tapped. */
    private var openedArtifacts = 0

    private var state by mutableStateOf(buildBookThreadState())

    /** Returns the state of the Thread screen showing [session], alone in its row, as `observeThreadState` makes it. */
    private fun buildState(session: Session): ThreadUiState {
        val row = describeRows(listOf(session)).single()
        return buildBookThreadState().copy(title = session.title, now = now, row = row, menuActions = listThreadMenuActions(row, session, now))
    }

    private fun show(shown: ThreadUiState, dark: Boolean = false) {
        state = shown
        compose.setContent {
            BureauTheme(dark = dark) {
                ThreadScreen(
                    state,
                    onBack = {},
                    backLabel = "Back to Threads",
                    onDecide = { _, _ -> },
                    onAnswer = { _, _ -> },
                    onSend = { _, _ -> },
                    onOpenSender = {},
                    onRowAction = { row, change -> taken += row.title to change },
                    readArchiveKeptDays = { 7 },
                    onArchive = { archived += it },
                    onOpenArtifacts = { openedArtifacts++ },
                )
            }
        }
    }

    private fun tap(text: String) {
        compose.onNodeWithText(text).performClick()
        compose.waitForIdle()
    }

    private fun openMenu() {
        compose.onNodeWithContentDescription("More").performClick()
        compose.waitForIdle()
    }

    /** Returns which of the menu's possible entries show, in the order the list is checked. */
    private fun entriesShown(): List<String> =
        listOf("Mark done", "Reopen", "Mark as unread", "Snooze", "Unsnooze", "Archive…")
            .filter { compose.onAllNodesWithText(it).fetchSemanticsNodes().isNotEmpty() }

    @Test
    fun `the menu of a live row lists its actions, and a tap takes one on the row`() {
        show(buildState(buildSession("s-1", title = "Ship v2.4").copy(workspaceId = "w-1", lastTurnEndedAt = AT + 1.hours, seenThroughAt = AT + 1.hours)))

        openMenu()
        val shown = entriesShown()
        tap("Mark as unread")

        assertEquals(listOf("Mark done", "Mark as unread", "Snooze", "Archive…"), shown)
        assertEquals(listOf<Pair<String, RowChange>>("Ship v2.4" to RowAction.MarkUnread("s-1")), taken)
        compose.onAllNodesWithText("Mark done").assertCountEquals(0)
    }

    @Test
    fun `the menu of a Done row offers Reopen and Archive…`() {
        show(buildState(buildSession("s-1", title = "Ship v2.4").copy(workspaceId = "w-1", done = ThreadDone(AT, "user"))))

        openMenu()

        assertEquals(listOf("Reopen", "Archive…"), entriesShown())
    }

    @Test
    fun `a session no row holds has a menu of Artifacts alone, and Artifacts opens them`() {
        // As the screen draws a session the list no longer holds.
        show(buildBookThreadState().copy(row = null, menuActions = emptyList()))

        openMenu()
        val shown = entriesShown()
        tap("Artifacts")

        assertEquals(emptyList(), shown)
        assertEquals(1, openedArtifacts)
        compose.onAllNodesWithText("Artifacts").assertCountEquals(0)
    }

    @Test
    fun `Snooze opens the choices under a Back row, and Back returns to the actions`() {
        show(buildState(buildSession("s-1", title = "Ship v2.4").copy(workspaceId = "w-1")))
        openMenu()

        tap("Snooze")
        val whileChoosing = entriesShown()
        compose.onNodeWithText("Until there's news").assertExists()
        tap("Snooze")

        assertEquals(listOf("Snooze"), whileChoosing)
        assertEquals(listOf("Mark done", "Snooze", "Archive…"), entriesShown())
        compose.onAllNodesWithText("Until there's news").assertCountEquals(0)
        assertTrue(taken.isEmpty())
    }

    @Test
    fun `Archive… archives the row as it was at the tap`() {
        show(buildState(buildSession("s-1", title = "Ship v2.4").copy(workspaceId = "w-1")))
        val tapped: GroupRow = checkNotNull(state.row)
        openMenu()

        tap("Archive…")
        // The row changes while the dialog asks.
        state = state.copy(row = tapped.copy(title = "Ship v2.5"))
        compose.waitForIdle()
        tap("Archive")

        assertEquals(listOf(ArchivePlan(listOf(tapped), skippedWorking = 0, leftOver = 0)), archived)
    }

    @Test
    fun drawsThreadMenuInWhitehaven() {
        show(buildBookThreadState())
        openMenu()
        // The menu is a window of its own, which only a capture of the whole screen includes.
        @OptIn(ExperimentalRoborazziApi::class)
        captureScreenRoboImage()
    }
}

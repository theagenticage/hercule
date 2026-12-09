package dev.hercule.android.ui.threads

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.longClick
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTouchInput
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureScreenRoboImage
import dev.hercule.android.threads.ArchivePlan
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.ui.BureauTheme
import dev.hercule.android.ui.fixtures.buildBookThreadsState
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Tests Archive on the Threads screen: Archive… in a Done row's sheet, "Archive all" at the end of
 * the open Done shelf's head, and the confirmation both open, which asks about the rows as they
 * are now. Draws the confirmation, light and dark.
 */
@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
class ArchiveDialogTest {
    @get:Rule
    val compose = createComposeRule()

    /** The plans Archive sent. */
    private val archived = mutableListOf<ArchivePlan>()

    /** How many times the days were read. */
    private var daysRead = 0

    /** The days the settings read gives, or null for a read that failed. */
    private var keptDays: Int? = 7

    private var state by mutableStateOf(buildBookThreadsState(doneOpen = true))

    private fun show(dark: Boolean = false) {
        compose.setContent {
            BureauTheme(dark = dark) {
                ThreadsScreen(
                    state,
                    onOpenFromRow = { _, _ -> },
                    onOpenSession = {},
                    onSetWaitingExpanded = {},
                    onSetProjectExpanded = { _, _ -> },
                    onSetWorkingOpen = {},
                    onSetSnoozedOpen = {},
                    onToggleDone = {},
                    onShowMoreDone = {},
                    onSetGrouping = {},
                    onSetShow = {},
                    onToggleUnfolded = {},
                    onShowQuiet = {},
                    onRowAction = { _, _ -> },
                    readArchiveKeptDays = {
                        daysRead += 1
                        keptDays
                    },
                    onArchive = { archived += it },
                    onSelectTab = {},
                )
            }
        }
    }

    private fun rowTitled(title: String): GroupRow = state.groupRows.values.single { it.title == title }

    /** Replaces the rows [change] returns a new row for, leaving the others as they are. */
    private fun changeRows(change: (GroupRow) -> GroupRow?) {
        state = state.copy(groupRows = state.groupRows.mapValues { (_, row) -> change(row) ?: row })
        compose.waitForIdle()
    }

    private fun GroupRow.working(): GroupRow = copy(members = members.map { it.copy(working = true) })

    /** Scrolls the list to the row titled [title], presses it long, and taps Archive… in its sheet. */
    private fun tapArchiveOf(title: String) {
        compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasText(title))
        compose.onNodeWithText(title).performTouchInput { longClick() }
        compose.waitForIdle()
        compose.onNodeWithText("Archive…").performClick()
        compose.waitForIdle()
    }

    private fun tapArchiveAll() {
        compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasText("Archive all"))
        compose.onNodeWithText("Archive all").performClick()
        compose.waitForIdle()
    }

    @Test
    fun `Archive… of a row that works is drawn disabled with why, and asks nothing`() {
        show()
        changeRows { row -> row.working().takeIf { row.title == "Fix coupon stacking on sale items" } }

        tapArchiveOf("Fix coupon stacking on sale items")

        compose.onNodeWithText("Archive…").assertIsNotEnabled()
        compose.onNodeWithText("Fix coupon stacking on sale items is working. Stop it first.").assertExists()
        assertEquals(0, daysRead)
    }

    @Test
    fun `Archive… asks with the controller's days, and Archive sends the row as it is now`() {
        keptDays = 1
        show()

        tapArchiveOf("Fix coupon stacking on sale items")
        compose.onNodeWithText("Archive Fix coupon stacking on sale items?").assertExists()
        compose.onNodeWithText("once nobody has used it for 1 day, files", substring = true).assertExists()
        changeRows { row -> row.copy(title = "Fix coupon stacking").takeIf { row.title == "Fix coupon stacking on sale items" } }
        compose.onNodeWithText("Archive Fix coupon stacking?").assertExists()
        compose.onNodeWithText("Archive").performClick()
        compose.waitForIdle()

        assertEquals(listOf(ArchivePlan(listOf(rowTitled("Fix coupon stacking")), skippedWorking = 0, leftOver = 0)), archived)
        compose.onAllNodesWithText("Keep it").assertCountEquals(0)
    }

    @Test
    fun `Keep it closes the confirmation and archives nothing`() {
        show()
        tapArchiveOf("Fix coupon stacking on sale items")

        compose.onNodeWithText("Keep it").performClick()
        compose.waitForIdle()

        compose.onAllNodesWithText("Archive Fix coupon stacking on sale items?").assertCountEquals(0)
        assertEquals(emptyList(), archived)
    }

    @Test
    fun `a settings read that fails opens no confirmation`() {
        keptDays = null
        show()

        tapArchiveOf("Fix coupon stacking on sale items")

        assertEquals(1, daysRead)
        compose.onAllNodesWithText("Keep it").assertCountEquals(0)
    }

    @Test
    fun `the confirmation of a row closes once no row has its key`() {
        show()
        tapArchiveOf("Fix coupon stacking on sale items")
        val key = rowTitled("Fix coupon stacking on sale items").key

        state = state.copy(groupRows = state.groupRows - key)
        compose.waitForIdle()

        compose.onAllNodesWithText("Keep it").assertCountEquals(0)
    }

    @Test
    fun `Archive all asks about every row on the shelf, drawn or not, and closes once its plan takes no row`() {
        keptDays = 3
        show()

        tapArchiveAll()
        compose.onNodeWithText("Archive 38 rows?").assertExists()
        compose.onNodeWithText("once nobody has used it for 3 days, files", substring = true).assertExists()
        changeRows { row -> row.working().takeIf { row.title == "Fix coupon stacking on sale items" } }
        compose.onNodeWithText("Archive 37 rows?").assertExists()
        changeRows { row -> row.working().takeIf { row.doneAt != null } }

        compose.onAllNodesWithText("Keep it").assertCountEquals(0)
    }

    @Test
    fun `Archive all is disabled while every row on the shelf works, and TalkBack reads why`() {
        show()
        changeRows { row -> row.working().takeIf { row.doneAt != null } }

        compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasText("Archive all"))

        compose.onNodeWithText("Archive all")
            .assertIsNotEnabled()
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "No row can be archived now: each one is working."))
    }

    @Test
    fun `Archive all is disabled while the oldest row that does not work holds more than one archive takes, and TalkBack reads why`() {
        show()
        changeRows { row -> row.copy(threadIds = List(501) { "t-$it" }).takeIf { row.title == "Older done thread 27" } }

        compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasText("Archive all"))

        compose.onNodeWithText("Archive all")
            .assertIsNotEnabled()
            .assert(
                SemanticsMatcher.expectValue(
                    SemanticsProperties.StateDescription,
                    "No row can be archived here: the oldest one holds more than 500 threads.",
                ),
            )
    }

    @Test
    fun drawsArchiveDialogInWhitehaven() = captureArchiveDialog(dark = false)

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsArchiveDialogInOrientExpress() = captureArchiveDialog(dark = true)

    // The dialog is a window of its own, which only a capture of the whole screen includes.
    @OptIn(ExperimentalRoborazziApi::class)
    private fun captureArchiveDialog(dark: Boolean) {
        show(dark)
        tapArchiveOf("Fix coupon stacking on sale items")
        captureScreenRoboImage()
    }
}

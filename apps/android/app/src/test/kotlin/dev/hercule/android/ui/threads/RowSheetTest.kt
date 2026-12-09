package dev.hercule.android.ui.threads

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.assertCountEquals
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
import dev.hercule.android.threads.RowAction
import dev.hercule.android.ui.BureauTheme
import dev.hercule.android.ui.fixtures.buildBookOfficeState
import dev.hercule.android.ui.fixtures.buildBookThreadsState
import dev.hercule.android.ui.office.OfficeScreen
import dev.hercule.android.wire.ApprovalDecision
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Tests the sheet a long press on a row opens, on the Threads screen and in the Office, the ask
 * card's body included: it lists the row's actions under its title, a tap takes one, and it
 * closes once its row is gone. Draws it open over a Threads row, light and dark.
 */
@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
class RowSheetTest {
    @get:Rule
    val compose = createComposeRule()

    /** The actions taken, as the title of the row and the action. */
    private val taken = mutableListOf<Pair<String, RowAction>>()

    /** The answers given on the ask card. */
    private val decided = mutableListOf<ApprovalDecision>()

    private var threadsState by mutableStateOf(buildBookThreadsState(doneOpen = false))

    private fun showThreads(dark: Boolean = false) {
        compose.setContent {
            BureauTheme(dark = dark) {
                ThreadsScreen(
                    threadsState,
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
                    onRowAction = { row, action -> taken += row.title to action },
                    onSelectTab = {},
                )
            }
        }
    }

    private fun showOffice() {
        compose.setContent {
            BureauTheme(dark = false) {
                OfficeScreen(
                    buildBookOfficeState(),
                    onOpen = {},
                    onDecide = { _, decision -> decided += decision },
                    onRowAction = { row, action -> taken += row.title to action },
                    onSelectTab = {},
                )
            }
        }
    }

    /** Scrolls the list to the row titled [title] and presses it long. */
    private fun longPress(title: String) {
        compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasText(title))
        compose.onNodeWithText(title).performTouchInput { longClick() }
        compose.waitForIdle()
    }

    @Test
    fun `a long press on a Threads row lists its actions under its title, and a tap takes one`() {
        showThreads()

        longPress("Read the Stripe v14 changelog")
        compose.onAllNodesWithText("Read the Stripe v14 changelog").assertCountEquals(2)
        compose.onNodeWithText("Mark done").performClick()
        compose.waitForIdle()

        assertEquals(listOf("Read the Stripe v14 changelog" to RowAction.MarkDone), taken)
        compose.onAllNodesWithText("Mark done").assertCountEquals(0)
    }

    @Test
    fun `a long press on an Office row lists its actions under its title, and a tap takes one`() {
        showOffice()

        longPress("Add iDEAL research")
        compose.onAllNodesWithText("Add iDEAL research").assertCountEquals(2)
        compose.onNodeWithText("Mark done").performClick()
        compose.waitForIdle()

        assertEquals(listOf("Add iDEAL research" to RowAction.MarkDone), taken)
    }

    @Test
    fun `a long press on the ask card's question opens its row's sheet`() {
        showOffice()

        compose.onNodeWithText("git push", substring = true).performTouchInput { longClick() }
        compose.waitForIdle()
        compose.onNodeWithText("Mark done").performClick()
        compose.waitForIdle()

        assertEquals(listOf("Fix 3‑D Secure checkout for EU cards" to RowAction.MarkDone), taken)
    }

    @Test
    fun `a long press on the ask card's Allow answers it and opens no sheet`() {
        showOffice()

        compose.onNodeWithText("Allow").performTouchInput { longClick() }
        compose.waitForIdle()

        assertEquals(listOf(ApprovalDecision.Allow), decided)
        compose.onAllNodesWithText("Mark done").assertCountEquals(0)
    }

    @Test
    fun `the sheet closes once its row is gone, and stays closed when it comes back`() {
        showThreads()
        longPress("Read the Stripe v14 changelog")
        val full = threadsState
        val key = full.groupRows.values.single { it.title == "Read the Stripe v14 changelog" }.key

        threadsState = full.copy(groupRows = full.groupRows - key)
        compose.waitForIdle()
        val whileGone = compose.onAllNodesWithText("Mark done").fetchSemanticsNodes().size
        threadsState = full
        compose.waitForIdle()

        assertEquals(0, whileGone)
        compose.onAllNodesWithText("Mark done").assertCountEquals(0)
    }

    @Test
    fun drawsRowSheetInWhitehaven() = captureRowSheet(dark = false)

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsRowSheetInOrientExpress() = captureRowSheet(dark = true)

    // The sheet is a window of its own, which only a capture of the whole screen includes.
    @OptIn(ExperimentalRoborazziApi::class)
    private fun captureRowSheet(dark: Boolean) {
        showThreads(dark)
        // The row is on screen as the list opens, so the capture shows the list unscrolled.
        compose.onNodeWithText("Read the Stripe v14 changelog").performTouchInput { longClick() }
        compose.waitForIdle()
        captureScreenRoboImage()
    }
}

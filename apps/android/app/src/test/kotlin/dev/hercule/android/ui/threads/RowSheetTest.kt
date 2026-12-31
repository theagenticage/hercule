package dev.hercule.android.ui.threads

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.SemanticsActions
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
import dev.hercule.android.threads.RowChange
import dev.hercule.android.threads.RowSnooze
import dev.hercule.android.threads.SnoozeUntil
import dev.hercule.android.ui.BureauTheme
import dev.hercule.android.ui.fixtures.buildBookOfficeState
import dev.hercule.android.ui.fixtures.buildBookThreadsState
import dev.hercule.android.ui.office.OfficeScreen
import dev.hercule.android.wire.ApprovalDecision
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.minutes
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Tests the sheet a long press on a row opens, on the Threads screen and in the Office, the ask
 * card's body included: it lists the row's actions under its title, a tap takes one, and it
 * closes once its row is gone. TalkBack offers the same actions on each row. Draws it open over a
 * Threads row, light and dark.
 */
@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
class RowSheetTest {
    @get:Rule
    val compose = createComposeRule()

    /** The changes asked for, as the title of the row and the change. */
    private val taken = mutableListOf<Pair<String, RowChange>>()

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
                    readArchiveKeptDays = { null },
                    onArchive = {},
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
                    readArchiveKeptDays = { null },
                    onArchive = {},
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

        assertEquals(listOf<Pair<String, RowChange>>("Read the Stripe v14 changelog" to RowAction.MarkDone), taken)
        compose.onAllNodesWithText("Mark done").assertCountEquals(0)
    }

    @Test
    fun `a long press on an Office row lists its actions under its title, and a tap takes one`() {
        showOffice()

        longPress("Add iDEAL research")
        compose.onAllNodesWithText("Add iDEAL research").assertCountEquals(2)
        compose.onNodeWithText("Mark done").performClick()
        compose.waitForIdle()

        assertEquals(listOf<Pair<String, RowChange>>("Add iDEAL research" to RowAction.MarkDone), taken)
    }

    @Test
    fun `a long press on the ask card's question opens its row's sheet`() {
        showOffice()

        compose.onNodeWithText("git push", substring = true).performTouchInput { longClick() }
        compose.waitForIdle()
        compose.onNodeWithText("Mark done").performClick()
        compose.waitForIdle()

        assertEquals(listOf<Pair<String, RowChange>>("Fix 3‑D Secure checkout for EU cards" to RowAction.MarkDone), taken)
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
    fun `Snooze opens the choices under a Back row, and Back returns to the actions`() {
        showThreads()
        longPress("Read the Stripe v14 changelog")

        compose.onNodeWithText("Snooze").performClick()
        compose.waitForIdle()
        compose.onAllNodesWithText("Mark done").assertCountEquals(0)
        compose.onNodeWithText("Until there's news").assertExists()
        compose.onNodeWithText("Snooze").performClick()
        compose.waitForIdle()

        compose.onNodeWithText("Mark done").assertExists()
        compose.onAllNodesWithText("Until there's news").assertCountEquals(0)
        assertTrue(taken.isEmpty())
    }

    @Test
    fun `the choices are made again as the minute moves, and a choice snoozes until exactly the time it shows`() {
        showThreads()
        longPress("Read the Stripe v14 changelog")
        compose.onNodeWithText("Snooze").performClick()
        compose.waitForIdle()
        val shownFirst = threadsState.now

        threadsState = threadsState.copy(now = shownFirst + 1.minutes)
        compose.waitForIdle()
        compose.onNodeWithText("10:42").performClick()
        compose.waitForIdle()

        assertEquals(listOf<Pair<String, RowChange>>("Read the Stripe v14 changelog" to SnoozeUntil(shownFirst + 1.minutes + 1.hours)), taken)
        compose.onAllNodesWithText("Until there's news").assertCountEquals(0)
    }

    @Test
    fun `the choices give way to the actions once the row is snoozed from elsewhere`() {
        showThreads()
        longPress("Read the Stripe v14 changelog")
        compose.onNodeWithText("Snooze").performClick()
        compose.waitForIdle()
        val full = threadsState
        val row = full.groupRows.values.single { it.title == "Read the Stripe v14 changelog" }

        threadsState = full.copy(groupRows = full.groupRows + (row.key to row.copy(snooze = RowSnooze(until = null, at = full.now))))
        compose.waitForIdle()

        compose.onAllNodesWithText("Until there's news").assertCountEquals(0)
        compose.onNodeWithText("Unsnooze").assertExists()
    }

    /** Scrolls the list to the row titled [title] and returns the custom actions TalkBack offers on it. */
    private fun customActionsOf(title: String): List<CustomAccessibilityAction> {
        compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasText(title))
        return compose.onNodeWithText(title).fetchSemanticsNode().config[SemanticsActions.CustomActions]
    }

    /** Takes the custom action named [label] on the row titled [title], as TalkBack does. */
    private fun takeCustomAction(title: String, label: String) {
        val action = customActionsOf(title).single { it.label == label }
        compose.runOnIdle { action.action() }
        compose.waitForIdle()
    }

    @Test
    fun `a Threads row offers its sheet's actions to TalkBack, and one calls its action`() {
        showThreads()

        assertEquals(listOf("Mark done", "Pin", "Snooze"), customActionsOf("Read the Stripe v14 changelog").map { it.label })
        takeCustomAction("Read the Stripe v14 changelog", "Mark done")

        assertEquals(listOf<Pair<String, RowChange>>("Read the Stripe v14 changelog" to RowAction.MarkDone), taken)
    }

    @Test
    fun `an Office row offers its sheet's actions to TalkBack, and Snooze opens the sheet at the choices with no Back row`() {
        showOffice()

        assertEquals(listOf("Mark done", "Pin", "Snooze"), customActionsOf("Add iDEAL research").map { it.label })
        takeCustomAction("Add iDEAL research", "Snooze")

        compose.onNodeWithText("Until there's news").assertExists()
        compose.onAllNodesWithText("Snooze").assertCountEquals(0)
        assertTrue(taken.isEmpty())
    }

    @Test
    fun `a disabled Archive… is left out of the custom actions`() {
        val actions = buildRowCustomActions(listOf(RowAction.Reopen, RowAction.Archive("Ship v2.4 is working. Stop it first."))) {}

        assertEquals(listOf("Reopen"), actions.map { it.label })
    }

    @Test
    fun drawsRowSheetInWhitehaven() = captureRowSheet(dark = false)

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsRowSheetInOrientExpress() = captureRowSheet(dark = true)

    @Test
    fun drawsSnoozeChoicesInWhitehaven() = captureRowSheet(dark = false, choosing = true)

    // The sheet is a window of its own, which only a capture of the whole screen includes.
    @OptIn(ExperimentalRoborazziApi::class)
    private fun captureRowSheet(dark: Boolean, choosing: Boolean = false) {
        showThreads(dark)
        // The row is on screen as the list opens, so the capture shows the list unscrolled.
        compose.onNodeWithText("Read the Stripe v14 changelog").performTouchInput { longClick() }
        compose.waitForIdle()
        if (choosing) {
            compose.onNodeWithText("Snooze").performClick()
            compose.waitForIdle()
        }
        captureScreenRoboImage()
    }
}

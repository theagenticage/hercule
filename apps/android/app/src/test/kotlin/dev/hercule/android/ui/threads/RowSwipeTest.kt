package dev.hercule.android.ui.threads

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.test.assertCountEquals
import androidx.compose.ui.test.hasScrollToNodeAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeLeft
import androidx.compose.ui.test.swipeRight
import androidx.compose.ui.test.swipeWithVelocity
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.captureRoboImage
import dev.hercule.android.threads.RowAction
import dev.hercule.android.threads.RowChange
import dev.hercule.android.threads.RowSwipes
import dev.hercule.android.ui.BureauTheme
import dev.hercule.android.ui.fixtures.buildBookThreadsState
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Tests the swipes on a Threads row with real touch input (spec 18 §Threads, "Row actions", "The
 * gestures"): let go past half the row's width it acts, sooner it springs back whatever the
 * swipe's speed, the row is drawn in its place after, a direction with no action does not move
 * it, a row that loses its swipes while held goes back, and a swipe right to Snooze opens the
 * sheet at the choices. Draws a row mid-swipe.
 */
@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
class RowSwipeTest {
    @get:Rule
    val compose = createComposeRule()

    /** The changes asked for, as the title of the row and the change. */
    private val taken = mutableListOf<Pair<String, RowChange>>()

    /** A live row with a Thread not yet Done: swipe left marks it done, swipe right snoozes it. */
    private val live = "Read the Stripe v14 changelog"

    private fun showThreads() {
        compose.setContent {
            BureauTheme(dark = false) {
                ThreadsScreen(
                    buildBookThreadsState(doneOpen = true),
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
                    onRowAction = { row, change -> taken += row.title to change },
                    readArchiveKeptDays = { null },
                    onArchive = {},
                    onSelectTab = {},
                )
            }
        }
    }

    /** Returns where the row titled [title] starts, in pixels from the root's left, unclipped by the list. */
    private fun leftOf(title: String): Float = compose.onNodeWithText(title).fetchSemanticsNode().positionInRoot.x

    /** Swipes the row titled [title] left over [fraction] of its width. */
    private fun swipeRowLeft(title: String, fraction: Float) {
        compose.onNodeWithText(title).performTouchInput {
            swipeLeft(startX = centerX + width * fraction / 2, endX = centerX - width * fraction / 2)
        }
        compose.waitForIdle()
    }

    @Test
    fun `a swipe left let go past half the row's width marks the row done`() {
        showThreads()

        swipeRowLeft(live, fraction = 0.8f)

        assertEquals(listOf<Pair<String, RowChange>>(live to RowAction.MarkDone), taken)
    }

    @Test
    fun `a row that stays after its swipe's action is drawn in its place`() {
        showThreads()
        val before = leftOf(live)

        swipeRowLeft(live, fraction = 0.8f)

        assertEquals(before, leftOf(live))
    }

    @Test
    fun `a swipe let go under half springs back and does nothing`() {
        showThreads()
        val before = leftOf(live)

        swipeRowLeft(live, fraction = 0.4f)

        assertEquals(before, leftOf(live))
        assertTrue(taken.isEmpty())
    }

    @Test
    fun `a fast fling let go under half springs back and does nothing`() {
        showThreads()
        val before = leftOf(live)

        // 10 000 px/s, far past the speed at which SwipeToDismissBox and anchoredDraggable act.
        compose.onNodeWithText(live).performTouchInput {
            swipeWithVelocity(start = Offset(centerX + width * 0.2f, centerY), end = Offset(centerX - width * 0.2f, centerY), endVelocity = 10_000f)
        }
        compose.waitForIdle()

        assertEquals(before, leftOf(live))
        assertTrue(taken.isEmpty())
    }

    @Test
    fun `a swipe cancelled past half springs back and does nothing`() {
        showThreads()
        val before = leftOf(live)

        compose.onNodeWithText(live).performTouchInput {
            down(center)
            moveBy(Offset(-width * 0.8f, 0f))
            cancel()
        }
        compose.waitForIdle()

        assertEquals(before, leftOf(live))
        assertTrue(taken.isEmpty())
    }

    @Test
    fun `a second swipe started while the first springs back stays under the finger`() {
        showThreads()
        val before = leftOf(live)
        compose.mainClock.autoAdvance = false
        compose.onNodeWithText(live).performTouchInput {
            down(center)
            moveBy(Offset(-width * 0.4f, 0f))
            up()
        }
        // The first spring is on its way back, not yet home.
        compose.mainClock.advanceTimeBy(48)

        compose.onNodeWithText(live).performTouchInput {
            down(center)
            moveBy(Offset(-width * 0.3f, 0f))
        }
        compose.mainClock.advanceTimeByFrame()
        val held = leftOf(live)
        compose.mainClock.advanceTimeBy(1_000)

        assertTrue(held < before)
        assertEquals(held, leftOf(live))
    }

    @Test
    fun `a row that loses its swipes while held goes back to its place and does nothing`() {
        var swipes by mutableStateOf(RowSwipes(left = null, right = RowAction.Snooze))
        val swiped = mutableListOf<RowAction>()
        compose.setContent {
            BureauTheme(dark = false) {
                SwipeRow(swipes, onSwipe = { swiped += it }) { Text("Row", Modifier.fillMaxWidth().height(62.dp)) }
            }
        }
        val before = leftOf("Row")
        compose.onNodeWithText("Row").performTouchInput {
            down(center)
            moveBy(Offset(width * 0.8f, 0f))
        }

        // As when every Thread of the row is marked Done elsewhere and its Agent session asks.
        swipes = RowSwipes(left = null, right = null)
        compose.waitForIdle()
        compose.onNodeWithText("Row").performTouchInput { up() }
        compose.waitForIdle()

        assertEquals(before, leftOf("Row"))
        assertTrue(swiped.isEmpty())
    }

    @Test
    fun `a swipe in a direction with no action does not move the row`() {
        showThreads()
        // On the Done shelf a row swipes left to Reopen, and right to nothing.
        val done = "Fix coupon stacking on sale items"
        compose.onNode(hasScrollToNodeAction()).performScrollToNode(hasText(done))
        val before = leftOf(done)

        compose.onNodeWithText(done).performTouchInput {
            down(center)
            moveBy(Offset(width * 0.4f, 0f))
        }
        val whileHeld = leftOf(done)
        compose.onNodeWithText(done).performTouchInput { up() }

        assertEquals(before, whileHeld)
        assertTrue(taken.isEmpty())
    }

    @Test
    fun `a swipe right on a row that can be snoozed opens the sheet at the snooze choices, with no Back row`() {
        showThreads()

        compose.onNodeWithText(live).performTouchInput { swipeRight(startX = centerX - width * 0.4f, endX = centerX + width * 0.4f) }
        compose.waitForIdle()

        compose.onNodeWithText("Until there's news").assertExists()
        compose.onAllNodesWithText("Snooze").assertCountEquals(0)
        assertTrue(taken.isEmpty())
    }

    @Test
    fun drawsSwipedRowInWhitehaven() {
        showThreads()

        compose.onNodeWithText(live).performTouchInput {
            down(center)
            moveBy(Offset(-width * 0.35f, 0f))
        }
        compose.waitForIdle()
        compose.onRoot().captureRoboImage()
    }
}

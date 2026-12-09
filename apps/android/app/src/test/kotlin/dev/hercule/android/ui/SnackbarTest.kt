package dev.hercule.android.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.click
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.hercule.android.ui.fixtures.buildBookThreadsState
import dev.hercule.android.ui.threads.ThreadsScreen
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Tests the app's snackbar as its host draws it over the screens: just above the Threads
 * screen's tab bar, where its Undo takes a real tap outside the bar's own bounds, above the higher
 * bar while two screens show, and on a screen with no bar, as a screen still loading is. Draws it
 * with Undo, light and dark.
 */
@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
class SnackbarTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun `a tap on Undo above the tab bar calls the snackbar's Undo`() {
        var undone = 0
        compose.setContent {
            BureauTheme(dark = false) { ThreadsWithSnackbar(ShownSnackbar("Marked done", onUndo = { undone += 1 })) }
        }

        // A touch at Undo's centre, as a finger lands, rather than its semantics action, so it
        // proves the touch reaches Undo where it is drawn.
        val undo = compose.onNodeWithText("Undo").fetchSemanticsNode().boundsInRoot
        compose.onRoot().performTouchInput { click(undo.center) }

        assertEquals(1, undone)
    }

    @Test
    fun `the snackbar shows on a screen with no bar`() {
        compose.setContent {
            BureauTheme(dark = false) {
                SnackbarHost(ShownSnackbar("Marked done", onUndo = {})) { Box(Modifier.fillMaxSize()) }
            }
        }

        compose.onNodeWithText("Marked done").assertIsDisplayed()
    }

    @Test
    fun `with two screens' bars, the snackbar sits above the higher, then above the one that stays`() {
        // As a predictive Back gesture draws it: the Thread's composer, 120 dp, and the Office's
        // tab bar behind it, 60 dp, added last; then the gesture is cancelled and the Office goes.
        var officeShown by mutableStateOf(true)
        compose.setContent {
            BureauTheme(dark = false) {
                SnackbarHost(ShownSnackbar("Marked done", onUndo = {})) {
                    Box(Modifier.fillMaxSize()) {
                        Box(Modifier.align(Alignment.BottomCenter)) { SnackbarAbove { Spacer(Modifier.fillMaxWidth().height(120.dp)) } }
                        if (officeShown) {
                            Box(Modifier.align(Alignment.BottomCenter)) { SnackbarAbove { Spacer(Modifier.fillMaxWidth().height(60.dp)) } }
                        }
                    }
                }
            }
        }
        // Undo fills the snackbar's 48 dp height, which keeps 8 dp clear of the bar below it:
        // 844 - 120 - 8.
        val undoBottom = { compose.onNodeWithText("Undo").fetchSemanticsNode().boundsInRoot.bottom }
        val expected = with(compose.density) { 716.dp.toPx() }

        val whileBoth = undoBottom()
        officeShown = false
        compose.waitForIdle()

        assertEquals(expected, whileBoth)
        assertEquals(expected, undoBottom())
    }

    @Test
    fun drawsSnackbarWithUndoInWhitehaven() = captureScreen(dark = false) { ThreadsWithSnackbar(ShownSnackbar("Marked 3 done", onUndo = {})) }

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsSnackbarWithUndoInOrientExpress() = captureScreen(dark = true) { ThreadsWithSnackbar(ShownSnackbar("Marked 3 done", onUndo = {})) }
}

/** Draws the book's Threads screen in the snackbar's host with [snackbar] showing, and no callbacks. */
@Composable
private fun ThreadsWithSnackbar(snackbar: ShownSnackbar) {
    SnackbarHost(snackbar) {
        ThreadsScreen(
            buildBookThreadsState(doneOpen = false),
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
            readArchiveKeptDays = { null },
            onArchive = {},
            onSelectTab = {},
        )
    }
}

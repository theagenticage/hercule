package dev.hercule.android.ui

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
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
 * Tests the app's snackbar where the Threads screen draws it, over the list just above the tab
 * bar: its Undo takes a tap there, outside the bar's own bounds. Draws it with Undo, light and
 * dark.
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

        compose.onNodeWithText("Undo").performClick()

        assertEquals(1, undone)
    }

    @Test
    fun drawsSnackbarWithUndoInWhitehaven() = captureScreen(dark = false) { ThreadsWithSnackbar(ShownSnackbar("Marked 3 done", onUndo = {})) }

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsSnackbarWithUndoInOrientExpress() = captureScreen(dark = true) { ThreadsWithSnackbar(ShownSnackbar("Marked 3 done", onUndo = {})) }
}

/** Draws the book's Threads screen with [snackbar] showing, and no callbacks. */
@Composable
private fun ThreadsWithSnackbar(snackbar: ShownSnackbar) {
    CompositionLocalProvider(LocalSnackbar provides snackbar) {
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
            onSelectTab = {},
        )
    }
}

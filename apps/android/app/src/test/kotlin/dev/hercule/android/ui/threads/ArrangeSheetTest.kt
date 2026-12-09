package dev.hercule.android.ui.threads

import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.ExperimentalRoborazziApi
import com.github.takahirom.roborazzi.captureScreenRoboImage
import dev.hercule.android.threads.DEFAULT_SIDEBAR_PREFERENCES
import dev.hercule.android.threads.SidebarPreferences
import dev.hercule.android.ui.BureauTheme
import dev.hercule.android.ui.fixtures.buildBookThreadsState
import dev.hercule.android.wire.SidebarShow
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Draws the Arrange sheet open over the book's Threads list: with the default choices in
 * Whitehaven, and with a Show value set on a newer version in Orient Express.
 */
@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ArrangeSheetTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    @Config(qualifiers = "w390dp-h844dp-xhdpi")
    fun drawsArrangeSheetInWhitehaven() = captureArrangeSheet(DEFAULT_SIDEBAR_PREFERENCES, dark = false)

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsArrangeSheetWithUnknownShowInOrientExpress() =
        captureArrangeSheet(DEFAULT_SIDEBAR_PREFERENCES.copy(show = SidebarShow("later")), dark = true)

    // The sheet is a window of its own, which only a capture of the whole screen includes.
    @OptIn(ExperimentalRoborazziApi::class)
    private fun captureArrangeSheet(preferences: SidebarPreferences, dark: Boolean) {
        compose.setContent {
            BureauTheme(dark = dark) {
                ThreadsScreen(
                    buildBookThreadsState(doneOpen = false, preferences),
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
                    onSelectTab = {},
                )
            }
        }
        compose.onNodeWithContentDescription("Arrange threads").performClick()
        compose.waitForIdle()
        captureScreenRoboImage()
    }
}

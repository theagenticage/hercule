package dev.hercule.android.ui

import androidx.compose.runtime.Composable
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Draws the page a tab shows when its lists could not be read the first time: the Threads tab
 * refused by the controller, light and dark, and the Office while a retry runs.
 */
@RunWith(AndroidJUnit4::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ReadFailedScreenTest {
    @Test
    @Config(qualifiers = "w390dp-h844dp-xhdpi")
    fun drawsRefusedThreadsInWhitehaven() = captureScreen(dark = false) { DrawRefusedThreads() }

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsRefusedThreadsInOrientExpress() = captureScreen(dark = true) { DrawRefusedThreads() }

    @Test
    @Config(qualifiers = "w390dp-h844dp-xhdpi")
    fun drawsOfficeRetryingInWhitehaven() = captureScreen(dark = false) {
        ReadFailedScreen(
            "Office",
            "The Office could not be loaded",
            Tab.Office,
            ReadFailure("The controller could not be reached.", retrying = true),
            onRetry = {},
            onSelectTab = {},
        )
    }
}

/** Draws the Threads tab whose sessions the controller refused to list. */
@Composable
private fun DrawRefusedThreads() {
    ReadFailedScreen(
        "Threads",
        "Your threads could not be loaded",
        Tab.Threads,
        ReadFailure("The query string is not valid.", retrying = false),
        onRetry = {},
        onSelectTab = {},
    )
}

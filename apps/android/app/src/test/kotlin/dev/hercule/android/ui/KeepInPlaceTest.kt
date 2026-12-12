package dev.hercule.android.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.Text
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.unit.dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/**
 * Checks [keepInPlaceWhenToggled] where nothing opens under the toggle: the change moves nothing,
 * so nothing is corrected, and a later scroll is left alone. The Thread screen's own toggles are
 * checked in ToggleInPlaceTest.
 */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
class KeepInPlaceTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun `a toggle that opens nothing leaves a later scroll alone`() {
        compose.setContent {
            val list = rememberLazyListState()
            CompositionLocalProvider(LocalToggleList provides list) {
                LazyColumn(Modifier.fillMaxSize(), list, reverseLayout = true) {
                    items(40) { index ->
                        if (index == 5) {
                            var open by rememberSaveable { mutableStateOf(false) }
                            Text("Toggle", Modifier.fillMaxWidth().height(40.dp).keepInPlaceWhenToggled(open).clickable { open = !open })
                        } else {
                            Box(Modifier.fillMaxWidth().height(60.dp))
                        }
                    }
                }
            }
        }
        val before = compose.onNodeWithText("Toggle").getUnclippedBoundsInRoot().top
        compose.onNodeWithText("Toggle").performClick()
        assertEquals(before.value, compose.onNodeWithText("Toggle").getUnclippedBoundsInRoot().top.value, 0.5f)

        compose.onNode(hasScrollAction()).performSemanticsAction(SemanticsActions.ScrollBy) { scrollBy -> scrollBy(0f, 200f) }

        // 200 pixels are 100dp on this screen, and a list laid out from the bottom moves its rows down.
        assertEquals(100f, compose.onNodeWithText("Toggle").getUnclippedBoundsInRoot().top.value - before.value, 0.5f)
    }
}

package dev.hercule.android.ui

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot

/** The list whose toggles [keepInPlaceWhenToggled] keeps in place, or null outside one. */
val LocalToggleList = staticCompositionLocalOf<LazyListState?> { null }

/**
 * Keeps a toggle where it is on the screen when it opens or shuts ([open] changes), by scrolling
 * the list of [LocalToggleList] by as far as the change moved it. In a list that keeps its newest
 * row at the bottom, what opens under a toggle grows the row upward, and would push the toggle up
 * out from under the finger that tapped it.
 *
 * Only the layout of the frame that drew the change moves the list. A toggle drawn open from the
 * start, such as one restored after the screen rotated, moves nothing, and nor does a later
 * scroll. The list stops at its ends, so a toggle near one may still move a little.
 */
@Composable
fun Modifier.keepInPlaceWhenToggled(open: Boolean): Modifier {
    val list = LocalToggleList.current ?: return this
    val place = remember { TogglePlace(open) }
    SideEffect {
        if (open != place.open) {
            place.open = open
            place.topBefore = place.top
        }
    }
    // By the next frame the change has been laid out, so a toggle that did not move keeps no
    // correction for a later layout.
    LaunchedEffect(open) {
        withFrameNanos {}
        place.topBefore = null
    }
    return onGloballyPositioned { coordinates ->
        val top = coordinates.positionInRoot().y
        place.top = top
        val before = place.topBefore ?: return@onGloballyPositioned
        place.topBefore = null
        // A list laid out from the bottom scrolls its content down for a positive delta.
        val moved = top - before
        list.dispatchRawDelta(if (list.layoutInfo.reverseLayout) -moved else moved)
    }
}

/** Where a toggle was last laid out, whether it was open then, and where it was before it changed. */
private class TogglePlace(var open: Boolean) {
    var top: Float? = null
    var topBefore: Float? = null
}

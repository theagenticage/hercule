package dev.hercule.android.ui.threads

import androidx.compose.animation.core.animate
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.absoluteOffset
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.AbsoluteAlignment
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hercule.android.theme.MediumWeight
import dev.hercule.android.threads.RowAction
import dev.hercule.android.threads.RowSwipes
import dev.hercule.android.ui.BureauIcon
import dev.hercule.android.ui.BureauIcons
import dev.hercule.android.ui.buildUiTextStyle
import dev.hercule.android.ui.bureauColors
import kotlin.math.roundToInt
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

/**
 * Draws [content], a Threads row, so that it can be swiped left and right as [swipes] say (spec
 * 18 §Threads, "Row actions", "The gestures"). While it is swiped, the action of that direction
 * is drawn behind it, its icon and word on the side the row uncovers. Let go past half the row's
 * width, [onSwipe] gets the action; either way the row then springs back, so a row that stays
 * after its action is drawn in its place. Only where the row is let go decides, never how fast it
 * moved. A swipe the system cancels only springs back, and the next swipe stops a spring still on
 * its way, so the row stays under the finger. A direction with no action does not move the row,
 * and a row that loses both while swiped goes back to its place at once, doing nothing.
 *
 * Built on [detectHorizontalDragGestures], which tells a swipe let go from one cancelled.
 * SwipeToDismissBox and anchoredDraggable also settle by the fling's speed, past a fixed speed
 * the app cannot raise, so a fast swipe let go under half would act; draggable stops a cancelled
 * swipe as it stops one let go.
 */
@Composable
fun SwipeRow(swipes: RowSwipes, onSwipe: (RowAction) -> Unit, content: @Composable () -> Unit) {
    // Positive to the right, in pixels on screen whatever the layout direction, as the swipes are.
    var offset by remember { mutableFloatStateOf(0f) }
    var width by remember { mutableIntStateOf(0) }
    var springBack by remember { mutableStateOf<Job?>(null) }
    val scope = rememberCoroutineScope()
    // Read when a swipe moves or ends, so a gesture that outlives a recomposition acts on the row as it is.
    val currentSwipes by rememberUpdatedState(swipes)
    val currentOnSwipe by rememberUpdatedState(onSwipe)
    val release = { springBack = scope.launch { animate(offset, 0f) { value, _ -> offset = value } } }
    val swipeable = swipes.left != null || swipes.right != null
    // A row that can no longer be swiped ends the gesture without a cancel, so it is put back here.
    LaunchedEffect(swipeable) {
        if (!swipeable) {
            springBack?.cancel()
            offset = 0f
        }
    }
    Box(Modifier.clipToBounds().onSizeChanged { width = it.width }) {
        when {
            offset < 0 -> swipes.left?.let { SwipeAction(it, AbsoluteAlignment.CenterRight, Modifier.matchParentSize()) }
            offset > 0 -> swipes.right?.let { SwipeAction(it, AbsoluteAlignment.CenterLeft, Modifier.matchParentSize()) }
        }
        Box(
            Modifier
                .absoluteOffset { IntOffset(offset.roundToInt(), 0) }
                .background(bureauColors.bg)
                .pointerInput(swipeable) {
                    if (!swipeable) return@pointerInput
                    detectHorizontalDragGestures(
                        onDragStart = { springBack?.cancel() },
                        onDragEnd = {
                            when {
                                offset < -width / 2f -> currentSwipes.left?.let(currentOnSwipe)
                                offset > width / 2f -> currentSwipes.right?.let(currentOnSwipe)
                            }
                            release()
                        },
                        onDragCancel = { release() },
                    ) { change, delta ->
                        change.consume()
                        val swipes = currentSwipes
                        offset = (offset + delta).coerceIn(if (swipes.left != null) -width.toFloat() else 0f, if (swipes.right != null) width.toFloat() else 0f)
                    }
                },
        ) { content() }
    }
}

/**
 * Draws [action] behind a swiped row, at [alignment]: its icon and its word, "Done" for Mark done
 * and its label for the others ("Reopen", "Snooze", "Unsnooze").
 */
@Composable
private fun SwipeAction(action: RowAction, alignment: Alignment, modifier: Modifier) {
    val colors = bureauColors
    Box(modifier.background(colors.sunken).padding(horizontal = 20.dp), contentAlignment = alignment) {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            val icon = when (action) {
                RowAction.MarkDone -> BureauIcons.Check
                RowAction.Reopen -> BureauIcons.Undo
                else -> BureauIcons.Alarm
            }
            BureauIcon(icon, colors.ink)
            Text(if (action == RowAction.MarkDone) "Done" else action.label, style = buildUiTextStyle(13.sp, MediumWeight), color = colors.ink)
        }
    }
}

package dev.hercule.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hercule.android.theme.MediumWeight
import kotlin.math.roundToInt

/** The app's snackbar as a screen draws it: the message's [text], and [onUndo] when it offers Undo. */
class ShownSnackbar(val text: String, val onUndo: (() -> Unit)?)

/**
 * The tops of the bars the screens end in ([SnackbarAbove]), in root pixels, by the bar that
 * holds each, oldest first. The snackbar sits above the newest, which is the screen opened last
 * while two screens show during a transition.
 */
private class SnackbarFloors {
    private val tops = mutableStateListOf<Pair<Any, Float>>()

    /** Returns the top of the newest bar, or null while no screen shows one. */
    fun readTop(): Float? = tops.lastOrNull()?.second

    /** Records that the bar [owner] has its top at [top]. */
    fun hold(owner: Any, top: Float) {
        val index = tops.indexOfFirst { it.first === owner }
        if (index < 0) tops += owner to top else if (tops[index].second != top) tops[index] = owner to top
    }

    /** Forgets the bar [owner], which has left the screen. */
    fun release(owner: Any) {
        tops.removeAll { it.first === owner }
    }
}

private val LocalSnackbarFloors = staticCompositionLocalOf<SnackbarFloors?> { null }

/**
 * Draws [content], the screens, with the app's one [snackbar] over them while one shows. The app
 * draws it once, around every screen, so the snackbar shows on any screen, one still loading
 * included, and opening or leaving a screen neither closes nor restarts it.
 *
 * The snackbar sits just above the bar the screen in front ends in ([SnackbarAbove]): the tab
 * bar, or the composer of the Thread and Assistant screens. A screen with no bar has it at the
 * bottom, clear of the system bars.
 */
@Composable
fun SnackbarHost(snackbar: ShownSnackbar?, content: @Composable () -> Unit) {
    val floors = remember { SnackbarFloors() }
    CompositionLocalProvider(LocalSnackbarFloors provides floors) {
        Layout(contents = listOf(content, { if (snackbar != null) Snackbar(snackbar, overBar = floors.readTop() != null) })) { (screens, snackbars), constraints ->
            val screenPlaceables = screens.map { it.measure(constraints) }
            val snackbarPlaceables = snackbars.map { it.measure(constraints.copy(minHeight = 0)) }
            layout(constraints.maxWidth, constraints.maxHeight) {
                screenPlaceables.forEach { it.place(0, 0) }
                val hostTop = coordinates?.positionInRoot()?.y ?: 0f
                val bottom = floors.readTop()?.let { (it - hostTop).roundToInt() } ?: constraints.maxHeight
                snackbarPlaceables.forEach { it.place(0, bottom - it.height) }
            }
        }
    }
}

/**
 * Draws [bar], the bar at the bottom of a screen, and marks it as the bar the app's snackbar
 * shows just above ([SnackbarHost]). Outside a [SnackbarHost] it draws [bar] alone.
 */
@Composable
fun SnackbarAbove(bar: @Composable () -> Unit) {
    val floors = LocalSnackbarFloors.current
    if (floors == null) {
        bar()
        return
    }
    val owner = remember { Any() }
    DisposableEffect(floors, owner) { onDispose { floors.release(owner) } }
    Box(Modifier.onGloballyPositioned { floors.hold(owner, it.positionInRoot().y) }) { bar() }
}

/**
 * Draws [snackbar], the desktop's `.side-toast` drawn for a phone: its text in the surface colour
 * on the ink, wrapped when it is long, then "Undo" with a 48 dp touch target when it offers
 * one. It keeps clear of the system bar at the bottom unless it is [overBar], a screen's bar that
 * already does. TalkBack reads it out when it shows.
 */
@Composable
private fun Snackbar(snackbar: ShownSnackbar, overBar: Boolean) {
    val colors = bureauColors
    val shape = RoundedCornerShape(12.dp)
    val style = buildUiTextStyle(14.sp, lineHeight = 1.35f)
    val insets = if (overBar) WindowInsetsSides.Horizontal else WindowInsetsSides.Horizontal + WindowInsetsSides.Bottom
    Row(
        Modifier
            .windowInsetsPadding(WindowInsets.safeDrawing.only(insets))
            .padding(horizontal = 12.dp, vertical = 8.dp)
            .fillMaxWidth()
            .bureauShadow(BureauElevation.Lifted, shape)
            .background(colors.ink, shape)
            .heightIn(min = 48.dp)
            .semantics { liveRegion = LiveRegionMode.Polite }
            .padding(start = 16.dp, end = if (snackbar.onUndo == null) 16.dp else 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(snackbar.text, Modifier.weight(1f).padding(vertical = 12.dp), style = style, color = colors.surface)
        snackbar.onUndo?.let { onUndo ->
            Text(
                "Undo",
                Modifier
                    .heightIn(min = 48.dp)
                    .clickable(role = Role.Button, onClick = onUndo)
                    .wrapContentHeight()
                    .padding(horizontal = 12.dp),
                style = buildUiTextStyle(14.sp, MediumWeight, lineHeight = 1.35f),
                color = colors.surface,
            )
        }
    }
}

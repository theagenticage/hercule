package dev.hercule.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hercule.android.theme.MediumWeight

/** The app's snackbar as a screen draws it: the message's [text], and [onUndo] when it offers Undo. */
class ShownSnackbar(val text: String, val onUndo: (() -> Unit)?)

/**
 * The message the app's one snackbar shows now, or null for none. The app provides it once,
 * above every screen, so opening or leaving a screen neither closes nor restarts it.
 */
val LocalSnackbar = compositionLocalOf<ShownSnackbar?> { null }

/**
 * Draws [bar], the bar at the bottom of a screen, and over what lies above it the app's
 * snackbar ([LocalSnackbar]) while one shows. The bar keeps its own size, so the snackbar takes
 * no room from the list above it. The tab bar and the composer of the Thread and Assistant
 * screens draw it, so the snackbar is always just above the bar the screen ends in.
 */
@Composable
fun SnackbarAbove(bar: @Composable () -> Unit) {
    val snackbar = LocalSnackbar.current
    Layout(contents = listOf(bar, { if (snackbar != null) Snackbar(snackbar) })) { (barParts, snackbarParts), constraints ->
        val barPlaceables = barParts.map { it.measure(constraints) }
        val snackbarPlaceables = snackbarParts.map { it.measure(constraints.copy(minHeight = 0, maxHeight = Constraints.Infinity)) }
        layout(barPlaceables.maxOfOrNull { it.width } ?: 0, barPlaceables.maxOfOrNull { it.height } ?: 0) {
            barPlaceables.forEach { it.place(0, 0) }
            snackbarPlaceables.forEach { it.place(0, -it.height) }
        }
    }
}

/**
 * Draws [snackbar], the desktop's `.side-toast` drawn for a phone: its text in the surface colour
 * on the ink, wrapped when it is long, then "Undo" with a 48 dp touch target when it offers
 * one. TalkBack reads it out when it shows.
 */
@Composable
private fun Snackbar(snackbar: ShownSnackbar) {
    val colors = bureauColors
    val shape = RoundedCornerShape(12.dp)
    val style = buildUiTextStyle(14.sp, lineHeight = 1.35f)
    Row(
        Modifier
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))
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

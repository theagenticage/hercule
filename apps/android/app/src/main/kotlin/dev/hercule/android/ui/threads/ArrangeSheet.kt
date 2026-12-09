package dev.hercule.android.ui.threads

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hercule.android.theme.MediumWeight
import dev.hercule.android.theme.RegularWeight
import dev.hercule.android.threads.SidebarPreferences
import dev.hercule.android.ui.BureauIcon
import dev.hercule.android.ui.BureauIcons
import dev.hercule.android.ui.LaneHead
import dev.hercule.android.ui.LaneTitle
import dev.hercule.android.ui.buildUiTextStyle
import dev.hercule.android.ui.bureauColors
import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.SidebarShow

/** The "Group by" choices, in the desktop's order and words (apps/desktop/src/renderer/shell/arrange-menu.tsx). */
private val GROUPINGS = listOf(SidebarGrouping.State to "By state", SidebarGrouping.Project to "By project")

/** The "Show" choices, in the desktop's order and words. */
private val SHOWS = listOf(SidebarShow.All to "Everything", SidebarShow.HideWorking to "Hide working", SidebarShow.NeedsMe to "Only what needs me")

/**
 * Draws the sheet that arranges the Threads list, the phone's form of the desktop's `ArrangeMenu`
 * (apps/desktop/src/renderer/shell/arrange-menu.tsx), in the shape of the book's `.sheet`: two groups of radio
 * rows, "Group by" and "Show", with the choice of each in [preferences] ticked.
 *
 * A tap on a row calls [onSetGrouping] or [onSetShow] with its choice, and the sheet stays open,
 * so the list behind it changes as the user taps. A tap on the ticked row calls nothing. A value
 * this build does not know, set on a newer version, ticks no row of its group and says so.
 * [onDismiss] closes the sheet.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ArrangeSheet(
    preferences: SidebarPreferences,
    onSetGrouping: (SidebarGrouping) -> Unit,
    onSetShow: (SidebarShow) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = bureauColors
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
        // The phone's sheet is the solid surface, not the book's glass: without a blur, glass would
        // let the list show through the choices.
        containerColor = colors.surface,
        contentColor = colors.ink,
        tonalElevation = 0.dp,
        scrimColor = colors.scrim,
        dragHandle = {
            // The book's `.sheet::before`.
            Box(Modifier.padding(top = 8.dp).size(38.dp, 5.dp).background(colors.line, RoundedCornerShape(3.dp)))
        },
    ) {
        // Scrolls when the choices are taller than the sheet may grow, as in landscape or with a large font.
        Column(Modifier.verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, bottom = 14.dp)) {
            ChoiceGroup("Group by", GROUPINGS, preferences.grouping, onSetGrouping)
            ChoiceGroup("Show", SHOWS, preferences.show, onSetShow)
        }
    }
}

/**
 * Draws one group of radio rows under [title]: a row per choice of [choices], the one equal to
 * [current] ticked. When [current] is none of them, the group says it was set on a newer version.
 */
@Composable
private fun <T> ChoiceGroup(title: String, choices: List<Pair<T, String>>, current: T, onPick: (T) -> Unit) {
    val colors = bureauColors
    LaneHead { LaneTitle(title) }
    if (choices.none { it.first == current }) {
        Text(
            "Set on a newer version of Hercule.",
            Modifier.padding(start = 8.dp, end = 8.dp, bottom = 4.dp),
            style = buildUiTextStyle(12.sp),
            color = colors.muted,
        )
    }
    Column(Modifier.selectableGroup()) {
        choices.forEach { (value, name) ->
            val selected = value == current
            Row(
                Modifier
                    .fillMaxWidth()
                    .heightIn(min = 48.dp)
                    .selectable(selected, role = Role.RadioButton) { if (!selected) onPick(value) }
                    .padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(name, style = buildUiTextStyle(15.sp, if (selected) MediumWeight else RegularWeight), color = colors.ink)
                Spacer(Modifier.weight(1f))
                if (selected) BureauIcon(BureauIcons.Check, colors.ink)
            }
        }
    }
}

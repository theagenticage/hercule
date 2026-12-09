package dev.hercule.android.ui.threads

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hercule.android.theme.BoldWeight
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.threads.RowAction
import dev.hercule.android.threads.listRowActions
import dev.hercule.android.ui.buildUiTextStyle
import dev.hercule.android.ui.bureauColors

/**
 * Draws the sheet of the row whose key is [rowKey], opened by a long press on a Threads row or an
 * Office row: the row's actions ([listRowActions]) under its title. The sheet holds the key, not
 * the row, and looks the row up in [groupRows], every row of the presentation as it is now, so it
 * always acts on the row as it is.
 *
 * A tap on an action calls [onAct] with the row and the action, then [onDismiss]. Closing the
 * sheet any other way calls [onDismiss] alone. Once no row has the key, or the row offers nothing
 * any more, the sheet calls [onDismiss] and draws nothing, so it stays closed if the row comes back.
 */
@Composable
fun RowSheet(rowKey: String, groupRows: Map<String, GroupRow>, onAct: (GroupRow, RowAction) -> Unit, onDismiss: () -> Unit) {
    val row = groupRows[rowKey]
    val actions = row?.let(::listRowActions).orEmpty()
    if (row == null || actions.isEmpty()) {
        LaunchedEffect(rowKey) { onDismiss() }
    } else {
        RowActionSheet(row.title, actions, onAct = { onAct(row, it) }, onDismiss)
    }
}

/**
 * Draws the bottom sheet of a row's [actions], in the shape of the [ArrangeSheet]: the row's
 * [title] on one line, cut at its end, then one 48 dp row per action. A tap on one calls [onAct]
 * and then [onDismiss].
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun RowActionSheet(title: String, actions: List<RowAction>, onAct: (RowAction) -> Unit, onDismiss: () -> Unit) {
    val colors = bureauColors
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
        // The solid surface, as the Arrange sheet's: without a blur, glass would let the list show through.
        containerColor = colors.surface,
        contentColor = colors.ink,
        tonalElevation = 0.dp,
        scrimColor = colors.scrim,
        dragHandle = {
            // The book's `.sheet::before`.
            Box(Modifier.padding(top = 8.dp).size(38.dp, 5.dp).background(colors.line, RoundedCornerShape(3.dp)))
        },
    ) {
        // Scrolls when the actions are taller than the sheet may grow, as in landscape with a large font.
        Column(Modifier.verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, bottom = 14.dp)) {
            Text(
                title,
                Modifier.padding(start = 8.dp, end = 8.dp, top = 12.dp, bottom = 6.dp).semantics { heading() },
                style = buildUiTextStyle(15.sp, BoldWeight),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            actions.forEach { action ->
                Text(
                    action.label,
                    Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clickable(role = Role.Button) {
                            onAct(action)
                            onDismiss()
                        }
                        .wrapContentHeight()
                        .padding(horizontal = 8.dp),
                    style = buildUiTextStyle(15.sp),
                    color = colors.ink,
                )
            }
        }
    }
}

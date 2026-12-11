package dev.hercule.android.ui.threads

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hercule.android.theme.BoldWeight
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.threads.RowAction
import dev.hercule.android.threads.RowChange
import dev.hercule.android.threads.SnoozeChoiceId
import dev.hercule.android.threads.SnoozeUntil
import dev.hercule.android.threads.canSnoozeRow
import dev.hercule.android.threads.isRowSnoozed
import dev.hercule.android.threads.listRowActions
import dev.hercule.android.threads.listSnoozeChoices
import dev.hercule.android.ui.BureauIcon
import dev.hercule.android.ui.BureauIcons
import dev.hercule.android.ui.buildUiTextStyle
import dev.hercule.android.ui.bureauColors
import dev.hercule.android.ui.formatWake
import java.time.ZoneId
import kotlin.time.Instant

/** Which row's sheet shows, by its [rowKey], and whether it opens straight at the snooze choices ([atChoices]). */
data class RowSheetOpening(val rowKey: String, val atChoices: Boolean) : java.io.Serializable

/**
 * Returns [actions], a row's sheet's ([listRowActions]), as TalkBack's custom actions by the
 * names the sheet gives them, each of which calls [onAction] with its action. A disabled Archive…
 * is left out; the sheet, which a long press still opens, says why.
 */
fun buildRowCustomActions(actions: List<RowAction>, onAction: (RowAction) -> Unit): List<CustomAccessibilityAction> =
    actions.filterNot { it is RowAction.Archive && it.blockReason != null }.map { action ->
        CustomAccessibilityAction(action.label) {
            onAction(action)
            true
        }
    }

/** Offers [customActions], a row's ([buildRowCustomActions]), to TalkBack on the row, when there are any. */
fun Modifier.offerCustomActions(customActions: List<CustomAccessibilityAction>): Modifier =
    if (customActions.isEmpty()) this else semantics { this.customActions = customActions }

/** What each way to snooze is called, as the desktop's snooze menu calls it (apps/desktop/src/renderer/screens/snooze-menu.tsx). */
private val SnoozeChoiceNames = mapOf(
    SnoozeChoiceId.News to "Until there's news",
    SnoozeChoiceId.Hour to "In 1 hour",
    SnoozeChoiceId.ThreeHours to "In 3 hours",
    SnoozeChoiceId.Evening to "This evening",
    SnoozeChoiceId.Tomorrow to "Tomorrow",
    SnoozeChoiceId.NextWeek to "Next week",
)

/**
 * Draws the sheet of the row whose key is [rowKey], opened by a long press on a Threads row or an
 * Office row: the row's actions ([listRowActions]) at [now] under its title, for [openId], the
 * session the surface opens from a row. The sheet holds the key, not the row, and looks the row
 * up in [groupRows], every row of the presentation as it is now, so it always acts on the row as
 * it is.
 *
 * A tap on an action that makes a change calls [onAct] with the row and the change, then
 * [onDismiss]; a tap on Archive… calls [onArchive] with the row's key, then [onDismiss]. The items
 * are [RowActionItems], so Snooze shows the snooze choices in the same sheet. With [atChoices], as
 * a swipe right or TalkBack's "Snooze" opens it, the sheet opens straight at the choices, with no
 * Back row. Closing the sheet any other way calls [onDismiss] alone. Once no row has the key, or
 * the row offers nothing any more, the sheet calls [onDismiss] and draws nothing, so it stays
 * closed if the row comes back.
 */
@Composable
fun RowSheet(
    rowKey: String,
    atChoices: Boolean,
    groupRows: Map<String, GroupRow>,
    openId: (GroupRow) -> String,
    now: Instant,
    zone: ZoneId,
    onAct: (GroupRow, RowChange) -> Unit,
    onArchive: (rowKey: String) -> Unit,
    onDismiss: () -> Unit,
) {
    val row = groupRows[rowKey]
    val actions = row?.let { listRowActions(it, openId(it), now) }.orEmpty()
    if (row == null || actions.isEmpty()) {
        LaunchedEffect(rowKey) { onDismiss() }
        return
    }
    RowActionSheet(row.title, onDismiss) {
        RowActionItems(
            row,
            actions,
            atChoices,
            now,
            zone,
            onChange = { change ->
                onAct(row, change)
                onDismiss()
            },
            onArchive = {
                onArchive(row.key)
                onDismiss()
            },
        )
    }
}

/**
 * Draws [actions], the actions of [row], one 48 dp item each, as a row's sheet and the Thread
 * screen's ⋮ menu list them. A tap on an action that makes a change calls [onChange] with it; a
 * tap on Archive… calls [onArchive]. While the row works, Archive… is drawn disabled, with why as
 * its second line, and takes no tap.
 *
 * Snooze instead shows the snooze choices in its place, under a "‹ Snooze" Back row that returns
 * to the actions; they are [listSnoozeChoices] at [now] in [zone], so they are made again whenever
 * [now] moves, and a tap on one calls [onChange] with exactly the time it showed. Once the row can
 * no longer be snoozed, or is snoozed already, the choices give way to the actions for good. With
 * [atChoices], the items open straight at the choices, with no Back row.
 */
@Composable
fun RowActionItems(
    row: GroupRow,
    actions: List<RowAction>,
    atChoices: Boolean,
    now: Instant,
    zone: ZoneId,
    onChange: (RowChange) -> Unit,
    onArchive: () -> Unit,
) {
    // As the desktop's `useSnoozeView(canSnooze && !snoozed)`.
    val snoozable = canSnoozeRow(row) && !isRowSnoozed(row, now)
    var choosing by rememberSaveable(row.key) { mutableStateOf(atChoices) }
    // The choices have a Back row once the actions have shown, as they have unless opened at the choices.
    var backable by rememberSaveable(row.key) { mutableStateOf(!atChoices) }
    LaunchedEffect(snoozable) {
        if (!snoozable) {
            choosing = false
            backable = true
        }
    }
    if (choosing && snoozable) {
        if (backable) BackRow("Snooze") { choosing = false }
        listSnoozeChoices(now, zone).forEach { choice ->
            val wake = choice.until?.let { formatWake(it, now, zone, nameTomorrow = false) }
            SheetItem(SnoozeChoiceNames.getValue(choice.id), onClick = { onChange(SnoozeUntil(choice.until)) }) {
                if (wake != null) Text(wake, style = buildUiTextStyle(13.sp), color = bureauColors.faint)
            }
        }
    } else {
        actions.forEach { action ->
            when (action) {
                RowAction.Snooze -> SheetItem(action.label, onClick = { choosing = true }) {
                    BureauIcon(BureauIcons.ChevronRight, bureauColors.faint)
                }
                is RowAction.Archive -> SheetItem(action.label, onClick = onArchive, blockReason = action.blockReason)
                is RowChange -> SheetItem(action.label, onClick = { onChange(action) })
            }
        }
    }
}

/**
 * Draws the bottom sheet of a row, in the shape of the [ArrangeSheet]: the row's [title] on one
 * line, cut at its end, then [items].
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun RowActionSheet(title: String, onDismiss: () -> Unit, items: @Composable () -> Unit) {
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
        // Scrolls when the items are taller than the sheet may grow, as in landscape with a large font.
        Column(Modifier.verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, bottom = 14.dp)) {
            Text(
                title,
                Modifier.padding(start = 8.dp, end = 8.dp, top = 12.dp, bottom = 6.dp).semantics { heading() },
                style = buildUiTextStyle(15.sp, BoldWeight),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            items()
        }
    }
}

/**
 * Draws one 48 dp item of the sheet: its [label], then [trailing] at its end. A tap calls
 * [onClick]. While [blockReason] is set, the item is drawn disabled, in the faint ink with the
 * reason as its second line, and takes no tap.
 */
@Composable
internal fun SheetItem(label: String, onClick: () -> Unit, blockReason: String? = null, trailing: @Composable () -> Unit = {}) {
    val colors = bureauColors
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clickable(enabled = blockReason == null, role = Role.Button, onClick = onClick)
            .padding(horizontal = 8.dp, vertical = if (blockReason == null) 0.dp else 6.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(label, style = buildUiTextStyle(15.sp), color = if (blockReason == null) colors.ink else colors.faint)
            if (blockReason != null) Text(blockReason, style = buildUiTextStyle(13.sp), color = colors.faint)
        }
        trailing()
    }
}

/** Draws the Back row over a sheet's second level, the desktop's `.snooze-back`: a chevron and [label] in bold. A tap calls [onBack]. */
@Composable
private fun BackRow(label: String, onBack: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button, onClickLabel = "Back", onClick = onBack)
            .padding(horizontal = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        BureauIcon(BureauIcons.ChevronLeft, bureauColors.ink, size = 14.dp)
        Text(label, style = buildUiTextStyle(15.sp, BoldWeight), color = bureauColors.ink)
    }
}

package dev.hercule.android.ui.threads

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.hercule.android.theme.BoldWeight
import dev.hercule.android.threads.ArchivePlan
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.threads.buildArchiveTitle
import dev.hercule.android.ui.BureauButton
import dev.hercule.android.ui.ButtonLook
import dev.hercule.android.ui.buildUiTextStyle
import dev.hercule.android.ui.bureauColors

/**
 * What the Archive confirmation asks about while it shows: the row whose key is [rowKey], or,
 * when it is null, the rows "Archive all" takes; and [keptDays], how long the controller keeps an
 * archived workspace nobody uses, as read when the user asked. It holds the key, not the rows, so
 * the dialog always asks about the rows as they are now, and it survives a rotation.
 */
data class ArchiveConfirmation(val rowKey: String?, val keptDays: Int) : java.io.Serializable

/** Returns the plan that archives [row] alone, as the confirmation of one row's Archive… sends it. */
fun planArchiveRow(row: GroupRow): ArchivePlan = ArchivePlan(listOf(row), skippedWorking = 0, leftOver = 0)

/**
 * Draws the confirmation that asks before the rows of [plan] are archived, the desktop's
 * `ArchiveDialog` (apps/desktop/src/renderer/screens/archive-dialog.tsx): the title
 * [buildArchiveTitle] names the rows, the text says archiving is final and that the workspace
 * goes once nobody has used it for [keptDays] days, then "Keep it", which calls [onDismiss], and
 * "Archive", in the failure ink, which calls [onArchive] with [plan] and then [onDismiss], without
 * waiting for the answer. Closing it any other way calls [onDismiss] alone.
 *
 * [plan] is the plan as it is now, made again on every change of the rows. Once it is null or
 * takes no row, the dialog calls [onDismiss] and draws nothing.
 */
@Composable
fun ArchiveDialog(plan: ArchivePlan?, keptDays: Int, onArchive: (ArchivePlan) -> Unit, onDismiss: () -> Unit) {
    if (plan == null || plan.rows.isEmpty()) {
        LaunchedEffect(Unit) { onDismiss() }
        return
    }
    val colors = bureauColors
    // The platform's width is the whole screen on some phones; the margin keeps the dialog off the edges.
    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Column(
            Modifier
                .padding(horizontal = 24.dp)
                .fillMaxWidth()
                .background(colors.surface, RoundedCornerShape(20.dp))
                .verticalScroll(rememberScrollState())
                .padding(20.dp),
        ) {
            Text(
                buildArchiveTitle(plan.rows),
                Modifier.semantics { heading() },
                style = buildUiTextStyle(17.sp, BoldWeight, lineHeight = 1.3f),
                color = colors.ink,
            )
            Text(
                "Its threads leave the sidebar for good and can never be resumed. Their transcripts stay readable. " +
                    "Hercule removes the workspace and everything in it once nobody has used it for $keptDays " +
                    "${if (keptDays == 1) "day" else "days"}, files you never committed included.",
                Modifier.padding(top = 10.dp),
                style = buildUiTextStyle(15.sp, lineHeight = 1.5f),
                color = colors.muted,
            )
            Row(
                Modifier.fillMaxWidth().padding(top = 20.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End),
            ) {
                BureauButton("Keep it", onClick = onDismiss)
                BureauButton(
                    "Archive",
                    onClick = {
                        onArchive(plan)
                        onDismiss()
                    },
                    look = ButtonLook.Danger,
                )
            }
        }
    }
}

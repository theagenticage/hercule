package dev.hercule.android.ui.threads

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hercule.android.theme.MediumWeight
import dev.hercule.android.threads.GroupSummary
import dev.hercule.android.threads.SessionDot
import dev.hercule.android.ui.buildUiTextStyle
import dev.hercule.android.ui.bureauColors

/**
 * Draws a group row's dots, the desktop's `.side-dots`: one 8 dp dot per [GroupSummary.dots],
 * in urgency order, then "+n" in faint for the counted sessions they leave out. A group with no
 * dot draws nothing, so it leaves no gap beside what follows. Accessibility services read
 * [GroupSummary.label] for the whole, never the count on its own.
 *
 * The Threads tab's dots button and the Office's rows both draw it.
 */
@Composable
internal fun SessionDots(summary: GroupSummary) {
    if (summary.dots.isEmpty()) return
    Row(
        Modifier.clearAndSetSemantics { contentDescription = summary.label },
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        // The dots come in urgency order and never change place.
        summary.dots.forEach { SessionDotMark(it) }
        if (summary.hiddenCount > 0) {
            Text(
                "+${summary.hiddenCount}",
                Modifier.padding(start = 2.dp),
                style = buildUiTextStyle(11.sp, MediumWeight).copy(fontFeatureSettings = TABULAR_FIGURES),
                color = bureauColors.faint,
            )
        }
    }
}

/** Draws one dot of a group, the desktop's `.side-dot`: filled in the waiting colour or the working colour, or an empty ring while quiet. */
@Composable
private fun SessionDotMark(dot: SessionDot) {
    val colors = bureauColors
    val dotModifier = Modifier.size(8.dp)
    Box(
        when (dot) {
            SessionDot.Waiting -> dotModifier.background(colors.you, CircleShape).border(1.dp, colors.youInk.copy(alpha = 0.35f), CircleShape)
            SessionDot.Working -> dotModifier.background(colors.accentInk, CircleShape)
            SessionDot.Quiet -> dotModifier.border(1.5.dp, colors.faint, CircleShape)
        },
    )
}

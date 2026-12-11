package dev.hercule.android.ui.artifact

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hercule.android.markdown.MarkdownInline
import dev.hercule.android.theme.BoldWeight
import dev.hercule.android.theme.MediumWeight
import dev.hercule.android.ui.BureauIcon
import dev.hercule.android.ui.BureauIcons
import dev.hercule.android.ui.buildUiTextStyle
import dev.hercule.android.ui.bureauColors

/** Opens an Artifact Revision in the viewer, from a card in a message. */
val LocalArtifactOpener = staticCompositionLocalOf<(MarkdownInline.Artifact) -> Unit> { {} }

/**
 * Draws [artifact] where a message shows it: a card with its title, its revision and Open, which
 * opens it full screen through [LocalArtifactOpener]. The page itself is never drawn in the
 * thread (spec 18, Artifacts).
 */
@Composable
fun ArtifactCard(artifact: MarkdownInline.Artifact) {
    val colors = bureauColors
    val open = LocalArtifactOpener.current
    val shape = RoundedCornerShape(12.dp)
    Row(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.sunken)
            .border(1.dp, colors.line, shape)
            .clickable(role = Role.Button, onClickLabel = "Open") { open(artifact) }
            .padding(horizontal = 14.dp, vertical = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        BureauIcon(BureauIcons.File, colors.muted)
        Column(Modifier.weight(1f)) {
            Text(
                artifact.title.ifEmpty { "Artifact" },
                style = buildUiTextStyle(14.sp, BoldWeight, lineHeight = 1.3f),
                color = colors.ink,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            Text("Revision ${artifact.revision}", style = buildUiTextStyle(12.sp), color = colors.muted)
        }
        Text("Open", style = buildUiTextStyle(13.sp, MediumWeight), color = colors.accentInk)
    }
}

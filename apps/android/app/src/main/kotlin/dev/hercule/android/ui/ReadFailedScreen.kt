package dev.hercule.android.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import dev.hercule.android.faces.Face
import dev.hercule.android.faces.Pose
import dev.hercule.android.theme.BoldWeight
import dev.hercule.android.ui.threads.FirstAssistantLook

/**
 * Draws a tab whose lists could not be read the first time, in place of the blank page that
 * stands for "still reading": the tab's [title] as its screen draws it, then, where the list
 * would be, Hercule unable to reach the controller, [headline], the failure's reason, and Retry,
 * which calls [onRetry]. While the retry runs the button says so and takes no tap. The tab bar
 * stays, so the user can still reach the other tabs, You among them.
 *
 * The middle is laid out as the empty Threads list is, so the two states sit in one place.
 */
@Composable
fun ReadFailedScreen(title: String, headline: String, tab: Tab, failure: ReadFailure, onRetry: () -> Unit, onSelectTab: (Tab) -> Unit) {
    val colors = bureauColors
    Column(Modifier.fillMaxSize().background(colors.bg)) {
        Text(
            title,
            Modifier
                .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
                .padding(start = 20.dp, end = 20.dp, top = 6.dp, bottom = 10.dp),
            style = buildUiTextStyle(28.sp, BoldWeight, letterSpacing = (-0.02).em),
            color = colors.ink,
        )
        Column(
            Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 40.dp, end = 40.dp, top = 188.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Face(FirstAssistantLook, Pose.Away, 56.dp, colors, Modifier.padding(bottom = 10.dp), badgeRing = colors.bg)
            Text(headline, style = buildUiTextStyle(17.sp, BoldWeight), color = colors.ink, textAlign = TextAlign.Center)
            Text(
                failure.reason,
                Modifier.widthIn(max = 270.dp),
                style = buildUiTextStyle(13.sp, lineHeight = 1.45f),
                color = colors.muted,
                textAlign = TextAlign.Center,
            )
            BureauButton(
                if (failure.retrying) "Retrying…" else "Retry",
                onRetry,
                Modifier.padding(top = 10.dp),
                enabled = !failure.retrying,
            )
        }
        TabBar(tab, waitingCount = 0, onSelect = onSelectTab)
    }
}

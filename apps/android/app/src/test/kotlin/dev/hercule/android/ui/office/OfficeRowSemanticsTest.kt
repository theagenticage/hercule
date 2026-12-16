package dev.hercule.android.ui.office

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.hercule.android.office.AT
import dev.hercule.android.office.MOSS_ID
import dev.hercule.android.office.buildOffice
import dev.hercule.android.office.buildRunner
import dev.hercule.android.office.buildSession
import dev.hercule.android.threads.prepareSessionPresentation
import dev.hercule.android.ui.BureauTheme
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionStatus
import dev.hercule.android.wire.ThreadDone
import java.time.ZoneId
import kotlin.time.Duration.Companion.hours
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config

/** Tests what accessibility services hear for an Office row of several sessions. */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
class OfficeRowSemanticsTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun `a row whose sessions draw no dot still says its sessions as its state`() {
        // A Done lead, idle, and its ended review Agent session: no session is counted, so the row draws no dot.
        val sessions = listOf(
            buildSession("s-lead", "Fix checkout").copy(workspaceId = "w-1", done = ThreadDone(AT, "user")),
            buildSession("s-review", "Review the fix", SessionStatus.Exited, resumable = true, agentId = "ag-review", kind = SessionKind.Agent)
                .copy(workspaceId = "w-1", role = "review", createdAt = AT + 1.hours),
        )
        val runners = listOf(buildRunner(MOSS_ID, "moss"))
        val office = buildOffice(prepareSessionPresentation(sessions, emptyList(), runners), emptyList(), emptyMap(), runners, emptyList(), sessions, AT + 2.hours)

        compose.setContent {
            BureauTheme(dark = false) {
                OfficeScreen(OfficeUiState(office, emptyList(), emptySet(), 0, emptyMap(), AT + 2.hours, ZoneId.of("UTC")), onOpen = {}, onDecide = { _, _ -> }, onRowAction = { _, _ -> }, readArchiveKeptDays = { null }, onArchive = {}, onSelectTab = {})
            }
        }

        compose.onNode(hasText("Fix checkout") and hasClickAction())
            .assert(SemanticsMatcher.expectValue(SemanticsProperties.StateDescription, "2 sessions: 1 done, 1 ended"))
    }
}

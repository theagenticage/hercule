package dev.hercule.android.ui.artifact

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.hercule.android.artifacts.ArtifactLine
import dev.hercule.android.markdown.MarkdownInline
import dev.hercule.android.ui.BureauTheme
import dev.hercule.android.ui.captureScreen
import dev.hercule.android.ui.fixtures.buildBookThreadState
import dev.hercule.android.ui.thread.AgentBlock
import dev.hercule.android.ui.thread.ThreadScreen
import dev.hercule.android.ui.thread.UserBlock
import dev.hercule.android.wire.ArtifactRevisionSummary
import dev.hercule.android.wire.ArtifactSummary
import kotlin.test.assertEquals
import kotlin.time.Instant
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Draws an Artifact where the phone shows one (spec 18, Artifacts): its card in a message, the
 * "From" mark on what its page sent, and a thread's Artifacts screen; and checks that the card and
 * a row open it.
 */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ArtifactScreensTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun drawsCardAndFromMarkInWhitehaven() = captureScreen(dark = false) { DrawThread() }

    @Test
    fun drawsCardAndFromMarkInOrientExpress() = captureScreen(dark = true) { DrawThread() }

    @Test
    fun drawsArtifactListInWhitehaven() = captureScreen(dark = false) { DrawList() }

    @Test
    fun drawsArtifactListInOrientExpress() = captureScreen(dark = true) { DrawList() }

    @Test
    fun theCardOpensItsRevision() {
        val opened = mutableListOf<MarkdownInline.Artifact>()
        compose.setContent {
            BureauTheme(dark = false) {
                CompositionLocalProvider(LocalArtifactOpener provides { opened += it }) { DrawThread() }
            }
        }

        compose.onNodeWithText("Open").performClick()

        assertEquals(listOf(MarkdownInline.Artifact(FIRST_ID, 2, "Pick a checkout plan")), opened)
    }

    @Test
    fun aRowOpensItsArtifact() {
        val opened = mutableListOf<ArtifactSummary>()
        compose.setContent { BureauTheme(dark = false) { DrawList(onOpen = { opened += it }) } }

        compose.onNodeWithText("Release checklist").performClick()

        assertEquals(listOf(OTHER), opened)
    }
}

private const val FIRST_ID = "019b0a4e-7c3d-7a11-8f00-3c2b1a000001"
private val NOW = Instant.parse("2026-12-11T10:00:00Z")

private val OWN = ArtifactSummary(FIRST_ID, "s-fix", ArtifactRevisionSummary(2, "Pick a checkout plan", Instant.parse("2026-12-11T09:52:00Z")))
private val OTHER = ArtifactSummary(
    "019b0a4e-7c3d-7a11-8f00-3c2b1a000002",
    "s-release",
    ArtifactRevisionSummary(1, "Release checklist", Instant.parse("2026-12-10T16:00:00Z")),
)

/** Draws the book's Fix thread, where the agent shows an artifact and the user answers from its page. */
@Composable
private fun DrawThread() {
    val book = buildBookThreadState()
    val at = Instant.parse("2026-09-29T09:10:00Z")
    ThreadScreen(
        book.copy(
            blocks = listOf(
                AgentBlock("a1", "Two ways to fix the checkout. Pick one:\n\n![Pick a checkout plan](artifact:$FIRST_ID@2)", at, null),
                UserBlock("u1", "Go with plan B", at, artifact = ArtifactLine(FIRST_ID, 2, "Pick a checkout plan")),
            ),
            openRequest = null,
        ),
        onBack = {},
        backLabel = "Back to the Office",
        onDecide = { _, _ -> },
        onAnswer = { _, _ -> },
        onSend = { _, _ -> },
        onOpenSender = {},
        onRowAction = { _, _ -> },
        readArchiveKeptDays = { null },
        onArchive = {},
        onOpenArtifacts = {},
    )
}

/** Draws the Fix thread's Artifacts screen: its own artifact, and one of another thread. */
@Composable
private fun DrawList(onOpen: (ArtifactSummary) -> Unit = {}) {
    ArtifactListScreen(
        ArtifactRead.Done(ArtifactList(listOf(OWN), listOf(OTHER), mapOf("s-release" to "Ship v2.4"))),
        NOW,
        onBack = {},
        onOpen = onOpen,
    )
}

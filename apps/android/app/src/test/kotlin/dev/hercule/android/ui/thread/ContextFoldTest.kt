package dev.hercule.android.ui.thread

import androidx.compose.runtime.Composable
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipeDown
import androidx.compose.ui.test.hasScrollAction
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.github.takahirom.roborazzi.captureRoboImage
import dev.hercule.android.ui.ScreenFrame
import dev.hercule.android.ui.fixtures.buildBookThreadState
import dev.hercule.android.wire.HarnessEvent
import dev.hercule.android.wire.ItemKind
import dev.hercule.android.wire.ItemStatus
import dev.hercule.android.wire.StreamKind
import dev.hercule.android.wire.TranscriptRow
import dev.hercule.android.wire.TurnState
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Draws a thread started on things from the Inbox: the user's words in the bubble and the block
 * that told the agent about the things folded under it, then opened; and checks that a tap opens
 * and shuts it.
 */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ContextFoldTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun drawsFoldedContextInWhitehaven() = captureThread(dark = false, open = false)

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsFoldedContextInOrientExpress() = captureThread(dark = true, open = false)

    @Test
    fun drawsOpenedContextInWhitehaven() = captureThread(dark = false, open = true)

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsOpenedContextInOrientExpress() = captureThread(dark = true, open = true)

    @Test
    fun aTapOpensAndShutsTheContext() {
        compose.setContent { ScreenFrame(dark = false) { DrawThread() } }
        compose.onNodeWithText(FIRST_ENTRY, substring = true).assertDoesNotExist()

        compose.onNodeWithText("Context sent with it").performClick()
        compose.onNodeWithText(FIRST_ENTRY, substring = true).assertExists()

        compose.onNodeWithText("Context sent with it").performClick()
        compose.onNodeWithText(FIRST_ENTRY, substring = true).assertDoesNotExist()
    }

    private fun captureThread(dark: Boolean, open: Boolean) {
        compose.setContent { ScreenFrame(dark) { DrawThread() } }
        if (open) {
            compose.onNodeWithText("Context sent with it").performClick()
            // The list keeps its newest row at the bottom, so the opened block pushes the
            // message up out of view. The user scrolls back up to it.
            compose.onNode(hasScrollAction()).performTouchInput { swipeDown() }
        }
        compose.onRoot().captureRoboImage()
    }
}

/** The user's words. */
private const val WORDS = "Look into these 3 and tell me what is going on before you change anything."

/** The first entry of the block, which shows only while the fold is open. */
private const val FIRST_ENTRY = "1. sentry:issue:storefront-1z9"

/**
 * What the user sent from the Inbox's start-thread dialog, as the controller stored it: the words,
 * a blank line, and the block, written by `appendPromptContext` in
 * packages/contract/src/prompt-context.ts for a linked group of a Sentry error and two pull
 * requests. The ids are made up.
 */
private val SENT = """
    $WORDS

    From your linked group “Delivery cost missing at checkout” (3 things)
    1. sentry:issue:storefront-1z9 · “TypeError: Cannot read properties of undefined (reading 'deliveryCost')” · Escalating · project storefront-web · 01a2f000-0000-7000-8000-000000000006
    2. github:pull-request:acme/storefront-web#6244 · “Show the delivery cost on the payment step” · Checks failing · project storefront-web · 01a2f000-0000-7000-8000-000000000001
    3. github:pull-request:acme/storefront-web#6271 · “Bump the checkout SDK to 4.2” · Open · project storefront-web · 01a2f000-0000-7000-8000-000000000004
    They share: project storefront-web
    Read any of them in full: hercule entity read <id>
""".trimIndent()

/** Draws the thread on the Thread screen, its first message read from a transcript as the app reads it. */
@Composable
private fun DrawThread() {
    val book = buildBookThreadState()
    val at = Instant.parse("2026-09-29T09:02:00Z")
    val rows = buildTranscript(SENT, at)
    ThreadScreen(
        book.copy(title = "Delivery cost missing at checkout", blocks = buildThreadBlocks(rows, emptyList()), openRequest = null),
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

/**
 * Returns the transcript of a turn that started with [sent] at [at]: the message, two commands,
 * and the agent's answer.
 */
private fun buildTranscript(sent: String, at: Instant): List<TranscriptRow> {
    var position = 0L
    fun row(seconds: Int, event: HarnessEvent) = TranscriptRow(++position, (at + seconds.seconds).toString(), event)
    fun command(itemId: String, seconds: Int, command: String) = listOf(
        row(seconds, HarnessEvent.ItemStarted(turnId = "t1", itemId = itemId, kind = ItemKind.CommandExecution, detail = buildJsonObject { put("name", "Bash"); putJsonObject("input") { put("command", command) } })),
        row(seconds + 4, HarnessEvent.ItemCompleted(turnId = "t1", itemId = itemId, kind = ItemKind.CommandExecution, status = ItemStatus.Completed)),
    )
    return listOf(
        row(0, HarnessEvent.TurnStarted(turnId = "t1", model = "claude-opus-5-5")),
        row(0, HarnessEvent.ItemStarted(turnId = "t1", itemId = "u1", kind = ItemKind.UserMessage, detail = buildJsonObject { put("text", sent) })),
    ) + command("c1", 2, "rg -n deliveryCost src/checkout") + command("c2", 8, "git log --oneline -5 origin/fix/delivery-cost") + listOf(
        row(40, HarnessEvent.ItemStarted(turnId = "t1", itemId = "a1", kind = ItemKind.AssistantMessage)),
        row(40, HarnessEvent.ContentDelta(turnId = "t1", itemId = "a1", streamKind = StreamKind.AssistantText, delta = ANSWER)),
        row(41, HarnessEvent.ItemCompleted(turnId = "t1", itemId = "a1", kind = ItemKind.AssistantMessage, status = ItemStatus.Completed)),
        row(41, HarnessEvent.TurnCompleted(turnId = "t1", state = TurnState.Completed)),
    )
}

private const val ANSWER = "The Sentry error and #6244 are one bug. The payment step reads `quote.deliveryCost` before the " +
    "quote has loaded, so for about 300 ms it is `undefined`. #6271 is unrelated: the SDK bump does not touch that path.\n\n" +
    "I am fairly sure. I would guard the read and show the cost once the quote lands. Shall I?"

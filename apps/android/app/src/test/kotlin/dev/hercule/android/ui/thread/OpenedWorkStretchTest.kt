package dev.hercule.android.ui.thread

import androidx.compose.runtime.Composable
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.performClick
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
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.putJsonObject
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant

/**
 * Draws an opened work stretch as the desktop draws it (`buildWorkRows`): a row per step with
 * its kind's icon and words, consecutive reads folded into "Read 3 files", a page fetch with its
 * URL, a todo list with its progress, and a step that failed. Then the same stretch with the
 * group and the todo list opened, and with the failed command opened to its output. The
 * transcript is read as the app reads it, each step's output from its completion.
 */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class OpenedWorkStretchTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun drawsOpenedStretchInWhitehaven() = captureStretch(dark = false, openRows = false)

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsOpenedStretchInOrientExpress() = captureStretch(dark = true, openRows = false)

    @Test
    fun drawsOpenedGroupAndTasksInWhitehaven() = captureStretch(dark = false, openRows = true)

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsOpenedGroupAndTasksInOrientExpress() = captureStretch(dark = true, openRows = true)

    @Test
    fun drawsOpenedFailureInWhitehaven() = captureStretch(dark = false, openRows = false, openFailure = true)

    @Test
    @Config(qualifiers = "w390dp-h844dp-night-xhdpi")
    fun drawsOpenedFailureInOrientExpress() = captureStretch(dark = true, openRows = false, openFailure = true)

    @Test
    fun aFailedCommandOpensInPlaceToItsOutput() {
        compose.setContent { ScreenFrame(dark = false) { DrawThread() } }
        compose.onNodeWithText(DIVIDER, substring = true).performClick()
        compose.onNodeWithText(FAILURE_LINE, substring = true).assertDoesNotExist()
        val shut = compose.onNode(FAILED_ROW).getUnclippedBoundsInRoot().top

        compose.onNode(FAILED_ROW).performClick()

        compose.onNodeWithText(FAILURE_LINE, substring = true).assertExists()
        // One pixel on this screen is half a dp.
        assertEquals(shut.value, compose.onNode(FAILED_ROW).getUnclippedBoundsInRoot().top.value, 0.5f)
    }

    @Test
    fun aCompactionOpensToItsSummary() {
        compose.setContent { ScreenFrame(dark = false) { DrawThread() } }
        compose.onNodeWithText(DIVIDER, substring = true).performClick()

        compose.onNodeWithText("Compacted the context", substring = true).performClick()

        compose.onNodeWithText("The user asked why the delivery cost", substring = true).assertExists()
    }

    @Test
    fun aGroupOpensToItsSteps() {
        compose.setContent { ScreenFrame(dark = false) { DrawThread() } }
        compose.onNodeWithText(DIVIDER, substring = true).performClick()
        compose.onNodeWithText("Read src/checkout/quote.ts").assertDoesNotExist()

        compose.onNodeWithText("Read 3 files").performClick()

        compose.onNodeWithText("Read src/checkout/quote.ts").assertExists()
    }

    private fun captureStretch(dark: Boolean, openRows: Boolean, openFailure: Boolean = false) {
        compose.setContent { ScreenFrame(dark) { DrawThread() } }
        compose.onNodeWithText(DIVIDER, substring = true).performClick()
        if (openRows) {
            compose.onNodeWithText("Read 3 files").performClick()
            compose.onNodeWithText("Tasks 2/4", substring = true).performClick()
        }
        if (openFailure) compose.onNode(FAILED_ROW).performClick()
        compose.onRoot().captureRoboImage()
    }
}

private const val DIVIDER = "Worked for 2m 14s"

private val FAILED_ROW = hasText("Ran pnpm vitest run src/checkout") and hasClickAction()

private const val FAILURE_LINE = "TypeError: Cannot read properties of undefined (reading 'deliveryCost')"

/** What the failed test run printed, as Claude Code's Bash tool returns it. */
private val TEST_OUTPUT = """
    | FAIL  src/checkout/payment-step.test.tsx > PaymentStep > shows the delivery cost once the quote loads
    |$FAILURE_LINE
    |    at PaymentStep (src/checkout/payment-step.tsx:42:31)
    |    at renderWithHooks (node_modules/react-dom/cjs/react-dom.development.js:15486:18)
    |
    |  40|   const quote = useQuote(cartId);
    |  41|   return (
    |  42|     <Row label="Delivery" value={quote.deliveryCost} />
    |
    | Test Files  1 failed | 11 passed (12)
    |      Tests  1 failed | 63 passed (64)
    |   Duration  4.12s
""".trimMargin()

private const val SUMMARY = "The user asked why the delivery cost is missing on the payment step. The payment step reads " +
    "quote.deliveryCost before useQuote has resolved, so the first render throws. Next: write a failing test, then guard the read."

/** Draws the thread on the Thread screen, read from a transcript as the app reads it. */
@Composable
private fun DrawThread() {
    val rows = buildTranscript(Instant.parse("2026-09-29T09:02:00Z"))
    ThreadScreen(
        buildBookThreadState().copy(title = "Delivery cost missing at checkout", blocks = buildThreadBlocks(rows, emptyList()), openRequest = null),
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
 * Returns the transcript of one turn as Claude Code's adapter writes it: the user's message, a
 * stretch of steps of many kinds, and the agent's answer.
 */
private fun buildTranscript(at: Instant): List<TranscriptRow> {
    var position = 0L
    var seconds = 2
    fun row(second: Int, event: HarnessEvent) = TranscriptRow(++position, (at + second.seconds).toString(), event)
    fun step(itemId: String, kind: ItemKind, detail: JsonObject, status: ItemStatus = ItemStatus.Completed, completion: JsonObject? = null): List<TranscriptRow> {
        val started = seconds
        seconds += 8
        return listOf(
            row(started, HarnessEvent.ItemStarted(turnId = "t1", itemId = itemId, kind = kind, detail = detail)),
            row(started + 6, HarnessEvent.ItemCompleted(turnId = "t1", itemId = itemId, kind = kind, status = status, detail = completion)),
        )
    }
    fun todo(vararg steps: Pair<String, String>) = buildJsonObject {
        putJsonArray("steps") { steps.forEach { (text, status) -> addJsonObject { put("text", text); put("status", status) } } }
    }
    // Built first, so their positions come before the steps'.
    val opening = listOf(
        row(0, HarnessEvent.TurnStarted(turnId = "t1", model = "claude-opus-5-5")),
        row(0, HarnessEvent.ItemStarted(turnId = "t1", itemId = "u1", kind = ItemKind.UserMessage, detail = buildJsonObject { put("text", "Why is the delivery cost missing on the payment step?") })),
    )
    val stretch =
        step("s1", ItemKind.FileSearch, buildJsonObject { put("name", "Grep"); put("pattern", "deliveryCost"); put("path", "src/checkout") }) +
            step("r1", ItemKind.FileRead, buildJsonObject { put("name", "Read"); put("path", "src/checkout/payment-step.tsx") }) +
            step("r2", ItemKind.FileRead, buildJsonObject { put("name", "Read"); put("path", "src/checkout/quote.ts") }) +
            step("r3", ItemKind.FileRead, buildJsonObject { put("name", "Read"); put("path", "src/checkout/use-quote.ts") }) +
            step("w1", ItemKind.WebSearch, buildJsonObject { put("name", "WebSearch"); put("query", "react suspense quote loading state") }) +
            step("f1", ItemKind.WebSearch, buildJsonObject { put("name", "WebFetch"); put("url", "https://react.dev/reference/react/Suspense") }) +
            step(
                "td1",
                ItemKind.TodoList,
                todo(
                    "Find where deliveryCost is read" to "completed",
                    "Confirm the quote loads async" to "completed",
                    "Write the failing test" to "in_progress",
                    "Guard the read" to "pending",
                ),
            ) +
            step(
                "c1",
                ItemKind.CommandExecution,
                buildJsonObject { put("name", "Bash"); putJsonObject("input") { put("command", "pnpm vitest run src/checkout") } },
                ItemStatus.Failed,
                buildJsonObject { put("content", TEST_OUTPUT) },
            ) +
            step("m1", ItemKind.ToolCall, buildJsonObject { put("name", "get_issue"); put("server", "sentry"); putJsonObject("input") { put("description", "STOREFRONT-1Z9") } }) +
            step("u1x", ItemKind.Unknown, buildJsonObject { put("label", "claude: system/hook_response") }) +
            step(
                "cc1",
                ItemKind.ContextCompaction,
                buildJsonObject { put("trigger", "auto"); put("tokensBefore", 182_400) },
                completion = buildJsonObject { put("tokensAfter", 31_200); put("summary", SUMMARY) },
            )
    return opening + stretch + listOf(
        row(134, HarnessEvent.ItemStarted(turnId = "t1", itemId = "a1", kind = ItemKind.AssistantMessage)),
        row(134, HarnessEvent.ContentDelta(turnId = "t1", itemId = "a1", streamKind = StreamKind.AssistantText, delta = ANSWER)),
        row(135, HarnessEvent.ItemCompleted(turnId = "t1", itemId = "a1", kind = ItemKind.AssistantMessage, status = ItemStatus.Completed)),
        row(135, HarnessEvent.TurnCompleted(turnId = "t1", state = TurnState.Completed)),
    )
}

private const val ANSWER = "The payment step reads `quote.deliveryCost` before the quote has loaded, so for about 300 ms " +
    "it is `undefined`. The new test fails on that today. Shall I guard the read?"

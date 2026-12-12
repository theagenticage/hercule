package dev.hercule.android.ui.thread

import androidx.compose.runtime.Composable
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
 * group and the todo list opened. The transcript is read as the app reads it.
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
    fun aGroupOpensToItsSteps() {
        compose.setContent { ScreenFrame(dark = false) { DrawThread() } }
        compose.onNodeWithText(DIVIDER, substring = true).performClick()
        compose.onNodeWithText("Read src/checkout/quote.ts").assertDoesNotExist()

        compose.onNodeWithText("Read 3 files").performClick()

        compose.onNodeWithText("Read src/checkout/quote.ts").assertExists()
    }

    private fun captureStretch(dark: Boolean, openRows: Boolean) {
        compose.setContent { ScreenFrame(dark) { DrawThread() } }
        compose.onNodeWithText(DIVIDER, substring = true).performClick()
        if (openRows) {
            compose.onNodeWithText("Read 3 files").performClick()
            compose.onNodeWithText("Tasks 2/4", substring = true).performClick()
        }
        compose.onRoot().captureRoboImage()
    }
}

private const val DIVIDER = "Worked for 2m 14s"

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
    fun step(itemId: String, kind: ItemKind, detail: JsonObject, status: ItemStatus = ItemStatus.Completed): List<TranscriptRow> {
        val started = seconds
        seconds += 8
        return listOf(
            row(started, HarnessEvent.ItemStarted(turnId = "t1", itemId = itemId, kind = kind, detail = detail)),
            row(started + 6, HarnessEvent.ItemCompleted(turnId = "t1", itemId = itemId, kind = kind, status = status)),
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
            step("c1", ItemKind.CommandExecution, buildJsonObject { put("name", "Bash"); putJsonObject("input") { put("command", "pnpm vitest run src/checkout") } }, ItemStatus.Failed) +
            step("m1", ItemKind.ToolCall, buildJsonObject { put("name", "get_issue"); put("server", "sentry"); putJsonObject("input") { put("description", "STOREFRONT-1Z9") } }) +
            step("u1x", ItemKind.Unknown, buildJsonObject { put("label", "claude: system/hook_response") }) +
            step("cc1", ItemKind.ContextCompaction, buildJsonObject { put("trigger", "auto"); put("tokensBefore", 182_400); put("tokensAfter", 31_200) })
    return opening + stretch + listOf(
        row(134, HarnessEvent.ItemStarted(turnId = "t1", itemId = "a1", kind = ItemKind.AssistantMessage)),
        row(134, HarnessEvent.ContentDelta(turnId = "t1", itemId = "a1", streamKind = StreamKind.AssistantText, delta = ANSWER)),
        row(135, HarnessEvent.ItemCompleted(turnId = "t1", itemId = "a1", kind = ItemKind.AssistantMessage, status = ItemStatus.Completed)),
        row(135, HarnessEvent.TurnCompleted(turnId = "t1", state = TurnState.Completed)),
    )
}

private const val ANSWER = "The payment step reads `quote.deliveryCost` before the quote has loaded, so for about 300 ms " +
    "it is `undefined`. The new test fails on that today. Shall I guard the read?"

package dev.hercule.android.ui.thread

import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.getUnclippedBoundsInRoot
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasScrollAction
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToIndex
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.unit.Dp
import androidx.test.ext.junit.runners.AndroidJUnit4
import dev.hercule.android.threads.splitPromptContext
import dev.hercule.android.ui.ScreenFrame
import dev.hercule.android.ui.fixtures.buildBookThreadState
import dev.hercule.android.wire.ItemKind
import dev.hercule.android.wire.ItemStatus
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

/**
 * Checks that a toggle of the Thread screen stays under the finger that taps it: the context fold
 * under the first message, a work stretch's divider, and a thought in an opened stretch, as they
 * open and as they shut. And that keeping it there leaves the rest of the scrolling alone: the
 * frame that draws the change already shows the toggle in place, a fold restored open scrolls
 * nothing, a later scroll moves the toggle by exactly as far, and following the newest block
 * goes on while the newest row is still in view. Once the opened rows push the newest row out of
 * view, following pauses as it does after a scroll up.
 *
 * The screen is laid out in whole pixels, so a top is compared to within one pixel (half a dp).
 */
@RunWith(AndroidJUnit4::class)
@Config(qualifiers = "w390dp-h844dp-xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ToggleInPlaceTest {
    @get:Rule
    val compose = createComposeRule()

    @Test
    fun `the context fold of a short thread stays in place as it opens and shuts`() {
        drawThread(SHORT)
        assertStaysInPlaceAsItOpensAndShuts(CONTEXT_TOGGLE)
    }

    @Test
    fun `the context fold of a long thread, scrolled to, stays in place as it opens and shuts`() {
        drawThread(LONG)
        compose.onNode(hasScrollAction()).performScrollToIndex(LONG.lastIndex)
        assertStaysInPlaceAsItOpensAndShuts(CONTEXT_TOGGLE)
    }

    @Test
    fun `a work divider by the newest block stays in place as it opens and shuts`() {
        drawThread(LONG)
        assertStaysInPlaceAsItOpensAndShuts(LONG_DIVIDER)
    }

    @Test
    fun `a thought in an opened work stretch stays in place as it opens and shuts`() {
        drawThread(LONG)
        compose.onNode(LONG_DIVIDER).performClick()
        assertStaysInPlaceAsItOpensAndShuts(THOUGHT_TOGGLE)
    }

    @Test
    fun `the frame that draws the opened fold already shows it in place`() {
        drawThread(LONG)
        compose.onNode(hasScrollAction()).performScrollToIndex(LONG.lastIndex)
        val before = readTop(CONTEXT_TOGGLE)
        compose.mainClock.autoAdvance = false

        compose.onNode(CONTEXT_TOGGLE).performClick()
        compose.mainClock.advanceTimeByFrame()

        compose.onNodeWithText(FIRST_ENTRY, substring = true).assertExists()
        assertTopIs(before, CONTEXT_TOGGLE)
    }

    @Test
    fun `a fold restored open scrolls the thread nowhere`() {
        val restoration = StateRestorationTester(compose)
        restoration.setContent { ScreenFrame(dark = false) { DrawThread(LONG) } }
        compose.onNode(hasScrollAction()).performScrollToIndex(LONG.lastIndex)
        compose.onNode(CONTEXT_TOGGLE).performClick()
        val opened = readTop(CONTEXT_TOGGLE)

        // The screen is drawn again from its saved state, as after the phone rotates.
        restoration.emulateSavedInstanceStateRestore()

        compose.onNodeWithText(FIRST_ENTRY, substring = true).assertExists()
        assertTopIs(opened, CONTEXT_TOGGLE)
    }

    @Test
    fun `a scroll after a tap moves the toggle by exactly as far`() {
        drawThread(LONG)
        compose.onNode(hasScrollAction()).performScrollToIndex(LONG.lastIndex)
        compose.onNode(CONTEXT_TOGGLE).performClick()
        val opened = readTop(CONTEXT_TOGGLE)

        compose.onNode(hasScrollAction()).performSemanticsAction(SemanticsActions.ScrollBy) { scrollBy -> scrollBy(0f, -200f) }

        // 200 pixels are 100dp on this screen, and scrolling back toward the newest moves the rows up.
        assertEquals(-100f, (readTop(CONTEXT_TOGGLE) - opened).value, PIXEL)
    }

    @Test
    fun `a block that arrives after a toggle opened by the newest is followed`() {
        var blocks by mutableStateOf(SHORT.dropLast(1))
        compose.setContent { ScreenFrame(dark = false) { DrawThread(blocks) } }
        compose.onNode(SHORT_DIVIDER).performClick()
        compose.onNodeWithText("step-2.test.ts", substring = true).assertIsDisplayed()

        blocks = SHORT

        compose.onNodeWithText("Shall I guard the read?", substring = true).assertIsDisplayed()
    }

    @Test
    fun `a toggle whose opened rows push the newest one out of view pauses following, as a scroll up does`() {
        var blocks by mutableStateOf(LONG)
        compose.setContent { ScreenFrame(dark = false) { DrawThread(blocks) } }
        compose.onNode(LONG_DIVIDER).performClick()
        compose.onNodeWithText(LONG_NEWEST, substring = true).assertIsNotDisplayed()

        blocks = LONG + AgentBlock("a3", "One more thing: the quote cache.", AT + 300.seconds, model = null)
        compose.onNodeWithText("One more thing", substring = true).assertIsNotDisplayed()

        // The user's own message is always followed.
        blocks = blocks + UserBlock("u3", "Go on.", AT + 320.seconds)
        compose.onNodeWithText("Go on.").assertIsDisplayed()
    }

    private fun drawThread(blocks: List<ThreadBlock>) {
        compose.setContent { ScreenFrame(dark = false) { DrawThread(blocks) } }
    }

    private fun assertStaysInPlaceAsItOpensAndShuts(toggle: SemanticsMatcher) {
        val shut = readTop(toggle)

        compose.onNode(toggle).performClick()
        assertTopIs(shut, toggle)

        compose.onNode(toggle).performClick()
        assertTopIs(shut, toggle)
    }

    private fun readTop(toggle: SemanticsMatcher): Dp = compose.onNode(toggle).getUnclippedBoundsInRoot().top

    private fun assertTopIs(expected: Dp, toggle: SemanticsMatcher) = assertEquals(expected.value, readTop(toggle).value, PIXEL)
}

/** One pixel on this screen, in dp. */
private const val PIXEL = 0.5f

/** The first entry of the context, which shows only while the fold is open. */
private const val FIRST_ENTRY = "1. sentry:issue:storefront-1z9"

private val SHORT_DIVIDER = hasText("Worked for 40s", substring = true) and hasClickAction()

private val LONG_DIVIDER = hasText("Worked for 3m 10s", substring = true) and hasClickAction()

private val THOUGHT_TOGGLE = hasText("Thought", substring = true) and hasClickAction()

private const val LONG_NEWEST = "Done. The payment step waits"

private val CONTEXT_TOGGLE = hasText("Context sent with it") and hasClickAction()

private val AT = Instant.parse("2026-09-29T09:02:00Z")

private val SENT = "Look into these 3 and tell me what is going on before you change anything.\n\n" +
    "From your linked group “Delivery cost missing at checkout” (3 things)\n" +
    "1. sentry:issue:storefront-1z9 · “TypeError: Cannot read properties of undefined (reading 'deliveryCost')” · Escalating · project storefront-web · 01a2f000-0000-7000-8000-000000000006\n" +
    "2. github:pull-request:acme/storefront-web#6244 · “Show the delivery cost on the payment step” · Checks failing · project storefront-web · 01a2f000-0000-7000-8000-000000000001\n" +
    "3. github:pull-request:acme/storefront-web#6271 · “Bump the checkout SDK to 4.2” · Open · project storefront-web · 01a2f000-0000-7000-8000-000000000004\n" +
    "They share: project storefront-web\n" +
    "Read any of them in full: hercule entity read <id>"

private val FIRST = splitPromptContext(SENT)!!.let { (words, context) -> UserBlock("u1", words, AT, context = context) }

private const val ANSWER = "The Sentry error and #6244 are one bug. The payment step reads `quote.deliveryCost` before the " +
    "quote has loaded, so for about 300 ms it is `undefined`. #6271 is unrelated.\n\nShall I guard the read?"

/**
 * Returns [count] steps that take turns between reading a file and running its test, so that no
 * two in a row fold into one row and each draws a row of its own.
 */
private fun steps(prefix: String, count: Int) = (1..count).map {
    if (it % 2 == 0) {
        WorkItem("$prefix$it", ItemKind.CommandExecution, "pnpm vitest run src/checkout/step-$it.test.ts", targetIsCode = true, paths = emptyList(), status = ItemStatus.Completed)
    } else {
        WorkItem("$prefix$it", ItemKind.FileRead, "src/checkout/step-$it.ts", targetIsCode = true, paths = listOf("src/checkout/step-$it.ts"), status = ItemStatus.Completed)
    }
}

private val SHORT = listOf(
    FIRST,
    WorkBlock("work-c1", steps("c", 2), AT, AT + 40.seconds, reasoningOnly = false),
    AgentBlock("a1", ANSWER, AT + 40.seconds, model = null),
)

private val LONG = listOf(
    FIRST,
    WorkBlock("work-c1", steps("c", 2), AT, AT + 40.seconds, reasoningOnly = false),
    AgentBlock("a1", ANSWER, AT + 40.seconds, model = null),
    UserBlock("u2", "Yes, guard it and add a test.", AT + 60.seconds),
    WorkBlock(
        "work-r1",
        listOf(WorkItem("r1", ItemKind.Reasoning, "", targetIsCode = false, paths = emptyList(), status = ItemStatus.Completed, reasoningText = "The quote loads async. ".repeat(30))) +
            steps("d", 14),
        AT + 60.seconds,
        AT + 250.seconds,
        reasoningOnly = false,
    ),
    AgentBlock("a2", "$LONG_NEWEST for the quote, and `step-3.test.ts` covers the gap.", AT + 250.seconds, model = null),
)

@Composable
private fun DrawThread(blocks: List<ThreadBlock>) {
    ThreadScreen(
        buildBookThreadState().copy(title = "Delivery cost missing at checkout", blocks = blocks, openRequest = null),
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

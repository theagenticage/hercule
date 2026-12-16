package dev.hercule.android.ui.thread

import dev.hercule.android.wire.ItemKind
import dev.hercule.android.wire.ItemStatus
import kotlin.test.assertEquals
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Test

/**
 * Tests [buildWorkRows], which turns a work stretch's items into the rows an opened stretch
 * draws, and [readResultText], which reads a step's output from its completion. The cases are
 * copied case by case from packages/client-core/src/threads/work-rows.test.ts, except those of a
 * step's images and the time it started, which the phone does not draw, and of "awaiting
 * approval", a result the phone's items never have. The source reads the output while it builds
 * the rows; the phone reads it once, when the step completes, so its output cases call
 * [readResultText] directly and its row cases start from the text already read.
 */
class WorkRowsTest {
    @Test
    fun `maps each step kind to its icon and label, and populates single-step fields`() {
        val kinds = listOf(
            Triple(ItemKind.Reasoning, WorkRowIcon.Sparkle, "Thought"),
            Triple(ItemKind.CommandExecution, WorkRowIcon.Terminal, "Ran"),
            Triple(ItemKind.FileChange, WorkRowIcon.File, "Edited"),
            Triple(ItemKind.FileRead, WorkRowIcon.Eye, "Read"),
            Triple(ItemKind.FileSearch, WorkRowIcon.Search, "Searched"),
            Triple(ItemKind.WebSearch, WorkRowIcon.Globe, "Searched the web"),
            Triple(ItemKind.ToolCall, WorkRowIcon.Puzzle, "Used a tool"),
            Triple(ItemKind.Subagent, WorkRowIcon.Crew, "Subagent"),
            Triple(ItemKind.Plan, WorkRowIcon.List, "Planned"),
            Triple(ItemKind.ContextCompaction, WorkRowIcon.Compress, "Compacted the context"),
            Triple(ItemKind.ImageGeneration, WorkRowIcon.Palette, "Generated an image"),
            Triple(ItemKind.Error, WorkRowIcon.Close, "Error"),
            Triple(ItemKind.Unknown, WorkRowIcon.More, "Step"),
        )
        for ((kind, icon, label) in kinds) {
            val row = buildWorkRows(listOf(buildItem(kind))).single()
            assertEquals(Triple(icon, label, emptyList()), Triple(row.icon, row.label, row.steps), kind.wire)
        }

        val item = buildItem(ItemKind.CommandExecution, itemId = "c1", target = "pnpm test", targetIsCode = true, status = ItemStatus.Failed, resultText = "1 test failed")

        assertEquals(
            listOf(
                WorkRow(
                    key = "row:c1",
                    icon = WorkRowIcon.Terminal,
                    label = "Ran",
                    target = "pnpm test",
                    targetIsCode = true,
                    result = WorkRowResult.Failed,
                    reasoning = null,
                    steps = emptyList(),
                    todoSteps = null,
                    output = "1 test failed",
                    outputIsCode = true,
                    canOpen = true,
                ),
            ),
            buildWorkRows(listOf(item)),
        )
    }

    @Test
    fun `handles reasoning rows - suppresses target and output, opens only when reasoning text exists`() {
        val withTarget = buildWorkRows(listOf(buildItem(ItemKind.Reasoning, target = "Let me look at the tests"))).single()
        assertEquals("", withTarget.target)

        val thought = buildItem(ItemKind.Reasoning, reasoningText = "**Plan**\n\nRead `a.ts`.", resultText = "x")
        val withText = buildWorkRows(listOf(thought)).single()
        assertEquals(listOf("Thought", thought, "", true), listOf(withText.label, withText.reasoning, withText.output, withText.canOpen))

        val empty = buildWorkRows(listOf(buildItem(ItemKind.Reasoning, resultText = "x"))).single()
        assertEquals(listOf("", "", false), listOf(empty.reasoning?.reasoningText, empty.output, empty.canOpen))
    }

    @Test
    fun `formats tool call labels, targetIsCode, todoSteps, and prose vs code output`() {
        val toolRows = buildWorkRows(
            listOf(
                buildItem(ItemKind.ToolCall, toolName = "WebFetch", target = "https://example.com"),
                buildItem(ItemKind.ToolCall, target = "something"),
            ),
        )
        assertEquals(listOf("WebFetch" to "https://example.com", "Used a tool" to "something"), toolRows.map { it.label to it.target })

        val codeRows = buildWorkRows(
            listOf(
                buildItem(ItemKind.CommandExecution, target = "ls", targetIsCode = true),
                buildItem(ItemKind.WebSearch, target = "stripe 3ds"),
            ),
        )
        assertEquals(listOf(true, false), codeRows.map { it.targetIsCode })

        val todoRows = buildWorkRows(
            listOf(
                buildItem(ItemKind.CommandExecution),
                buildItem(ItemKind.CommandExecution),
                buildItem(ItemKind.TodoList, todoSteps = listOf(TodoStep("Read", TodoStepStatus.Pending))),
                buildItem(ItemKind.TodoList),
            ),
        )
        assertEquals(listOf(null, listOf(TodoStep("Read", TodoStepStatus.Pending)), emptyList()), todoRows.map { it.todoSteps })
        assertEquals(listOf(true, true, false), todoRows.map { it.canOpen })

        val outputKindRows = buildWorkRows(
            listOf(
                buildItem(ItemKind.Plan, resultText = "1. Fix the test\n2. Push"),
                buildItem(ItemKind.CommandExecution, resultText = "ok"),
            ),
        )
        assertEquals(listOf("1. Fix the test\n2. Push" to false, "ok" to true), outputKindRows.map { it.output to it.outputIsCode })
    }

    @Test
    fun `extracts text output, and sets canOpen only when text exists`() {
        val openRows = buildWorkRows(listOf(buildItem(ItemKind.CommandExecution, resultText = "ok"), buildItem(ItemKind.Plan)))
        assertEquals(listOf(true, false), openRows.map { it.canOpen })

        // The source's image blocks give no text.
        val image = JsonObject(mapOf("type" to JsonPrimitive("image")))
        assertEquals("", readResultText(JsonArray(listOf(image))))
        assertEquals("Took a screenshot.", readResultText(JsonArray(listOf(image, buildTextBlock("Took a screenshot."), image))))

        val outputCases = listOf(
            Triple("a string as it is", JsonPrimitive("a.ts\nb.ts"), "a.ts\nb.ts"),
            Triple("the text blocks of a list, joined by line breaks", parse("""[{"type":"text","text":"first"},{"type":"image","source":{}},{"type":"text","text":"second"}]"""), "first\nsecond"),
            Triple("nothing from blocks that are null, have no text, or are not objects", parse("""[null,{"type":"text"},{"type":"text","text":7},"loose",{"type":"text","text":"kept"}]"""), "kept"),
            Triple("nothing from text blocks that are empty", parse("""[{"type":"text","text":""},{"type":"text","text":""}]"""), ""),
            Triple("nothing from any other value", JsonPrimitive(42), ""),
            Triple("nothing when the step returned nothing", null, ""),
        )
        for ((name, content, output) in outputCases) {
            assertEquals(output, readResultText(content), name)
        }
    }

    @Test
    fun `truncates output at 4096 characters without splitting surrogate pairs`() {
        val acrossBlocks = JsonArray(listOf(buildTextBlock("x".repeat(3000)), buildTextBlock("y".repeat(3000)), buildTextBlock("z")))
        assertEquals("${"x".repeat(3000)}\n${"y".repeat(1095)}", readResultText(acrossBlocks))

        assertEquals("x".repeat(4095), readResultText(JsonPrimitive("${"x".repeat(4095)}😀")))

        // The adapter cuts a string result to 4096 characters, which can split the last character
        // in two: here the emoji's second half is gone.
        val cutByAdapter = "${"x".repeat(4095)}😀".take(4096)
        assertEquals("x".repeat(4095), readResultText(JsonPrimitive(cutByAdapter)))

        // The source also checks that no block past the cut is read, with a getter that throws.
        // A decoded JSON block has no getter; the phone checks the cut alone.
        assertEquals("x".repeat(4096), readResultText(JsonArray(listOf(buildTextBlock("x".repeat(5000)), buildTextBlock("y")))))
    }

    // Phone-only: the label and target of a todo list, which the desktop's row tests leave to the
    // drawing, and which the phone builds the same way.
    @Test
    fun `labels a todo list with its progress and targets the step in progress`() {
        val steps = listOf(
            TodoStep("Read", TodoStepStatus.Completed),
            TodoStep("Write the test", TodoStepStatus.InProgress),
            TodoStep("Push", TodoStepStatus.Pending),
        )
        val row = buildWorkRows(listOf(buildItem(ItemKind.TodoList, todoSteps = steps, target = "Write the test"))).single()
        assertEquals(Triple(WorkRowIcon.Tasks, "Tasks 1/3", "Write the test"), Triple(row.icon, row.label, row.target))
    }

    @Test
    fun `folds consecutive foldable steps into groups, keeps stable keys, and leaves non-foldable kinds separate`() {
        val foldable = listOf(
            Triple(ItemKind.CommandExecution, 3, "Ran 3 commands"),
            Triple(ItemKind.WebSearch, 2, "Searched the web 2 times"),
            Triple(ItemKind.FileRead, 6, "Read 6 files"),
            Triple(ItemKind.FileSearch, 2, "Searched 2 times"),
        )
        for ((kind, count, label) in foldable) {
            val items = List(count) { buildItem(kind) }
            val rows = buildWorkRows(items)
            assertEquals(1, rows.size, kind.wire)
            assertEquals(Triple(label, "", true), Triple(rows[0].label, rows[0].target, rows[0].canOpen), kind.wire)
            assertEquals(items.map { "step:${it.itemId}" }, rows[0].steps.map { it.key }, kind.wire)
        }

        val first = buildItem(ItemKind.CommandExecution, itemId = "c1")
        val second = buildItem(ItemKind.CommandExecution, itemId = "c2")
        assertEquals("row:c1", buildWorkRows(listOf(first)).single().key)
        val group = buildWorkRows(listOf(first, second)).single()
        assertEquals("row:c1", group.key)
        assertEquals(listOf("step:c1", "step:c2"), group.steps.map { it.key })

        val nonFoldable = listOf(
            ItemKind.Reasoning,
            ItemKind.Subagent,
            ItemKind.Plan,
            ItemKind.Wait,
            ItemKind.ImageGeneration,
            ItemKind.ContextCompaction,
            ItemKind.Error,
            ItemKind.Unknown,
        )
        for (kind in nonFoldable) {
            assertEquals(listOf(0, 0), buildWorkRows(listOf(buildItem(kind), buildItem(kind))).map { it.steps.size }, kind.wire)
        }

        val interleaved = buildWorkRows(
            listOf(
                buildItem(ItemKind.CommandExecution),
                buildItem(ItemKind.CommandExecution),
                buildItem(ItemKind.FileChange),
                buildItem(ItemKind.CommandExecution),
            ),
        )
        assertEquals(listOf("Ran 2 commands", "Edited", "Ran"), interleaved.map { it.label })
    }

    // Phone-only: page fetches, which `foldsWith` and `PAGE_FETCH_WORDS` in the source handle and
    // its tests leave to the desktop's rendering tests.
    @Test
    fun `labels a page fetch apart from a search, and folds fetches only with fetches`() {
        val fetch = { buildItem(ItemKind.WebSearch, isPageFetch = true, target = "https://react.dev", targetIsCode = true) }
        val single = buildWorkRows(listOf(fetch())).single()
        assertEquals(Triple(WorkRowIcon.Globe, "Fetched", "https://react.dev"), Triple(single.icon, single.label, single.target))

        val rows = buildWorkRows(listOf(fetch(), fetch(), buildItem(ItemKind.WebSearch), buildItem(ItemKind.WebSearch)))
        assertEquals(listOf("Fetched 2 pages", "Searched the web 2 times"), rows.map { it.label })
    }

    @Test
    fun `counts distinct files in edit and read groups, folds matching tool calls, and rolls up group results`() {
        val edits = buildWorkRows(
            listOf(
                buildItem(ItemKind.FileChange, paths = listOf("src/a.ts")),
                buildItem(ItemKind.FileChange, paths = listOf("src/a.ts")),
                buildItem(ItemKind.FileChange),
            ),
        )
        assertEquals(listOf("Edited 2 files"), edits.map { it.label })

        val reads = buildWorkRows(
            listOf(
                buildItem(ItemKind.FileRead, paths = listOf("src/a.ts"), target = "src/a.ts"),
                buildItem(ItemKind.FileRead, paths = listOf("src/a.ts"), target = "src/a.ts"),
                buildItem(ItemKind.FileRead, paths = listOf("src/b.ts"), target = "src/b.ts"),
            ),
        )
        assertEquals(listOf("Read 2 files"), reads.map { it.label })
        assertEquals(listOf("Read" to "src/a.ts", "Read" to "src/a.ts", "Read" to "src/b.ts"), reads[0].steps.map { it.label to it.target })

        val tools = buildWorkRows(
            listOf(
                buildItem(ItemKind.ToolCall, toolName = "WebFetch"),
                buildItem(ItemKind.ToolCall, toolName = "WebFetch"),
                buildItem(ItemKind.ToolCall, toolName = "TodoWrite"),
                buildItem(ItemKind.ToolCall),
                buildItem(ItemKind.ToolCall),
            ),
        )
        assertEquals(listOf("Used WebFetch 2 times", "TodoWrite", "Used a tool 2 times"), tools.map { it.label })

        // A running step has no status yet.
        val resultCases = listOf(
            listOf(ItemStatus.Failed, null) to WorkRowResult.Running,
            listOf(ItemStatus.Declined, ItemStatus.Failed) to WorkRowResult.Failed,
            listOf(ItemStatus.Completed, ItemStatus.Declined) to WorkRowResult.Declined,
            listOf(ItemStatus.Completed, ItemStatus.Completed) to WorkRowResult.Completed,
        )
        for ((statuses, expected) in resultCases) {
            val rows = buildWorkRows(statuses.map { buildItem(ItemKind.CommandExecution, status = it) })
            assertEquals(expected, rows[0].result, statuses.joinToString())
        }
    }

    @Test
    fun `formats unknown, compaction, wait, and image generation steps across their states`() {
        val labeledUnknown = buildWorkRows(listOf(buildItem(ItemKind.Unknown, fallbackLabel = "claude: system/foo_bar", target = "claude: system/foo_bar"))).single()
        assertEquals(
            listOf(WorkRowIcon.Question, "claude: system/foo_bar", "", false),
            listOf(labeledUnknown.icon, labeledUnknown.label, labeledUnknown.target, labeledUnknown.canOpen),
        )

        val bareUnknown = buildWorkRows(listOf(buildItem(ItemKind.Unknown))).single()
        assertEquals(Triple(WorkRowIcon.More, "Step", ""), Triple(bareUnknown.icon, bareUnknown.label, bareUnknown.target))

        val compaction = buildWorkRows(listOf(buildItem(ItemKind.ContextCompaction, target = "182k → 31k tokens (auto)", resultText = "The user asked for a login fix."))).single()
        assertEquals(
            listOf(WorkRowIcon.Compress, "Compacted the context", "182k → 31k tokens (auto)", false, "The user asked for a login fix.", false, true),
            listOf(compaction.icon, compaction.label, compaction.target, compaction.targetIsCode, compaction.output, compaction.outputIsCode, compaction.canOpen),
        )

        val runningCompaction = buildWorkRows(listOf(buildItem(ItemKind.ContextCompaction, status = null))).single()
        assertEquals(
            listOf("Compacted the context", "", WorkRowResult.Running, "", false),
            listOf(runningCompaction.label, runningCompaction.target, runningCompaction.result, runningCompaction.output, runningCompaction.canOpen),
        )

        val waitWithDuration = buildWorkRows(listOf(buildItem(ItemKind.Wait, target = "30s"))).single()
        assertEquals(listOf(WorkRowIcon.Clock, "Waited", "30s", false), listOf(waitWithDuration.icon, waitWithDuration.label, waitWithDuration.target, waitWithDuration.targetIsCode))

        val bareWait = buildWorkRows(listOf(buildItem(ItemKind.Wait))).single()
        assertEquals(Triple(WorkRowIcon.Clock, "Waited", ""), Triple(bareWait.icon, bareWait.label, bareWait.target))

        val imageStates = listOf(
            null to "Generating an image",
            ItemStatus.Completed to "Generated an image",
            ItemStatus.Failed to "Could not generate an image",
            ItemStatus.Declined to "Could not generate an image",
        )
        for ((status, label) in imageStates) {
            val row = buildWorkRows(listOf(buildItem(ItemKind.ImageGeneration, status = status))).single()
            assertEquals(WorkRowIcon.Palette to label, row.icon to row.label, status?.wire ?: "running")
        }

        val imageWithPath = buildWorkRows(listOf(buildItem(ItemKind.ImageGeneration, target = "/tmp/logo.png", targetIsCode = true))).single()
        assertEquals(
            listOf(WorkRowIcon.Palette, "Generated an image", "/tmp/logo.png", true),
            listOf(imageWithPath.icon, imageWithPath.label, imageWithPath.target, imageWithPath.targetIsCode),
        )
    }

    private var itemSeq = 0

    /** Builds a completed item of [kind] with the given fields, as the source's `buildItem` does. */
    private fun buildItem(
        kind: ItemKind,
        itemId: String = "i${itemSeq++}",
        target: String = "",
        targetIsCode: Boolean = false,
        paths: List<String> = emptyList(),
        status: ItemStatus? = ItemStatus.Completed,
        reasoningText: String = "",
        isPageFetch: Boolean = false,
        toolName: String = "",
        fallbackLabel: String = "",
        todoSteps: List<TodoStep> = emptyList(),
        resultText: String = "",
    ) = WorkItem(itemId, kind, target, targetIsCode, paths, status, reasoningText, isPageFetch, toolName, fallbackLabel, todoSteps, resultText)

    private fun buildTextBlock(text: String) = JsonObject(mapOf("type" to JsonPrimitive("text"), "text" to JsonPrimitive(text)))

    private fun parse(json: String): JsonElement = Json.parseToJsonElement(json)
}

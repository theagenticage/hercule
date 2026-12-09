package dev.hercule.android.ui.thread

import dev.hercule.android.wire.ItemKind
import dev.hercule.android.wire.ItemStatus
import kotlin.test.assertEquals
import kotlin.time.Duration.Companion.hours
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests the words on a work stretch's divider: [summarizeWork], [describeWorkStretch] and
 * [formatDuration]. The cases are copied case by case from
 * packages/client-core/src/threads/work-summary.test.ts and duration.test.ts, for the kinds and
 * functions the app ports: not `describePending` or `findNextDurationChange`.
 */
class WorkSummaryTest {
    @Test
    fun `counts each kind of item, and page fetches apart from web searches`() {
        val cases = listOf(
            Triple(ItemKind.CommandExecution, 1, "ran 1 command"),
            Triple(ItemKind.CommandExecution, 2, "ran 2 commands"),
            Triple(ItemKind.FileChange, 1, "edited 1 file"),
            Triple(ItemKind.FileChange, 3, "edited 3 files"),
            Triple(ItemKind.FileRead, 1, "read 1 file"),
            Triple(ItemKind.FileRead, 6, "read 6 files"),
            Triple(ItemKind.FileSearch, 1, "searched once"),
            Triple(ItemKind.FileSearch, 3, "searched 3 times"),
            Triple(ItemKind.WebSearch, 1, "searched the web"),
            Triple(ItemKind.WebSearch, 2, "searched the web 2 times"),
            Triple(ItemKind.ToolCall, 1, "used 1 tool"),
            Triple(ItemKind.ToolCall, 6, "used 6 tools"),
            Triple(ItemKind.Subagent, 1, "ran 1 subagent"),
            Triple(ItemKind.Subagent, 2, "ran 2 subagents"),
            Triple(ItemKind.Plan, 1, "made a plan"),
            Triple(ItemKind.Plan, 2, "made 2 plans"),
            Triple(ItemKind.Wait, 1, "waited once"),
            Triple(ItemKind.Wait, 3, "waited 3 times"),
            Triple(ItemKind.ImageGeneration, 1, "generated an image"),
            Triple(ItemKind.ImageGeneration, 2, "generated 2 images"),
            Triple(ItemKind.ContextCompaction, 1, "compacted the context"),
            Triple(ItemKind.ContextCompaction, 2, "compacted the context 2 times"),
            Triple(ItemKind.Error, 1, "hit 1 error"),
            Triple(ItemKind.Error, 2, "hit 2 errors"),
            Triple(ItemKind.Unknown, 1, "did 1 other step"),
            Triple(ItemKind.Unknown, 2, "did 2 other steps"),
        )
        cases.forEach { (kind, count, phrase) ->
            assertEquals(listOf(phrase), summarizeWork(List(count) { buildItem(kind) }), "$count ${kind.wire}")
        }

        fun buildFetches(count: Int) = List(count) { buildItem(ItemKind.WebSearch, isPageFetch = true) }
        assertEquals(listOf("fetched 1 page"), summarizeWork(buildFetches(1)))
        assertEquals(listOf("fetched 2 pages"), summarizeWork(buildFetches(2)))
        assertEquals(listOf("fetched 2 pages", "searched the web"), summarizeWork(buildFetches(2) + buildItem(ItemKind.WebSearch)))
    }

    @Test
    fun `counts an image generation only once it completed`() {
        fun buildImage(status: ItemStatus?) = buildItem(ItemKind.ImageGeneration, status = status)

        // A running item's status is null in the app, where client-core writes "running" or
        // "awaiting approval".
        assertEquals(emptyList(), summarizeWork(listOf(buildImage(null))))
        assertEquals(emptyList(), summarizeWork(listOf(buildImage(null), buildImage(ItemStatus.Failed), buildImage(ItemStatus.Declined))))
        assertEquals(listOf("generated an image"), summarizeWork(listOf(buildImage(ItemStatus.Completed), buildImage(null), buildImage(ItemStatus.Failed))))
        assertEquals(
            listOf("generated 2 images"),
            summarizeWork(listOf(buildImage(ItemStatus.Completed), buildImage(ItemStatus.Completed), buildImage(ItemStatus.Failed))),
        )
    }

    @Test
    fun `leaves todo lists out`() {
        assertEquals(listOf("ran 1 command"), summarizeWork(listOf(buildItem(ItemKind.TodoList), buildItem(ItemKind.CommandExecution))))
        assertEquals(emptyList(), summarizeWork(listOf(buildItem(ItemKind.TodoList))))
    }

    @Test
    fun `lists the kinds in the order each first appears`() {
        val items = listOf(
            buildItem(ItemKind.ToolCall),
            buildItem(ItemKind.CommandExecution),
            buildItem(ItemKind.ToolCall),
            buildItem(ItemKind.FileChange),
            buildItem(ItemKind.CommandExecution),
        )

        assertEquals(listOf("used 2 tools", "ran 2 commands", "edited 1 file"), summarizeWork(items))
    }

    @Test
    fun `leaves reasoning out`() {
        val items = listOf(buildItem(ItemKind.Reasoning), buildItem(ItemKind.CommandExecution), buildItem(ItemKind.Reasoning))

        assertEquals(listOf("ran 1 command"), summarizeWork(items))
    }

    @Test
    fun `counts distinct files where the changes name them, and each change that names none`() {
        val items = listOf(
            buildItem(ItemKind.FileChange, "src/a.ts"),
            buildItem(ItemKind.FileChange, "src/a.ts"),
            buildItem(ItemKind.FileChange, "src/b.ts", "src/c.ts"),
            buildItem(ItemKind.FileChange),
        )

        assertEquals(listOf("edited 4 files"), summarizeWork(items))
    }

    @Test
    fun `counts the files read apart from the files changed, each distinct`() {
        val items = listOf(
            buildItem(ItemKind.FileRead, "src/a.ts"),
            buildItem(ItemKind.FileRead, "src/a.ts"),
            buildItem(ItemKind.FileChange, "src/a.ts"),
            buildItem(ItemKind.FileRead, "src/b.ts"),
        )

        assertEquals(listOf("read 2 files", "edited 1 file"), summarizeWork(items))
    }

    @Test
    fun `counts a running stretch from its start to now`() {
        assertEquals("Working for 12s", describeWorkStretch(buildBlock(endedAt = null), STARTED_AT + 12.seconds))
    }

    @Test
    fun `gives a closed stretch its length, whatever the time now`() {
        val block = buildBlock(Instant.parse("2026-09-30T09:02:14.000Z"))

        assertEquals("Worked for 2m 14s", describeWorkStretch(block, STARTED_AT + 1.hours))
    }

    @Test
    fun `says a stretch of reasoning alone thought, once it ended`() {
        val block = buildThinkingBlock(Instant.parse("2026-09-30T09:00:04.000Z"))

        assertEquals("Thought for 4s", describeWorkStretch(block, STARTED_AT + 1.minutes))
    }

    @Test
    fun `says a running stretch of reasoning alone is working`() {
        assertEquals("Working for 14s", describeWorkStretch(buildThinkingBlock(endedAt = null), STARTED_AT + 14.seconds))
    }

    @Test
    fun `shows under a minute as seconds`() {
        assertEquals("31s", formatDuration(31.seconds))
        assertEquals("0s", formatDuration(0.seconds))
    }

    // A guard: the source has no case that isolates a negative duration, which reads "0s".
    @Test
    fun `shows a negative duration as 0s`() {
        assertEquals("0s", formatDuration((-5).seconds))
    }

    @Test
    fun `shows a minute or more as minutes and seconds`() {
        assertEquals("12m 4s", formatDuration(12.minutes + 4.seconds))
        assertEquals("1m 0s", formatDuration(1.minutes))
    }

    @Test
    fun `drops seconds from an hour on`() {
        assertEquals("1h 4m", formatDuration(1.hours + 4.minutes + 9.seconds))
    }

    // Copied from the `formatDuration` checks in the source's findNextDurationChange cases; the
    // app does not port findNextDurationChange itself.
    @Test
    fun `turns into an hour at the last half second before it`() {
        assertEquals("59m 59s", formatDuration(3_599_499.milliseconds))
        assertEquals("1h 0m", formatDuration(3_599_500.milliseconds))
    }

    private var itemSeq = 0

    /** Builds a completed item of [kind] that names [paths], as a file change or a file read does. */
    private fun buildItem(
        kind: ItemKind,
        vararg paths: String,
        status: ItemStatus? = ItemStatus.Completed,
        reasoningText: String = "",
        isPageFetch: Boolean = false,
    ) = WorkItem("i${itemSeq++}", kind, "", false, paths.toList(), status, reasoningText, isPageFetch)

    private fun buildBlock(endedAt: Instant?) =
        WorkBlock("work-c1", listOf(buildItem(ItemKind.CommandExecution)), STARTED_AT, endedAt, reasoningOnly = false)

    /** Builds a stretch of reasoning alone that ended at [endedAt], or still runs. */
    private fun buildThinkingBlock(endedAt: Instant?) =
        WorkBlock("work-c1", listOf(buildItem(ItemKind.Reasoning, reasoningText = "Look at the tests.")), STARTED_AT, endedAt, reasoningOnly = true)

    private companion object {
        val STARTED_AT: Instant = Instant.parse("2026-09-30T09:00:00.000Z")
    }
}

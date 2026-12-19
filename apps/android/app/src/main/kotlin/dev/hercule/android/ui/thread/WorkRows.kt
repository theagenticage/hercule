package dev.hercule.android.ui.thread

import androidx.compose.runtime.Immutable
import dev.hercule.android.wire.ItemKind
import dev.hercule.android.wire.ItemStatus
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/*
 * The rows of an opened work stretch: one row per step, with an icon, a label and a target, such
 * as "Read /tmp/shot.png". Consecutive steps of one kind fold into one row, such as "Read 3
 * files", which opens to its steps.
 *
 * Ported from packages/client-core/src/threads/work-rows.ts, without what the phone does not draw
 * yet: the images a step returned, the time a step started, which the desktop shows on hover, and
 * the "awaiting approval" result.
 */

/** The icon a row is drawn with, by name, as the desktop's `WorkRowIcon`. */
enum class WorkRowIcon { Eye, Search, Terminal, File, Globe, Puzzle, Crew, List, Tasks, Sparkle, Close, Question, Compress, Clock, Palette, More }

/** What became of a step: [Running] until its `item.completed` row lands. */
enum class WorkRowResult { Running, Completed, Failed, Declined }

/** One row of an opened work stretch: a single step, or consecutive steps folded together. */
@Immutable
data class WorkRow(
    /**
     * Unique in the transcript. A row of the stretch is `row:<itemId>` of its first step, whether
     * it holds one step or a group, so a row the reader opened stays open when a second step folds
     * onto it, and then shows its steps. A step inside a group is `step:<itemId>`.
     */
    val key: String,
    val icon: WorkRowIcon,
    /** The row's words before its target: "Read", "Ran", a tool's name, or "Read 3 files" for a group. */
    val label: String,
    /** What the step acted on: a path, a command, a query. Empty for a group, and when the step names none. */
    val target: String,
    /** Whether the target is code, drawn in the mono face. */
    val targetIsCode: Boolean,
    /** The step's result. A group takes the first of running, failed and declined that one of its steps has, else completed. */
    val result: WorkRowResult,
    /**
     * The reasoning step itself, whose `reasoningText` the open row draws, or null for every other
     * row. The desktop's row holds the text alone; the phone also keys the parsed text by the
     * step's id.
     */
    val reasoning: WorkItem?,
    /** A group's steps, in order. Empty for a single step. */
    val steps: List<WorkRow>,
    /**
     * The steps of a todo list row, in the agent's order. Null for every other row, which is how
     * a row tells a todo list from any other; a list with no steps is empty.
     */
    val todoSteps: List<TodoStep>?,
    /** The text the step returned, at most 4096 characters. Empty for a group, for reasoning, and when it returned none. */
    val output: String,
    /**
     * Whether the output is code, drawn in the mono face and kept in whole lines, as a command's
     * output is. False for a compaction's summary and a plan's text, which are prose, and for a
     * group, which has no output of its own.
     */
    val outputIsCode: Boolean,
    /** Whether the row has something to open: it is a group, a todo list with steps, reasoning with text, or a step with output. */
    val canOpen: Boolean,
)

/**
 * How a kind of step is drawn: its [icon], its [verb], and, for a kind whose consecutive steps
 * fold together, the label of the group they fold into.
 */
private class StepWords(val icon: WorkRowIcon, val verb: String, val describeGroup: ((List<WorkItem>) -> String)? = null)

private val UNKNOWN_STEP = StepWords(WorkRowIcon.More, "Step")

/** How each kind of step is drawn. Any kind not here, including the wire's `unknown`, is [UNKNOWN_STEP]. */
private val STEP_WORDS: Map<ItemKind, StepWords> = mapOf(
    ItemKind.Reasoning to StepWords(WorkRowIcon.Sparkle, "Thought"),
    ItemKind.CommandExecution to StepWords(WorkRowIcon.Terminal, "Ran") { "Ran ${formatCount(it.size, "command")}" },
    ItemKind.FileChange to StepWords(WorkRowIcon.File, "Edited") { "Edited ${formatCount(countDistinctFiles(it), "file")}" },
    ItemKind.FileRead to StepWords(WorkRowIcon.Eye, "Read") { "Read ${formatCount(countDistinctFiles(it), "file")}" },
    ItemKind.FileSearch to StepWords(WorkRowIcon.Search, "Searched") { "Searched ${formatCount(it.size, "time")}" },
    // A page fetch is a web search item too; `chooseStepWords` picks `PAGE_FETCH_WORDS` for it.
    ItemKind.WebSearch to StepWords(WorkRowIcon.Globe, "Searched the web") { "Searched the web ${formatCount(it.size, "time")}" },
    // The label of a single call is its tool's name, set in `buildStepRow`.
    ItemKind.ToolCall to StepWords(WorkRowIcon.Puzzle, "Used a tool") { "Used ${it[0].toolName.ifEmpty { "a tool" }} ${formatCount(it.size, "time")}" },
    ItemKind.Subagent to StepWords(WorkRowIcon.Crew, "Subagent"),
    ItemKind.Plan to StepWords(WorkRowIcon.List, "Planned"),
    ItemKind.ContextCompaction to StepWords(WorkRowIcon.Compress, "Compacted the context"),
    ItemKind.Error to StepWords(WorkRowIcon.Close, "Error"),
    // The label of a todo list carries its progress, set in `buildStepRow`. It never folds.
    ItemKind.TodoList to StepWords(WorkRowIcon.Tasks, "Tasks"),
    // The target of a wait is how long it waited, such as "30s".
    ItemKind.Wait to StepWords(WorkRowIcon.Clock, "Waited"),
    // The verb of an image generation follows its result, set in `chooseStepWords`.
    ItemKind.ImageGeneration to StepWords(WorkRowIcon.Palette, "Generated an image"),
)

/** How a page fetch is drawn. It is a web search item with a URL, and it folds only with other fetches. */
private val PAGE_FETCH_WORDS = StepWords(WorkRowIcon.Globe, "Fetched") { "Fetched ${formatCount(it.size, "page")}" }

/** Returns what became of [item]: its status, or [WorkRowResult.Running] while it has none. */
private fun readResult(item: WorkItem): WorkRowResult = when (item.status) {
    null -> WorkRowResult.Running
    ItemStatus.Failed -> WorkRowResult.Failed
    ItemStatus.Declined -> WorkRowResult.Declined
    else -> WorkRowResult.Completed
}

/**
 * The verb of an image generation for each result, so a row that is still running or that failed
 * never reads as an image that exists.
 */
private fun describeImageGeneration(result: WorkRowResult): String = when (result) {
    WorkRowResult.Running -> "Generating an image"
    WorkRowResult.Completed -> "Generated an image"
    WorkRowResult.Failed, WorkRowResult.Declined -> "Could not generate an image"
}

/** Returns the words that draw [item]: its kind's, a page fetch's, or for an image generation, the verb that fits its result. */
private fun chooseStepWords(item: WorkItem): StepWords = when {
    item.isPageFetch -> PAGE_FETCH_WORDS
    item.kind == ItemKind.ImageGeneration -> StepWords(WorkRowIcon.Palette, describeImageGeneration(readResult(item)))
    else -> STEP_WORDS[item.kind] ?: UNKNOWN_STEP
}

/** The results a group can take from its steps, in the order the first one present wins. */
private val GROUP_RESULTS = listOf(WorkRowResult.Running, WorkRowResult.Failed, WorkRowResult.Declined)

/**
 * The longest result text a row shows. A result is there to glance at, and the whole of a long
 * one would make the open row a page of its own.
 */
internal const val MAX_RESULT_TEXT_LENGTH = 4096

/**
 * Returns [text] cut to [length] UTF-16 units. When the text ends in the first half of a
 * surrogate pair, that half is dropped, so the text never ends in a broken character. A cut here
 * leaves one when it splits a character in two, and so does the adapter's cut of a string
 * result, which reaches this function already short enough.
 */
internal fun cutResultText(text: String, length: Int): String {
    val cut = text.take(length)
    return if (cut.lastOrNull()?.isHighSurrogate() == true) cut.dropLast(1) else cut
}

/**
 * Returns the text of a step's result, the `detail.content` of its `item.completed` row, cut to
 * [MAX_RESULT_TEXT_LENGTH] by [cutResultText]:
 *
 * - a string is used as it is;
 * - a list of content blocks (Claude Code's tool result) gives the `text` of its `{ type: "text" }`
 *   blocks that are not empty, joined by line breaks. Any other block, such as an image, is
 *   skipped. Each block is cut to the room left before it is joined, and no block is read once
 *   the text is full, so a long result never builds a long string;
 * - anything else, or no content, gives "".
 */
internal fun readResultText(content: JsonElement?): String {
    if (content is JsonPrimitive) return if (content.isString) cutResultText(content.content, MAX_RESULT_TEXT_LENGTH) else ""
    if (content !is JsonArray) return ""
    val text = StringBuilder()
    for (block in content) {
        if (text.length >= MAX_RESULT_TEXT_LENGTH) break
        val obj = block as? JsonObject ?: continue
        val type = obj["type"] as? JsonPrimitive
        val blockText = obj["text"] as? JsonPrimitive
        if (type?.isString != true || type.content != "text" || blockText?.isString != true || blockText.content.isEmpty()) continue
        val separator = if (text.isEmpty()) "" else "\n"
        val room = MAX_RESULT_TEXT_LENGTH - text.length - separator.length
        text.append(separator).append(blockText.content.take(room))
    }
    return cutResultText(text.toString(), MAX_RESULT_TEXT_LENGTH)
}

/**
 * Checks whether [next] folds into the run of steps that starts with [first]: both are of one
 * kind that folds, and two tool calls also share their tool. Only tool calls compare names: a
 * file change's tool may be `Edit` or `Write`, and both are edits. A tool call's name holds its
 * MCP server, so two calls fold only when the tool and the server both match. A search and a
 * page fetch are both web search items and do not fold together.
 */
private fun foldsWith(first: WorkItem, next: WorkItem): Boolean =
    first.kind == next.kind &&
        first.isPageFetch == next.isPageFetch &&
        chooseStepWords(first).describeGroup != null &&
        (first.kind != ItemKind.ToolCall || first.toolName == next.toolName)

/**
 * Returns the row of a single step, under [key]:
 *
 * - a tool call's label is its tool's name;
 * - a todo list's label is "Tasks" and its progress, such as "Tasks 2/5", its target the step in
 *   progress, and its steps are the row's `todoSteps`;
 * - an `unknown` step that has a label is drawn with the question icon, the label as its words
 *   and no target, so a message nobody mapped is named rather than shown as "Step";
 * - reasoning names no target and returns no output: what it thought is its `reasoningText`, which
 *   the row opens to.
 */
private fun buildStepRow(item: WorkItem, key: String): WorkRow {
    val words = chooseStepWords(item)
    val isReasoning = item.kind == ItemKind.Reasoning
    val isLabelled = item.kind == ItemKind.Unknown && item.fallbackLabel.isNotEmpty()
    val output = if (isReasoning) "" else item.resultText
    return WorkRow(
        key = key,
        icon = if (isLabelled) WorkRowIcon.Question else words.icon,
        label = when {
            isLabelled -> item.fallbackLabel
            item.kind == ItemKind.ToolCall && item.toolName.isNotEmpty() -> item.toolName
            item.kind == ItemKind.TodoList -> "${words.verb} ${summarizeTodoList(item.todoSteps).progress}"
            else -> words.verb
        },
        target = if (isReasoning || isLabelled) "" else item.target,
        targetIsCode = item.targetIsCode,
        result = readResult(item),
        reasoning = if (isReasoning) item else null,
        steps = emptyList(),
        todoSteps = if (item.kind == ItemKind.TodoList) item.todoSteps else null,
        output = output,
        outputIsCode = item.kind != ItemKind.ContextCompaction && item.kind != ItemKind.Plan,
        canOpen = output.isNotEmpty() || item.todoSteps.isNotEmpty() || item.reasoningText.isNotEmpty(),
    )
}

/** Returns the row of a run of steps: a step row for a run of one, else a group row. */
private fun buildRunRow(run: List<WorkItem>): WorkRow {
    val first = run[0]
    val key = "row:${first.itemId}"
    if (run.size == 1) return buildStepRow(first, key)
    val results = run.map(::readResult)
    return WorkRow(
        key = key,
        icon = chooseStepWords(first).icon,
        label = chooseStepWords(first).describeGroup!!(run),
        target = "",
        targetIsCode = false,
        result = GROUP_RESULTS.firstOrNull { it in results } ?: WorkRowResult.Completed,
        reasoning = null,
        steps = run.map { buildStepRow(it, "step:${it.itemId}") },
        todoSteps = null,
        output = "",
        outputIsCode = false,
        canOpen = true,
    )
}

/**
 * Returns the rows of a stretch's [items], in order. Consecutive items of a kind that folds become
 * one group row when there are two or more of them: commands, file changes, file reads, file
 * searches, web searches, page fetches, and tool calls of the same tool and server. Reasoning,
 * subagents, plans, todo lists, waits, image generations, compactions, errors and unknown steps
 * never fold.
 *
 * Ported from `buildWorkRows` in packages/client-core/src/threads/work-rows.ts.
 */
fun buildWorkRows(items: List<WorkItem>): List<WorkRow> {
    val rows = mutableListOf<WorkRow>()
    var run = mutableListOf<WorkItem>()
    for (item in items) {
        if (run.isNotEmpty() && !foldsWith(run[0], item)) {
            rows += buildRunRow(run)
            run = mutableListOf()
        }
        run += item
    }
    if (run.isNotEmpty()) rows += buildRunRow(run)
    return rows
}

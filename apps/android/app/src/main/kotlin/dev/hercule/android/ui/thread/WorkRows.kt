package dev.hercule.android.ui.thread

import androidx.compose.runtime.Immutable
import dev.hercule.android.wire.ItemKind
import dev.hercule.android.wire.ItemStatus

/*
 * The rows of an opened work stretch: one row per step, with an icon, a label and a target, such
 * as "Read /tmp/shot.png". Consecutive steps of one kind fold into one row, such as "Read 3
 * files", which opens to its steps.
 *
 * Ported from packages/client-core/src/threads/work-rows.ts, without what the phone does not draw
 * yet: a step's output text and images, and the time a step started, which the desktop shows on
 * hover.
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
    /** Whether the row has something to open: it is a group, a todo list with steps, or reasoning with text. */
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
 * - reasoning names no target: what it thought is its `reasoningText`, which the row opens to.
 */
private fun buildStepRow(item: WorkItem, key: String): WorkRow {
    val words = chooseStepWords(item)
    val isReasoning = item.kind == ItemKind.Reasoning
    val isLabelled = item.kind == ItemKind.Unknown && item.fallbackLabel.isNotEmpty()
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
        canOpen = item.todoSteps.isNotEmpty() || item.reasoningText.isNotEmpty(),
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

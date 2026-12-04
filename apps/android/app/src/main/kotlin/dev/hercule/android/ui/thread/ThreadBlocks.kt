package dev.hercule.android.ui.thread

import androidx.compose.runtime.Immutable
import dev.hercule.android.ui.assistant.findOpenItem
import dev.hercule.android.wire.ItemKind
import dev.hercule.android.wire.ItemStatus
import dev.hercule.android.wire.HarnessEvent
import dev.hercule.android.wire.QuestionRequest
import dev.hercule.android.wire.SessionRequest
import dev.hercule.android.wire.StreamKind
import dev.hercule.android.wire.TranscriptRow
import dev.hercule.android.wire.TurnState
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.time.Duration
import kotlin.time.Instant

/**
 * One block of a thread's transcript, in reading order, as the Thread screen draws it. A reduced
 * port of `buildThreadBlocks` in packages/client-core/src/threads/blocks.ts: the session's own
 * agent only, with no subagents and no "Working for" status line.
 *
 * The blocks are marked [Immutable], so Compose compares a rebuilt block with the one before by
 * its value. Every token rebuilds the whole list, and a row whose block is equal is then skipped.
 */
@Immutable
sealed interface ThreadBlock {
    /** A key that stays the same while the transcript grows, for the list. */
    val key: String
}

/**
 * A message sent into the thread: by the user, or by the agent of the session [senderSessionId]
 * when another session's agent sent it (`hercule session input`), which is null for the user's.
 */
@Immutable
data class UserBlock(override val key: String, val text: String, val at: Instant, val senderSessionId: String? = null) : ThreadBlock

/**
 * The items of one turn between two messages that are drawn ([isDrawnItem]). [startedAt] is the
 * turn's start or the end of the message before; [endedAt] is the start of the message after,
 * the end of the turn, or the moment a Request the agent waits on opened, and null while the
 * stretch still runs. [reasoningOnly] says whether every item is reasoning; the screen then draws
 * what each item thought in place of a row per item.
 */
@Immutable
data class WorkBlock(
    override val key: String,
    val items: List<WorkItem>,
    val startedAt: Instant,
    val endedAt: Instant?,
    val reasoningOnly: Boolean,
) : ThreadBlock

/**
 * One item of a work stretch: its [kind], what it acted on ([target], code when [targetIsCode]),
 * the files it named ([paths]), and how it ended, or null while it runs. [reasoningText] is what
 * a reasoning item thought, as Markdown: its `reasoning_text` deltas joined in order. It is
 * empty while no text has landed, when the harness sent none, and for any other kind.
 */
@Immutable
data class WorkItem(
    val itemId: String,
    val kind: ItemKind,
    val target: String,
    val targetIsCode: Boolean,
    val paths: List<String>,
    val status: ItemStatus?,
    val reasoningText: String = "",
)

/**
 * Checks whether the screen draws [item]. Every item is drawn except reasoning whose text is
 * empty or only white space, which would show only that the agent thought, as the divider's
 * duration already does.
 *
 * Ported from `isDrawnItem` in packages/client-core/src/threads/turns.ts.
 */
private fun isDrawnItem(item: WorkItem): Boolean = item.kind != ItemKind.Reasoning || item.reasoningText.isNotBlank()

/**
 * Checks whether [items], the drawn items of a stretch, are reasoning alone. False when [items]
 * is empty.
 *
 * Ported from `isReasoningOnly` in packages/client-core/src/threads/turns.ts.
 */
private fun isReasoningOnly(items: List<WorkItem>): Boolean = items.isNotEmpty() && items.all { it.kind == ItemKind.Reasoning }

/**
 * Returns the words on a work stretch's divider: "Working for 12s" while it runs, counted to
 * [now], "Thought for 4s" once a stretch of reasoning alone ended, and "Worked for 2m 14s" once
 * any other stretch ended. A running stretch of reasoning alone reads "Working for", as the
 * desktop's status line before it does.
 *
 * Ported from `describeWorkStretch` in packages/client-core/src/threads/work-summary.ts.
 */
fun describeWorkStretch(block: WorkBlock, now: Instant): String {
    val ended = block.endedAt ?: return "Working for ${formatDuration(now - block.startedAt)}"
    val verb = if (block.reasoningOnly) "Thought" else "Worked"
    return "$verb for ${formatDuration(ended - block.startedAt)}"
}

/**
 * A message the agent wrote, with the [model] its turn ran on. It is [open] while the agent is
 * still writing it: it is the transcript's open item (`findOpenItem`), in a turn that still runs.
 */
@Immutable
data class AgentBlock(
    override val key: String,
    val text: String,
    val startedAt: Instant,
    val model: String?,
    val open: Boolean = false,
) : ThreadBlock

/** The note that the thread waits on the user's answer to the Request [requestId]. */
@Immutable
data class WaitingBlock(override val key: String, val requestId: String, val openedAt: Instant) : ThreadBlock

/** A warning the runner or the harness reported, such as a retried request. */
@Immutable
data class WarningBlock(override val key: String, val message: String, val at: Instant) : ThreadBlock

/** Neutral information about the session, such as "Conversation was cleared", or an event this build does not know. */
@Immutable
data class NoticeBlock(override val key: String, val message: String, val at: Instant) : ThreadBlock

/** An error the runner or the harness reported, such as a turn that failed. */
@Immutable
data class ErrorBlock(override val key: String, val message: String, val at: Instant) : ThreadBlock

/** The end of a turn that was stopped ([TurnState.Interrupted]) or failed. */
@Immutable
data class EndingBlock(override val key: String, val state: TurnState, val duration: Duration) : ThreadBlock

/**
 * Builds the blocks of a thread's transcript from its [rows], in position order:
 *
 * - a [UserBlock] per user message, and an [AgentBlock] per agent message that has text or is open, each where
 *   its `item.started` row sits; an agent message's text is gathered from its delta rows, and it
 *   is open while it is the open item of the turn still running. A turn runs from its
 *   `turn.started` until its `turn.completed`, the next turn's start, or the session's exit or
 *   restart;
 * - a [WorkBlock] per stretch of items between two messages of a turn, once it holds an item
 *   that is drawn ([isDrawnItem]). It is keyed by its first item, drawn or not, so its key stays
 *   the same when an earlier reasoning item's text lands. A reasoning item's text is gathered
 *   from its delta rows wherever they sit, so text the store flushed after the item ended still
 *   attaches; a delta for an item that never started joins nothing. A stretch ends at the next
 *   message, the turn's end, a Request the agent waits on, or the session's exit or restart;
 * - a [WaitingBlock] where a Request in [openRequests] opened that the agent waits on. An async
 *   question gets none: the agent keeps working, so the note would be false, and the question's
 *   text is already the agent's message above. It does not end the work stretch either;
 * - a [WarningBlock] per `runtime.warning` row, a [NoticeBlock] per `runtime.notice` row and per
 *   event this build does not know ("Unknown event: <type>"), and an [ErrorBlock] per
 *   `runtime.error` row, whose message is the error class when it has none;
 * - an [EndingBlock] after a turn that was stopped or failed.
 *
 * Rows of subagents are left out: the thread shows its own agent's work. [tails] holds, by item
 * id, the text of agent messages still streaming that no row holds yet; it is added to the end
 * of the message's text.
 */
fun buildThreadBlocks(
    rows: List<TranscriptRow>,
    openRequests: List<SessionRequest>,
    tails: Map<String, String> = emptyMap(),
): List<ThreadBlock> {
    val ordered = rows.sortedBy { it.position }
    val openIds = openRequests.map { it.requestId }.toSet()
    val texts = HashMap<String, StringBuilder>()
    val reasoningTexts = HashMap<String, StringBuilder>()
    val statuses = HashMap<String, ItemStatus>()
    var runningTurnId: String? = null
    ordered.forEach { row ->
        when (val event = row.event) {
            is HarnessEvent.TurnStarted -> if (event.subagentId == null) runningTurnId = event.turnId
            is HarnessEvent.TurnCompleted -> if (event.subagentId == null && event.turnId == runningTurnId) runningTurnId = null
            is HarnessEvent.SessionExited, HarnessEvent.SessionStarted -> runningTurnId = null
            else -> Unit
        }
        when (val event = row.event) {
            is HarnessEvent.ContentDelta -> if (event.subagentId == null) {
                when (event.streamKind) {
                    StreamKind.AssistantText -> texts.getOrPut(event.itemId) { StringBuilder() }.append(event.delta)
                    StreamKind.ReasoningText -> reasoningTexts.getOrPut(event.itemId) { StringBuilder() }.append(event.delta)
                    else -> Unit
                }
            }
            is HarnessEvent.ItemCompleted -> if (event.subagentId == null) statuses[event.itemId] = event.status
            else -> Unit
        }
    }

    val openItemId = findOpenItem(ordered)
    val blocks = mutableListOf<ThreadBlock>()
    var turnStart: Instant? = null
    var turnModel: String? = null
    // Where the next work stretch starts: the turn's start, or the end of the last agent message.
    var boundary: Instant? = null
    var stretch: BuildingStretch? = null

    fun addStretch(building: BuildingStretch, endedAt: Instant?) {
        val drawn = building.items.filter(::isDrawnItem)
        if (drawn.isNotEmpty()) blocks += WorkBlock(building.key, drawn, building.startedAt, endedAt, isReasoningOnly(drawn))
    }

    fun closeStretch(at: Instant) {
        stretch?.let { addStretch(it, at) }
        stretch = null
    }

    ordered.forEach { row ->
        // The runner writes the time, and the wire only promises a string. A row whose time
        // does not parse is skipped, as a delta item that does not decode is, so one bad row
        // does not take the whole Thread down.
        val at = Instant.parseOrNull(row.at) ?: return@forEach
        when (val event = row.event) {
            is HarnessEvent.TurnStarted -> if (event.subagentId == null) {
                closeStretch(at)
                turnStart = at
                turnModel = event.model
                boundary = at
            }
            is HarnessEvent.ItemStarted -> if (event.subagentId == null) {
                when (event.kind) {
                    ItemKind.UserMessage -> {
                        closeStretch(at)
                        // A message steered into the turn starts the next stretch, as blocks.ts does.
                        boundary = at
                        val detail = readDetailObject(event.detail)
                        blocks += UserBlock(event.itemId, readText(detail, "text").orEmpty(), at, readText(detail, "senderSessionId")?.ifEmpty { null })
                    }
                    ItemKind.AssistantMessage -> {
                        closeStretch(at)
                        val text = texts[event.itemId]?.toString().orEmpty() + tails[event.itemId].orEmpty()
                        val open = event.itemId == openItemId && event.turnId == runningTurnId
                        // A message that ended with no text would draw a face and a byline beside
                        // nothing. Only an open message may be empty: it waits for its first word
                        // behind a "Writing…" line.
                        if (text.isNotEmpty() || open) blocks += AgentBlock(event.itemId, text, at, turnModel, open)
                    }
                    else -> {
                        val building = stretch ?: BuildingStretch("work-${event.itemId}", boundary ?: at).also { stretch = it }
                        building.items += buildWorkItem(event, statuses[event.itemId], reasoningTexts[event.itemId]?.toString().orEmpty())
                    }
                }
            }
            is HarnessEvent.ItemCompleted ->
                if (event.subagentId == null && event.kind == ItemKind.AssistantMessage) boundary = at
            is HarnessEvent.TurnCompleted -> if (event.subagentId == null) {
                closeStretch(at)
                val start = turnStart
                if (event.state != TurnState.Completed && start != null) {
                    blocks += EndingBlock("end-${event.turnId}", event.state, at - start)
                }
                turnStart = null
            }
            // A harness that exited, or a new one that started, runs no turn of the one before,
            // so a stretch still open ends here and stops counting.
            is HarnessEvent.SessionExited, HarnessEvent.SessionStarted -> closeStretch(at)
            is HarnessEvent.RuntimeWarning -> if (event.subagentId == null) {
                blocks += WarningBlock("warning-${row.position}", event.message, at)
            }
            is HarnessEvent.RuntimeNotice -> if (event.subagentId == null) {
                blocks += NoticeBlock("notice-${row.position}", event.message, at)
            }
            is HarnessEvent.RuntimeError -> if (event.subagentId == null) {
                blocks += ErrorBlock("error-${row.position}", event.message ?: event.errorClass, at)
            }
            is HarnessEvent.Unknown -> {
                val type = event.originalType
                if (event.subagentId == null && type != null) blocks += NoticeBlock("notice-${row.position}", "Unknown event: $type", at)
            }
            is HarnessEvent.RequestOpened -> if (event.subagentId == null && event.request.requestId in openIds && !isAsyncQuestion(event.request)) {
                closeStretch(at)
                blocks += WaitingBlock("waiting-${event.request.requestId}", event.request.requestId, at)
            }
            else -> Unit
        }
    }
    stretch?.let { addStretch(it, null) }
    return blocks
}

/** Checks whether [request] is a question the asking agent does not wait on. */
private fun isAsyncQuestion(request: SessionRequest): Boolean = (request as? QuestionRequest)?.async == true

/**
 * Builds a thread's blocks as [buildThreadBlocks] does, for one screen whose transcript changes a
 * token at a time, and does only the work a change needs (#650):
 *
 * - When only the streaming tails changed, the blocks of the stored rows are kept, and only the
 *   agent messages whose tail changed get a new block.
 * - When the rows or the open Requests changed, the blocks are built again, and each block equal
 *   to the one built before keeps that instance.
 *
 * So a token costs one copy of the block list, and every block it did not change is the same
 * instance as before, which Compose compares at once. The result always equals
 * `buildThreadBlocks(rows, openRequests, tails)`.
 *
 * Not thread-safe: the caller serializes every call.
 */
class ThreadBlockBuilder {
    private var builtRows: List<TranscriptRow>? = null
    private var builtRequests: List<SessionRequest>? = null

    // The blocks of the stored rows alone, with no tails.
    private var stored: List<ThreadBlock> = emptyList()

    // The blocks returned last, by key, so that a block equal to one of them keeps its instance.
    private var returned: Map<String, ThreadBlock> = emptyMap()

    /**
     * Returns the blocks of [rows], [openRequests] and [tails]. [rows] is compared by instance:
     * the store hands the same list over until a row arrives.
     */
    fun build(rows: List<TranscriptRow>, openRequests: List<SessionRequest>, tails: Map<String, String>): List<ThreadBlock> {
        if (rows !== builtRows || openRequests != builtRequests) {
            stored = buildThreadBlocks(rows, openRequests).map { block -> returned[block.key]?.takeIf { it == block } ?: block }
            builtRows = rows
            builtRequests = openRequests
        }
        val blocks = if (tails.isEmpty()) {
            stored
        } else if (tails.keys.all { key -> stored.any { it.key == key } }) {
            stored.map { block ->
                val tail = tails[block.key]
                if (block !is AgentBlock || tail.isNullOrEmpty()) return@map block
                val text = block.text + tail
                returned[block.key]?.takeIf { it is AgentBlock && it.text == text && it.open == block.open } ?: block.copy(text = text)
            }
        } else {
            // A tail of a message the rows alone draw no block for: an ended message with no
            // stored text yet. Building with the tails draws it, as buildThreadBlocks does.
            buildThreadBlocks(rows, openRequests, tails).map { block -> returned[block.key]?.takeIf { it == block } ?: block }
        }
        returned = blocks.associateBy { it.key }
        return blocks
    }
}

/** A work stretch while it is built. */
private class BuildingStretch(val key: String, val startedAt: Instant) {
    val items = mutableListOf<WorkItem>()
}

/**
 * Builds the work item an `item.started` row starts, with the [status] it ended with and, for
 * reasoning, the [reasoningText] its deltas hold. Every key of the detail is optional,
 * because each harness spells its detail its own way:
 *
 * - a command reads `command`, else the tool input's `command`;
 * - a file change or read reads `paths`, `path`, else the input's `file_path`, `notebook_path`
 *   or `path`;
 * - a search reads `pattern` and `path`, or `query`;
 * - anything else reads `description`, else the tool's `name`.
 */
private fun buildWorkItem(event: HarnessEvent.ItemStarted, status: ItemStatus?, reasoningText: String): WorkItem {
    val detail = readDetailObject(event.detail)
    val input = detail?.get("input") as? JsonObject
    val paths = when (event.kind) {
        ItemKind.FileRead, ItemKind.FileChange -> {
            val listed = (detail?.get("paths") as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.content }
            listed ?: listOfNotNull(
                readText(detail, "path") ?: readText(input, "file_path") ?: readText(input, "notebook_path") ?: readText(input, "path"),
            )
        }
        else -> emptyList()
    }
    val (target, isCode) = when (event.kind) {
        ItemKind.CommandExecution -> (readText(detail, "command") ?: readText(input, "command")).orEmpty() to true
        ItemKind.FileRead, ItemKind.FileChange -> paths.joinToString(", ") to true
        ItemKind.FileSearch -> {
            val pattern = readText(detail, "pattern") ?: readText(input, "pattern")
            val path = readText(detail, "path")
            listOfNotNull(pattern, path).joinToString(" in ") to true
        }
        ItemKind.WebSearch -> (readText(detail, "query") ?: readText(input, "query")).orEmpty() to false
        // Its detail is the thought itself, which the row opens to.
        ItemKind.Reasoning -> "" to false
        else -> (readText(detail, "description") ?: readText(input, "description") ?: readText(detail, "name")).orEmpty() to false
    }
    return WorkItem(event.itemId, event.kind, target, isCode, paths, status, if (event.kind == ItemKind.Reasoning) reasoningText else "")
}

/**
 * Returns an item's [detail] when it is a JSON object, and null otherwise. The protocol allows
 * any JSON as the detail, and only an object has keys to read.
 */
private fun readDetailObject(detail: JsonElement?): JsonObject? = detail as? JsonObject

/** Returns the string at [key] of [json], or null when it is missing or not a string. */
private fun readText(json: JsonObject?, key: String): String? =
    (json?.get(key) as? JsonPrimitive)?.takeIf { it.isString }?.content

/**
 * Returns the summary on a work stretch's divider: one phrase per item kind, such as "ran 2
 * commands", in the order each kind first appears. File changes and reads count distinct files.
 *
 * Ported from `summarizeWork` in packages/client-core/src/threads/work-summary.ts.
 */
fun summarizeWork(items: List<WorkItem>): List<String> =
    items.groupBy { it.kind }.mapNotNull { (kind, ofKind) ->
        val count = if (kind == ItemKind.FileChange || kind == ItemKind.FileRead) countDistinctFiles(ofKind) else ofKind.size
        when (kind) {
            ItemKind.CommandExecution -> "ran ${formatCount(count, "command")}"
            ItemKind.FileChange -> "edited ${formatCount(count, "file")}"
            ItemKind.FileRead -> "read ${formatCount(count, "file")}"
            ItemKind.FileSearch -> if (count == 1) "searched once" else "searched $count times"
            ItemKind.WebSearch -> if (count == 1) "searched the web" else "searched the web $count times"
            ItemKind.ToolCall -> "used ${formatCount(count, "tool")}"
            ItemKind.Subagent -> "ran ${formatCount(count, "subagent")}"
            ItemKind.Plan -> if (count == 1) "made a plan" else "made $count plans"
            ItemKind.ContextCompaction -> if (count == 1) "compacted the context" else "compacted the context $count times"
            ItemKind.Error -> "hit ${formatCount(count, "error")}"
            ItemKind.Reasoning, ItemKind.UserMessage, ItemKind.AssistantMessage -> null
            // The wire's own "unknown" and any kind this build does not know.
            else -> "did ${formatCount(count, "other step")}"
        }
    }

/** Returns how many files [items] name: the distinct paths, plus one per item that names none. */
private fun countDistinctFiles(items: List<WorkItem>): Int =
    items.flatMap { it.paths }.toSet().size + items.count { it.paths.isEmpty() }

/** Returns [count] followed by [noun], with an "s" when the count is not one. */
private fun formatCount(count: Int, noun: String): String = "$count $noun${if (count == 1) "" else "s"}"

/**
 * Formats a duration for the "Worked for" divider: "31s", "12m 4s", "1h 4m". Seconds are left
 * out from an hour on, and a negative duration reads "0s".
 *
 * Ported from `formatDuration` in packages/client-core/src/threads/duration.ts.
 */
fun formatDuration(duration: Duration): String {
    val totalSeconds = maxOf(0L, Math.round(duration.inWholeMilliseconds / 1000.0))
    val hours = totalSeconds / 3600
    val minutes = (totalSeconds % 3600) / 60
    val seconds = totalSeconds % 60
    return when {
        hours > 0 -> "${hours}h ${minutes}m"
        minutes > 0 -> "${minutes}m ${seconds}s"
        else -> "${seconds}s"
    }
}

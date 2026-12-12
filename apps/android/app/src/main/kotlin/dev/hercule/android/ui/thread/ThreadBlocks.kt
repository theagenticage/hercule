package dev.hercule.android.ui.thread

import androidx.compose.runtime.Immutable
import dev.hercule.android.artifacts.ArtifactLine
import dev.hercule.android.artifacts.splitArtifactLine
import dev.hercule.android.threads.PromptContextBlock
import dev.hercule.android.threads.splitPromptContext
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
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.time.Duration
import kotlin.time.Instant

/**
 * One block of a thread's transcript, in reading order, as the Thread screen draws it. A reduced
 * port of `buildThreadBlocks` in packages/client-core/src/threads/blocks.ts: the session's own
 * agent only, with no subagents, no pending status line and no session status.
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
 * A message an artifact's page sent has the [artifact] that sent it, and its [text] is the
 * words without the artifact line. The session's first message, when the thread started on
 * things, has the entity block that told the agent about them as [context], and its [text] is
 * the words without it.
 */
@Immutable
data class UserBlock(
    override val key: String,
    val text: String,
    val at: Instant,
    val senderSessionId: String? = null,
    val artifact: ArtifactLine? = null,
    val context: PromptContextBlock? = null,
) : ThreadBlock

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
 * [isPageFetch] says whether a web search fetched a page rather than searched: its detail names
 * the `url` it fetched. [toolName] is the tool a tool call used, with its MCP server
 * ([readToolCallName]), and "" for any other kind. [fallbackLabel] is an `unknown` item's label
 * ([readUnknownLabel]), and "" when it has none. [todoSteps] are a todo list's steps, and empty
 * for any other kind.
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
    val isPageFetch: Boolean = false,
    val toolName: String = "",
    val fallbackLabel: String = "",
    val todoSteps: List<TodoStep> = emptyList(),
    /**
     * The text the item returned, read from its `item.completed` row by [readResultText] and so
     * at most 4096 characters, or empty while it runs and when it returned none.
     */
    val resultText: String = "",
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
 * Builds the blocks of a thread's transcript from its [rows], in position order. A port of
 * `buildThreadBlocks` in packages/client-core/src/threads/blocks.ts, row by row:
 *
 * - a [UserBlock] per user message, its artifact line and, on the session's first message alone,
 *   its entity block split off its words, and an [AgentBlock] per agent message that has text or
 *   is open, each where its `item.started` row sits. An agent message's text is gathered from its
 *   delta rows, and it is open while it is the open item (`findOpenItem`) of a turn that has not
 *   ended;
 * - a [WorkBlock] per stretch of a turn's items between two messages, where its first item
 *   started, once it holds an item that is drawn ([isDrawnItem]). It is keyed by its first item,
 *   drawn or not, so its key stays the same when an earlier reasoning item's text lands. A
 *   reasoning item's text, any item's update and any item's result is looked up by item id
 *   wherever its row sits, so a row the store flushed after the item or its turn ended still
 *   lands; one for an item that never started joins nothing. An update with a detail re-reads
 *   what its item acts on, as its start did. A stretch ends at the next message or at its turn's
 *   end, and stops counting where a Request the agent waits on opened;
 * - a [WaitingBlock] where a Request in [openRequests] opened that the agent waits on. An async
 *   question gets none: the agent keeps working, so the note would be false, and the question's
 *   text is already the agent's message above;
 * - a [WarningBlock] per `runtime.warning` row, a [NoticeBlock] per `runtime.notice` row and per
 *   event this build does not know ("Unknown event: <type>", the type's backticks removed), and
 *   an [ErrorBlock] per `runtime.error` row, whose message is the error class when it has none.
 *   None of them is a step of the work, so none ends a stretch;
 * - an [EndingBlock] after a turn that was stopped or failed, where the turn ended.
 *
 * A turn ends at its own `turn.completed`, or is cut short: by the next turn or by any other
 * turn's completion at its last row, and by the session's exit or restart at that exit or
 * restart. A completion that comes after its turn was cut short is late: it ends nothing else,
 * and gives the cut-short turn its state.
 * A cut-short turn that no completion names draws no ending, where client-core draws one with no
 * state.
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
    val firstMessageItemId = ordered.firstNotNullOfOrNull { row ->
        (row.event as? HarnessEvent.ItemStarted)?.takeIf { it.kind == ItemKind.UserMessage && it.subagentId == null }?.itemId
    }
    // The Requests the agent waits on. An async question is not one.
    val waitedOn = openRequests.filterNot(::isAsyncQuestion).map { it.requestId }.toSet()
    val slots = mutableListOf<Slot>()
    val turns = HashMap<String, BuildingTurn>()
    val agents = HashMap<String, BuildingAgent>()
    val workItems = HashMap<String, Pair<BuildingStretch, Int>>()
    // The latest decoded detail of each compaction, from its start or an update, by item id, to
    // merge with the detail of the row that completes it.
    val compactions = HashMap<String, CompactionDetail>()
    var current: BuildingTurn? = null
    // The turns whose `turn.started` row came since the harness last started.
    var startedTurnIds = HashSet<String>()

    fun closeStretch(turn: BuildingTurn, at: Instant) {
        turn.stretch?.endedAt = at
        turn.stretch = null
    }

    fun finishTurn(turn: BuildingTurn, at: Instant, state: TurnState?) {
        closeStretch(turn, at)
        turn.finished = true
        // A turn that completed draws no ending, but its slot is kept: a late end can still give
        // a turn that was cut short its state.
        val ending = BuildingEnding(turn, state, at)
        turn.ending = ending
        slots += ending
    }

    // Returns the turn a row names, starting it when this is the first row to name it. Only one
    // turn runs at a time, so a new turn means the one before it ended, even when no row said so.
    fun enterTurn(turnId: String, at: Instant): BuildingTurn {
        turns[turnId]?.let { known ->
            known.lastAt = at
            return known
        }
        current?.takeIf { !it.finished }?.let { finishTurn(it, it.lastAt, null) }
        return BuildingTurn(turnId, at).also {
            turns[turnId] = it
            current = it
        }
    }

    fun startAgent(turn: BuildingTurn, itemId: String, at: Instant): BuildingAgent {
        closeStretch(turn, at)
        turn.drawn = true
        turn.boundary = at
        return BuildingAgent(turn, itemId, at).also {
            agents[itemId] = it
            slots += it
        }
    }

    fun updateWorkItem(itemId: String, update: (WorkItem) -> WorkItem) {
        val (stretch, index) = workItems[itemId] ?: return
        stretch.items[index] = update(stretch.items[index])
    }

    ordered.forEach { row ->
        // The runner writes the time, and the wire only promises a string. A row whose time
        // does not parse is skipped, as a delta item that does not decode is, so one bad row
        // does not take the whole Thread down.
        val at = Instant.parseOrNull(row.at) ?: return@forEach
        when (val event = row.event) {
            is HarnessEvent.TurnStarted -> if (event.subagentId == null) {
                val turn = enterTurn(event.turnId, at)
                turn.startedAt = at
                turn.model = event.model
                startedTurnIds += event.turnId
            }
            is HarnessEvent.TurnCompleted -> if (event.subagentId == null) {
                // A completion ends the turn it names. When that turn started in this process and
                // is not the running one, the completion is late and changes nothing but that
                // turn's own ending. Any other completion ends the running turn, so a lost
                // `turn.started` cannot leave a turn running for good.
                val named = turns[event.turnId]
                if (named != null && event.turnId in startedTurnIds) {
                    if (!named.finished) {
                        finishTurn(named, at, event.state)
                    } else if (named.ending?.state == null) {
                        named.ending?.let { ending ->
                            ending.state = event.state
                            ending.at = at
                        }
                    }
                } else {
                    val turn = enterTurn(event.turnId, at)
                    current?.takeIf { it !== turn && !it.finished }?.let { finishTurn(it, it.lastAt, null) }
                    if (!turn.finished) finishTurn(turn, at, event.state)
                }
            }
            is HarnessEvent.ItemStarted -> if (event.subagentId == null && event.itemId !in agents) {
                val turn = enterTurn(event.turnId, at)
                turn.drawn = true
                when (event.kind) {
                    ItemKind.UserMessage -> {
                        closeStretch(turn, at)
                        val detail = readDetailObject(event.detail)
                        val text = readText(detail, "text").orEmpty()
                        val artifact = splitArtifactLine(text)
                        // Only the session's first message may end in an entity block, as in
                        // `splitSentText` in packages/client-core/src/threads/first-message.ts.
                        // A later message keeps one as words: an agent could otherwise hide
                        // text behind the fold by typing a block into a message to itself.
                        val context = if (artifact == null && event.itemId == firstMessageItemId) splitPromptContext(text) else null
                        val words = artifact?.first ?: context?.first ?: text
                        slots += Placed(UserBlock(event.itemId, words, at, readText(detail, "senderSessionId")?.ifEmpty { null }, artifact?.second, context?.second))
                        // A message steered into the turn starts the next stretch.
                        turn.boundary = at
                    }
                    ItemKind.AssistantMessage -> startAgent(turn, event.itemId, at)
                    else -> {
                        val stretch = turn.stretch ?: BuildingStretch(turn.boundary).also {
                            turn.stretch = it
                            slots += it
                        }
                        // The turn already ended, so nothing closes this stretch later. It ends
                        // with the item that opened it, or its divider would count forever.
                        if (turn.finished) stretch.endedAt = at
                        workItems[event.itemId] = stretch to stretch.items.size
                        // A todo list is a snapshot of the agent's steps, not a step that runs,
                        // so it starts completed; a failed completion still makes it failed.
                        val status = if (event.kind == ItemKind.TodoList) ItemStatus.Completed else null
                        val started = WorkItem(event.itemId, event.kind, target = "", targetIsCode = false, paths = emptyList(), status = status)
                        stretch.items += readWorkItemDetail(started, event.kind, event.detail)
                        if (event.kind == ItemKind.ContextCompaction) readCompactionDetail(event.detail)?.let { compactions[event.itemId] = it }
                    }
                }
            }
            is HarnessEvent.ItemCompleted -> if (event.subagentId == null) {
                // Looked up by id rather than by turn: a harness can complete an item after its
                // turn was interrupted, under a turn of its own.
                val agent = agents[event.itemId]
                if (agent != null) agent.turn.boundary = at else updateWorkItem(event.itemId) { completeWorkItem(it, event.kind, event.detail, compactions[it.itemId]).copy(status = event.status) }
            }
            // An update re-reads what the item acts on, as its start did. One without a detail
            // leaves the item as it was, and so does a todo list's whose list does not decode, so
            // a list is never emptied by a detail the runner left off.
            is HarnessEvent.ItemUpdated -> if (event.subagentId == null && event.detail != null) {
                if (event.kind != ItemKind.TodoList || readTodoListDetail(event.detail) != null) {
                    updateWorkItem(event.itemId) { readWorkItemDetail(it, event.kind, event.detail) }
                    if (event.kind == ItemKind.ContextCompaction) readCompactionDetail(event.detail)?.let { compactions[event.itemId] = it }
                }
            }
            is HarnessEvent.ContentDelta -> if (event.subagentId == null) {
                when (event.streamKind) {
                    StreamKind.ReasoningText -> updateWorkItem(event.itemId) { it.copy(reasoningText = it.reasoningText + event.delta) }
                    // The adapters start an item before its text, but nothing in the protocol
                    // requires it. A message is placed at its first text row rather than left out.
                    StreamKind.AssistantText ->
                        (agents[event.itemId] ?: startAgent(enterTurn(event.turnId, at), event.itemId, at)).text.append(event.delta)
                    else -> Unit
                }
            }
            // A harness that exited, or a new one that started, runs no turn of the one before.
            is HarnessEvent.SessionExited, HarnessEvent.SessionStarted -> {
                if (event == HarnessEvent.SessionStarted) startedTurnIds = HashSet()
                current?.takeIf { !it.finished }?.let { finishTurn(it, at, null) }
            }
            is HarnessEvent.RequestOpened -> if (event.subagentId == null && event.request.requestId in waitedOn) {
                slots += Placed(WaitingBlock("waiting-${event.request.requestId}", event.request.requestId, at))
                current?.stretch?.frozenAt = at
            }
            is HarnessEvent.RuntimeWarning -> if (event.subagentId == null) {
                slots += Placed(WarningBlock("warning-${row.position}", event.message, at))
            }
            is HarnessEvent.RuntimeNotice -> if (event.subagentId == null) {
                slots += Placed(NoticeBlock("notice-${row.position}", event.message, at))
            }
            is HarnessEvent.RuntimeError -> if (event.subagentId == null) {
                slots += Placed(ErrorBlock("error-${row.position}", event.message ?: event.errorClass, at))
            }
            is HarnessEvent.Unknown -> {
                val type = event.originalType
                // The type comes from the runner, so it is untrusted text, and a notice draws each
                // pair of backticks as inline code. A real event type holds none, so they go.
                if (event.subagentId == null && type != null) slots += Placed(NoticeBlock("notice-${row.position}", "Unknown event: ${type.replace("`", "")}", at))
            }
            else -> Unit
        }
    }

    val openItemId = findOpenItem(ordered)
    return slots.mapNotNull { slot ->
        when (slot) {
            is Placed -> slot.block
            is BuildingAgent -> {
                val text = slot.text.toString() + tails[slot.itemId].orEmpty()
                val open = slot.itemId == openItemId && !slot.turn.finished
                // A message that ended with no text would draw a face and a byline beside
                // nothing. Only an open message may be empty: it waits for its first word
                // behind a "Writing…" line.
                if (text.isEmpty() && !open) null else AgentBlock(slot.itemId, text, slot.startedAt, slot.turn.model, open)
            }
            is BuildingStretch -> {
                val drawn = slot.items.filter(::isDrawnItem)
                if (drawn.isEmpty()) null else WorkBlock("work-${slot.items[0].itemId}", drawn, slot.startedAt, slot.endedAt ?: slot.frozenAt, isReasoningOnly(drawn))
            }
            is BuildingEnding -> {
                val state = slot.state
                if (!slot.turn.drawn || state == null || state == TurnState.Completed) null else EndingBlock("end-${slot.turn.turnId}", state, slot.at - slot.turn.startedAt)
            }
        }
    }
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

/** A place in the thread's reading order while the blocks are built. */
private sealed interface Slot

/** A block that is final where it is placed. */
private class Placed(val block: ThreadBlock) : Slot

/** A turn while the blocks are built. [boundary] is where its next work stretch starts. */
private class BuildingTurn(val turnId: String, var startedAt: Instant) {
    var lastAt: Instant = startedAt
    var model: String? = null
    var finished = false
    // Whether the turn holds a message or an item, so that its ending is drawn.
    var drawn = false
    var boundary: Instant = startedAt
    var stretch: BuildingStretch? = null
    var ending: BuildingEnding? = null
}

/** An agent message while it is built. */
private class BuildingAgent(val turn: BuildingTurn, val itemId: String, val startedAt: Instant) : Slot {
    val text = StringBuilder()
}

/** A work stretch while it is built. [frozenAt] is where a Request the agent waits on opened. */
private class BuildingStretch(val startedAt: Instant) : Slot {
    val items = mutableListOf<WorkItem>()
    var endedAt: Instant? = null
    var frozenAt: Instant? = null
}

/** A turn's end while the blocks are built: [state] is null while the turn was cut short. */
private class BuildingEnding(val turn: BuildingTurn, var state: TurnState?, var at: Instant) : Slot

/**
 * Returns [item] with what it acts on read from the [rawDetail] of an `item.started`,
 * `item.updated` or `item.completed` row of [kind], so an update redraws exactly what a start
 * draws. Every key of the detail is optional, because each harness spells its detail its own
 * way. The target ([readWorkItemTarget]) is:
 *
 * - a file read's `path`, and a file search's `pattern` and `path`, from their fixed fields;
 * - a tool call's command, path, query or description ([describeToolCallTarget]), never its
 *   tool's name, which the row shows as its label;
 * - a todo list's step in progress, without its progress count, which the row shows in its label;
 * - a web search's summary ([summarizeDetail]), code when it fetched a page;
 * - for any other kind, the target the web's row shows ([describeItemTarget]), code for a command,
 *   a file change and an image generation.
 *
 * A todo list whose detail does not decode keeps the steps it had.
 *
 * Ported from `readWorkItemDetail` and `readWorkItemTarget` in
 * packages/client-core/src/threads/blocks.ts.
 */
private fun readWorkItemDetail(item: WorkItem, kind: ItemKind, rawDetail: JsonElement?): WorkItem {
    val isPageFetch = kind == ItemKind.WebSearch && !readText(readDetailObject(rawDetail), "url").isNullOrEmpty()
    val todoSteps = if (kind == ItemKind.TodoList) readTodoListDetail(rawDetail) ?: item.todoSteps else emptyList()
    val (target, isCode) = readWorkItemTarget(kind, rawDetail, todoSteps, isPageFetch)
    return item.copy(
        target = target,
        targetIsCode = isCode,
        paths = readItemPaths(kind, rawDetail),
        isPageFetch = isPageFetch,
        toolName = if (kind == ItemKind.ToolCall) readToolCallName(rawDetail) else "",
        fallbackLabel = if (kind == ItemKind.Unknown) readUnknownLabel(rawDetail) else "",
        todoSteps = todoSteps,
    )
}

/** Returns what an item of [kind] acted on, and whether that is code (see [readWorkItemDetail]). */
private fun readWorkItemTarget(kind: ItemKind, rawDetail: JsonElement?, todoSteps: List<TodoStep>, isPageFetch: Boolean): Pair<String, Boolean> {
    val detail = readDetailObject(rawDetail)
    return when (kind) {
        ItemKind.FileRead, ItemKind.FileSearch -> {
            val pattern = readText(detail, "pattern").orEmpty()
            val path = readText(detail, "path").orEmpty()
            (if (pattern.isNotEmpty() && path.isNotEmpty()) "$pattern in $path" else pattern.ifEmpty { path }) to true
        }
        ItemKind.ToolCall -> describeToolCallTarget(detail)
        ItemKind.TodoList -> summarizeTodoList(todoSteps).current to false
        ItemKind.WebSearch -> summarizeDetail(rawDetail) to isPageFetch
        else -> describeItemTarget(kind, rawDetail) to (kind == ItemKind.CommandExecution || kind == ItemKind.FileChange || kind == ItemKind.ImageGeneration)
    }
}

/**
 * Returns the one-line target the web's row shows for an item of [kind], one that is neither a
 * todo list nor a file read, file search, tool call or web search:
 *
 * - a compaction's token counts ([describeCompactionTarget]), or "" when its detail does not
 *   decode;
 * - an `unknown` item's label, when it has one;
 * - how long a wait asked to wait ([describeWaitTarget]);
 * - the path an image generation saved the image to;
 * - for any other kind, a summary of the detail ([summarizeDetail]).
 *
 * Ported from `readItemDetail` and `describeDetailTarget` in
 * packages/client-core/src/threads/turns.ts.
 */
private fun describeItemTarget(kind: ItemKind, rawDetail: JsonElement?): String {
    val label = if (kind == ItemKind.Unknown) readUnknownLabel(rawDetail) else ""
    return when {
        kind == ItemKind.ContextCompaction -> readCompactionDetail(rawDetail)?.let(::describeCompactionTarget).orEmpty()
        label.isNotEmpty() -> label
        kind == ItemKind.Wait -> describeWaitTarget(rawDetail)
        kind == ItemKind.ImageGeneration -> cutToTargetLine(readImageGenerationPath(rawDetail))
        else -> summarizeDetail(rawDetail)
    }
}

/**
 * Returns [item] once the [rawDetail] of its `item.completed` row of [kind] landed, before its
 * status is set. Two kinds take something from the row:
 *
 * - a todo list takes the final list the completion carries, when it decodes;
 * - a compaction merges the completion's detail over [latestCompaction], the latest one its start
 *   or an update gave, so a field given earlier survives a completion without it. When the row
 *   holds a compaction detail, the target is read from the merged detail; without one, the
 *   target the start gave stays.
 *
 * Any other kind keeps its target whatever the completion carries.
 *
 * The item also takes its result text ([WorkItem.resultText]): a compaction's summary, from the
 * merged detail; reasoning none, since what it thought is its `reasoningText`; any other kind
 * the text of the row's `detail.content`, read by [readResultText]. Only that bounded text is
 * kept, never the content itself, and it is read once here rather than each time a row opens.
 *
 * Ported from `buildCompletedItem` in packages/client-core/src/threads/turns.ts, with the reading
 * of `resultContent` that `buildStepRow` in work-rows.ts does.
 */
private fun completeWorkItem(item: WorkItem, kind: ItemKind, rawDetail: JsonElement?, latestCompaction: CompactionDetail?): WorkItem {
    if (item.kind == ItemKind.ContextCompaction) {
        val completion = readCompactionDetail(rawDetail)
        val merged = if (completion == null) latestCompaction else latestCompaction?.mergedWith(completion) ?: completion
        val target = if (completion == null || merged == null) item.target else describeCompactionTarget(merged)
        return item.copy(target = target, resultText = cutResultText(merged?.summary.orEmpty(), MAX_RESULT_TEXT_LENGTH))
    }
    val completed = if (kind == ItemKind.TodoList && readTodoListDetail(rawDetail) != null) readWorkItemDetail(item, kind, rawDetail) else item
    return if (item.kind == ItemKind.Reasoning) completed else completed.copy(resultText = readResultText(readDetailObject(rawDetail)?.get("content")))
}

/**
 * Returns the files an item of [kind] touched, as its detail names them, or none for an item
 * that is neither a file change nor a file read:
 *
 * - a file read names one, in the fixed field `path`;
 * - a file change names its `paths` list when that is a list of strings only, else one path from
 *   the tool's input (`file_path`, `notebook_path`, `path`) or the detail's `path`.
 *
 * Ported from `readItemPaths` in packages/client-core/src/threads/blocks.ts.
 */
private fun readItemPaths(kind: ItemKind, rawDetail: JsonElement?): List<String> {
    val detail = readDetailObject(rawDetail)
    if (kind == ItemKind.FileRead) return listOfNotNull(readText(detail, "path"))
    if (kind != ItemKind.FileChange) return emptyList()
    val listed = (detail?.get("paths") as? JsonArray)?.map { (it as? JsonPrimitive)?.takeIf { value -> value.isString }?.content }
    if (listed != null && listed.all { it != null }) return listed.filterNotNull()
    val input = detail?.get("input") as? JsonObject
    return listOfNotNull(readText(input, "file_path") ?: readText(input, "notebook_path") ?: readText(input, "path") ?: readText(detail, "path"))
}

/**
 * Returns the field of an item's [detail] worth showing in a row, as it is found, and whether it
 * is code: the first of the input's `command`, `command`, the input's `file_path`, `pattern`,
 * `path`, the first of `paths` and `url` that is set, as code, else the first of the input's
 * `query`, `query`, the input's `description` and `description`, as words. The first one set
 * wins, even when it is not a string. Null when none is set.
 *
 * Ported from `findDetailField` in packages/client-core/src/threads/turns.ts.
 */
private fun findDetailField(detail: JsonObject?): Pair<JsonElement, Boolean>? {
    val input = detail?.get("input") as? JsonObject
    fun findSet(vararg values: JsonElement?): JsonElement? = values.firstOrNull { it != null && it !is JsonNull }
    findSet(
        input?.get("command"),
        detail?.get("command"),
        input?.get("file_path"),
        detail?.get("pattern"),
        detail?.get("path"),
        (detail?.get("paths") as? JsonArray)?.firstOrNull(),
        detail?.get("url"),
    )?.let { return it to true }
    return findSet(input?.get("query"), detail?.get("query"), input?.get("description"), detail?.get("description"))?.let { it to false }
}

/**
 * Returns what a tool call acted on, in one line, and whether that is code: the field
 * [findDetailField] finds, when that is a string. Empty otherwise: unlike [summarizeDetail], it
 * never falls back to the tool's name or the JSON, because the row already shows the name as its
 * label.
 *
 * Ported from `describeToolCallTarget` in packages/client-core/src/threads/turns.ts.
 */
private fun describeToolCallTarget(detail: JsonObject?): Pair<String, Boolean> {
    val (value, isCode) = findDetailField(detail) ?: return "" to false
    val text = (value as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return "" to false
    return cutToTargetLine(text) to isCode
}

/**
 * Returns a one-line summary of an item's [detail], cut by [cutToTargetLine]. A string is used as
 * it is. Any other value is summarized by the field [findDetailField] finds, else by the tool's
 * name ([readToolCallName]); when that value is not a string, the detail is shown as compact
 * JSON. "" for no detail.
 *
 * Ported from `summarizeDetail` in packages/client-core/src/threads/turns.ts.
 */
private fun summarizeDetail(detail: JsonElement?): String {
    if (detail == null || detail is JsonNull) return ""
    (detail as? JsonPrimitive)?.takeIf { it.isString }?.let { return cutToTargetLine(it.content) }
    val value = findDetailField(readDetailObject(detail))?.first ?: readToolCallName(detail).ifEmpty { null }?.let(::JsonPrimitive)
    return cutToTargetLine((value as? JsonPrimitive)?.takeIf { it.isString }?.content ?: detail.toString())
}

/** Returns the first line of [text], cut to [MAX_TARGET_LENGTH] characters with an ellipsis. */
private fun cutToTargetLine(text: String): String {
    val line = text.substringBefore("\n")
    return if (line.length > MAX_TARGET_LENGTH) line.take(MAX_TARGET_LENGTH) + "…" else line
}

/** The longest target a row shows, as client-core's `MAX_TARGET_LENGTH`. */
private const val MAX_TARGET_LENGTH = 200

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
 * commands", in the order each kind first appears. Reasoning and todo lists are left out: the
 * agent thinking, and a note the agent keeps. Page fetches count apart from web searches. File
 * changes and reads count distinct files. An image generation counts only when it completed, so
 * the summary never claims an image that was not made.
 *
 * Ported from `summarizeWork` in packages/client-core/src/threads/work-summary.ts.
 */
fun summarizeWork(items: List<WorkItem>): List<String> =
    items.filter { it.kind != ItemKind.ImageGeneration || it.status == ItemStatus.Completed }
        .groupBy { it.kind to it.isPageFetch }
        .mapNotNull { (key, ofKind) ->
            val (kind, isPageFetch) = key
            val count = if (kind == ItemKind.FileChange || kind == ItemKind.FileRead) countDistinctFiles(ofKind) else ofKind.size
            if (isPageFetch) return@mapNotNull "fetched ${formatCount(count, "page")}"
            when (kind) {
                ItemKind.CommandExecution -> "ran ${formatCount(count, "command")}"
                ItemKind.FileChange -> "edited ${formatCount(count, "file")}"
                ItemKind.FileRead -> "read ${formatCount(count, "file")}"
                ItemKind.FileSearch -> if (count == 1) "searched once" else "searched $count times"
                ItemKind.WebSearch -> if (count == 1) "searched the web" else "searched the web $count times"
                ItemKind.ToolCall -> "used ${formatCount(count, "tool")}"
                ItemKind.Subagent -> "ran ${formatCount(count, "subagent")}"
                ItemKind.Plan -> if (count == 1) "made a plan" else "made $count plans"
                ItemKind.Wait -> if (count == 1) "waited once" else "waited $count times"
                ItemKind.ImageGeneration -> if (count == 1) "generated an image" else "generated $count images"
                ItemKind.ContextCompaction -> if (count == 1) "compacted the context" else "compacted the context $count times"
                ItemKind.Error -> "hit ${formatCount(count, "error")}"
                ItemKind.Reasoning, ItemKind.TodoList, ItemKind.UserMessage, ItemKind.AssistantMessage -> null
                // The wire's own "unknown" and any kind this build does not know.
                else -> "did ${formatCount(count, "other step")}"
            }
        }

/** Returns how many files [items] name: the distinct paths, plus one per item that names none. */
internal fun countDistinctFiles(items: List<WorkItem>): Int =
    items.flatMap { it.paths }.toSet().size + items.count { it.paths.isEmpty() }

/** Returns [count] followed by [noun], with an "s" when the count is not one. */
internal fun formatCount(count: Int, noun: String): String = "$count $noun${if (count == 1) "" else "s"}"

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

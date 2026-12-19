package dev.hercule.android.ui.thread

import androidx.compose.runtime.Immutable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull
import kotlin.time.Duration.Companion.milliseconds

/*
 * Reads the item details every adapter shares: an `unknown` item's label, a `context_compaction`
 * item's trigger and token counts, a `todo_list` item's steps, a `wait` item's duration and an
 * `image_generation` item's path, and the two fields of a tool call's detail every adapter spells
 * the same way: the tool's name with its MCP server, and the URL of a page fetch.
 *
 * Ported from packages/client-core/src/threads/item-detail.ts. The contract decodes each detail
 * with its Effect schema (packages/protocol/src/sessions.ts); here each reader checks the same
 * rules by hand. A detail that does not decode reads as having nothing in it.
 */

/** The longest `Fact` the protocol allows: a todo step's text, a label, a path. */
private const val MAX_FACT_LENGTH = 512

/** The longest `Message` the protocol allows: a compaction's summary. */
private const val MAX_MESSAGE_LENGTH = 4096

/** The most steps a todo list holds (`MAX_TODO_STEPS`). */
private const val MAX_TODO_STEPS = 128

/** The status of one step of a todo list. */
enum class TodoStepStatus(val wire: String) {
    Pending("pending"),
    InProgress("in_progress"),
    Completed("completed"),
}

/** One step of a todo list: its one line of [text], and how far it is. */
@Immutable
data class TodoStep(val text: String, val status: TodoStepStatus)

/** The detail of a `context_compaction` item. Every field is optional. */
data class CompactionDetail(val trigger: String? = null, val tokensBefore: Long? = null, val tokensAfter: Long? = null, val summary: String? = null) {
    /** Returns this detail with each field [other] holds put in place of this one's. */
    fun mergedWith(other: CompactionDetail): CompactionDetail = CompactionDetail(
        trigger = other.trigger ?: trigger,
        tokensBefore = other.tokensBefore ?: tokensBefore,
        tokensAfter = other.tokensAfter ?: tokensAfter,
        summary = other.summary ?: summary,
    )
}

/** Checks whether [text] is a `Fact`: one to 512 characters. */
private fun isFact(text: String): Boolean = text.length in 1..MAX_FACT_LENGTH

/** Returns [element] as a string when it is a JSON string, and null otherwise. */
private fun readString(element: JsonElement?): String? = (element as? JsonPrimitive)?.takeIf { it.isString }?.content

/** Returns [element] as a whole number at least 0 when it is one, and null otherwise. */
private fun readCount(element: JsonElement?): Long? =
    (element as? JsonPrimitive)?.takeIf { !it.isString }?.longOrNull?.takeIf { it >= 0 }

/**
 * Returns the label an `unknown` item's [detail] holds, such as `claude: system/foo_bar`, or ""
 * when it holds none. A row written before the label existed holds none.
 */
fun readUnknownLabel(detail: JsonElement?): String {
    val label = (detail as? JsonObject)?.get("label") ?: return ""
    return readString(label)?.takeIf(::isFact).orEmpty()
}

/**
 * Returns the compaction [detail] holds, or null when it is absent or does not decode: a field
 * that is there must have its type, a trigger must be `auto` or `manual`, and a count a whole
 * number at least 0. A decoded detail may have no fields at all.
 */
fun readCompactionDetail(detail: JsonElement?): CompactionDetail? {
    val json = detail as? JsonObject ?: return null
    val trigger = json["trigger"]?.let { readString(it)?.takeIf { value -> value == "auto" || value == "manual" } ?: return null }
    val before = json["tokensBefore"]?.let { readCount(it) ?: return null }
    val after = json["tokensAfter"]?.let { readCount(it) ?: return null }
    val summary = json["summary"]?.let { readString(it)?.takeIf { value -> value.length <= MAX_MESSAGE_LENGTH } ?: return null }
    return CompactionDetail(trigger, before, after, summary)
}

/**
 * Returns the words after "Compacted the context" for a compaction's decoded [detail], such as
 * "182k → 31k tokens (auto)": both counts, else "from 182k tokens" or "to 31k tokens", then the
 * trigger when it is known. "" when no count is known, whatever the trigger.
 */
fun describeCompactionTarget(detail: CompactionDetail): String {
    val before = detail.tokensBefore?.let(::formatTokenCount)
    val after = detail.tokensAfter?.let(::formatTokenCount)
    val size = when {
        before != null && after != null -> "$before → $after tokens"
        before != null -> "from $before tokens"
        after != null -> "to $after tokens"
        else -> ""
    }
    return if (size.isEmpty() || detail.trigger == null) size else "$size (${detail.trigger})"
}

/**
 * Returns a token count as the rows write it: "950", "1.2k", "182k", "1.5M".
 *
 * Ported from `formatTokenCount` in packages/client-core/src/subagents/describe.ts.
 */
fun formatTokenCount(tokens: Long): String {
    if (tokens < 1000) return tokens.toString()
    val thousands = Math.round(tokens / 100.0) / 10.0
    if (thousands < 1000) return "${formatTenths(thousands)}k"
    return "${formatTenths(Math.round(tokens / 100_000.0) / 10.0)}M"
}

/** Returns [value], a number of tenths, as JavaScript's `String` writes it: "182", "1.2". */
private fun formatTenths(value: Double): String = if (value % 1.0 == 0.0) value.toLong().toString() else value.toString()

/**
 * Returns the steps of the todo list [detail] holds, or null when it is absent or does not
 * decode: `steps` must be a list of at most 128 steps, each with a `text` of one to 512
 * characters and a known `status`. The runner leaves the detail off an event too big for one
 * frame, so a caller keeps the list it has when this returns null, and never reads that as an
 * empty list.
 */
fun readTodoListDetail(detail: JsonElement?): List<TodoStep>? {
    val steps = (detail as? JsonObject)?.get("steps") as? JsonArray ?: return null
    if (steps.size > MAX_TODO_STEPS) return null
    return steps.map { step ->
        val json = step as? JsonObject ?: return null
        val text = readString(json["text"])?.takeIf(::isFact) ?: return null
        val status = TodoStepStatus.entries.firstOrNull { it.wire == readString(json["status"]) } ?: return null
        TodoStep(text, status)
    }
}

/**
 * How far a todo list has come: the [progress] as one count, such as "2/5", and the text of the
 * first step in progress, [current], or "" when no step is.
 */
data class TodoListSummary(val progress: String, val current: String)

/**
 * Returns how far a todo list's [steps] have come.
 *
 * Ported from `summarizeTodoList` in packages/client-core/src/threads/item-detail.ts.
 */
fun summarizeTodoList(steps: List<TodoStep>): TodoListSummary = TodoListSummary(
    progress = "${steps.count { it.status == TodoStepStatus.Completed }}/${steps.size}",
    current = steps.firstOrNull { it.status == TodoStepStatus.InProgress }?.text.orEmpty(),
)

/**
 * Returns how long a wait's [detail] asked to wait, as a row shows it: "500ms" under a second,
 * else [formatDuration]'s words, such as "30s". "" when the detail does not decode: its
 * `durationMs` must be a whole number at least 0.
 */
fun describeWaitTarget(detail: JsonElement?): String {
    val durationMs = readCount((detail as? JsonObject)?.get("durationMs")) ?: return ""
    return if (durationMs < 1000) "${durationMs}ms" else formatDuration(durationMs.milliseconds)
}

/**
 * Returns the path an image generation's [detail] saved the image to, or "" when it saved none
 * or the detail does not decode.
 */
fun readImageGenerationPath(detail: JsonElement?): String {
    val path = (detail as? JsonObject)?.get("path") ?: return ""
    return readString(path)?.takeIf(::isFact).orEmpty()
}

/**
 * Returns the name a tool call's [detail] holds: the tool's `name`, and for a call an MCP server
 * made through Anthropic's API connector, the server's name before it, such as
 * `github/create_issue`. "" when the detail names no tool.
 */
fun readToolCallName(detail: JsonElement?): String {
    val json = detail as? JsonObject
    val name = readString(json?.get("name")) ?: return ""
    val server = readString(json?.get("server"))
    return if (!server.isNullOrEmpty()) "$server/$name" else name
}

package dev.hercule.android.threads

import androidx.compose.runtime.Immutable
import dev.hercule.android.markdown.isUuidV7

/**
 * The entity block that ended a session's first message: the lines that told the agent about the
 * things (External Entities) the thread started on. [text] is the block exactly as it was sent,
 * lines joined by line feeds, and [lineCount] how many lines it has.
 */
@Immutable
data class PromptContextBlock(val text: String, val lineCount: Int)

/** What separates the block from the words before it. */
private const val BLOCK_SEPARATOR = "\n\n"

/** What separates the parts of one entry. */
private const val PART_SEPARATOR = " · "

private const val READ_LINE = "Read any of them in full: hercule entity read <id>"
private const val SHARE_LINE_PREFIX = "They share: "
private const val ONE_ORIGIN_LINE = "From your Inbox (1 thing)"

/** The most things a Thread can start on: `MAX_CONTEXT_REFERENCES` in packages/contract/src/groups/session.ts. */
private const val MAX_CONTEXT_REFERENCES = 50

/** The longest External Ref: `MAX_EXTERNAL_REF_LENGTH` in packages/plugin-host/src/limits.ts. */
private const val MAX_EXTERNAL_REF_LENGTH = 512

// JavaScript's `.` matches no line terminator, and Java's also none of U+0085, so the class is
// spelled out.
private val GROUP_ORIGIN = Regex("""^From your linked group “[^\n\r\u2028\u2029]*” \(([0-9]+) things\)$""")
private val SELECTION_ORIGIN = Regex("""^From your selection \(([0-9]+) things\)$""")

// JavaScript's `\s` is Unicode white space, and Java's only ASCII, so the class is spelled out.
private const val SPACE = """\t\n\u000B\f\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF"""
private val EXTERNAL_REF = Regex("""^[a-z0-9][a-z0-9-]*:[^$SPACE:]+:[^$SPACE]+$""")

/**
 * Splits the entity block off the end of a sent message's [text]: returns the words before it
 * and the block, or null when the text ends in none. The block is the whole last paragraph (the
 * text after the last blank line), or the whole text, and must be exactly what the controller
 * writes:
 *
 * - an origin line that announces N things, N at most [MAX_CONTEXT_REFERENCES];
 * - exactly N entries, numbered 1 to N, each starting with a valid External Ref and ending with
 *   an id, with no id twice;
 * - a share line, only when N is at least 2;
 * - the read line, last.
 *
 * The words are the text before the blank line, and empty when the text is only a block. The
 * match is for showing the block folded, never for trusting it. Only the session's own first
 * message may be split: the caller decides that.
 *
 * A port of `readEntityBlock` in packages/contract/src/prompt-context.ts, which
 * `splitPromptContext` runs when the text ends in no artifact line and no review block. The app
 * reads no review block, so a first message that ends in one keeps its whole text.
 */
fun splitPromptContext(text: String): Pair<String, PromptContextBlock>? {
    val blankLine = text.lastIndexOf(BLOCK_SEPARATOR)
    val block = if (blankLine < 0) text else text.substring(blankLine + BLOCK_SEPARATOR.length)
    val lines = block.split("\n")
    val count = readOriginCount(lines[0]) ?: return null
    if (count > MAX_CONTEXT_REFERENCES) return null
    val ids = HashSet<String>()
    for (number in 1..count) {
        val id = readEntryId(lines.getOrNull(number) ?: return null, number) ?: return null
        if (!ids.add(id)) return null
    }
    // After the entries come an optional share line (only for 2 or more things) and the read line.
    val tail = lines.drop(count + 1)
    val tailMatches = tail.size == 1 || (tail.size == 2 && count >= 2 && tail[0].startsWith(SHARE_LINE_PREFIX))
    if (!tailMatches || tail.last() != READ_LINE) return null
    return (if (blankLine < 0) "" else text.substring(0, blankLine)) to PromptContextBlock(block, lines.size)
}

/** Returns how many things the origin [line] announces, or null when it is no origin line. */
private fun readOriginCount(line: String): Int? {
    if (line == ONE_ORIGIN_LINE) return 1
    val count = (GROUP_ORIGIN.matchEntire(line) ?: SELECTION_ORIGIN.matchEntire(line))?.groupValues?.get(1) ?: return null
    // A count too long for an Int is far over the limit, so it is no block either.
    return count.toIntOrNull()?.takeIf { it >= 2 }
}

/**
 * Returns the id at the end of entry [line], or null when the line is not entry number [number]:
 * it must start with its number and a valid External Ref, and end with an id.
 */
private fun readEntryId(line: String, number: Int): String? {
    val prefix = "$number. "
    if (!line.startsWith(prefix)) return null
    val rest = line.substring(prefix.length)
    val refEnd = rest.indexOf(PART_SEPARATOR)
    if (refEnd < 0) return null
    val ref = rest.substring(0, refEnd)
    val id = rest.substring(rest.lastIndexOf(PART_SEPARATOR) + PART_SEPARATOR.length)
    return id.takeIf { ref.length <= MAX_EXTERNAL_REF_LENGTH && EXTERNAL_REF.matches(ref) && isUuidV7(id) }
}

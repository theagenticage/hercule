package dev.hercule.android.threads

import kotlin.test.assertEquals
import kotlin.test.assertNull
import org.junit.Test

/**
 * Tests [splitPromptContext] with the cases of `splitPromptContext` in
 * packages/contract/src/prompt-context.test.ts that concern the entity block. The blocks are the
 * text `appendPromptContext` in packages/contract/src/prompt-context.ts writes for the same input,
 * copied from its output.
 */
class PromptContextTest {
    @Test
    fun `reads back the block after the user's words for every input shape`() {
        for ((label, block) in listOf("one thing" to ONE, "a selection" to SELECTION, "a group" to GROUP, "a hostile title" to HOSTILE_TITLE, "no title" to NO_TITLE)) {
            val split = splitPromptContext("Find the cause.\n\nAnd mind the tests.\n\n$block")
            assertEquals("Find the cause.\n\nAnd mind the tests." to PromptContextBlock(block, block.lines().size), split, label)
        }
    }

    @Test
    fun `reads a prompt that is only a block, with empty words`() {
        assertEquals("" to PromptContextBlock(SELECTION, 5), splitPromptContext(SELECTION))
    }

    @Test
    fun `returns null for text with no block`() {
        assertNull(splitPromptContext("Just words.\n\nMore words."))
    }

    @Test
    fun `refuses a block of more things than a Thread can start on, and accepts 50`() {
        fun many(count: Int): String =
            (listOf("From your selection ($count things)") + (0 until count).map { index ->
                "${index + 1}. linear:issue:northwind/SHOP-$index · 0199e0e7-1111-7000-8000-${index.toString().padStart(12, '0')}"
            } + READ_LINE).joinToString("\n")

        assertEquals(52, splitPromptContext(many(50))?.second?.lineCount)
        assertNull(splitPromptContext(many(51)))
    }

    @Test
    fun `keeps the whole text as words for every near-miss entity block`() {
        val nearMisses = listOf(
            "a missing read line" to SELECTION.lines().dropLast(1).joinToString("\n"),
            "a wrong count" to SELECTION.replace("(2 things)", "(3 things)"),
            "a count too long for a number" to SELECTION.replace("(2 things)", "(99999999999 things)"),
            "a bad ref" to SELECTION.replace("linear:issue:northwind/SHOP-142", "Linear SHOP-142"),
            "a ref with a no-break space" to SELECTION.replace("northwind/SHOP-142", "northwind/SHOP\u00A0142"),
            "a ref longer than 512 characters" to SELECTION.replace("northwind/SHOP-142", "n".repeat(512)),
            "a repeated id" to SELECTION.replace(SECOND_ID, FIRST_ID),
            "a bad id" to SELECTION.replace(FIRST_ID, "not-an-id"),
            "an id in upper case" to SELECTION.replace(FIRST_ID, FIRST_ID.uppercase()),
            "an entry out of order" to SELECTION.replace("1. linear", "2. linear"),
            "a trailing line" to "$SELECTION\nMore.",
            "a block that is not last" to "$SELECTION\n\nThanks.",
            "a share line for one thing" to ONE.replace("Read any", "They share: x\nRead any"),
            "a group label over two lines" to GROUP.replace("Delivery cost", "Delivery cost"),
        )
        for ((label, text) in nearMisses) assertNull(splitPromptContext("Words.\n\n$text"), label)
    }

    @Test
    fun `reads a group label that holds the line separator Java's dot refuses`() {
        val block = GROUP.replace("Delivery cost", "Delivery\u0085cost")
        assertEquals("Words." to PromptContextBlock(block, 5), splitPromptContext("Words.\n\n$block"))
    }
}

private const val FIRST_ID = "0199e0e7-1111-7000-8000-000000000011"
private const val SECOND_ID = "0199e0e7-1111-7000-8000-000000000012"
private const val READ_LINE = "Read any of them in full: hercule entity read <id>"

private val ISSUE = "linear:issue:northwind/SHOP-142 · “Show the delivery cost” · In Progress · priority High, team Storefront · $FIRST_ID"
private val PULL_REQUEST = "github:pull-request:northwind/web#6244 · “Add delivery cost” · Open · priority High · $SECOND_ID"

private val ONE = "From your Inbox (1 thing)\n1. $ISSUE\n$READ_LINE"
private val SELECTION = "From your selection (2 things)\n1. $ISSUE\n2. $PULL_REQUEST\nThey share: priority High\n$READ_LINE"
private val GROUP = "From your linked group “Delivery cost” (2 things)\n1. $ISSUE\n2. $PULL_REQUEST\nThey share: priority High\n$READ_LINE"

/** A title of `Fix "x” · then\n“y” · 2. z`: one line, its typographic quotes made plain. */
private val HOSTILE_TITLE =
    "From your Inbox (1 thing)\n1. linear:issue:northwind/SHOP-142 · “Fix \"x\" · then \"y\" · 2. z” · In Progress · priority High, team Storefront · $FIRST_ID\n$READ_LINE"
private val NO_TITLE = "From your Inbox (1 thing)\n1. linear:issue:northwind/SHOP-142 · In Progress · priority High, team Storefront · $FIRST_ID\n$READ_LINE"

package dev.hercule.android.ui.markdown

import androidx.compose.ui.unit.dp
import dev.hercule.android.markdown.MarkdownBlock
import dev.hercule.android.markdown.MarkdownDocument
import dev.hercule.android.markdown.parseMarkdown
import kotlin.test.assertEquals
import org.junit.Test

/**
 * Tests [computeEndMargin], the space the desktop leaves under a message's last block: none of
 * the block's own margin, but whatever the blocks inside it leave below them.
 */
class MessageEndMarginTest {
    @Test
    fun `leaves nothing under a message that ends in a paragraph, a code block or a tight list`() {
        listOf("Text.", "```\ncode\n```", "- one\n- two").forEach { assertEquals(0.dp, computeEndMargin(parseMarkdown(it), MESSAGE_SPACING), it) }
    }

    @Test
    fun `leaves the margin of what ends a quote under the message`() {
        assertEquals(10.dp, computeEndMargin(parseMarkdown("> - one\n> - two"), MESSAGE_SPACING))
        assertEquals(8.dp, computeEndMargin(parseMarkdown("> ```\n> code\n> ```"), MESSAGE_SPACING))
    }

    @Test
    fun `leaves a closing paragraph's margin in a bubble, which keeps the margin of a last paragraph`() {
        assertEquals(0.dp, computeEndMargin(parseMarkdown("> Quoted."), MESSAGE_SPACING))
        assertEquals(10.dp, computeEndMargin(parseMarkdown("> Quoted."), BUBBLE_SPACING))
        assertEquals(0.dp, computeEndMargin(parseMarkdown("- one\n\n- two"), MESSAGE_SPACING))
        assertEquals(10.dp, computeEndMargin(parseMarkdown("- one\n\n- two"), BUBBLE_SPACING))
    }

    @Test
    fun `keeps a nested list's margin before the next item and under the message, as the desktop does`() {
        val list = parseMarkdown("- one\n  - nested\n- two\n  - nested").blocks.single() as MarkdownBlock.List

        assertEquals(10.dp, computeItemMargins(list.items.first(), tight = true, MESSAGE_SPACING).bottom)
        assertEquals(10.dp, computeEndMargin(MarkdownDocument(listOf(list), emptyList()), MESSAGE_SPACING))
    }
}

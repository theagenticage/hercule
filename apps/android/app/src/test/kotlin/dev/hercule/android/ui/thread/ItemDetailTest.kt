package dev.hercule.android.ui.thread

import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import org.junit.Test

/**
 * Tests the readers of the item details every adapter shares. The cases are copied case by case
 * from packages/client-core/src/threads/item-detail.test.ts, and those of [formatTokenCount] from
 * the token cases of packages/client-core/src/subagents/describe.test.ts. The source's
 * `readWaitDetail` and `describeWaitDuration` are one function here, [describeWaitTarget], and
 * `readImageGenerationDetail` is [readImageGenerationPath], so a detail that does not decode
 * reads "".
 */
class ItemDetailTest {
    @Test
    fun `formats compaction targets from token counts and trigger, and returns empty when no counts exist`() {
        val formatted = listOf(
            CompactionDetail(trigger = "auto", tokensBefore = 182_000, tokensAfter = 31_000) to "182k → 31k tokens (auto)",
            CompactionDetail(trigger = "manual", tokensBefore = 21_326, tokensAfter = 6086) to "21.3k → 6.1k tokens (manual)",
            CompactionDetail(tokensBefore = 1_200_000, tokensAfter = 950) to "1.2M → 950 tokens",
            CompactionDetail(trigger = "auto", tokensBefore = 182_000) to "from 182k tokens (auto)",
            CompactionDetail(tokensBefore = 182_000) to "from 182k tokens",
            CompactionDetail(trigger = "manual", tokensAfter = 31_000) to "to 31k tokens (manual)",
        )
        for ((detail, target) in formatted) assertEquals(target, describeCompactionTarget(detail), detail.toString())

        val empty = listOf(
            "an empty detail" to CompactionDetail(),
            "a trigger alone" to CompactionDetail(trigger = "auto"),
            "a summary alone" to CompactionDetail(summary = "The user asked for a login fix."),
        )
        for ((name, detail) in empty) assertEquals("", describeCompactionTarget(detail), name)
    }

    @Test
    fun `decodes compaction details, drops unknown legacy fields, and rejects invalid shapes`() {
        assertEquals(CompactionDetail(trigger = "auto", tokensBefore = 182_000), readCompactionDetail(json("""{"trigger": "auto", "tokensBefore": 182000}""")))
        // The shape the runner wrote before the shared detail existed.
        assertEquals(CompactionDetail(trigger = "auto"), readCompactionDetail(json("""{"trigger": "auto", "preTokens": 182000, "postTokens": 31000}""")))

        val invalid = listOf(
            "no detail" to null,
            "a detail that is not an object" to json("\"compacted\""),
            "a count that is not a number" to json("""{"tokensBefore": "182k"}"""),
            "an unknown trigger" to json("""{"trigger": "sometimes", "tokensBefore": 182000}"""),
            "a summary that is not text" to json("""{"summary": 7}"""),
        )
        for ((name, detail) in invalid) assertNull(readCompactionDetail(detail), name)
    }

    @Test
    fun `reads unknown labels and returns empty for missing or non-string labels`() {
        assertEquals("claude: system/foo_bar", readUnknownLabel(json("""{"label": "claude: system/foo_bar"}""")))
        for (detail in listOf(null, json("{}"), json("""{"label": 7}"""), json("""{"note": "review mode"}"""))) {
            assertEquals("", readUnknownLabel(detail), detail.toString())
        }
    }

    @Test
    fun `reads tool call names, qualifying API connector tools with their server`() {
        val cases = listOf(
            Triple("a local tool", json("""{"name": "Bash"}"""), "Bash"),
            Triple("a local MCP tool", json("""{"name": "mcp__github__create_issue", "kind": "mcp"}"""), "mcp__github__create_issue"),
            Triple("an API connector tool", json("""{"name": "create_issue", "kind": "mcp", "server": "github"}"""), "github/create_issue"),
            Triple("an empty server", json("""{"name": "create_issue", "server": ""}"""), "create_issue"),
            Triple("no name", json("""{"server": "github"}"""), ""),
            Triple("no detail", null, ""),
        )
        for ((name, detail, expected) in cases) assertEquals(expected, readToolCallName(detail), name)
    }

    @Test
    fun `formats wait durations and validates wait details`() {
        val durations = listOf(0 to "0ms", 500 to "500ms", 999 to "999ms", 1000 to "1s", 30_000 to "30s", 90_000 to "1m 30s", 3_660_000 to "1h 1m")
        for ((durationMs, words) in durations) assertEquals(words, describeWaitTarget(json("""{"durationMs": $durationMs}""")), "${durationMs}ms")

        val invalid = listOf(
            "no detail" to null,
            "a detail that is not an object" to json("\"30s\""),
            "a duration that is not a number" to json("""{"durationMs": "30s"}"""),
            "a negative duration" to json("""{"durationMs": -1}"""),
            "no duration" to json("{}"),
        )
        for ((name, detail) in invalid) assertEquals("", describeWaitTarget(detail), name)
    }

    @Test
    fun `decodes image generation details and rejects non-string or empty paths`() {
        assertEquals("/tmp/logo.png", readImageGenerationPath(json("""{"path": "/tmp/logo.png"}""")))
        assertEquals("", readImageGenerationPath(json("{}")))

        val invalid = listOf("no detail" to null, "a path that is not text" to json("""{"path": 7}"""), "an empty path" to json("""{"path": ""}"""))
        for ((name, detail) in invalid) assertEquals("", readImageGenerationPath(detail), name)
    }

    // Phone-only: the todo list decoder, whose rules the source leaves to the contract's schema.
    @Test
    fun `decodes a todo list, and rejects a list with a step that does not decode`() {
        assertEquals(
            listOf(TodoStep("Read", TodoStepStatus.Completed), TodoStep("Write", TodoStepStatus.InProgress), TodoStep("Push", TodoStepStatus.Pending)),
            readTodoListDetail(json("""{"steps": [{"text": "Read", "status": "completed"}, {"text": "Write", "status": "in_progress"}, {"text": "Push", "status": "pending"}]}""")),
        )
        assertEquals(emptyList(), readTodoListDetail(json("""{"steps": []}""")))

        val invalid = listOf(
            "no detail" to null,
            "steps that are not a list" to json("""{"steps": 1}"""),
            "a step with no text" to json("""{"steps": [{"text": "", "status": "pending"}]}"""),
            "a step with an unknown status" to json("""{"steps": [{"text": "Read", "status": "skipped"}]}"""),
            "more than 128 steps" to json("""{"steps": [${List(129) { """{"text": "s", "status": "pending"}""" }.joinToString()}]}"""),
        )
        for ((name, detail) in invalid) assertNull(readTodoListDetail(detail), name)
    }

    @Test
    fun `formats token counts`() {
        val cases = listOf(
            0L to "0",
            950L to "950",
            1000L to "1k",
            1500L to "1.5k",
            6200L to "6.2k",
            41_700L to "41.7k",
            100_000L to "100k",
            150_000L to "150k",
            182_000L to "182k",
            999_949L to "999.9k",
            999_950L to "1M",
            999_999L to "1M",
            1_200_000L to "1.2M",
            1_500_000L to "1.5M",
            2_000_000L to "2M",
        )
        for ((tokens, text) in cases) assertEquals(text, formatTokenCount(tokens), tokens.toString())
    }

    private fun json(text: String): JsonElement = Json.parseToJsonElement(text)
}

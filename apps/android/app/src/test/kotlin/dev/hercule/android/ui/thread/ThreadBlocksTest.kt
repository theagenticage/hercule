package dev.hercule.android.ui.thread

import dev.hercule.android.artifacts.ArtifactLine
import dev.hercule.android.threads.PromptContextBlock
import dev.hercule.android.wire.ApprovalDecision
import dev.hercule.android.wire.CommandApproval
import dev.hercule.android.wire.ExitReason
import dev.hercule.android.wire.HarnessEvent
import dev.hercule.android.wire.ItemKind
import dev.hercule.android.wire.ItemStatus
import dev.hercule.android.wire.Question
import dev.hercule.android.wire.QuestionOption
import dev.hercule.android.wire.QuestionRequest
import dev.hercule.android.wire.SessionRequest
import dev.hercule.android.wire.StreamKind
import dev.hercule.android.wire.TranscriptRow
import dev.hercule.android.wire.TurnState
import dev.hercule.android.wire.Usage
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertSame
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.junit.Test

/**
 * Tests [buildThreadBlocks] and [ThreadBlockBuilder]. The `buildThreadBlocks` cases are copied
 * case by case from packages/client-core/src/threads/blocks.test.ts, and the `isDrawnItem` and
 * `isReasoningOnly` cases from the reasoning case of threads/turns.test.ts, for what the app
 * ports: the session's own agent, with no pending status line, no session status, no
 * attachments, skills or review block, and no live flag. A block's key is the item's id, or
 * `work-`, `end-` or `waiting-` and an id, where client-core writes `user:`, `agent:`, `work:`,
 * `ending:` and `waiting:`. The cases at the end are the app's own.
 */
class ThreadBlocksTest {
    @Test
    fun `projects a user message and the agent's answer`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Say hi") +
                buildAgentMessage("t1", "a1", 2, "Hi there.") +
                buildTurnCompleted("t1", 3),
            emptyList(),
        )

        // The source's model comes from the session's model selection, which the port does not read.
        assertEquals(
            listOf(UserBlock("u1", "Say hi", buildInstant(0)), AgentBlock("a1", "Hi there.", buildInstant(2), model = null, open = false)),
            blocks,
        )
    }

    @Test
    fun `reads a user message's text and sender from its detail`() {
        val blocks = buildThreadBlocks(
            listOf(
                buildTurnStarted("t1", 0),
                buildItemStarted("t1", "u1", ItemKind.UserMessage, 0, """{"text": "", "attachments": [{"id": "img-2"}], "skills": ["review", 7]}"""),
            ) +
                buildUserMessage("t1", "u2", 1, "plain") +
                buildItemStarted("t1", "u3", ItemKind.UserMessage, 2, """{"text": "Rebase on main", "steered": true, "senderSessionId": "s-sender"}"""),
            emptyList(),
        )

        assertEquals("", blocks.find<UserBlock>("u1").text)
        assertNull(blocks.find<UserBlock>("u2").senderSessionId)
        assertEquals("Rebase on main", blocks.find<UserBlock>("u3").text)
        assertEquals("s-sender", blocks.find<UserBlock>("u3").senderSessionId)
    }

    @Test
    fun `groups work stretches between messages`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0, "gpt-5.5")) +
                buildUserMessage("t1", "u1", 0, "Fix the login bug") +
                buildItemStarted("t1", "r1", ItemKind.Reasoning, 1) +
                buildItemCompleted("t1", "r1", ItemKind.Reasoning, 2) +
                buildCommand("t1", "c1", 2, 5) +
                buildItemStarted("t1", "f1", ItemKind.FileChange, 5, """{"name": "Edit", "input": {"file_path": "a.ts"}}""") +
                buildItemCompleted("t1", "f1", ItemKind.FileChange, 6, ItemStatus.Failed) +
                buildAgentMessage("t1", "a1", 10, "Found it.") +
                buildCommand("t1", "c2", 12, 20) +
                buildAgentMessage("t1", "a2", 30, "Fixed.") +
                buildTurnCompleted("t1", 31),
            emptyList(),
        )

        assertEquals(listOf("u1", "work-r1", "a1", "work-c2", "a2"), listKeys(blocks))
        val first = blocks.find<WorkBlock>("work-r1")
        assertEquals(buildInstant(0) to buildInstant(10), first.startedAt to first.endedAt)
        assertEquals(
            listOf(ItemKind.CommandExecution to ItemStatus.Completed, ItemKind.FileChange to ItemStatus.Failed),
            first.items.map { it.kind to it.status },
        )
        val second = blocks.find<WorkBlock>("work-c2")
        assertEquals(buildInstant(11) to buildInstant(30), second.startedAt to second.endedAt)
        assertEquals("gpt-5.5", blocks.find<AgentBlock>("a2").model)
    }

    @Test
    fun `splits the stretches at a steered message`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Fix the login bug") +
                buildCommand("t1", "c1", 1, 2) +
                buildAgentMessage("t1", "a1", 3, "Looking.") +
                buildUserMessage("t1", "u2", 5, "Also check the logout") +
                buildCommand("t1", "c2", 6, 7) +
                buildAgentMessage("t1", "a2", 8, "Both fixed.") +
                buildTurnCompleted("t1", 9),
            emptyList(),
        )

        assertEquals(listOf("u1", "work-c1", "a1", "u2", "work-c2", "a2"), listKeys(blocks))
        assertEquals("Also check the logout", blocks.find<UserBlock>("u2").text)
        assertEquals(buildInstant(5), blocks.find<WorkBlock>("work-c2").startedAt)
    }

    @Test
    fun `keeps a message steered in between the agent message's start and its text after it`() {
        val opening = listOf(buildTurnStarted("t1", 0)) +
            buildUserMessage("t1", "u1", 0, "Say hi") +
            buildItemStarted("t1", "a1", ItemKind.AssistantMessage, 1) +
            buildUserMessage("t1", "u2", 2, "In French")
        val closing = listOf(buildText("t1", "a1", 1, "Hello there."), buildItemCompleted("t1", "a1", ItemKind.AssistantMessage, 3))

        val writing = buildThreadBlocks(opening, emptyList())
        assertEquals(listOf("u1", "a1", "u2"), listKeys(writing))
        assertEquals("" to true, writing.find<AgentBlock>("a1").let { it.text to it.open })

        val written = buildThreadBlocks(opening + closing, emptyList())
        assertEquals("Hello there." to false, written.find<AgentBlock>("a1").let { it.text to it.open })
        assertEquals(listOf("u1", "a1", "u2"), listKeys(written))
    }

    @Test
    fun `keeps every key in place as rows append`() {
        val stream = listOf(buildTurnStarted("t1", 0)) +
            buildUserMessage("t1", "u1", 0, "Hi") +
            buildCommand("t1", "c1", 1, 2) +
            buildAgentMessage("t1", "a1", 3, "Halfway.") +
            buildCommand("t1", "c2", 5, 6) +
            buildWarning(6, "t1", "retrying after a 529") +
            buildAgentMessage("t1", "a2", 7, "Done.") +
            buildTurnCompleted("t1", 9, TurnState.Interrupted)
        val finalKeys = listKeys(buildThreadBlocks(stream, emptyList()))

        for (length in 1 until stream.size) {
            val keys = listKeys(buildThreadBlocks(stream.take(length), emptyList()))
            assertEquals(keys, finalKeys.take(keys.size), "prefix $length")
        }
    }

    @Test
    fun `draws no block for usage and session rows`() {
        val blocks = buildThreadBlocks(
            listOf(buildRow(0, HarnessEvent.SessionStarted), buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildRow(1, HarnessEvent.SessionUsageUpdated(usage = Usage(inputTokens = 10, outputTokens = 5))) +
                buildAgentMessage("t1", "a1", 2, "Hello.") +
                buildTurnCompleted("t1", 3),
            emptyList(),
        )

        assertEquals(listOf("u1", "a1"), listKeys(blocks))
    }

    @Test
    fun `draws no stretch for reasoning with no text`() {
        val thinking = listOf(buildTurnStarted("t1", 0)) + buildUserMessage("t1", "u1", 0, "Hi") + buildItemStarted("t1", "r1", ItemKind.Reasoning, 1)

        // The source's pending status line, which the app does not port, is left out.
        assertEquals(listOf("u1"), listKeys(buildThreadBlocks(thinking, emptyList())))

        val working = thinking + buildItemStarted("t1", "c1", ItemKind.CommandExecution, 2)
        val workBlocks = buildThreadBlocks(working, emptyList())
        assertEquals(listOf("u1", "work-r1"), listKeys(workBlocks))
        val stretch = workBlocks.find<WorkBlock>("work-r1")
        assertEquals(false to null, stretch.reasoningOnly to stretch.endedAt)
        assertEquals(listOf(ItemKind.CommandExecution), stretch.items.map { it.kind })

        val withThought = buildThreadBlocks(working + buildReasoningText("t1", "r1", 3, "Run the tests."), emptyList())
        assertEquals(listOf(ItemKind.Reasoning, ItemKind.CommandExecution), withThought.find<WorkBlock>("work-r1").items.map { it.kind })
    }

    @Test
    fun `draws a stretch of reasoning alone without the reasoning that is only white space`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "r1", ItemKind.Reasoning, 1) +
                buildReasoningText("t1", "r1", 2, "**Plan**") +
                buildItemCompleted("t1", "r1", ItemKind.Reasoning, 3) +
                buildItemStarted("t1", "r2", ItemKind.Reasoning, 3) +
                buildReasoningText("t1", "r2", 3, "  \n ") +
                buildItemCompleted("t1", "r2", ItemKind.Reasoning, 4) +
                buildItemStarted("t1", "r3", ItemKind.Reasoning, 4) +
                buildReasoningText("t1", "r3", 5, "Read `a.ts`.") +
                buildItemCompleted("t1", "r3", ItemKind.Reasoning, 5) +
                buildAgentMessage("t1", "a1", 6, "Done.") +
                buildTurnCompleted("t1", 8),
            emptyList(),
        )

        val stretch = blocks.find<WorkBlock>("work-r1")
        assertEquals(true, stretch.reasoningOnly)
        assertEquals(listOf("r1" to "**Plan**", "r3" to "Read `a.ts`."), stretch.items.map { it.itemId to it.reasoningText })
    }

    @Test
    fun `keeps the reasoning text on the reasoning item alone in a mixed stretch`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "r1", ItemKind.Reasoning, 1) +
                buildReasoningText("t1", "r1", 1, "Look first.") +
                buildItemCompleted("t1", "r1", ItemKind.Reasoning, 2) +
                buildCommand("t1", "c1", 2, 3) +
                buildItemStarted("t1", "r2", ItemKind.Reasoning, 3) +
                buildItemCompleted("t1", "r2", ItemKind.Reasoning, 4) +
                buildTurnCompleted("t1", 5),
            emptyList(),
        )

        val mixed = blocks.find<WorkBlock>("work-r1")
        assertEquals(listOf("r1" to "Look first.", "c1" to ""), mixed.items.map { it.itemId to it.reasoningText })
        assertEquals(false, mixed.reasoningOnly)
    }

    @Test
    fun `attaches a reasoning delta that lands after the turn ended, and drops one for an unknown item`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "r1", ItemKind.Reasoning, 1) +
                buildItemCompleted("t1", "r1", ItemKind.Reasoning, 2) +
                buildAgentMessage("t1", "a1", 3, "Done.") +
                buildTurnCompleted("t1", 5) +
                buildReasoningText("t1", "r1", 5, "Late.") +
                buildReasoningText("t1", "r9", 5, "Lost."),
            emptyList(),
        )

        val stretch = blocks.find<WorkBlock>("work-r1")
        assertEquals(true, stretch.reasoningOnly)
        assertEquals(listOf("r1" to "Late."), stretch.items.map { it.itemId to it.reasoningText })
    }

    @Test
    fun `starts a stretch of reasoning where the message before it ended`() {
        val afterMessage = listOf(buildTurnStarted("t1", 0)) +
            buildUserMessage("t1", "u1", 0, "Hi") +
            buildAgentMessage("t1", "a1", 1, "Let me think.") +
            buildItemStarted("t1", "r1", ItemKind.Reasoning, 5)

        val handedOver = buildThreadBlocks(afterMessage + buildReasoningText("t1", "r1", 7, "Hm."), emptyList())

        assertEquals(listOf("u1", "a1", "work-r1"), listKeys(handedOver))
        val stretch = handedOver.find<WorkBlock>("work-r1")
        assertEquals(Triple(buildInstant(2), null, true), Triple(stretch.startedAt, stretch.endedAt, stretch.reasoningOnly))
    }

    @Test
    fun `builds no block from no rows`() {
        assertEquals(emptyList(), buildThreadBlocks(emptyList(), emptyList()))
    }

    @Test
    fun `keeps a streaming agent message open and ends the work stretch before it`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildCommand("t1", "c1", 1, 2) +
                buildItemStarted("t1", "a1", ItemKind.AssistantMessage, 3) +
                buildText("t1", "a1", 3, "Hel"),
            emptyList(),
        )

        assertEquals(listOf("u1", "work-c1", "a1"), listKeys(blocks))
        assertEquals("Hel" to true, blocks.find<AgentBlock>("a1").let { it.text to it.open })
        assertEquals(buildInstant(3), blocks.find<WorkBlock>("work-c1").endedAt)
    }

    @Test
    fun `keeps only the latest unfinished message open`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "a1", ItemKind.AssistantMessage, 1) +
                buildText("t1", "a1", 1, "Hel") +
                buildItemStarted("t1", "a2", ItemKind.AssistantMessage, 2),
            emptyList(),
        )

        assertEquals("Hel" to false, blocks.find<AgentBlock>("a1").let { it.text to it.open })
        assertEquals(true, blocks.find<AgentBlock>("a2").open)
    }

    @Test
    fun `closes a message once it completed`() {
        val answered = listOf(buildTurnStarted("t1", 0)) + buildUserMessage("t1", "u1", 0, "Hi") + buildAgentMessage("t1", "a1", 1, "Hello.")

        assertEquals(false, buildThreadBlocks(answered, emptyList()).find<AgentBlock>("a1").open)
    }

    @Test
    fun `keeps an empty open message, and leaves out an empty completed or interrupted one`() {
        val opened = listOf(buildTurnStarted("t1", 0)) + buildUserMessage("t1", "u1", 0, "Hi") + buildItemStarted("t1", "a1", ItemKind.AssistantMessage, 1)

        assertEquals("" to true, buildThreadBlocks(opened, emptyList()).find<AgentBlock>("a1").let { it.text to it.open })
        // The source's pending status line, which the app does not port, is left out.
        assertEquals(listOf("u1"), listKeys(buildThreadBlocks(opened + buildItemCompleted("t1", "a1", ItemKind.AssistantMessage, 2), emptyList())))
        assertEquals(
            listOf("u1", "end-t1"),
            listKeys(buildThreadBlocks(opened + buildTurnCompleted("t1", 3, TurnState.Interrupted), emptyList())),
        )
    }

    // Copied from the source's newTurnReasoning case without its `turn.completed` of t1, so that
    // the next turn's start is what ends the stretch: at t1's last row, the command's start, as
    // client-core cuts a turn short.
    @Test
    fun `ends a turn's stretch when the next turn starts`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildCommand("t1", "c1", 1, 2) +
                buildTurnStarted("t2", 4) +
                buildItemStarted("t2", "r1", ItemKind.Reasoning, 5),
            emptyList(),
        )

        assertEquals(listOf("u1", "work-c1"), listKeys(blocks))
        assertEquals(buildInstant(1), blocks.find<WorkBlock>("work-c1").endedAt)
    }

    @Test
    fun `starts a stretch for a tool after a message`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildAgentMessage("t1", "a1", 1, "Let me look.") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 3),
            emptyList(),
        )

        assertEquals(listOf("u1", "a1", "work-c1"), listKeys(blocks))
    }

    @Test
    fun `ends an interrupted turn with its duration`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
                buildTurnCompleted("t1", 4, TurnState.Interrupted),
            emptyList(),
        )

        assertEquals(listOf("u1", "work-c1", "end-t1"), listKeys(blocks))
        assertEquals(EndingBlock("end-t1", TurnState.Interrupted, 4.seconds), blocks.find<EndingBlock>("end-t1"))
        assertEquals(buildInstant(4), blocks.find<WorkBlock>("work-c1").endedAt)
    }

    @Test
    fun `ends a failed turn with its duration`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) + buildUserMessage("t1", "u1", 0, "Hi") + buildTurnCompleted("t1", 2, TurnState.Failed),
            emptyList(),
        )

        assertEquals(listOf(UserBlock("u1", "Hi", buildInstant(0)), EndingBlock("end-t1", TurnState.Failed, 2.seconds)), blocks)
    }

    @Test
    fun `counts a turn's duration from its start when the user message came first`() {
        val blocks = buildThreadBlocks(
            buildUserMessage("t1", "u1", 0, "Hi") + buildTurnStarted("t1", 1) + buildTurnCompleted("t1", 5, TurnState.Interrupted),
            emptyList(),
        )

        assertEquals(4.seconds, blocks.find<EndingBlock>("end-t1").duration)
    }

    // The source also draws an ending with no state for each turn cut short; the app draws none.
    @Test
    fun `ends the stretch of a turn cut short by the session's exit`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
                buildRow(7, HarnessEvent.SessionExited(ExitReason.Crash)),
            emptyList(),
        )

        assertEquals(buildInstant(7), blocks.find<WorkBlock>("work-c1").endedAt)
    }

    @Test
    fun `ends the stretch of a turn cut short by the session's restart`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
                buildRow(9, HarnessEvent.SessionStarted),
            emptyList(),
        )

        assertEquals(listOf("u1", "work-c1"), listKeys(blocks))
        assertEquals(buildInstant(9), blocks.find<WorkBlock>("work-c1").endedAt)
    }

    @Test
    fun `ends the stretch of a turn cut short by the next turn`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
                buildTurnStarted("t2", 5) +
                buildUserMessage("t2", "u2", 5, "Again") +
                buildAgentMessage("t2", "a2", 6, "Done.") +
                buildTurnCompleted("t2", 8),
            emptyList(),
        )

        assertEquals(listOf("u1", "work-c1", "u2", "a2"), listKeys(blocks))
    }

    @Test
    fun `leaves the running turn's stretch open when an earlier turn completes late`() {
        val blocks = buildThreadBlocks(buildLateEnd(TurnState.Completed), emptyList())

        assertEquals(listOf("u1", "work-c1", "u2", "work-c2"), listKeys(blocks))
        assertNull(blocks.find<WorkBlock>("work-c2").endedAt)
    }


    @Test
    fun `draws the ending of an earlier turn that failed or was stopped late, in its own place`() {
        for (state in listOf(TurnState.Failed, TurnState.Interrupted)) {
            val blocks = buildThreadBlocks(buildLateEnd(state), emptyList())

            assertEquals(listOf("u1", "work-c1", "end-t1", "u2", "work-c2"), listKeys(blocks), state.wire)
            assertEquals(EndingBlock("end-t1", state, 8.seconds), blocks.find<EndingBlock>("end-t1"), state.wire)
            assertNull(blocks.find<WorkBlock>("work-c2").endedAt, state.wire)
        }
    }


    @Test
    fun `ends the running turn's stretch where it was cut short when a turn it never saw completes`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
                buildTurnCompleted("t2", 8),
            emptyList(),
        )

        assertEquals(listOf("u1", "work-c1"), listKeys(blocks))
        assertEquals(buildInstant(1), blocks.find<WorkBlock>("work-c1").endedAt)
    }

    // The source checks a completed turn alone, which draws no ending anyway; the failed and
    // stopped ones guard that a turn with no message or item draws no ending.
    @Test
    fun `builds no block from a lone turn completion`() {
        for (state in listOf(TurnState.Completed, TurnState.Failed, TurnState.Interrupted)) {
            assertEquals(emptyList(), buildThreadBlocks(listOf(buildTurnCompleted("t2", 8, state)), emptyList()), state.wire)
        }
    }

    @Test
    fun `ends the stretch of a turn the session restarted under, when an earlier turn completes`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0), buildRow(2, HarnessEvent.SessionStarted), buildTurnStarted("t2", 5)) +
                buildUserMessage("t2", "u2", 5, "Second") +
                buildCommand("t2", "c2", 6, 7) +
                buildTurnCompleted("t1", 8),
            emptyList(),
        )

        // The source asserts only that the stretch ended; t2's last row is the start of c2.
        assertEquals(buildInstant(6), blocks.find<WorkBlock>("work-c2").endedAt)
    }

    @Test
    fun `keeps the first ending of a turn that completes twice`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "First") +
                buildTurnCompleted("t1", 3, TurnState.Interrupted) +
                buildTurnStarted("t2", 5) +
                buildUserMessage("t2", "u2", 5, "Second") +
                buildCommand("t2", "c2", 6, 7) +
                buildTurnCompleted("t1", 8, TurnState.Failed),
            emptyList(),
        )

        assertNull(blocks.find<WorkBlock>("work-c2").endedAt)
        assertEquals(TurnState.Interrupted, blocks.find<EndingBlock>("end-t1").state)
    }


    @Test
    fun `ends the running turn's stretch at its own completion, after an earlier turn's`() {
        val blocks = buildThreadBlocks(buildLateEnd(TurnState.Completed) + buildTurnCompleted("t2", 9), emptyList())

        assertEquals(buildInstant(9), blocks.find<WorkBlock>("work-c2").endedAt)
    }

    @Test
    fun `gives an item the result that lands in a later turn`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
                buildTurnCompleted("t1", 3, TurnState.Interrupted) +
                buildTurnStarted("t2", 4) +
                buildItemCompleted("t2", "c1", ItemKind.CommandExecution, 4, ItemStatus.Failed) +
                buildTurnCompleted("t2", 4),
            emptyList(),
        )

        assertEquals(listOf("u1", "work-c1", "end-t1"), listKeys(blocks))
        assertEquals(ItemStatus.Failed, blocks.find<WorkBlock>("work-c1").items[0].status)
        assertEquals(3.seconds, blocks.find<EndingBlock>("end-t1").duration)
    }

    @Test
    fun `gives an item the result that lands after its turn ended`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Look") +
                buildItemStarted("t1", "run", ItemKind.CommandExecution, 1) +
                buildTurnCompleted("t1", 2, TurnState.Interrupted) +
                buildItemCompleted("t1", "run", ItemKind.CommandExecution, 3, ItemStatus.Failed),
            emptyList(),
        )

        assertEquals(ItemStatus.Failed, blocks.find<WorkBlock>("work-run").items[0].status)
    }

    @Test
    fun `ends a stretch that starts after its turn ended where it started`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildTurnCompleted("t1", 5) +
                buildItemStarted("t1", "late", ItemKind.CommandExecution, 8, """{"name": "Bash", "input": {"command": "ls"}}"""),
            emptyList(),
        )

        assertEquals(buildInstant(8), blocks.find<WorkBlock>("work-late").endedAt)
    }


    @Test
    fun `places warnings in order without splitting the work stretch`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Fix it") +
                buildCommand("t1", "c1", 1, 2) +
                buildWarning(3, "t1", "retrying after a 529") +
                buildCommand("t1", "c2", 4, 5) +
                buildAgentMessage("t1", "a1", 6, "Done.") +
                buildTurnCompleted("t1", 8) +
                buildWarning(9, null, "the model was rerouted") +
                buildTurnStarted("t2", 10) +
                buildUserMessage("t2", "u2", 10, "Thanks"),
            emptyList(),
        )

        // The source's pending status line, which the app does not port, is left out.
        assertEquals(
            listOf("u1", "work-c1", "retrying after a 529", "a1", "the model was rerouted", "u2"),
            blocks.map { if (it is WarningBlock) it.message else it.key },
        )
        val stretch = blocks.find<WorkBlock>("work-c1")
        assertEquals(listOf("c1", "c2"), stretch.items.map { it.itemId })
        assertEquals(buildInstant(6), stretch.endedAt)
        assertEquals(buildInstant(3), blocks.filterIsInstance<WarningBlock>().first().at)
    }


    @Test
    fun `places a warning after the running work stretch`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
                buildWarning(2, "t1", "retrying after a 529"),
            emptyList(),
        )

        assertEquals(listOf("UserBlock", "WorkBlock", "WarningBlock"), blocks.map { it::class.simpleName })
    }


    @Test
    fun `places notices in order without splitting the work stretch`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Fix it") +
                buildCommand("t1", "c1", 1, 2) +
                buildRuntimeNotice(3, "t1", "Recalled 2 memories") +
                buildCommand("t1", "c2", 4, 5) +
                buildAgentMessage("t1", "a1", 6, "Done.") +
                buildTurnCompleted("t1", 8) +
                buildRuntimeNotice(9, null, "Conversation was cleared") +
                buildTurnStarted("t2", 10) +
                buildUserMessage("t2", "u2", 10, "Thanks"),
            emptyList(),
        )

        // The source's pending status line, which the app does not port, is left out.
        assertEquals(
            listOf("u1", "work-c1", "Recalled 2 memories", "a1", "Conversation was cleared", "u2"),
            blocks.map { if (it is NoticeBlock) it.message else it.key },
        )
        assertEquals(listOf("c1", "c2"), blocks.find<WorkBlock>("work-c1").items.map { it.itemId })
        assertEquals(buildInstant(3), blocks.filterIsInstance<NoticeBlock>().first().at)
    }


    @Test
    fun `places an unknown event as a notice, its type without backticks`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Fix it") +
                buildCommand("t1", "c1", 1, 2) +
                buildUnknownEvent(3, "turn.`plan`.updated") +
                buildCommand("t1", "c2", 4, 5),
            emptyList(),
        )

        assertEquals(listOf("UserBlock", "WorkBlock", "NoticeBlock"), blocks.map { it::class.simpleName })
        val notice = blocks.filterIsInstance<NoticeBlock>().single()
        assertEquals("Unknown event: turn.plan.updated" to buildInstant(3), notice.message to notice.at)
    }


    @Test
    fun `places a notice after the running work stretch`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Hi") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
                buildRuntimeNotice(2, "t1", "Recalled 1 memory"),
            emptyList(),
        )

        assertEquals(listOf("UserBlock", "WorkBlock", "NoticeBlock"), blocks.map { it::class.simpleName })
    }


    @Test
    fun `places an error inside a turn without splitting the work stretch`() {
        val rows = listOf(buildTurnStarted("t1", 0)) +
            buildUserMessage("t1", "u1", 0, "Fix it") +
            buildCommand("t1", "c1", 1, 2) +
            buildError(3, "t1", "ContextWindowExceeded", "The context window is full.") +
            buildCommand("t1", "c2", 4, 5)

        assertEquals(listOf("u1", "work-c1", "The context window is full."), describeBlocks(buildThreadBlocks(rows, emptyList())))
        val failed = buildThreadBlocks(rows + buildTurnCompleted("t1", 6, TurnState.Failed), emptyList())
        assertEquals(listOf("u1", "work-c1", "The context window is full.", "end-t1"), describeBlocks(failed))
        assertEquals(buildInstant(3), failed.filterIsInstance<ErrorBlock>().single().at)
    }

    @Test
    fun `places errors outside turns, with the class where there is no message`() {
        val blocks = buildThreadBlocks(
            listOf(
                buildError(0, null, "unknown", "Could not load skill `review`. The Thread did not start."),
                buildRow(0, HarnessEvent.SessionExited(ExitReason.Crash)),
                buildError(1, null, "usageLimitExceeded"),
            ),
            emptyList(),
        )

        assertEquals(listOf("Could not load skill `review`. The Thread did not start.", "usageLimitExceeded"), describeBlocks(blocks))
    }

    @Test
    fun `waits on an open request and ends the work stretch there`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Clean up") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1, """{"name": "Bash", "input": {"command": "rm -rf build"}}""") +
                buildRequestOpened(3),
            listOf(REQUEST),
        )

        assertEquals(listOf("u1", "work-c1", "waiting-r1"), listKeys(blocks))
        assertEquals(WaitingBlock("waiting-r1", "r1", buildInstant(3)), blocks.find<WaitingBlock>("waiting-r1"))
        assertEquals(buildInstant(3), blocks.find<WorkBlock>("work-c1").endedAt)
    }

    @Test
    fun `waits on each open request`() {
        val second = REQUEST.copy(requestId = "r2", itemId = "c2")
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Clean up") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
                buildItemStarted("t1", "c2", ItemKind.CommandExecution, 1) +
                buildRequestOpened(2) +
                buildRequestOpened(3, second),
            listOf(REQUEST, second),
        )

        assertEquals(listOf("u1", "work-c1", "waiting-r1", "waiting-r2"), listKeys(blocks))
    }

    @Test
    fun `leaves the work running once the request is resolved`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Clean up") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
                buildRequestOpened(3) +
                buildRow(5, HarnessEvent.RequestResolved(requestId = "r1", decision = ApprovalDecision.Allow)),
            emptyList(),
        )

        assertEquals(listOf("u1", "work-c1"), listKeys(blocks))
        val stretch = blocks.find<WorkBlock>("work-c1")
        // A running item's status is null in the app, where client-core writes "running".
        assertEquals(null to null, stretch.endedAt to stretch.items[0].status)
    }

    @Test
    fun `does not wait on an async question`() {
        val asked = QuestionRequest(
            "q1",
            "a1",
            QuestionRequest.Detail(listOf(Question("Which storage should drafts use?", "Question", listOf(QuestionOption("localStorage")), multiSelect = false))),
            async = true,
        )
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Pick") +
                buildAgentMessage("t1", "a1", 1, "Which storage should drafts use?") +
                buildRequestOpened(2, asked) +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 3),
            listOf(asked),
        )

        assertEquals(listOf("u1", "a1", "work-c1"), listKeys(blocks))
        val stretch = blocks.find<WorkBlock>("work-c1")
        assertEquals(null to listOf<ItemStatus?>(null), stretch.endedAt to stretch.items.map { it.status })
    }

    // A guard: the copy above asks before any work starts, so it cannot see a stretch split at
    // the question. The source has no case that isolates this.
    @Test
    fun `keeps one stretch across an async question between two work items`() {
        val asked = QuestionRequest(
            "q1",
            "a1",
            QuestionRequest.Detail(listOf(Question("Which storage should drafts use?", "Question", listOf(QuestionOption("localStorage")), multiSelect = false))),
            async = true,
        )
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Pick") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
                buildRequestOpened(2, asked) +
                buildItemStarted("t1", "c2", ItemKind.FileRead, 3),
            listOf(asked),
        )

        assertEquals(listOf("u1", "work-c1"), listKeys(blocks))
        val stretch = blocks.find<WorkBlock>("work-c1")
        assertEquals(null to listOf("c1", "c2"), stretch.endedAt to stretch.items.map { it.itemId })
    }

    // A guard: the source has no case that isolates an ended message whose text is only white
    // space, and the app draws it, as client-core does.
    @Test
    fun `keeps an ended agent message whose text is only white space`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) + buildUserMessage("t1", "u1", 0, "Hi") + buildAgentMessage("t1", "a1", 1, " "),
            emptyList(),
        )

        assertEquals(" " to false, blocks.find<AgentBlock>("a1").let { it.text to it.open })
    }

    @Test
    fun `reads the paths of file changes`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Edit") +
                buildItemStarted("t1", "claude", ItemKind.FileChange, 1, """{"name": "Edit", "input": {"file_path": "src/a.ts"}}""") +
                buildItemStarted("t1", "codex", ItemKind.FileChange, 1, """{"path": "src/b.ts", "paths": ["src/b.ts", "src/c.ts"]}""") +
                buildItemStarted("t1", "pi", ItemKind.FileChange, 1, """{"path": "src/d.ts"}""") +
                buildItemStarted("t1", "bare", ItemKind.FileChange, 1) +
                buildItemStarted("t1", "command", ItemKind.CommandExecution, 1, """{"path": "src/e.ts"}"""),
            emptyList(),
        )

        assertEquals(
            listOf(listOf("src/a.ts"), listOf("src/b.ts", "src/c.ts"), listOf("src/d.ts"), emptyList(), emptyList()),
            blocks.find<WorkBlock>("work-claude").items.map { it.paths },
        )
    }

    @Test
    fun `reads the targets of reads and searches`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Look") +
                buildItemStarted("t1", "read", ItemKind.FileRead, 1, """{"path": "src/a.ts", "name": "Read", "input": {"file_path": "src/other.ts"}}""") +
                buildItemStarted("t1", "grep", ItemKind.FileSearch, 2, """{"pattern": "TODO", "path": "src", "name": "Grep"}""") +
                buildItemStarted("t1", "glob", ItemKind.FileSearch, 3, """{"pattern": "**/*.ts", "name": "Glob"}""") +
                buildItemStarted("t1", "ls", ItemKind.FileSearch, 4, """{"path": "src", "name": "LS"}"""),
            emptyList(),
        )

        assertEquals(
            listOf(
                Triple("src/a.ts", true, listOf("src/a.ts")),
                Triple("TODO in src", true, emptyList()),
                Triple("**/*.ts", true, emptyList()),
                Triple("src", true, emptyList()),
            ),
            blocks.find<WorkBlock>("work-read").items.map { Triple(it.target, it.targetIsCode, it.paths) },
        )
    }

    @Test
    fun `reads the targets of tool calls`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Look") +
                buildItemStarted("t1", "fetch", ItemKind.ToolCall, 1, """{"name": "WebFetch", "input": {"description": "Fetch the release notes\nand more"}}""") +
                buildItemStarted("t1", "todo", ItemKind.ToolCall, 2, """{"name": "TodoWrite", "input": {"todos": []}}""") +
                buildItemStarted("t1", "exec", ItemKind.ToolCall, 3, """{"name": "mcp__tools__exec", "input": {"command": "git status"}}""") +
                buildItemStarted("t1", "open", ItemKind.ToolCall, 4, """{"name": "mcp__files__open", "input": {"file_path": "src/a.ts"}}"""),
            emptyList(),
        )

        assertEquals(
            listOf("Fetch the release notes" to false, "" to false, "git status" to true, "src/a.ts" to true),
            blocks.find<WorkBlock>("work-fetch").items.map { it.target to it.targetIsCode },
        )
    }

    // Guards: the source has no case that isolates these rules of describeToolCallTarget.
    @Test
    fun `skips a tool call's field that is null, and reads none past one that is not a string`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Look") +
                buildItemStarted("t1", "nulled", ItemKind.ToolCall, 1, """{"name": "Exec", "input": {"command": null, "file_path": "src/a.ts"}}""") +
                buildItemStarted("t1", "number", ItemKind.ToolCall, 2, """{"name": "Exec", "input": {"command": 7, "file_path": "src/a.ts"}}"""),
            emptyList(),
        )

        assertEquals(
            listOf("src/a.ts" to true, "" to false),
            blocks.find<WorkBlock>("work-nulled").items.map { it.target to it.targetIsCode },
        )
    }

    // A guard, as the case above.
    @Test
    fun `cuts a tool call's target to 200 characters`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Look") +
                buildItemStarted("t1", "long", ItemKind.ToolCall, 1, """{"name": "Exec", "input": {"command": "${"a".repeat(201)}"}}"""),
            emptyList(),
        )

        assertEquals("a".repeat(200) + "…", blocks.find<WorkBlock>("work-long").items.single().target)
    }

    // A guard: the source re-reads an update's detail in buildThreadBlocks (blocks.ts, `item.updated`)
    // but checks it only through buildWorkRows, which the app does not port.
    @Test
    fun `re-reads what a work item acts on from each update that carries a detail`() {
        val rows = listOf(buildTurnStarted("t1", 0)) +
            buildUserMessage("t1", "u1", 0, "Look") +
            buildItemStarted("t1", "web", ItemKind.WebSearch, 1, """{"query": "effect schema"}""")
        val fetched = rows + buildItemUpdated("t1", "web", ItemKind.WebSearch, 2, """{"url": "https://example.com/a"}""")
        val searched = fetched + buildItemUpdated("t1", "web", ItemKind.WebSearch, 3, """{"query": "effect schema optionalKey"}""")

        // The item's target, whether that is code, and what its stretch's divider says it did.
        fun describe(rows: List<TranscriptRow>): Triple<String, Boolean, List<String>> {
            val block = buildThreadBlocks(rows, emptyList()).find<WorkBlock>("work-web")
            val item = block.items.single()
            return Triple(item.target, item.targetIsCode, summarizeWork(block.items))
        }
        assertEquals(Triple("effect schema", false, listOf("searched the web")), describe(rows))
        assertEquals(Triple("https://example.com/a", true, listOf("fetched 1 page")), describe(fetched))
        assertEquals(Triple("effect schema optionalKey", false, listOf("searched the web")), describe(searched))
    }

    // A guard: an update whose detail is null clears what the item acts on, as one whose detail
    // holds none of its fields does (blocks.ts, `item.updated`, which skips only an absent detail).
    @Test
    fun `clears what a work item acts on for an update whose detail is null`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Look") +
                buildItemStarted("t1", "web", ItemKind.WebSearch, 1, """{"url": "https://example.com/a"}""") +
                buildItemStarted("t1", "edit", ItemKind.FileChange, 2, """{"paths": ["src/a.kt"]}""") +
                buildRow(3, HarnessEvent.ItemUpdated(turnId = "t1", itemId = "web", kind = ItemKind.WebSearch, detail = JsonNull)) +
                buildRow(4, HarnessEvent.ItemUpdated(turnId = "t1", itemId = "edit", kind = ItemKind.FileChange, detail = JsonNull)),
            emptyList(),
        )

        val items = blocks.find<WorkBlock>("work-web").items
        assertEquals(listOf("" to false, "" to true), items.map { it.target to it.targetIsCode })
        assertEquals(listOf(emptyList(), emptyList<String>()), items.map { it.paths })
        assertEquals(listOf("searched the web", "edited 1 file"), summarizeWork(items))
    }

    // A guard, for the source's rules on an update that changes nothing (blocks.ts, `item.updated`):
    // one with no detail, one for an item that never started, and a subagent's.
    @Test
    fun `leaves the blocks as they were for an update without a detail, of an unknown item or of a subagent`() {
        val rows = listOf(buildTurnStarted("t1", 0)) +
            buildUserMessage("t1", "u1", 0, "Look") +
            buildItemStarted("t1", "web", ItemKind.WebSearch, 1, """{"url": "https://example.com/a"}""")
        val blocks = buildThreadBlocks(
            rows + listOf(
                buildItemUpdated("t1", "web", ItemKind.WebSearch, 2),
                buildItemUpdated("t1", "never", ItemKind.CommandExecution, 3, """{"command": "ls"}"""),
                buildRow(4, HarnessEvent.ItemUpdated(subagentId = "s1", turnId = "t1", itemId = "web", kind = ItemKind.WebSearch, detail = readDetail("""{"query": "theirs"}"""))),
            ),
            emptyList(),
        )

        assertEquals(buildThreadBlocks(rows, emptyList()), blocks)
    }

    // A guard: the source tells page fetches apart only in its work-rows case (buildWorkRows),
    // which the app does not port.
    @Test
    fun `tells a web search that fetched a page apart from one that searched`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildUserMessage("t1", "u1", 0, "Look") +
                buildItemStarted("t1", "fetch", ItemKind.WebSearch, 1, """{"name": "WebFetch", "input": {"url": "https://example.com/a", "prompt": "Summarise"}, "url": "https://example.com/a"}""") +
                buildItemStarted("t1", "search", ItemKind.WebSearch, 2, """{"name": "WebSearch", "input": {"query": "effect schema"}, "query": "effect schema"}""") +
                buildItemStarted("t1", "blank", ItemKind.WebSearch, 3, """{"url": ""}"""),
            emptyList(),
        )

        val items = blocks.find<WorkBlock>("work-fetch").items
        assertEquals(listOf(true, false, false), items.map { it.isPageFetch })
        assertEquals(listOf("https://example.com/a" to true, "effect schema" to false, "" to false), items.map { it.target to it.targetIsCode })
    }

    @Test
    fun `keeps an agent message open beside a todo list, until the turn is stopped`() {
        val writing = listOf(buildTurnStarted("t1", 0)) +
            buildUserMessage("t1", "u1", 0, "Hi") +
            buildItemStarted("t1", "todo", ItemKind("todo_list"), 1, """{"steps": [{"text": "step 1", "status": "in_progress"}]}""") +
            buildItemStarted("t1", "a1", ItemKind.AssistantMessage, 2)

        assertEquals(listOf("a1" to true), buildThreadBlocks(writing, emptyList()).filterIsInstance<AgentBlock>().map { it.key to it.open })
        assertEquals(
            emptyList(),
            buildThreadBlocks(writing + buildTurnCompleted("t1", 5, TurnState.Interrupted), emptyList()).filterIsInstance<AgentBlock>(),
        )
    }

    // The next five are copied from the reasoning case of packages/client-core/src/threads/turns.test.ts,
    // through buildThreadBlocks: the app ports isDrawnItem and isReasoningOnly, not buildTurns.
    @Test
    fun `joins a reasoning item's deltas in order`() {
        val blocks = buildThreadBlocks(
            listOf(
                buildTurnStarted("t1", 0),
                buildItemStarted("t1", "r1", ItemKind.Reasoning, 0),
                buildReasoningText("t1", "r1", 0, "**Plan**\n\n"),
                buildReasoningText("t1", "r1", 0, "Read the tests."),
                buildTurnCompleted("t1", 0),
            ),
            emptyList(),
        )

        val item = blocks.filterIsInstance<WorkBlock>().single().items.single()
        assertEquals(Triple("r1", ItemKind.Reasoning, "**Plan**\n\nRead the tests."), Triple(item.itemId, item.kind, item.reasoningText))
    }

    @Test
    fun `attaches a reasoning delta that lands after its item completed`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) + buildReasoning("r1") + buildReasoningText("t1", "r1", 0, "Late.") + buildTurnCompleted("t1", 0),
            emptyList(),
        )

        val item = blocks.filterIsInstance<WorkBlock>().single().items.single()
        assertEquals(Triple("r1", ItemKind.Reasoning, "Late."), Triple(item.itemId, item.kind, item.reasoningText))
        assertEquals(ItemStatus.Completed, item.status)
    }

    @Test
    fun `drops a reasoning delta of an item that never started`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0), buildReasoningText("t1", "r9", 0, "Lost."), buildTurnCompleted("t1", 0)),
            emptyList(),
        )

        assertEquals(emptyList(), blocks)
    }

    @Test
    fun `leaves out reasoning that is empty or only white space`() {
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildReasoning("r1") +
                buildReasoning("r3", " \n\t ") +
                buildItemStarted("t1", "c1", ItemKind.CommandExecution, 0) +
                buildReasoning("r2", "Check the output.") +
                buildTurnCompleted("t1", 0),
            emptyList(),
        )

        assertEquals(listOf("c1", "r2"), blocks.filterIsInstance<WorkBlock>().single().items.map { it.itemId })
    }

    @Test
    fun `draws no stretch for a turn of empty reasoning alone`() {
        val blocks = buildThreadBlocks(listOf(buildTurnStarted("t1", 0)) + buildReasoning("r1") + buildTurnCompleted("t1", 0), emptyList())

        assertEquals(emptyList(), blocks)
    }

    // From "summarizes item targets across tool kinds, fallbacks, missing details, unknown kinds"
    // in packages/client-core/src/threads/turns.test.ts: the cases whose kinds a work item reads
    // through `summarizeDetail`, which the web's row shows. A tool call's work item reads
    // `describeToolCallTarget` instead, so the non-string case is copied as a command.
    @Test
    fun `summarizes the targets of kinds read through summarizeDetail`() {
        val cases = listOf(
            Triple(ItemKind.CommandExecution, """{"name": "Bash", "input": {"command": "ls -la", "description": "List"}}""", "ls -la"),
            Triple(ItemKind.WebSearch, """{"name": "WebSearch", "input": {"query": "3-D Secure challenge timeout"}}""", "3-D Secure challenge timeout"),
            Triple(ItemKind.FileChange, """{"paths": ["src/a.ts", "src/b.ts"]}""", "src/a.ts"),
            Triple(ItemKind.CommandExecution, """{"name": "McpTool", "input": {"command": 123}}""", """{"name":"McpTool","input":{"command":123}}"""),
            Triple(ItemKind.FileChange, """{"input": {"file_path": "src/auth.ts"}}""", "src/auth.ts"),
            Triple(ItemKind.FileChange, """{"input": {"description": "Search the web"}}""", "Search the web"),
            Triple(ItemKind.FileChange, """{"name": "some_mcp_tool"}""", "some_mcp_tool"),
            Triple(ItemKind.FileChange, """{"foo": "bar"}""", """{"foo":"bar"}"""),
        )
        for ((kind, detail, expected) in cases) {
            val blocks = buildThreadBlocks(listOf(buildTurnStarted("t1", 0), buildItemStarted("t1", "i1", kind, 1, detail)), emptyList())
            assertEquals(expected, blocks.find<WorkBlock>("work-i1").items.single().target, detail)
        }
    }

    // From the wait and image generation cases of the same test in turns.test.ts.
    @Test
    fun `reads how long a wait waited, and where an image generation saved its image`() {
        val waits = listOf(
            """{"durationMs": 30000}""" to "30s",
            """{"durationMs": 90000}""" to "1m 30s",
            """{"durationMs": 500}""" to "500ms",
            """{"durationMs": "30s"}""" to "",
            null to "",
        )
        for ((detail, target) in waits) {
            val blocks = buildThreadBlocks(listOf(buildTurnStarted("t1", 0), buildItemStarted("t1", "w1", ItemKind.Wait, 1, detail)), emptyList())
            assertEquals(target, blocks.find<WorkBlock>("work-w1").items.single().target, detail)
        }

        fun readImage(vararg rows: TranscriptRow) = buildThreadBlocks(listOf(buildTurnStarted("t1", 0)) + rows, emptyList()).find<WorkBlock>("work-g1").items.single()
        assertEquals("/tmp/logo.png" to true, readImage(buildItemStarted("t1", "g1", ItemKind.ImageGeneration, 1, """{"path": "/tmp/logo.png"}""")).let { it.target to it.targetIsCode })
        assertEquals("", readImage(buildItemStarted("t1", "g1", ItemKind.ImageGeneration, 1, "{}")).target)
        val late = readImage(
            buildItemStarted("t1", "g1", ItemKind.ImageGeneration, 1, "{}"),
            buildItemUpdated("t1", "g1", ItemKind.ImageGeneration, 2, """{"path": "/tmp/late.png"}"""),
            buildItemCompleted("t1", "g1", ItemKind.ImageGeneration, 3),
        )
        assertEquals("/tmp/late.png" to ItemStatus.Completed, late.target to late.status)
    }

    // From the `resultContent` cases of "extracts file paths, tool names, targets, targetIsCode, and
    // resultContent from tool items" and of the late item result in
    // packages/client-core/src/threads/blocks.test.ts. The source keeps the content and reads its
    // text when it builds the rows; the phone keeps only the text, read at the completion, so the
    // cases check the text.
    @Test
    fun `reads each step's result text from its completion`() {
        val rows = listOf(buildTurnStarted("t1", 0)) + buildUserMessage("t1", "u1", 0, "Look") + listOf(
            buildItemStarted("t1", "text", ItemKind.CommandExecution, 1),
            buildItemCompleted("t1", "text", ItemKind.CommandExecution, 2, detail = """{"content": "a.ts\nb.ts"}"""),
            buildItemStarted("t1", "blocks", ItemKind.ToolCall, 2),
            buildItemCompleted("t1", "blocks", ItemKind.ToolCall, 3, detail = """{"content": [{"type": "text", "text": "first"}, null, {"type": "image"}]}"""),
            buildItemStarted("t1", "bare", ItemKind.ToolCall, 3),
            buildItemCompleted("t1", "bare", ItemKind.ToolCall, 4),
            buildItemStarted("t1", "thought", ItemKind.Reasoning, 4),
            // Phone-only: reasoning keeps no result text, as the source's row reads none for it.
            buildReasoningText("t1", "thought", 4, "Look first."),
            buildItemCompleted("t1", "thought", ItemKind.Reasoning, 5, detail = """{"content": "not kept"}"""),
            buildItemStarted("t1", "running", ItemKind.ToolCall, 5),
        )
        val work = buildThreadBlocks(rows, emptyList()).filterIsInstance<WorkBlock>().single()
        assertEquals(listOf("a.ts\nb.ts", "first", "", "", ""), work.items.map { it.resultText })

        val late = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) + buildUserMessage("t1", "u1", 0, "Look") + listOf(
                buildItemStarted("t1", "run", ItemKind.CommandExecution, 1),
                buildTurnCompleted("t1", 2, TurnState.Interrupted),
                buildItemCompleted("t1", "run", ItemKind.CommandExecution, 3, ItemStatus.Failed, """{"content": "killed"}"""),
            ),
            emptyList(),
        ).filterIsInstance<WorkBlock>().single().items.single()
        assertEquals(ItemStatus.Failed to "killed", late.status to late.resultText)
    }

    // From "projects compaction, unknown steps, image generation, todo lists, and page fetches into
    // work rows" in packages/client-core/src/threads/blocks.test.ts.
    @Test
    fun `projects compaction, unknown steps, image generation, todo lists, and page fetches into work rows`() {
        fun buildRowsOf(vararg itemRows: TranscriptRow): List<WorkRow> {
            val blocks = buildThreadBlocks(listOf(buildTurnStarted("t1", 0)) + buildUserMessage("t1", "u1", 0, "Hi") + itemRows, emptyList())
            return buildWorkRows(blocks.filterIsInstance<WorkBlock>().flatMap { it.items })
        }
        fun todo(vararg statuses: String) =
            """{"steps": [${statuses.mapIndexed { index, status -> """{"text": "step ${index + 1}", "status": "$status"}""" }.joinToString()}]}"""

        assertEquals(
            Triple("182k → 31k tokens (auto)", "the summary", true),
            buildRowsOf(
                buildItemStarted("t1", "k1", ItemKind.ContextCompaction, 1, """{"trigger": "auto", "tokensBefore": 182000, "summary": "the summary"}"""),
                buildItemCompleted("t1", "k1", ItemKind.ContextCompaction, 5, detail = """{"tokensAfter": 31000}"""),
            ).single().let { Triple(it.target, it.output, it.canOpen) },
        )
        assertEquals(
            "the summary" to true,
            buildRowsOf(
                buildItemStarted("t1", "k1", ItemKind.ContextCompaction, 1, """{"summary": "the summary"}"""),
                buildItemCompleted("t1", "k1", ItemKind.ContextCompaction, 5, ItemStatus.Failed),
            ).single().let { it.output to it.canOpen },
        )

        assertEquals(
            listOf("claude: system/second"),
            buildRowsOf(
                buildItemStarted("t1", "x1", ItemKind.Unknown, 1, """{"label": "claude: system/first"}"""),
                buildItemUpdated("t1", "x1", ItemKind.Unknown, 2, """{"label": "claude: system/second"}"""),
                buildItemCompleted("t1", "x1", ItemKind.Unknown, 3),
            ).map { it.label },
        )

        val imageStart = buildItemStarted("t1", "g1", ItemKind.ImageGeneration, 1, """{"path": "/tmp/a.png"}""")
        assertEquals("Generating an image" to "/tmp/a.png", buildRowsOf(imageStart).single().let { it.label to it.target })
        assertEquals(
            "Could not generate an image" to "/tmp/a.png",
            buildRowsOf(imageStart, buildItemCompleted("t1", "g1", ItemKind.ImageGeneration, 5, ItemStatus.Failed)).single().let { it.label to it.target },
        )

        val todoRows = listOf(
            buildItemStarted("t1", "todo", ItemKind.TodoList, 1, todo("in_progress", "pending", "pending")),
            buildItemUpdated("t1", "todo", ItemKind.TodoList, 2, todo("completed", "in_progress", "pending")),
            buildItemUpdated("t1", "todo", ItemKind.TodoList, 3, todo("completed", "completed", "completed")),
        )
        val drawnTodos = todoRows.indices.map { buildRowsOf(*todoRows.take(it + 1).toTypedArray()) }
        assertEquals(
            listOf(
                listOf(Triple(WorkRowIcon.Tasks, "Tasks 0/3", "step 1")),
                listOf(Triple(WorkRowIcon.Tasks, "Tasks 1/3", "step 2")),
                listOf(Triple(WorkRowIcon.Tasks, "Tasks 3/3", "")),
            ),
            drawnTodos.map { rows -> rows.map { Triple(it.icon, it.label, it.target) } },
        )
        val middle = drawnTodos[1].single()
        assertEquals(
            listOf("row:todo", false, WorkRowResult.Completed, true, emptyList<WorkRow>()),
            listOf(middle.key, middle.targetIsCode, middle.result, middle.canOpen, middle.steps),
        )
        assertEquals(
            listOf(TodoStep("step 1", TodoStepStatus.Completed), TodoStep("step 2", TodoStepStatus.InProgress), TodoStep("step 3", TodoStepStatus.Pending)),
            middle.todoSteps,
        )

        assertEquals(
            WorkRowResult.Failed,
            buildRowsOf(
                buildItemStarted("t1", "todo", ItemKind.TodoList, 1, todo("pending")),
                buildItemCompleted("t1", "todo", ItemKind.TodoList, 2, ItemStatus.Failed, todo("pending")),
            ).single().result,
        )

        assertEquals(
            listOf("row:todo1", "row:todo2"),
            buildRowsOf(
                buildItemStarted("t1", "todo1", ItemKind.TodoList, 1, todo("pending")),
                buildItemStarted("t1", "todo2", ItemKind.TodoList, 2, todo("pending")),
            ).map { it.key },
        )

        assertEquals(
            listOf(
                listOf(WorkRowIcon.Globe, "Fetched", "https://example.com/a", true, 0),
                listOf(WorkRowIcon.Globe, "Searched the web", "effect schema", false, 0),
            ),
            buildRowsOf(
                buildItemStarted("t1", "fetch", ItemKind.WebSearch, 1, """{"name": "WebFetch", "input": {"url": "https://example.com/a", "prompt": "Summarise"}, "url": "https://example.com/a"}"""),
                buildItemStarted("t1", "search", ItemKind.WebSearch, 2, """{"name": "WebSearch", "input": {"query": "effect schema"}, "query": "effect schema"}"""),
            ).map { listOf(it.icon, it.label, it.target, it.targetIsCode, it.steps.size) },
        )

        fun fetch(id: String, seconds: Int) = buildItemStarted("t1", id, ItemKind.WebSearch, seconds, """{"name": "WebFetch", "url": "https://x/$id"}""")
        fun search(id: String, seconds: Int) = buildItemStarted("t1", id, ItemKind.WebSearch, seconds, """{"name": "WebSearch", "query": "$id"}""")
        assertEquals(
            listOf("Fetched 3 pages" to 3, "Searched the web 2 times" to 2, "Fetched" to 0),
            buildRowsOf(fetch("f1", 1), fetch("f2", 2), fetch("f3", 3), search("s1", 4), search("s2", 5), fetch("f4", 6)).map { it.label to it.steps.size },
        )
    }

    // From the todo list cases of "summarizes item targets" in turns.test.ts: an update or a
    // completion whose list does not decode keeps the list the item had.
    @Test
    fun `keeps a todo list when an update or a completion carries no list that decodes`() {
        val todo = """{"steps": [{"text": "step 1", "status": "in_progress"}, {"text": "step 2", "status": "pending"}]}"""
        val item = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildItemStarted("t1", "todo", ItemKind.TodoList, 1, todo) +
                buildItemUpdated("t1", "todo", ItemKind.TodoList, 2, """{"steps": 1}""") +
                buildItemCompleted("t1", "todo", ItemKind.TodoList, 3, detail = """{"steps": 1}"""),
            emptyList(),
        ).find<WorkBlock>("work-todo").items.single()

        assertEquals(Triple("step 1", 2, ItemStatus.Completed), Triple(item.target, item.todoSteps.size, item.status))
    }

    // From the tool name case of "extracts file paths, tool names, targets" in blocks.test.ts,
    // and the MCP server case of `readToolCallName` in item-detail.test.ts.
    @Test
    fun `reads a tool call's name with its MCP server`() {
        val items = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) +
                buildItemStarted("t1", "fetch", ItemKind.ToolCall, 1, """{"name": "WebFetch", "input": {"url": "https://example.com"}}""") +
                buildItemStarted("t1", "issue", ItemKind.ToolCall, 2, """{"name": "create_issue", "server": "github"}""") +
                buildItemStarted("t1", "read", ItemKind.FileRead, 3, """{"path": "/tmp/shot.png", "name": "Read"}"""),
            emptyList(),
        ).find<WorkBlock>("work-fetch").items

        assertEquals(listOf("WebFetch", "github/create_issue", ""), items.map { it.toolName })
    }

    // Phone-only: guards the app's own JSON handling of the detail, which the protocol allows to
    // be any JSON. A missing key or a key of the wrong type must not take the row down.
    @Test
    fun `builds a work item from a missing detail, and summarizes an unknown kind's detail as its JSON`() {
        val rows = listOf(
            buildTurnStarted("t", 0),
            buildRow(0, HarnessEvent.ItemStarted(turnId = "t", itemId = "a", kind = ItemKind.CommandExecution, detail = null)),
            buildRow(0, HarnessEvent.ItemStarted(turnId = "t", itemId = "b", kind = ItemKind("a_kind_from_the_future"), detail = buildJsonObject { put("other", 1) })),
            buildRow(0, HarnessEvent.ItemStarted(turnId = "t", itemId = "c", kind = ItemKind.FileRead, detail = buildJsonObject { put("paths", 3) })),
        )

        val work = buildThreadBlocks(rows, emptyList()).single() as WorkBlock

        // A kind this build does not know falls back to the detail's JSON, as client-core's
        // `summarizeDetail` does.
        assertEquals(listOf("", """{"other":1}""", ""), work.items.map { it.target })
        assertEquals(listOf<ItemStatus?>(null, null, null), work.items.map { it.status })
        assertEquals(listOf("ran 1 command", "did 1 other step", "read 1 file"), summarizeWork(work.items))
    }

    // Phone-only: the wire only promises a string for a row's time, and the app parses it itself.
    @Test
    fun `skips a row whose time does not parse and keeps the rest`() {
        val rows = listOf(
            TranscriptRow(1, "2026-09-29T09:00:00Z", HarnessEvent.TurnStarted(turnId = "t", model = null)),
            TranscriptRow(2, "not-a-date", HarnessEvent.ItemStarted(turnId = "t", itemId = "a", kind = ItemKind.FileRead, detail = null)),
            TranscriptRow(3, "2026-09-29T09:00:01Z", HarnessEvent.ItemStarted(turnId = "t", itemId = "b", kind = ItemKind.CommandExecution, detail = null)),
        )

        val work = buildThreadBlocks(rows, emptyList()).single() as WorkBlock

        assertEquals(listOf("ran 1 command"), summarizeWork(work.items))
    }

    // Phone-only: an event in the raw form a controller newer than the app sends, and the rows of
    // a subagent, which the thread leaves out where client-core draws them in their own thread.
    @Test
    fun `builds a notice for a raw unknown event, and none for a subagent's rows`() {
        val raw = buildJsonObject { put("_tag", "another.future.event") }
        val ofSubagent = buildJsonObject {
            put("_tag", "unknown")
            put("originalType", "some.future.event")
            put("subagentId", "a1")
        }
        val blocks = buildThreadBlocks(
            listOf(
                buildRow(0, HarnessEvent.Unknown(raw)),
                buildRow(0, HarnessEvent.Unknown(ofSubagent)),
                buildRow(0, HarnessEvent.RuntimeNotice(subagentId = "a1", message = "Of a subagent")),
            ),
            emptyList(),
        )

        assertEquals(listOf("Unknown event: another.future.event"), blocks.map { (it as NoticeBlock).message })
    }

    // Phone-only: ThreadBlockBuilder is the app's own (#650); the desktop paints the streaming
    // tail in its renderer.
    @Test
    fun `builds the same blocks as a full build, token by token, and keeps every block a token did not change`() {
        val events = mutableListOf<HarnessEvent>(
            HarnessEvent.TurnStarted(turnId = "t", model = null),
            HarnessEvent.ItemStarted(turnId = "t", itemId = "u", kind = ItemKind.UserMessage, detail = buildJsonObject { put("text", "Write it") }),
            HarnessEvent.ItemStarted(turnId = "t", itemId = "m1", kind = ItemKind.AssistantMessage),
            HarnessEvent.ContentDelta(turnId = "t", itemId = "m1", streamKind = StreamKind.AssistantText, delta = "First message."),
            HarnessEvent.ItemCompleted(turnId = "t", itemId = "m1", kind = ItemKind.AssistantMessage, status = ItemStatus.Completed),
            HarnessEvent.ItemStarted(turnId = "t", itemId = "c", kind = ItemKind.CommandExecution),
            HarnessEvent.ItemStarted(turnId = "t", itemId = "m2", kind = ItemKind.AssistantMessage),
        )
        val builder = ThreadBlockBuilder()
        var rows = toRows(events)
        var tail = ""
        var before = builder.build(rows, emptyList(), emptyMap())
        val reply = (1..60).joinToString(" ") { "word$it" }
        for ((index, token) in reply.chunked(5).withIndex()) {
            tail += token
            // Every 20 tokens a row stores the tail, as the controller stores it every 4 KB.
            if (index % 20 == 19) {
                events += HarnessEvent.ContentDelta(turnId = "t", itemId = "m2", streamKind = StreamKind.AssistantText, delta = tail)
                rows = toRows(events)
                tail = ""
            }
            val tails = if (tail.isEmpty()) emptyMap() else mapOf("m2" to tail)
            val blocks = builder.build(rows, emptyList(), tails)

            assertEquals(buildThreadBlocks(rows, emptyList(), tails), blocks)
            // Every block but the message being written is the instance built before.
            blocks.zip(before).filter { (block, _) -> block.key != "m2" }.forEach { (block, old) -> assertSame(old, block) }
            before = blocks
        }
    }

    // Phone-only, as the case above.
    @Test
    fun `draws a tail of an ended message that the rows alone draw no block for`() {
        val events = listOf(
            HarnessEvent.TurnStarted(turnId = "t", model = null),
            HarnessEvent.ItemStarted(turnId = "t", itemId = "m", kind = ItemKind.AssistantMessage),
            HarnessEvent.ItemStarted(turnId = "t", itemId = "c", kind = ItemKind.CommandExecution),
        )
        val tails = mapOf("m" to "Streamed before the command")

        assertEquals(buildThreadBlocks(toRows(events), emptyList(), tails), ThreadBlockBuilder().build(toRows(events), emptyList(), tails))
    }

    @Test
    fun `splits the artifact line off a message an artifact's page sent`() {
        val id = "019b0a4e-7c3d-7a11-8f00-3c2b1a000001"
        val line = "Sent by the user's click in the artifact \"Pick a plan\" (artifact:$id@2)."
        val blocks = buildThreadBlocks(listOf(buildTurnStarted("t1", 0)) + buildUserMessage("t1", "u1", 0, "Go with B\n\n$line"), emptyList())

        assertEquals(listOf(UserBlock("u1", "Go with B", buildInstant(0), artifact = ArtifactLine(id, 2, "Pick a plan"))), blocks)
    }

    // Copied from "the session's first message, read from the transcript" in
    // packages/client-core/src/threads/first-message.test.ts.
    @Test
    fun `folds the entity block of the first message, and keeps a later message's as words`() {
        val block = "From your Inbox (1 thing)\n1. linear:issue:northwind/SHOP-142 · 01a1317e-d8d3-7402-8971-cfcc37f653cb\n" +
            "Read any of them in full: hercule entity read <id>"
        val sent = "Look into this.\n\n$block"
        val blocks = buildThreadBlocks(
            listOf(buildTurnStarted("t1", 0)) + buildUserMessage("t1", "u1", 0, sent) + buildTurnCompleted("t1", 1) +
                buildTurnStarted("t2", 2) + buildUserMessage("t2", "u2", 2, sent),
            emptyList(),
        )

        assertEquals(
            listOf(
                UserBlock("u1", "Look into this.", buildInstant(0), context = PromptContextBlock(block, 3)),
                UserBlock("u2", sent, buildInstant(2)),
            ),
            blocks,
        )
    }

    private var position = 0L

    private fun buildInstant(seconds: Int): Instant = START + seconds.seconds

    private fun buildRow(seconds: Int, event: HarnessEvent) = TranscriptRow(++position, buildInstant(seconds).toString(), event)

    private fun toRows(events: List<HarnessEvent>) = events.map { buildRow(0, it) }

    private fun readDetail(json: String): JsonObject = Json.parseToJsonElement(json).jsonObject

    private fun buildTurnStarted(turnId: String, seconds: Int, model: String? = null) =
        buildRow(seconds, HarnessEvent.TurnStarted(turnId = turnId, model = model))

    private fun buildTurnCompleted(turnId: String, seconds: Int, state: TurnState = TurnState.Completed) =
        buildRow(seconds, HarnessEvent.TurnCompleted(turnId = turnId, state = state))

    /** Returns a user message's two rows, with the same time and detail, as the adapters write them. */
    private fun buildUserMessage(turnId: String, itemId: String, seconds: Int, text: String): List<TranscriptRow> {
        val detail = buildJsonObject { put("text", text) }
        return listOf(
            buildRow(seconds, HarnessEvent.ItemStarted(turnId = turnId, itemId = itemId, kind = ItemKind.UserMessage, detail = detail)),
            buildRow(seconds, HarnessEvent.ItemCompleted(turnId = turnId, itemId = itemId, kind = ItemKind.UserMessage, detail = detail, status = ItemStatus.Completed)),
        )
    }

    private fun buildItemStarted(turnId: String, itemId: String, kind: ItemKind, seconds: Int, detail: String? = null) =
        buildRow(seconds, HarnessEvent.ItemStarted(turnId = turnId, itemId = itemId, kind = kind, detail = detail?.let(::readDetail)))

    private fun buildItemUpdated(turnId: String, itemId: String, kind: ItemKind, seconds: Int, detail: String? = null) =
        buildRow(seconds, HarnessEvent.ItemUpdated(turnId = turnId, itemId = itemId, kind = kind, detail = detail?.let(::readDetail)))

    private fun buildItemCompleted(turnId: String, itemId: String, kind: ItemKind, seconds: Int, status: ItemStatus = ItemStatus.Completed, detail: String? = null) =
        buildRow(seconds, HarnessEvent.ItemCompleted(turnId = turnId, itemId = itemId, kind = kind, detail = detail?.let(::readDetail), status = status))

    private fun buildText(turnId: String, itemId: String, seconds: Int, delta: String) =
        buildRow(seconds, HarnessEvent.ContentDelta(turnId = turnId, itemId = itemId, streamKind = StreamKind.AssistantText, delta = delta))

    private fun buildReasoningText(turnId: String, itemId: String, seconds: Int, delta: String) =
        buildRow(seconds, HarnessEvent.ContentDelta(turnId = turnId, itemId = itemId, streamKind = StreamKind.ReasoningText, delta = delta))

    /** Returns a reasoning item of turn `t1` at 09:00: its start, its one delta when it has [delta], and its end. */
    private fun buildReasoning(itemId: String, delta: String? = null) =
        listOfNotNull(
            buildItemStarted("t1", itemId, ItemKind.Reasoning, 0),
            delta?.let { buildReasoningText("t1", itemId, 0, it) },
            buildItemCompleted("t1", itemId, ItemKind.Reasoning, 0),
        )

    private fun buildAgentMessage(turnId: String, itemId: String, seconds: Int, text: String) = listOf(
        buildItemStarted(turnId, itemId, ItemKind.AssistantMessage, seconds),
        buildText(turnId, itemId, seconds, text),
        buildItemCompleted(turnId, itemId, ItemKind.AssistantMessage, seconds + 1),
    )

    private fun buildCommand(turnId: String, itemId: String, seconds: Int, endSeconds: Int) = listOf(
        buildItemStarted(turnId, itemId, ItemKind.CommandExecution, seconds, """{"name": "Bash", "input": {"command": "ls"}}"""),
        buildItemCompleted(turnId, itemId, ItemKind.CommandExecution, endSeconds),
    )

    private fun buildWarning(seconds: Int, turnId: String?, message: String) =
        buildRow(seconds, HarnessEvent.RuntimeWarning(turnId = turnId, message = message))

    private fun buildRuntimeNotice(seconds: Int, turnId: String?, message: String) =
        buildRow(seconds, HarnessEvent.RuntimeNotice(turnId = turnId, message = message))

    /** Returns the rows of a first turn cut short by a second, and the first's completion with [state] arriving late. */
    private fun buildLateEnd(state: TurnState) = listOf(buildTurnStarted("t1", 0)) +
        buildUserMessage("t1", "u1", 0, "First") +
        buildItemStarted("t1", "c1", ItemKind.CommandExecution, 1) +
        buildTurnStarted("t2", 5) +
        buildUserMessage("t2", "u2", 5, "Second") +
        buildCommand("t2", "c2", 6, 7) +
        buildTurnCompleted("t1", 8, state)

    private fun buildUnknownEvent(seconds: Int, originalType: String) = buildRow(
        seconds,
        HarnessEvent.Unknown(
            buildJsonObject {
                put("_tag", "unknown")
                put("originalType", originalType)
                put("payload", buildJsonObject { put("_tag", originalType) })
            },
        ),
    )

    private fun buildError(seconds: Int, turnId: String?, errorClass: String, message: String? = null) =
        buildRow(seconds, HarnessEvent.RuntimeError(turnId = turnId, errorClass = errorClass, message = message))

    private fun buildRequestOpened(seconds: Int, request: SessionRequest = REQUEST) = buildRow(seconds, HarnessEvent.RequestOpened(request = request))

    private fun listKeys(blocks: List<ThreadBlock>) = blocks.map { it.key }

    private fun describeBlocks(blocks: List<ThreadBlock>) = blocks.map { if (it is ErrorBlock) it.message else it.key }

    private inline fun <reified T : ThreadBlock> List<ThreadBlock>.find(key: String): T = first { it.key == key } as T

    private companion object {
        val START: Instant = Instant.parse("2026-09-30T09:00:00.000Z")
        val REQUEST = CommandApproval("r1", "c1", CommandApproval.Detail("rm -rf build"), listOf(ApprovalDecision.Allow, ApprovalDecision.Deny))
    }
}

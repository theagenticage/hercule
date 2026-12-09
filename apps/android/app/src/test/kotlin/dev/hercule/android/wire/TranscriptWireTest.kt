package dev.hercule.android.wire

import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Test

/** Decodes the transcript page and every HarnessEvent example of wire.md A2 §2.1 and §2.2. */
class TranscriptWireTest {
    private fun decodeEvent(json: String): HarnessEvent = WireJson.decodeFromString(json)

    @Test
    fun `decodes a transcript page`() {
        val page = WireJson.decodeFromString<Page<TranscriptRow>>(
            """
            {
              "items": [
                { "position": 1, "at": "2026-10-12T08:01:13.002Z", "event": { "_tag": "session.started", "eventId": "e1", "sessionId": "01928f3a-7c1e-7b2a-9d4e-3f5a6b7c8d9e", "at": "2026-10-12T08:01:13.002Z" } },
                { "position": 2, "at": "2026-10-12T08:01:13.100Z", "event": { "_tag": "turn.started", "eventId": "e2", "sessionId": "01928f3a-7c1e-7b2a-9d4e-3f5a6b7c8d9e", "at": "2026-10-12T08:01:13.100Z", "turnId": "t1", "model": "claude-opus-4-5" } }
              ],
              "nextCursor": "eyJwIjoyfQ"
            }
            """,
        )
        assertEquals(HarnessEvent.SessionStarted, page.items[0].event)
        assertEquals(HarnessEvent.TurnStarted(turnId = "t1", model = "claude-opus-4-5"), page.items[1].event)
        assertEquals(2L, page.items[1].position)
        assertEquals("eyJwIjoyfQ", page.nextCursor)
    }

    @Test
    fun `decodes the session, turn and runtime events`() {
        assertEquals(
            HarnessEvent.SessionExited(reason = ExitReason.IdleUnload),
            decodeEvent("""{ "_tag": "session.exited", "eventId": "e90", "sessionId": "01928f3a-7c1e-7b2a-9d4e-3f5a6b7c8d9e", "at": "2026-10-12T09:00:00.000Z", "reason": "idle_unload" }"""),
        )
        assertEquals(
            HarnessEvent.SubagentStarted(subagentId = "agent_a1b2", itemId = "toolu_01Task", description = "Investigate fixture", agentType = "general-purpose"),
            decodeEvent("""{ "_tag": "subagent.started", "subagentId": "agent_a1b2", "itemId": "toolu_01Task", "description": "Investigate fixture", "agentType": "general-purpose" }"""),
        )
        val completed = assertIs<HarnessEvent.TurnCompleted>(
            decodeEvent("""{ "_tag": "turn.completed", "turnId": "t1", "state": "completed", "usage": { "inputTokens": 48211, "outputTokens": 3120 }, "costUsd": 0.41 }"""),
        )
        assertEquals(TurnState.Completed, completed.state)
        assertEquals(0.41, completed.costUsd)
        assertEquals(
            HarnessEvent.TurnCompleted(turnId = "t2", state = TurnState.Failed, error = "Overloaded"),
            decodeEvent("""{ "_tag": "turn.completed", "turnId": "t2", "state": "failed", "error": "Overloaded" }"""),
        )
        assertEquals(
            HarnessEvent.ContentDelta(turnId = "t1", itemId = "msg_01", streamKind = StreamKind.AssistantText, delta = "The upgrade test fails because "),
            decodeEvent("""{ "_tag": "content.delta", "turnId": "t1", "itemId": "msg_01", "streamKind": "assistant_text", "delta": "The upgrade test fails because " }"""),
        )
        assertEquals(
            0.45,
            assertIs<HarnessEvent.SessionUsageUpdated>(
                decodeEvent("""{ "_tag": "session.usage.updated", "usage": { "inputTokens": 50000, "outputTokens": 3500, "costUsd": 0.45 } }"""),
            ).usage!!.costUsd,
        )
        assertNull(
            assertIs<HarnessEvent.SessionUsageUpdated>(
                decodeEvent("""{ "_tag": "session.usage.updated", "usageReport": { "status": "incomplete", "counts": { "inputTokens": 1, "outputTokens": 2 } } }"""),
            ).usage,
        )
        assertEquals(
            HarnessEvent.RuntimeWarning(turnId = "t1", message = "Access mode auto is not supported; running as approval-required."),
            decodeEvent("""{ "_tag": "runtime.warning", "turnId": "t1", "message": "Access mode auto is not supported; running as approval-required." }"""),
        )
        assertEquals(
            HarnessEvent.RuntimeError(turnId = "t1", errorClass = "rate_limit", message = "429 from provider"),
            decodeEvent("""{ "_tag": "runtime.error", "turnId": "t1", "class": "rate_limit", "message": "429 from provider" }"""),
        )
    }

    @Test
    fun `decodes the request events`() {
        val opened = assertIs<HarnessEvent.RequestOpened>(
            decodeEvent("""{ "_tag": "request.opened", "request": { "requestId": "toolu_01AbCdEf", "itemId": "toolu_01AbCdEf", "kind": "command_approval", "detail": { "command": "pnpm test" }, "decisions": ["allow", "allow_always", "deny", "cancel"] } }"""),
        )
        assertEquals("pnpm test", assertIs<CommandApproval>(opened.request).detail.command)
        assertEquals(
            HarnessEvent.RequestResolved(requestId = "toolu_01AbCdEf", decision = ApprovalDecision.Allow),
            decodeEvent("""{ "_tag": "request.resolved", "requestId": "toolu_01AbCdEf", "decision": "allow" }"""),
        )
        assertEquals(
            HarnessEvent.RequestResolved(requestId = "q_7", answers = mapOf("Database" to listOf("Edge build"), "Checks" to listOf("Typecheck", "Lint"))),
            decodeEvent("""{ "_tag": "request.resolved", "requestId": "q_7", "answers": { "Database": "Edge build", "Checks": ["Typecheck", "Lint"] } }"""),
        )
    }

    @Test
    fun `decodes an item update`() {
        assertEquals(
            HarnessEvent.ItemUpdated(turnId = "t1", itemId = "ws_1", kind = ItemKind.WebSearch, detail = buildJsonObject { put("url", "https://example.com/a") }),
            decodeEvent("""{ "_tag": "item.updated", "turnId": "t1", "itemId": "ws_1", "kind": "web_search", "detail": { "url": "https://example.com/a" } }"""),
        )
        // A null detail stays apart from an absent one: the first clears the item, the second
        // changes nothing.
        assertEquals(
            HarnessEvent.ItemUpdated(turnId = "t1", itemId = "ws_1", kind = ItemKind.WebSearch, detail = JsonNull),
            decodeEvent("""{ "_tag": "item.updated", "turnId": "t1", "itemId": "ws_1", "kind": "web_search", "detail": null }"""),
        )
        assertEquals(
            HarnessEvent.ItemUpdated(turnId = "t1", itemId = "ws_1", kind = ItemKind.WebSearch, detail = null),
            decodeEvent("""{ "_tag": "item.updated", "turnId": "t1", "itemId": "ws_1", "kind": "web_search" }"""),
        )
    }

    @Test
    fun `decodes an item detail that is any JSON value, not only an object`() {
        // The contract types `detail` as any JSON value, so a harness may send an array or a string.
        val list = assertIs<HarnessEvent.ItemStarted>(
            decodeEvent("""{ "_tag": "item.started", "turnId": "t1", "itemId": "p1", "kind": "plan", "detail": ["step one", "step two"] }"""),
        )
        assertEquals("step two", list.detail!!.jsonArray[1].jsonPrimitive.content)

        val text = assertIs<HarnessEvent.ItemCompleted>(
            decodeEvent("""{ "_tag": "item.completed", "turnId": "t1", "itemId": "e1", "kind": "error", "status": "failed", "detail": "overloaded" }"""),
        )
        assertEquals("overloaded", text.detail!!.jsonPrimitive.content)
    }

    @Test
    fun `decodes items with their untyped detail`() {
        val user = assertIs<HarnessEvent.ItemStarted>(
            decodeEvent("""{ "_tag": "item.started", "turnId": "t1", "itemId": "u1", "kind": "user_message", "detail": { "text": "Why does the upgrade test fail?", "attachments": [ { "id": "01928f50-aaaa-7bbb-8ccc-ddddeeee0002", "name": "screenshot.png", "mimeType": "image/png", "sizeBytes": 120334 } ] } }"""),
        )
        assertEquals(ItemKind.UserMessage, user.kind)
        assertEquals("Why does the upgrade test fail?", user.detail!!.jsonObject["text"]!!.jsonPrimitive.content)

        val failed = assertIs<HarnessEvent.ItemCompleted>(
            decodeEvent("""{ "_tag": "item.completed", "turnId": "t1", "itemId": "toolu_01Bash", "kind": "command_execution", "status": "failed", "detail": { "content": "FAIL e2e/upgrade.test.ts > migrates providers\nExpected 3, received 2" } }"""),
        )
        assertEquals(ItemStatus.Failed, failed.status)

        val declined = assertIs<HarnessEvent.ItemCompleted>(
            decodeEvent("""{ "_tag": "item.completed", "turnId": "t1", "itemId": "toolu_01Edit", "kind": "file_change", "status": "declined" }"""),
        )
        assertEquals(ItemStatus.Declined, declined.status)
        assertNull(declined.detail)

        val bash = assertIs<HarnessEvent.ItemStarted>(
            decodeEvent("""{ "_tag": "item.started", "turnId": "t1", "itemId": "toolu_01Bash", "kind": "command_execution", "detail": { "name": "Bash", "input": { "command": "pnpm test e2e/upgrade.test.ts", "description": "Run the upgrade test" } } }"""),
        )
        assertEquals("pnpm test e2e/upgrade.test.ts", bash.detail!!.jsonObject["input"]!!.jsonObject["command"]!!.jsonPrimitive.content)

        val examples = listOf(
            """{ "_tag": "item.started", "turnId": "t1", "itemId": "msg_01", "kind": "assistant_message" }""" to ItemKind.AssistantMessage,
            """{ "_tag": "item.started", "turnId": "t1", "itemId": "toolu_01Edit", "kind": "file_change", "detail": { "name": "Edit", "input": { "file_path": "/repo/e2e/upgrade.test.ts", "old_string": "3", "new_string": "2" } } }""" to ItemKind.FileChange,
            """{ "_tag": "item.started", "turnId": "t1", "itemId": "toolu_01Read", "kind": "file_read", "detail": { "name": "Read", "input": { "file_path": "/repo/e2e/upgrade.test.ts" }, "path": "/repo/e2e/upgrade.test.ts" } }""" to ItemKind.FileRead,
            """{ "_tag": "item.started", "turnId": "t1", "itemId": "toolu_01Grep", "kind": "file_search", "detail": { "name": "Grep", "input": { "pattern": "MIGRATIONS" }, "pattern": "MIGRATIONS" } }""" to ItemKind.FileSearch,
            """{ "_tag": "item.started", "turnId": "t1", "itemId": "toolu_01Mcp", "kind": "tool_call", "detail": { "name": "mcp__github__create_pull_request", "input": { "title": "Fix upgrade test" }, "kind": "mcp" } }""" to ItemKind.ToolCall,
            """{ "_tag": "item.started", "turnId": "t1", "itemId": "ws_1", "kind": "web_search", "detail": { "description": "effect schema optionalKey" } }""" to ItemKind.WebSearch,
            """{ "_tag": "item.started", "turnId": "t1", "itemId": "toolu_01Task", "kind": "subagent", "detail": { "name": "Task", "input": { "description": "Investigate fixture", "prompt": "Look at e2e/upgrade.test.ts", "subagent_type": "general-purpose" } } }""" to ItemKind.Subagent,
            """{ "_tag": "item.started", "turnId": "t1", "itemId": "plan_1", "kind": "plan" }""" to ItemKind.Plan,
            """{ "_tag": "item.completed", "turnId": "t1", "itemId": "cc_1", "kind": "context_compaction", "status": "completed", "detail": { "trigger": "auto", "preTokens": 180000, "postTokens": 22000 } }""" to ItemKind.ContextCompaction,
            """{ "_tag": "item.completed", "turnId": "t1", "itemId": "err_1", "kind": "error", "status": "failed", "detail": { "class": "api_error" } }""" to ItemKind.Error,
            """{ "_tag": "item.started", "turnId": "t1", "itemId": "x_1", "kind": "unknown" }""" to ItemKind.Unknown,
            """{ "_tag": "item.started", "turnId": "t1", "itemId": "h_1", "kind": "hologram" }""" to ItemKind("hologram"),
        )
        for ((json, kind) in examples) {
            val event = decodeEvent(json)
            val decodedKind = when (event) {
                is HarnessEvent.ItemStarted -> event.kind
                is HarnessEvent.ItemCompleted -> event.kind
                else -> null
            }
            assertEquals(kind, decodedKind, json)
        }
    }

    @Test
    fun `decodes an event tag this build does not know`() {
        val unknown = assertIs<HarnessEvent.Unknown>(
            decodeEvent("""{ "_tag": "item.archived", "eventId": "e5", "sessionId": "s", "at": "2026-10-12T08:01:13.100Z", "turnId": "t1", "itemId": "i1" }"""),
        )
        assertEquals("item.archived", unknown.originalType)
        assertEquals("i1", unknown.json["itemId"]!!.jsonPrimitive.content)
    }

    @Test
    fun `reads the type of the controller's own unknown event from originalType`() {
        val unknown = assertIs<HarnessEvent.Unknown>(
            decodeEvent(
                """{ "_tag": "unknown", "eventId": "e6", "sessionId": "s", "at": "2026-10-12T08:01:13.100Z", "subagentId": "a1", "originalType": "some.future.event", "payload": { "_tag": "some.future.event", "eventId": "e6" } }""",
            ),
        )
        assertEquals("some.future.event", unknown.originalType)
        assertEquals("a1", unknown.subagentId)
    }

    @Test
    fun `decodes a runtime notice and a runtime error`() {
        assertEquals(
            HarnessEvent.RuntimeNotice(turnId = "t1", message = "Conversation was cleared"),
            decodeEvent("""{ "_tag": "runtime.notice", "eventId": "e7", "sessionId": "s", "at": "2026-10-12T08:01:13.100Z", "turnId": "t1", "message": "Conversation was cleared" }"""),
        )
        assertEquals(
            HarnessEvent.RuntimeError(errorClass = "rate_limit"),
            decodeEvent("""{ "_tag": "runtime.error", "eventId": "e8", "sessionId": "s", "at": "2026-10-12T08:01:13.100Z", "class": "rate_limit" }"""),
        )
    }
}

package dev.hercule.android.controller

import dev.hercule.android.wire.ApiErrorCode
import dev.hercule.android.wire.AttentionTarget
import dev.hercule.android.wire.ControllerSettings
import dev.hercule.android.wire.SettingsState
import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.SidebarShow
import dev.hercule.android.wire.UserSettings
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.time.Instant
import kotlinx.coroutines.test.runTest
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Before
import org.junit.Test

/** Tests [ControllerApi] against a mock controller: paths, bodies, auth, pages and errors. */
class ControllerApiTest {
    private val server = MockWebServer()
    private val httpClient = OkHttpClient()

    @Before
    fun startServer() = server.start()

    @After
    fun stopServer() = server.close()

    private fun buildApi(token: String? = "key-1") = ControllerApi(server.url("/"), token, httpClient)

    private fun enqueueJson(body: String, code: Int = 200) =
        server.enqueue(MockResponse.Builder().code(code).addHeader("Content-Type", "application/json").body(body).build())

    private fun takeRequest(): RecordedRequest = checkNotNull(server.takeRequest(5, TimeUnit.SECONDS))

    @Test
    fun `login posts the username and password without a bearer token`() = runTest {
        enqueueJson("""{"token":"login-token","expiresAt":"2026-10-14T09:00:00Z"}""")

        val result = buildApi(token = null).login("ada", "secret")

        assertEquals("login-token", result.token)
        val request = takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/auth/login", request.target)
        assertNull(request.headers["Authorization"])
        assertEquals("""{"username":"ada","password":"secret"}""", request.body?.utf8())
    }

    @Test
    fun `accepts any 2xx reply, not only 200`() = runTest {
        enqueueJson("""{"ticket":"t-1"}""", code = 201)

        assertEquals("t-1", buildApi().createWsTicket().ticket)
    }

    @Test
    fun `createWsTicket posts an empty object with the bearer token`() = runTest {
        enqueueJson("""{"ticket":"t-1"}""")

        assertEquals("t-1", buildApi().createWsTicket().ticket)

        val request = takeRequest()
        assertEquals("/api/v1/auth/ws-ticket", request.target)
        assertEquals("Bearer key-1", request.headers["Authorization"])
        assertEquals("{}", request.body?.utf8())
    }

    @Test
    fun `listThreadAndAgentSessions reads every page, sending the cursor with the same filters`() = runTest {
        enqueueJson("""{"items":[${buildSessionJson("s1")}],"nextCursor":"c1"}""")
        enqueueJson("""{"items":[${buildSessionJson("s2")}]}""")

        val sessions = buildApi().listThreadAndAgentSessions(Instant.parse("2026-10-01T09:00:00Z"))

        assertEquals(listOf("s1", "s2"), sessions.map { it.id })
        val filters = "kind=thread&kind=agent&doneSince=2026-10-01T09%3A00%3A00.000Z&archived=false&limit=500"
        assertEquals("/api/v1/sessions?$filters", takeRequest().target)
        assertEquals("/api/v1/sessions?$filters&cursor=c1", takeRequest().target)
    }

    @Test
    fun `listLiveSessions reads every page of the sessions that have not exited, of every kind`() = runTest {
        enqueueJson("""{"items":[${buildSessionJson("s1")}],"nextCursor":"c1"}""")
        enqueueJson("""{"items":[${buildSessionJson("s2")}]}""")

        val sessions = buildApi().listLiveSessions()

        assertEquals(listOf("s1", "s2"), sessions.map { it.id })
        val filters = "status=queued&status=starting&status=idle&status=busy&limit=500"
        assertEquals("/api/v1/sessions?$filters", takeRequest().target)
        assertEquals("/api/v1/sessions?$filters&cursor=c1", takeRequest().target)
    }

    @Test
    fun `listThreadAndAgentSessions sends doneSince with exactly three fractional digits`() = runTest {
        // A phone clock reads finer than a millisecond, and the controller refuses any timestamp
        // that does not have exactly three fractional digits.
        enqueueJson("""{"items":[]}""")
        enqueueJson("""{"items":[]}""")

        buildApi().listThreadAndAgentSessions(Instant.parse("2026-10-01T09:00:00.123456789Z"))
        buildApi().listThreadAndAgentSessions(Instant.parse("2026-10-01T09:00:00Z"))

        assertEquals("2026-10-01T09:00:00.123Z", takeRequest().url.queryParameter("doneSince"))
        assertEquals("2026-10-01T09:00:00.000Z", takeRequest().url.queryParameter("doneSince"))
    }

    @Test
    fun `readCurrentConversationSession asks for the newest session of the conversation`() = runTest {
        enqueueJson("""{"items":[]}""")

        assertNull(buildApi().readCurrentConversationSession("conv 1"))

        val url = takeRequest().url
        assertEquals("/api/v1/sessions", url.encodedPath)
        assertEquals("conv 1", url.queryParameter("conversationId"))
        assertEquals(listOf("createdAt:desc"), url.queryParameterValues("sort"))
        assertEquals("1", url.queryParameter("limit"))
    }

    @Test
    fun `reportAttention posts the target with the bearer token`() = runTest {
        enqueueJson("{}")

        buildApi().reportAttention(AttentionTarget("thread", "s1"))

        val request = takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/external-entities/attention", request.target)
        assertEquals("Bearer key-1", request.headers["Authorization"])
        assertEquals("""{"target":{"kind":"thread","id":"s1"}}""", request.body?.utf8())
    }

    @Test
    fun `markSeen posts the point the session was seen through`() = runTest {
        enqueueJson("""{"seenThroughAt":"2026-10-13T09:05:00.000Z"}""")

        buildApi().markSeen("s1", Instant.parse("2026-10-13T09:05:00Z"))

        val request = takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/sessions/s1/seen", request.target)
        assertEquals("""{"seenThroughAt":"2026-10-13T09:05:00Z"}""", request.body?.utf8())
    }

    @Test
    fun `markUnread posts to the session's unread path and returns the point it is now seen through`() = runTest {
        enqueueJson("""{"seenThroughAt":"2026-10-13T09:04:59.999Z"}""")

        val seenThroughAt = buildApi().markUnread("s1")

        assertEquals(Instant.parse("2026-10-13T09:04:59.999Z"), seenThroughAt)
        val request = takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/sessions/s1/unread", request.target)
        assertEquals("{}", request.body?.utf8())
    }

    @Test
    fun `markDone posts the session ids and returns the sessions it answers`() = runTest {
        enqueueJson("""[${buildSessionJson("s1")},${buildSessionJson("s2")}]""")

        val sessions = buildApi().markDone(listOf("s1", "s2"))

        assertEquals(listOf("s1", "s2"), sessions.map { it.id })
        val request = takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/sessions/mark-done", request.target)
        assertEquals("""{"sessionIds":["s1","s2"]}""", request.body?.utf8())
    }

    @Test
    fun `reopen posts the session ids and returns the sessions it answers`() = runTest {
        enqueueJson("""[${buildSessionJson("s1")}]""")

        val sessions = buildApi().reopen(listOf("s1"))

        assertEquals(listOf("s1"), sessions.map { it.id })
        val request = takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/sessions/reopen", request.target)
        assertEquals("""{"sessionIds":["s1"]}""", request.body?.utf8())
    }

    @Test
    fun `snooze posts the session ids with the time the snooze ends and returns when it was recorded`() = runTest {
        enqueueJson("""{"snoozedAt":"2026-10-13T09:00:00.000Z"}""")

        val snoozedAt = buildApi().snooze(listOf("s1", "s2"), Instant.parse("2026-10-14T08:00:00Z"))

        assertEquals(Instant.parse("2026-10-13T09:00:00Z"), snoozedAt)
        val request = takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/sessions/snooze", request.target)
        assertEquals("""{"sessionIds":["s1","s2"],"until":"2026-10-14T08:00:00Z"}""", request.body?.utf8())
    }

    @Test
    fun `snooze until news leaves until out of the body`() = runTest {
        enqueueJson("""{"snoozedAt":"2026-10-13T09:00:00.000Z"}""")

        buildApi().snooze(listOf("s1"), until = null)

        assertEquals("""{"sessionIds":["s1"]}""", takeRequest().body?.utf8())
    }

    @Test
    fun `unsnooze posts the session ids`() = runTest {
        enqueueJson("{}")

        buildApi().unsnooze(listOf("s1"))

        val request = takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/sessions/unsnooze", request.target)
        assertEquals("""{"sessionIds":["s1"]}""", request.body?.utf8())
    }

    @Test
    fun `pin and unpin post the session ids`() = runTest {
        enqueueJson("{}")
        enqueueJson("{}")

        buildApi().pin(listOf("s1", "s2"))
        buildApi().unpin(listOf("s1"))

        val requests = listOf(takeRequest(), takeRequest())
        assertEquals(listOf("POST /api/v1/sessions/pin", "POST /api/v1/sessions/unpin"), requests.map { "${it.method} ${it.target}" })
        assertEquals(listOf("""{"sessionIds":["s1","s2"]}""", """{"sessionIds":["s1"]}"""), requests.map { it.body?.utf8() })
    }

    @Test
    fun `archive posts the session ids and returns the sessions it answers`() = runTest {
        enqueueJson("""[${buildSessionJson("s1")}]""")

        val sessions = buildApi().archive(listOf("s1"))

        assertEquals(listOf("s1"), sessions.map { it.id })
        val request = takeRequest()
        assertEquals("POST", request.method)
        assertEquals("/api/v1/sessions/archive", request.target)
        assertEquals("""{"sessionIds":["s1"]}""", request.body?.utf8())
    }

    // The chunking cases follow packages/client-core/src/threads/workspace-threads.test.ts.
    @Test
    fun `listUnarchivedWorkspaceThreads reads every page of one call per 150 workspaces`() = runTest {
        enqueueJson("""{"items":[${buildSessionJson("s1")}],"nextCursor":"c1"}""")
        enqueueJson("""{"items":[${buildSessionJson("s2")}]}""")
        enqueueJson("""{"items":[${buildSessionJson("s3")}]}""")
        val workspaceIds = (1..151).map { "w$it" }

        val threads = buildApi().listUnarchivedWorkspaceThreads(workspaceIds)

        assertEquals(listOf("s1", "s2", "s3"), threads.map { it.id })
        val firstChunk = (1..150).map { "w$it" }
        for (cursor in listOf(null, "c1")) {
            val request = takeRequest()
            assertEquals("GET", request.method)
            assertEquals("/api/v1/sessions", request.url.encodedPath)
            assertEquals(firstChunk, request.url.queryParameterValues("workspaceId"))
            assertEquals(listOf("thread"), request.url.queryParameterValues("kind"))
            assertEquals(listOf("false"), request.url.queryParameterValues("archived"))
            assertEquals(listOf("500"), request.url.queryParameterValues("limit"))
            assertEquals(cursor, request.url.queryParameter("cursor"))
        }
        val lastRequest = takeRequest()
        assertEquals("GET", lastRequest.method)
        assertEquals("/api/v1/sessions?workspaceId=w151&kind=thread&archived=false&limit=500", lastRequest.target)
        assertEquals(3, server.requestCount)
    }

    @Test
    fun `listUnarchivedWorkspaceThreads of no workspaces reads nothing`() = runTest {
        assertEquals(emptyList(), buildApi().listUnarchivedWorkspaceThreads(emptyList()))

        assertEquals(0, server.requestCount)
    }

    @Test
    fun `readSettings reads the archived workspaces' days and the sidebar choices`() = runTest {
        enqueueJson(
            """{"controller":{"retention.events":30,"workspace.archivedTtlDays":3},"user":{"timezone":"Europe/Amsterdam",""" +
                """"ui.sidebar.grouping":"project","ui.sidebar.show":"needsMe","ui.sidebar.snoozedOpen":true}}""",
        )

        val settings = buildApi().readSettings()

        assertEquals(
            SettingsState(
                ControllerSettings(workspaceArchivedTtlDays = 3),
                UserSettings(sidebarGrouping = SidebarGrouping.Project, sidebarShow = SidebarShow.NeedsMe, sidebarSnoozedOpen = true),
            ),
            settings,
        )
        val request = takeRequest()
        assertEquals("GET", request.method)
        assertEquals("/api/v1/settings", request.target)
    }

    @Test
    fun `readSettings reads unset keys as null and a value it does not know as itself`() = runTest {
        enqueueJson("""{"controller":{},"user":{"ui.sidebar.show":"starred"}}""")

        assertEquals(SettingsState(ControllerSettings(), UserSettings(sidebarShow = SidebarShow("starred"))), buildApi().readSettings())
    }

    @Test
    fun `updateUserSettings patches only the user setting it is given`() = runTest {
        enqueueJson("""{"controller":{},"user":{"ui.sidebar.grouping":"project"}}""")

        buildApi().updateUserSettings(UserSettings(sidebarGrouping = SidebarGrouping.Project))

        val request = takeRequest()
        assertEquals("PATCH", request.method)
        assertEquals("/api/v1/settings", request.target)
        assertEquals("""{"user":{"ui.sidebar.grouping":"project"}}""", request.body?.utf8())
    }

    @Test
    fun `updateUserSettings sends a false choice and leaves the unset keys out`() = runTest {
        enqueueJson("""{"controller":{},"user":{}}""")

        buildApi().updateUserSettings(UserSettings(sidebarWorkingOpen = false, sidebarSnoozedOpen = false))

        assertEquals(
            """{"user":{"ui.sidebar.workingOpen":false,"ui.sidebar.snoozedOpen":false}}""",
            takeRequest().body?.utf8(),
        )
    }

    @Test
    fun `revokeApiKey deletes the key by id`() = runTest {
        enqueueJson("{}")

        buildApi().revokeApiKey("k1")

        val request = takeRequest()
        assertEquals("DELETE", request.method)
        assertEquals("/api/v1/api-keys/k1", request.target)
    }

    @Test
    fun `an error envelope fails with its code and message`() = runTest {
        enqueueJson("""{"error":{"code":"invalid_state","message":"the session has exited"}}""", code = 409)

        val failure = assertFailsWith<ControllerApiException> { buildApi().readSession("s1") }

        assertEquals(ApiErrorCode.InvalidState, failure.error.code)
        assertEquals("the session has exited", failure.error.message)
        assertEquals(409, failure.httpStatus)
    }

    @Test
    fun `a reply that is not an error envelope fails as internal, naming the status`() = runTest {
        server.enqueue(MockResponse.Builder().code(413).body("<html>Request Entity Too Large</html>").build())

        val failure = assertFailsWith<ControllerApiException> { buildApi().readSession("s1") }

        assertEquals(ApiErrorCode.Internal, failure.error.code)
        assertEquals("The controller answered HTTP 413 without an error body.", failure.error.message)
    }
}

/** Builds the JSON of a thread session with the id [id], as `session.query` lists it. */
internal fun buildSessionJson(id: String, conversationId: String? = null): String = """
    {"id":"$id","kind":"${if (conversationId == null) "thread" else "assistant"}","title":"Thread $id","role":null,"status":"idle","resumable":true,"resumeHeld":false,
     "permissionProfileId":"p1","agentId":null,"conversationId":${conversationId?.let { "\"$it\"" } ?: "null"},
     "runId":null,"stepId":null,"instanceId":"i1","runnerId":"r1","workspaceId":null,"projectId":null,
     "requestedAccessMode":"auto","accessMode":"auto","nativeSessionId":null,
     "modelSelection":{"model":"m","options":{}},"parentSessionId":null,"openRequests":[],
     "openPermissionRequests":[],"toolCalls":0,"createdAt":"2026-10-13T09:00:00Z","startedAt":null,
     "exitedAt":null,"lastActivityAt":"2026-10-13T09:00:00Z"}
""".trimIndent()

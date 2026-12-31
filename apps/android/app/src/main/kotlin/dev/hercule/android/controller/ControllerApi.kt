package dev.hercule.android.controller

import dev.hercule.android.wire.ApiError
import dev.hercule.android.wire.ApiErrorCode
import dev.hercule.android.wire.ApiErrorEnvelope
import dev.hercule.android.wire.ApiKeyCreateInput
import dev.hercule.android.wire.ApprovalDecision
import dev.hercule.android.wire.ArtifactSummary
import dev.hercule.android.wire.ArtifactWithRevision
import dev.hercule.android.wire.Assistant
import dev.hercule.android.wire.AttentionTarget
import dev.hercule.android.wire.ConversationMessage
import dev.hercule.android.wire.ConversationSendInput
import dev.hercule.android.wire.EntityAttentionInput
import dev.hercule.android.wire.LIVE_SESSION_STATUSES
import dev.hercule.android.wire.LoginPayload
import dev.hercule.android.wire.LoginResult
import dev.hercule.android.wire.MintedApiKey
import dev.hercule.android.wire.Page
import dev.hercule.android.wire.Project
import dev.hercule.android.wire.HarnessEvent
import dev.hercule.android.wire.QuestionAnswers
import dev.hercule.android.wire.Runner
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionInputOutcome
import dev.hercule.android.wire.SessionInputPayload
import dev.hercule.android.wire.SessionIdsInput
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionMarkSeenInput
import dev.hercule.android.wire.SessionMarkUnreadOutput
import dev.hercule.android.wire.SessionRespondToApprovalRequestInput
import dev.hercule.android.wire.SessionRespondToQuestionInput
import dev.hercule.android.wire.SessionSnoozeInput
import dev.hercule.android.wire.SessionSnoozeOutput
import dev.hercule.android.wire.SettingsPatch
import dev.hercule.android.wire.SettingsState
import dev.hercule.android.wire.TranscriptRow
import dev.hercule.android.wire.UserSettings
import dev.hercule.android.wire.WireJson
import dev.hercule.android.wire.WsTicket
import java.io.IOException
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlin.time.Instant
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerializationException
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonObject
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response

/**
 * Thrown when the controller answers a request with an error. [error] is the decoded error
 * envelope, so callers switch on [ApiError.code]. A failure to reach the controller at all is
 * an [IOException] instead, never this type.
 */
class ControllerApiException(val error: ApiError, val httpStatus: Int) :
    Exception("${error.code.wire}: ${error.message}")

/**
 * Calls the controller's public HTTP API, one suspend function per operation the app uses.
 *
 * Every function fails with [ControllerApiException] when the controller answers with an
 * error, and with [IOException] when the request does not reach it or the reply is cut off.
 *
 * [origin] is the controller's address, such as `http://mac.tailnet.ts.net:4961`. Every
 * request carries [bearerToken] as `Authorization: Bearer`; it is null only for
 * [login], which is what produces a token.
 */
class ControllerApi(
    val origin: HttpUrl,
    private val bearerToken: String?,
    private val httpClient: OkHttpClient,
) {
    // `session.input` waits up to 130 s for the agent's runner to accept the input, longer
    // than OkHttp's default 10 s read timeout.
    private val sessionInputClient: OkHttpClient by lazy {
        httpClient.newBuilder().readTimeout(SESSION_INPUT_READ_TIMEOUT_SECONDS, TimeUnit.SECONDS).build()
    }

    /** Signs in with a username and password (`auth.login`) and returns the login token. */
    suspend fun login(username: String, password: String): LoginResult =
        send("POST", buildUrl("auth/login"), encode(LoginPayload(username, password)), LoginResult.serializer())

    /** Revokes the login token this API calls with (`auth.logout`). */
    suspend fun logout() {
        send("POST", buildUrl("auth/logout"), EMPTY_OBJECT, JsonObject.serializer())
    }

    /** Creates an API key named [name] (`apiKey.create`) and returns it with its secret. */
    suspend fun createApiKey(name: String): MintedApiKey =
        send("POST", buildUrl("api-keys"), encode(ApiKeyCreateInput(name)), MintedApiKey.serializer())

    /** Revokes the API key [apiKeyId] (`apiKey.revoke`). */
    suspend fun revokeApiKey(apiKeyId: String) {
        send("DELETE", buildUrl("api-keys", apiKeyId), null, JsonObject.serializer())
    }

    /** Creates a single-use ticket for the live socket's `hello` (`auth.wsTicket`). */
    suspend fun createWsTicket(): WsTicket =
        send("POST", buildUrl("auth/ws-ticket"), EMPTY_OBJECT, WsTicket.serializer())

    /**
     * Lists the sessions the Threads list draws from, as the desktop sidebar reads them
     * (`session.query`), reading every page: the Threads and the Agent sessions, except the
     * archived ones and the Threads marked Done before [doneSince].
     */
    suspend fun listThreadAndAgentSessions(doneSince: Instant): List<Session> = readAllPages(Session.serializer()) { cursor ->
        buildUrl("sessions") {
            addQueryParameter("kind", SessionKind.Thread.wire)
            addQueryParameter("kind", SessionKind.Agent.wire)
            addQueryParameter("doneSince", wireTimestamp(doneSince))
            addQueryParameter("archived", "false")
            addQueryParameter("limit", PAGE_LIMIT)
            if (cursor != null) addQueryParameter("cursor", cursor)
        }
    }

    /**
     * Lists every session that has not exited, of every kind and on every runner
     * (`session.query`), reading every page: what each runner's capacity line counts. The
     * desktop's Fleet reads the same list (`fleetSessionsQuery`).
     */
    suspend fun listLiveSessions(): List<Session> = readAllPages(Session.serializer()) { cursor ->
        buildUrl("sessions") {
            LIVE_SESSION_STATUSES.forEach { addQueryParameter("status", it.wire) }
            addQueryParameter("limit", PAGE_LIMIT)
            if (cursor != null) addQueryParameter("cursor", cursor)
        }
    }

    /**
     * Lists the Threads placed in one of [workspaceIds] that are not archived (`session.query`),
     * reading every page. Ported from `readWorkspaceThreads` in
     * `packages/client-core/src/threads/workspace-threads.ts`: one call names at most
     * [MAX_SESSION_WORKSPACE_IDS] workspaces, because the controller refuses a longer request
     * line, so more workspaces take one call per chunk. No workspaces make no call.
     */
    suspend fun listUnarchivedWorkspaceThreads(workspaceIds: List<String>): List<Session> =
        workspaceIds.chunked(MAX_SESSION_WORKSPACE_IDS).flatMap { chunk ->
            readAllPages(Session.serializer()) { cursor ->
                buildUrl("sessions") {
                    chunk.forEach { addQueryParameter("workspaceId", it) }
                    addQueryParameter("kind", SessionKind.Thread.wire)
                    addQueryParameter("archived", "false")
                    addQueryParameter("limit", PAGE_LIMIT)
                    if (cursor != null) addQueryParameter("cursor", cursor)
                }
            }
        }

    /**
     * Returns the newest session of the conversation [conversationId] (`session.query`), which
     * is the assistant's current session when the conversation is its main one, or null when
     * the conversation has no session yet.
     */
    suspend fun readCurrentConversationSession(conversationId: String): Session? {
        val url = buildUrl("sessions") {
            addQueryParameter("conversationId", conversationId)
            addQueryParameter("sort", "createdAt:desc")
            addQueryParameter("limit", "1")
        }
        return send("GET", url, null, Page.serializer(Session.serializer())).items.firstOrNull()
    }

    /** Reads one session (`session.read`). */
    suspend fun readSession(sessionId: String): Session =
        send("GET", buildUrl("sessions", sessionId), null, Session.serializer())

    /** Reads a session's whole transcript (`transcript.read`), oldest row first, every page. */
    suspend fun readTranscript(sessionId: String): List<TranscriptRow> =
        readAllPages(TranscriptRow.serializer()) { cursor ->
            buildUrl("sessions", sessionId, "transcript") {
                addQueryParameter("limit", PAGE_LIMIT)
                if (cursor != null) addQueryParameter("cursor", cursor)
            }
        }

    /**
     * Reads the rows of a session's running turn (`transcript.read`): the rows from its newest
     * `turn.started` on, oldest first. Returns every row when the transcript holds no
     * `turn.started`.
     *
     * The pages are read newest first, and reading stops at the first page that holds a
     * `turn.started`. So a session that has run many turns costs one page, not its whole
     * transcript.
     */
    suspend fun readRunningTurn(sessionId: String): List<TranscriptRow> {
        val pageSerializer = Page.serializer(TranscriptRow.serializer())
        val rowsNewestFirst = mutableListOf<TranscriptRow>()
        var cursor: String? = null
        do {
            val pageCursor = cursor
            val url = buildUrl("sessions", sessionId, "transcript") {
                addQueryParameter("sort", "position:desc")
                addQueryParameter("limit", PAGE_LIMIT)
                if (pageCursor != null) addQueryParameter("cursor", pageCursor)
            }
            val page = send("GET", url, null, pageSerializer)
            rowsNewestFirst += page.items
            if (page.items.any { it.event is HarnessEvent.TurnStarted }) break
            cursor = page.nextCursor
        } while (cursor != null)
        return trimToRunningTurn(rowsNewestFirst.asReversed())
    }

    /**
     * Sends input to a session (`session.input`). The call can take up to 130 s, because the
     * controller waits for the runner to accept the input.
     */
    suspend fun sendSessionInput(sessionId: String, payload: SessionInputPayload): SessionInputOutcome =
        send(
            "POST",
            buildUrl("sessions", sessionId, "input"),
            encode(payload),
            SessionInputOutcome.serializer(),
            sessionInputClient,
        )

    /** Reads [revision] of the artifact [artifactId] in full (`artifact.read`). */
    suspend fun readArtifact(artifactId: String, revision: Long): ArtifactWithRevision =
        send("GET", buildUrl("artifacts", artifactId) { addQueryParameter("revision", revision.toString()) }, null, ArtifactWithRevision.serializer())

    /**
     * Lists artifacts newest first (`artifact.query`), reading every page: those of every session
     * of the workspace [workspaceId] when it is given, otherwise those of the session [sessionId].
     */
    suspend fun listArtifacts(sessionId: String, workspaceId: String?): List<ArtifactSummary> =
        readAllPages(ArtifactSummary.serializer()) { cursor ->
            buildUrl("artifacts") {
                if (workspaceId != null) addQueryParameter("workspaceId", workspaceId) else addQueryParameter("sessionId", sessionId)
                addQueryParameter("limit", PAGE_LIMIT)
                if (cursor != null) addQueryParameter("cursor", cursor)
            }
        }

    /** Answers the approval request [requestId] of a session and returns the updated session. */
    suspend fun respondToApprovalRequest(
        sessionId: String,
        requestId: String,
        decision: ApprovalDecision,
    ): Session = send(
        "POST",
        buildUrl("sessions", sessionId, "respond-to-approval-request"),
        encode(SessionRespondToApprovalRequestInput(requestId, decision)),
        Session.serializer(),
    )

    /** Answers the question [requestId] of a session and returns the updated session. */
    suspend fun respondToQuestion(sessionId: String, requestId: String, answers: QuestionAnswers): Session =
        send(
            "POST",
            buildUrl("sessions", sessionId, "respond-to-question"),
            encode(SessionRespondToQuestionInput(requestId, answers)),
            Session.serializer(),
        )

    /** Tells the controller the user has seen session [sessionId] through [seenThroughAt] (`session.markSeen`). */
    suspend fun markSeen(sessionId: String, seenThroughAt: Instant) {
        send("POST", buildUrl("sessions", sessionId, "seen"), encode(SessionMarkSeenInput(seenThroughAt)), JsonObject.serializer())
    }

    /**
     * Marks session [sessionId] unread again (`session.markUnread`) and returns the point the
     * user has now seen it through.
     */
    suspend fun markUnread(sessionId: String): Instant =
        send("POST", buildUrl("sessions", sessionId, "unread"), EMPTY_OBJECT, SessionMarkUnreadOutput.serializer())
            .seenThroughAt

    /** Marks the Threads [sessionIds] Done (`session.markDone`) and returns them as they now are. */
    suspend fun markDone(sessionIds: List<String>): List<Session> =
        send("POST", buildUrl("sessions/mark-done"), encode(SessionIdsInput(sessionIds)), SESSIONS)

    /** Reopens the Done Threads [sessionIds] (`session.reopen`) and returns them as they now are. */
    suspend fun reopen(sessionIds: List<String>): List<Session> =
        send("POST", buildUrl("sessions/reopen"), encode(SessionIdsInput(sessionIds)), SESSIONS)

    /**
     * Snoozes the sessions [sessionIds] until [until], or until they have news when [until] is
     * null (`session.snooze`), and returns the time the controller recorded the snooze.
     */
    suspend fun snooze(sessionIds: List<String>, until: Instant?): Instant =
        send(
            "POST",
            buildUrl("sessions/snooze"),
            encode(SessionSnoozeInput(sessionIds, until)),
            SessionSnoozeOutput.serializer(),
        ).snoozedAt

    /** Ends the snooze of the sessions [sessionIds] (`session.unsnooze`). */
    suspend fun unsnooze(sessionIds: List<String>) {
        send("POST", buildUrl("sessions/unsnooze"), encode(SessionIdsInput(sessionIds)), JsonObject.serializer())
    }

    /** Pins the Threads [sessionIds] (`session.pin`). */
    suspend fun pin(sessionIds: List<String>) {
        send("POST", buildUrl("sessions/pin"), encode(SessionIdsInput(sessionIds)), JsonObject.serializer())
    }

    /** Unpins the Threads [sessionIds] (`session.unpin`). */
    suspend fun unpin(sessionIds: List<String>) {
        send("POST", buildUrl("sessions/unpin"), encode(SessionIdsInput(sessionIds)), JsonObject.serializer())
    }

    /** Archives the Threads [sessionIds] (`session.archive`) and returns them as they now are. */
    suspend fun archive(sessionIds: List<String>): List<Session> =
        send("POST", buildUrl("sessions/archive"), encode(SessionIdsInput(sessionIds)), SESSIONS)

    /**
     * Says the user is looking at [target] now (`externalEntity.reportAttention`), so the
     * controller reads the things on it again at their source. Answers at once.
     */
    suspend fun reportAttention(target: AttentionTarget) {
        send("POST", buildUrl("external-entities/attention"), encode(EntityAttentionInput(target)), JsonObject.serializer())
    }

    /** Lists every runner (`runner.query`). */
    suspend fun listRunners(): List<Runner> =
        readAllPages(Runner.serializer()) { cursor -> buildListUrl("runners", cursor) }

    /** Lists every project (`project.query`). */
    suspend fun listProjects(): List<Project> =
        readAllPages(Project.serializer()) { cursor -> buildListUrl("projects", cursor) }

    /** Lists every assistant (`assistant.query`). */
    suspend fun listAssistants(): List<Assistant> =
        readAllPages(Assistant.serializer()) { cursor -> buildListUrl("assistants", cursor) }

    /**
     * Reads the newest [limit] messages of a conversation (`conversation.queryMessages`),
     * newest first.
     */
    suspend fun readNewestConversationMessages(conversationId: String, limit: Int): List<ConversationMessage> {
        val url = buildUrl("conversations", conversationId, "messages") {
            addQueryParameter("sort", "position:desc")
            addQueryParameter("limit", limit.toString())
        }
        return send("GET", url, null, Page.serializer(ConversationMessage.serializer())).items
    }

    /** Sends [text] to a conversation as the owner (`conversation.send`) and returns the stored message. */
    suspend fun sendConversationMessage(conversationId: String, text: String): ConversationMessage =
        send(
            "POST",
            buildUrl("conversations", conversationId, "messages"),
            encode(ConversationSendInput(text)),
            ConversationMessage.serializer(),
        )

    /** Reads the settings (`settings.read`): the ones the phone uses, of both scopes, each null while unset. */
    suspend fun readSettings(): SettingsState =
        send("GET", buildUrl("settings"), null, SettingsState.serializer())

    /** Writes the user settings in [user] that are not null (`settings.update`), leaving the rest as they are. */
    suspend fun updateUserSettings(user: UserSettings) {
        send("PATCH", buildUrl("settings"), encode(SettingsPatch(user)), JsonObject.serializer())
    }

    /**
     * Reads every page of a list operation and returns their items in order. [buildPageUrl]
     * builds the URL of one page from the previous page's `nextCursor`, or from null for the
     * first page; it must send the same sort and filters every time.
     */
    private suspend fun <T> readAllPages(
        itemSerializer: KSerializer<T>,
        buildPageUrl: (cursor: String?) -> HttpUrl,
    ): List<T> {
        val pageSerializer = Page.serializer(itemSerializer)
        val items = mutableListOf<T>()
        var cursor: String? = null
        do {
            val page = send("GET", buildPageUrl(cursor), null, pageSerializer)
            items += page.items
            cursor = page.nextCursor
        } while (cursor != null)
        return items
    }

    private fun buildListUrl(collection: String, cursor: String?): HttpUrl = buildUrl(collection) {
        addQueryParameter("limit", PAGE_LIMIT)
        if (cursor != null) addQueryParameter("cursor", cursor)
    }

    /**
     * Builds the URL `/api/v1/<path segments>` on [origin]. [first] may hold several segments
     * (`auth/login`); the ids that follow are each encoded as one segment.
     */
    private fun buildUrl(
        first: String,
        vararg ids: String,
        addQuery: HttpUrl.Builder.() -> Unit = {},
    ): HttpUrl = origin.newBuilder()
        .encodedPath("/api/v1/")
        .addPathSegments(first)
        .apply { ids.forEach(::addPathSegment) }
        .apply(addQuery)
        .build()

    private inline fun <reified T> encode(body: T): String = WireJson.encodeToString(body)

    /**
     * Sends one request and decodes a 2xx reply with [serializer]. Any other status fails with
     * [ControllerApiException]. The wire rules say to accept any 2xx, so a write that answers
     * 201 or 202 is still a success.
     */
    private suspend fun <T> send(
        method: String,
        url: HttpUrl,
        jsonBody: String?,
        serializer: DeserializationStrategy<T>,
        client: OkHttpClient = httpClient,
    ): T {
        val request = Request.Builder()
            .url(url)
            .method(method, jsonBody?.toRequestBody(JSON))
            .apply { if (bearerToken != null) header("Authorization", "Bearer $bearerToken") }
            .build()
        val reply = client.newCall(request).await()
        if (reply.status !in HTTP_SUCCESS) throw ControllerApiException(decodeError(reply), reply.status)
        return WireJson.decodeFromString(serializer, reply.body)
    }

    /**
     * Decodes the error envelope of a failed reply. A body that is not an envelope, such as
     * a proxy's HTML page or a bare 413, becomes an `internal` error naming the HTTP status.
     */
    private fun decodeError(reply: HttpReply): ApiError = try {
        WireJson.decodeFromString(ApiErrorEnvelope.serializer(), reply.body).error
    } catch (_: SerializationException) {
        ApiError(ApiErrorCode.Internal, "The controller answered HTTP ${reply.status} without an error body.")
    }

    private companion object {
        val HTTP_SUCCESS = 200..299
        const val PAGE_LIMIT = "500"
        const val MAX_SESSION_WORKSPACE_IDS = 150
        const val SESSION_INPUT_READ_TIMEOUT_SECONDS = 150L
        const val EMPTY_OBJECT = "{}"
        val JSON = "application/json".toMediaType()
        val SESSIONS = ListSerializer(Session.serializer())
    }
}

private val WIRE_TIMESTAMP = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)

/**
 * Writes [at] as the controller reads a timestamp in a query string: UTC with exactly three
 * fractional digits. [Instant.toString] is not that: it prints as many digits as the instant
 * has, in groups of three, and none at all for a whole second, and the controller refuses both.
 */
private fun wireTimestamp(at: Instant): String =
    WIRE_TIMESTAMP.format(java.time.Instant.ofEpochMilli(at.toEpochMilliseconds()))

/** A finished HTTP exchange: the status and the whole body as text. */
private class HttpReply(val status: Int, val body: String)

/**
 * Runs the call and returns its reply once the whole body has been read. Cancelling the
 * coroutine cancels the call. The body is read on OkHttp's own thread, so no coroutine blocks.
 */
private suspend fun Call.await(): HttpReply = suspendCancellableCoroutine { continuation ->
    continuation.invokeOnCancellation { cancel() }
    enqueue(object : Callback {
        override fun onFailure(call: Call, e: IOException) = continuation.resumeWithException(e)

        override fun onResponse(call: Call, response: Response) {
            val reply = try {
                response.use { HttpReply(it.code, it.body.string()) }
            } catch (e: IOException) {
                continuation.resumeWithException(e)
                return
            }
            continuation.resume(reply)
        }
    })
}

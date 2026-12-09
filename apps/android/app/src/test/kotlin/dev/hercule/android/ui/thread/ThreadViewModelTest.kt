package dev.hercule.android.ui.thread

import dev.hercule.android.controller.ControllerStore
import dev.hercule.android.controller.LiveConnection
import dev.hercule.android.controller.MockController
import dev.hercule.android.controller.acceptHello
import dev.hercule.android.controller.advanceTime
import dev.hercule.android.controller.awaitFrame
import dev.hercule.android.controller.awaitValue
import dev.hercule.android.controller.buildSessionJson
import dev.hercule.android.controller.buildSignallingScope
import dev.hercule.android.controller.readText
import dev.hercule.android.markdown.parseMarkdown
import dev.hercule.android.wire.SessionKind
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.MockResponse
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Test

/**
 * Tests [observeThreadState] against a mock controller: the bar shows before the transcript is
 * read, and a streamed reply reaches the state token by token, each state drawing one revision
 * of the text, already parsed.
 */
class ThreadViewModelTest {
    private val controller = MockController(::respondHttp)

    // Holds the transcript's read back until a test lets it through.
    private val transcriptReleased = CountDownLatch(1)

    // Whether the lists hold s1; a test drops it to archive s1 elsewhere.
    @Volatile private var s1Listed = true

    // Holds s1's own read back until a test lets it through.
    private val s1ReadReleased = CountDownLatch(1)

    @After
    fun stopController() = controller.close()

    private fun respondHttp(request: RecordedRequest): MockResponse {
        val url = request.url
        val body = when (url.encodedPath) {
            "/api/v1/sessions" -> when {
                url.queryParameter("kind") != "thread" -> """{"items":[]}"""
                s1Listed -> """{"items":[${buildSessionJson("s1")},$AGENT_SESSION_JSON]}"""
                else -> """{"items":[$AGENT_SESSION_JSON]}"""
            }
            "/api/v1/sessions/s1" -> {
                s1ReadReleased.await(5, TimeUnit.SECONDS)
                buildSessionJson("s1")
                    .replace("\"title\":\"Thread s1\"", "\"title\":\"Renamed s1\"")
                    .replace("\"lastActivityAt\"", "\"archived\":{\"at\":\"$AT\",\"by\":\"user\"},\"done\":{\"at\":\"$AT\",\"by\":\"user\"},\"lastActivityAt\"")
            }
            "/api/v1/sessions/s-old" -> buildSessionJson("s-old")
            "/api/v1/sessions/s1/transcript" -> {
                transcriptReleased.await(5, TimeUnit.SECONDS)
                """{"items":[{"position":1,"at":"$AT","event":{"_tag":"turn.started","turnId":"t1"}}]}"""
            }
            else -> """{"items":[]}"""
        }
        return MockResponse.Builder().body(body).build()
    }

    private fun TestScope.buildStore(): ControllerStore {
        val api = controller.buildApi()
        val scope = buildSignallingScope()
        val live = LiveConnection(api, OkHttpClient(), scope, testScheduler.timeSource, random = { 0.0 })
        return ControllerStore(api, live, scope)
    }

    /** Takes subscribe requests from [socket] until every topic in [topics] has one, and returns their request ids by topic. */
    private fun TestScope.awaitSubscriptions(socket: MockController.ServerSocket, topics: Set<String>): Map<String, String> {
        val requestIds = mutableMapOf<String, String>()
        while (!requestIds.keys.containsAll(topics)) {
            val frame = awaitFrame(socket)
            val topic = frame["payload"]?.jsonObject?.get("topic") ?: continue
            requestIds[topic.jsonPrimitive.content] = frame.readText("id")
        }
        return requestIds
    }

    @Test
    fun `draws the bar before the transcript is read, then streams a reply already parsed, one revision a state`() = runTest {
        val store = buildStore()
        val states = CopyOnWriteArrayList<ThreadUiState?>()
        // On the dispatcher the screen collects it on, so the transcript's frame throttle waits real frames.
        buildSignallingScope().launch { observeThreadState(store, "s1", flowOf(emptySet())).flowOn(Dispatchers.Default).collect { states += it } }
        store.start()
        val socket = acceptHello(controller)
        awaitSubscriptions(socket, setOf("session", "assistant", "runner")).values.forEach { socket.send(buildChunk(it, NOTHING_CHANGED)) }

        val bar = awaitValue { states.lastOrNull() }
        assertEquals("Thread s1", bar.title)
        assertEquals(emptyList(), bar.blocks)

        transcriptReleased.countDown()
        val requestIds = awaitSubscriptions(socket, setOf("session:s1:stream", "session:s1:tap"))
        val tap = requestIds.getValue("session:s1:tap")
        // The message starts after the tap is followed, so none of its tokens is missed.
        socket.send(
            buildChunk(
                requestIds.getValue("session:s1:stream"),
                """{"_tag":"delta","cursor":"2","items":[{"position":2,"at":"$AT","event":{"_tag":"item.started","turnId":"t1","itemId":"m1","kind":"assistant_message"}}]}""",
            ),
        )
        awaitValue { states.lastOrNull()?.blocks?.lastOrNull() as? AgentBlock }
        val reply = "First paragraph with **bold**.\n\nSecond paragraph, still being written"
        for (token in reply.chunked(6)) {
            socket.send(buildChunk(tap, """{"_tag":"delta","items":[{"turnId":"t1","itemId":"m1","streamKind":"assistant_text","delta":"${token.replace("\n", "\\n")}"}]}"""))
        }

        val last = awaitValue { states.lastOrNull()?.takeIf { (it.blocks.lastOrNull() as? AgentBlock)?.text == reply && it.documents["m1"]?.document == parseMarkdown("First paragraph with **bold**.\n\n") } }
        for (state in states.filterNotNull()) {
            val block = state.blocks.lastOrNull() as? AgentBlock ?: continue
            val parsed = state.documents[block.key] ?: continue
            val open = parsed.open.orEmpty()
            assertTrue(block.text.endsWith(open), "Each state draws the end of its own text as plain text")
            assertEquals(parseMarkdown(block.text.dropLast(open.length)), parsed.document, "and the start of that same text as markdown")
        }
        assertEquals("Second paragraph, still being written", last.documents["m1"]?.open)
    }

    @Test
    fun `draws a session the lists do not hold from its own read`() = runTest {
        val store = buildStore()
        val states = CopyOnWriteArrayList<ThreadUiState?>()
        buildSignallingScope().launch { observeThreadState(store, "s-old", flowOf(emptySet())).collect { states += it } }
        store.start()
        val socket = acceptHello(controller)
        awaitSubscriptions(socket, setOf("session", "assistant", "runner")).values.forEach { socket.send(buildChunk(it, NOTHING_CHANGED)) }
        // Once the lists show they do not hold s-old, its own read subscribes to the session topic.
        socket.send(buildChunk(awaitSubscriptions(socket, setOf("session")).getValue("session"), NOTHING_CHANGED))

        assertEquals("Thread s-old", awaitValue { states.lastOrNull() }.title)
    }

    @Test
    fun `keeps the session it drew while the session that left the lists is read, then draws that read`() = runTest {
        transcriptReleased.countDown()
        val store = buildStore()
        val states = CopyOnWriteArrayList<ThreadUiState?>()
        buildSignallingScope().launch { observeThreadState(store, "s1", flowOf(emptySet())).collect { states += it } }
        store.start()
        val socket = acceptHello(controller)
        val listSubscriptions = awaitSubscriptions(socket, setOf("session", "assistant", "runner"))
        listSubscriptions.values.forEach { socket.send(buildChunk(it, NOTHING_CHANGED)) }
        assertEquals("Thread s1", awaitValue { states.lastOrNull() }.title)

        // s1 is archived elsewhere: the lists, read again, no longer hold it, and its own read is held back.
        s1Listed = false
        socket.send(buildChunk(listSubscriptions.getValue("session"), NOTHING_CHANGED))
        socket.send(buildChunk(awaitSubscriptions(socket, setOf("session")).getValue("session"), NOTHING_CHANGED))
        awaitValue { controller.httpTargets.find { it == "/api/v1/sessions/s1" } }
        // The read has started, so the lists without s1 are in; the state they build is drawn once the scheduler runs.
        testScheduler.runCurrent()
        assertEquals("Thread s1", states.last()?.title)

        s1ReadReleased.countDown()
        assertEquals("Renamed s1", awaitValue { states.lastOrNull()?.takeIf { it.title == "Renamed s1" } }.title)
        assertTrue(states.dropWhile { it == null }.none { it == null }, "The screen never goes blank once drawn")
    }

    @Test
    fun `marks the session seen only once it is drawn, 250 ms after`() = runTest {
        transcriptReleased.countDown()
        val store = buildStore()
        // Collected once and followed by the tracker, as the screen's view model does.
        val state = MutableStateFlow<ThreadUiState?>(null)
        val written = CopyOnWriteArrayList<Instant>()
        buildSignallingScope().launch { observeThreadState(store, "s1", flowOf(emptySet())).collect { state.value = it } }
        buildSignallingScope().launch { SeenTracker().follow(state.map { it?.seenThrough }) { written += it } }
        store.start()
        val socket = acceptHello(controller)
        val listSubscriptions = awaitSubscriptions(socket, setOf("session", "assistant", "runner"))
        // Everything but the runners is read, s1 included, so the screen is still blank.
        socket.send(buildChunk(listSubscriptions.getValue("session"), NOTHING_CHANGED))
        socket.send(buildChunk(listSubscriptions.getValue("assistant"), NOTHING_CHANGED))
        awaitValue { store.sessions.value?.takeIf { store.assistants.value != null && store.projects.value != null } }
        advanceTime(1.seconds)
        assertEquals(null, state.value)
        assertEquals(emptyList(), written)

        socket.send(buildChunk(listSubscriptions.getValue("runner"), NOTHING_CHANGED))
        awaitValue { state.value }
        advanceTime(250.milliseconds)

        assertEquals(listOf(Instant.parse("2026-10-13T09:00:00Z")), written)
    }

    @Test
    fun `draws an Agent session the store's sessions hold from that list, with no read of its own`() = runTest {
        val store = buildStore()
        val states = CopyOnWriteArrayList<ThreadUiState?>()
        buildSignallingScope().launch { observeThreadState(store, "s-agent", flowOf(emptySet())).collect { states += it } }
        store.start()
        val socket = acceptHello(controller)
        // Every subscription, by topic, until the store's three and the transcript's two are in.
        val topics = setOf("session", "assistant", "runner", "session:s-agent:stream", "session:s-agent:tap")
        val subscriptions = mutableListOf<Pair<String, String>>()
        while (!subscriptions.map { it.first }.containsAll(topics)) {
            val frame = awaitFrame(socket)
            val topic = frame["payload"]?.jsonObject?.get("topic") ?: continue
            subscriptions += topic.jsonPrimitive.content to frame.readText("id")
        }
        for ((topic, id) in subscriptions) if (topic in setOf("session", "assistant", "runner")) socket.send(buildChunk(id, NOTHING_CHANGED))

        val state = awaitValue { states.lastOrNull() }
        assertEquals(SessionKind.Agent, state.kind)
        assertEquals("Thread s-agent", state.title)
        // A session read of its own would follow the session topic a second time, and read s-agent.
        assertEquals(1, subscriptions.count { it.first == "session" })
        assertEquals(emptyList(), controller.httpTargets.filter { it.substringBefore('?') == "/api/v1/sessions/s-agent" })
    }

    private companion object {
        const val AT = "2026-10-13T09:00:00Z"
        val AGENT_SESSION_JSON = buildSessionJson("s-agent").replace("\"kind\":\"thread\"", "\"kind\":\"agent\"").replace("\"agentId\":null", "\"agentId\":\"ag-triage\"")
        const val NOTHING_CHANGED = """{"_tag":"invalidate","ids":[],"kind":"updated","conversationIds":{}}"""

        fun buildChunk(requestId: String, value: String) = """{"_tag":"Chunk","requestId":"$requestId","values":[$value]}"""
    }
}

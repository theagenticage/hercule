package dev.hercule.android.ui.thread

import androidx.lifecycle.viewModelScope
import dev.hercule.android.app.ControllerClient
import dev.hercule.android.controller.ControllerStore
import dev.hercule.android.controller.LiveConnection
import dev.hercule.android.controller.MockController
import dev.hercule.android.controller.acceptHello
import dev.hercule.android.controller.advanceTime
import dev.hercule.android.controller.awaitFrame
import dev.hercule.android.controller.awaitValue
import dev.hercule.android.controller.buildSessionJson
import dev.hercule.android.controller.buildSignallingDispatcher
import dev.hercule.android.controller.buildSignallingScope
import dev.hercule.android.controller.readText
import dev.hercule.android.credentials.StoredCredentials
import dev.hercule.android.markdown.parseMarkdown
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.threads.RowAction
import dev.hercule.android.ui.FRAME_MILLIS
import dev.hercule.android.wire.SessionKind
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.MockResponse
import mockwebserver3.RecordedRequest
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Test

/**
 * Tests [observeThreadState] against a mock controller: the bar shows before the transcript is
 * read, and a streamed reply reaches the state token by token, each state drawing one revision
 * of the text, already parsed.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ThreadViewModelTest {
    private val controller = MockController(::respondHttp)

    // Holds the transcript's read back until a test lets it through.
    private val transcriptReleased = CountDownLatch(1)

    // Whether the lists hold s1; a test drops it to archive s1 elsewhere.
    @Volatile private var s1Listed = true

    // Session s1 as the lists hold it when it does not wait. A test changes it to have s1 seen.
    @Volatile private var s1Json = buildSessionJson("s1")

    // Whether the controller refuses s1's unread mark; a test sets it to have the mark work.
    @Volatile private var s1UnreadRefused = true

    // Holds back the controller's refusal of s1's unread mark until a test lets it through.
    private val unreadRefusalReleased = CountDownLatch(1)

    // Whether s1 waits on the user; a test sets it to open a Request.
    @Volatile private var s1Waiting = false

    // Holds s1's own read back until a test lets it through.
    private val s1ReadReleased = CountDownLatch(1)

    // The bodies of the seen marks written for s1, in order.
    private val seenBodies = LinkedBlockingQueue<String>()

    // How many seen writes of a client from [startClient] have started their call.
    private val seenCallsStarted = AtomicInteger()

    // The ViewModel and client a test started, stopped after it.
    private var startedViewModel: ThreadViewModel? = null
    private var startedClient: ControllerClient? = null

    @After
    fun stop() {
        s1ReadReleased.countDown()
        unreadRefusalReleased.countDown()
        startedClient?.let { runBlocking { it.close() } }
        controller.close()
        Dispatchers.resetMain()
    }

    private fun respondHttp(request: RecordedRequest): MockResponse {
        val url = request.url
        val body = when (url.encodedPath) {
            "/api/v1/sessions" -> when {
                url.queryParameter("kind") != "thread" -> """{"items":[]}"""
                s1Listed -> """{"items":[${if (s1Waiting) S1_WAITING_JSON else s1Json},$AGENT_SESSION_JSON]}"""
                else -> """{"items":[$AGENT_SESSION_JSON]}"""
            }
            "/api/v1/sessions/s1" -> {
                s1ReadReleased.await(5, TimeUnit.SECONDS)
                buildSessionJson("s1")
                    .replace("\"title\":\"Thread s1\"", "\"title\":\"Renamed s1\"")
                    .replace("\"lastActivityAt\"", "\"archived\":{\"at\":\"$AT\",\"by\":\"user\"},\"done\":{\"at\":\"$AT\",\"by\":\"user\"},\"lastActivityAt\"")
            }
            "/api/v1/sessions/s-old" -> buildSessionJson("s-old")
            "/api/v1/sessions/s1/unread" -> {
                if (!s1UnreadRefused) return MockResponse.Builder().body("""{"seenThroughAt":"$AT"}""").build()
                unreadRefusalReleased.await(5, TimeUnit.SECONDS)
                return MockResponse.Builder().code(409).body("""{"error":{"code":"invalid_state","message":"It is unread already."}}""").build()
            }
            "/api/v1/sessions/s1/seen" -> checkNotNull(request.body).utf8().also { seenBodies += it }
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

    /** Waits as [awaitValue] does, letting a frame of virtual time pass before each try, so the transcript's frame throttle hands on its newest value. */
    private fun <T : Any> TestScope.awaitValueFrameByFrame(poll: () -> T?): T = awaitValue {
        advanceTime(FRAME_MILLIS.milliseconds)
        poll()
    }

    @Test
    fun `draws the bar before the transcript is read, then streams a reply already parsed, one revision a state`() = runTest {
        val store = buildStore()
        val states = CopyOnWriteArrayList<ThreadUiState?>()
        buildSignallingScope().launch { observeThreadState(store, "s1", flowOf(emptySet())).collect { states += it } }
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
        awaitValueFrameByFrame { states.lastOrNull()?.blocks?.lastOrNull() as? AgentBlock }
        val reply = "First paragraph with **bold**.\n\nSecond paragraph, still being written"
        for (token in reply.chunked(6)) {
            socket.send(buildChunk(tap, """{"_tag":"delta","items":[{"turnId":"t1","itemId":"m1","streamKind":"assistant_text","delta":"${token.replace("\n", "\\n")}"}]}"""))
        }

        val last = awaitValueFrameByFrame { states.lastOrNull()?.takeIf { (it.blocks.lastOrNull() as? AgentBlock)?.text == reply && it.documents["m1"]?.document == parseMarkdown("First paragraph with **bold**.\n\n") } }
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
    fun `undoes a refused change on the session it keeps while the session that left the lists is read`() = runTest {
        transcriptReleased.countDown()
        s1Json = buildSessionJson("s1").replace("\"lastActivityAt\"", "\"lastTurnEndedAt\":\"$AT\",\"seenThroughAt\":\"$AT\",\"lastActivityAt\"")
        val store = buildStore()
        val states = CopyOnWriteArrayList<ThreadUiState?>()
        buildSignallingScope().launch { observeThreadState(store, "s1", flowOf(emptySet())).collect { states += it } }
        store.start()
        val socket = acceptHello(controller)
        val listSubscriptions = awaitSubscriptions(socket, setOf("session", "assistant", "runner"))
        listSubscriptions.values.forEach { socket.send(buildChunk(it, NOTHING_CHANGED)) }
        assertEquals(null, awaitValue { states.lastOrNull() }.seenThrough)
        store.markUnread(checkNotNull(store.sessions.value?.find { it.id == "s1" }))
        awaitValue { states.lastOrNull()?.takeIf { it.seenThrough == Instant.parse(AT) } }

        // s1 is archived elsewhere: the lists, read again, no longer hold it, and its own read is held back.
        s1Listed = false
        socket.send(buildChunk(listSubscriptions.getValue("session"), NOTHING_CHANGED))
        socket.send(buildChunk(awaitSubscriptions(socket, setOf("session")).getValue("session"), NOTHING_CHANGED))
        awaitValue { controller.httpTargets.find { it == "/api/v1/sessions/s1" } }
        testScheduler.runCurrent()
        assertEquals(Instant.parse(AT), states.last()?.seenThrough)
        unreadRefusalReleased.countDown()

        assertEquals("Thread s1", awaitValue { states.lastOrNull()?.takeIf { it.seenThrough == null } }.title)
    }

    @Test
    fun `keeps an answered change on the session it keeps when the reread lists no longer hold it`() = runTest {
        transcriptReleased.countDown()
        s1UnreadRefused = false
        s1Json = buildSessionJson("s1").replace("\"lastActivityAt\"", "\"lastTurnEndedAt\":\"$AT\",\"seenThroughAt\":\"$AT\",\"lastActivityAt\"")
        val store = buildStore()
        val states = CopyOnWriteArrayList<ThreadUiState?>()
        buildSignallingScope().launch { observeThreadState(store, "s1", flowOf(emptySet())).collect { states += it } }
        store.start()
        val socket = acceptHello(controller)
        awaitSubscriptions(socket, setOf("session", "assistant", "runner")).values.forEach { socket.send(buildChunk(it, NOTHING_CHANGED)) }
        assertEquals(null, awaitValue { states.lastOrNull() }.seenThrough)

        // s1 is archived elsewhere as the mark is made: the lists the store reads again after
        // the answer no longer hold it, and its own read is held back.
        s1Listed = false
        val outcome = checkNotNull(store.markUnread(checkNotNull(store.sessions.value?.find { it.id == "s1" })))
        awaitValue { outcome.takeIf { it.isCompleted } }
        socket.send(buildChunk(awaitSubscriptions(socket, setOf("session")).getValue("session"), NOTHING_CHANGED))
        awaitValue { controller.httpTargets.find { it == "/api/v1/sessions/s1" } }
        testScheduler.runCurrent()
        assertEquals(Instant.parse(AT), states.last()?.seenThrough)

        // The own read retires the change in the step that stores it.
        s1ReadReleased.countDown()
        awaitValue { states.lastOrNull()?.takeIf { it.title == "Renamed s1" } }
        val sinceMark = states.filterNotNull().dropWhile { it.seenThrough == null }
        assertEquals(emptyList(), sinceMark.filter { it.title == "Thread s1" && it.seenThrough == null })
    }

    @Test
    fun `draws a Request that opens on a listed thread only with the badge that counts it`() = runTest {
        transcriptReleased.countDown()
        val store = buildStore()
        val states = CopyOnWriteArrayList<ThreadUiState?>()
        buildSignallingScope().launch { observeThreadState(store, "s1", flowOf(emptySet())).collect { states += it } }
        store.start()
        val socket = acceptHello(controller)
        val listSubscriptions = awaitSubscriptions(socket, setOf("session", "assistant", "runner"))
        listSubscriptions.values.forEach { socket.send(buildChunk(it, NOTHING_CHANGED)) }
        assertEquals(0, awaitValue { states.lastOrNull() }.waitingCount)

        // s1 opens a Request: the lists, read again, hold it waiting.
        s1Waiting = true
        socket.send(buildChunk(listSubscriptions.getValue("session"), NOTHING_CHANGED))
        awaitValue { states.lastOrNull()?.takeIf { it.openRequest != null } }
        testScheduler.runCurrent()

        assertEquals(listOf(null to 0, "q-push" to 1), states.filterNotNull().map { it.openRequest?.requestId to it.waitingCount }.distinct())
    }

    @Test
    fun `marks the session seen only once the screen draws it, 250 ms after`() = runViewModelTest {
        transcriptReleased.countDown()
        val client = startClient()
        val viewModel = ThreadViewModel(MutableStateFlow(client), "s1", buildSignallingDispatcher()).also { startedViewModel = it }
        backgroundScope.launch { viewModel.state.collect {} }
        viewModel.startMarkingSeen()
        val socket = acceptHello(controller)
        val listSubscriptions = awaitSubscriptions(socket, setOf("session", "assistant", "runner"))
        // s1 is read, then the assistants and projects, but not the runners, so the screen stays blank.
        socket.send(buildChunk(listSubscriptions.getValue("session"), NOTHING_CHANGED))
        awaitValue { client.store.sessions.value }
        socket.send(buildChunk(listSubscriptions.getValue("assistant"), NOTHING_CHANGED))
        awaitValue { client.store.assistants.value?.takeIf { client.store.projects.value != null } }
        advanceTime(1.seconds)
        assertEquals(null, viewModel.state.value)
        assertEquals(0, seenCallsStarted.get())

        socket.send(buildChunk(listSubscriptions.getValue("runner"), NOTHING_CHANGED))
        awaitValue { viewModel.state.value }
        advanceTime(250.milliseconds)

        assertEquals("""{"seenThroughAt":"2026-10-13T09:00:00Z"}""", awaitValue { seenBodies.peek() })
        assertEquals(1, seenCallsStarted.get())
    }

    /** The screen a latch test opens: its ViewModel and client, the socket and its session list subscription, the row that holds s1, and the visit's seen job. */
    private class OpenScreen(
        val viewModel: ThreadViewModel,
        val client: ControllerClient,
        val socket: MockController.ServerSocket,
        val sessionSubscription: String,
        val row: GroupRow,
        val visit: Job,
    )

    /** Opens s1, seen through the end of its last turn at [AT], on screen and in front. */
    private fun TestScope.openSeenScreen(): OpenScreen {
        transcriptReleased.countDown()
        s1Json = buildS1Json(lastTurnEndedAt = AT, seenThroughAt = AT)
        val client = startClient()
        val viewModel = ThreadViewModel(MutableStateFlow(client), "s1", buildSignallingDispatcher()).also { startedViewModel = it }
        backgroundScope.launch { viewModel.state.collect {} }
        val visit = viewModel.startMarkingSeen()
        val socket = acceptHello(controller)
        val subscriptions = awaitSubscriptions(socket, setOf("session", "assistant", "runner"))
        subscriptions.values.forEach { socket.send(buildChunk(it, NOTHING_CHANGED)) }
        val row = checkNotNull(awaitValue { viewModel.state.value }.row)
        return OpenScreen(viewModel, client, socket, subscriptions.getValue("session"), row, visit)
    }

    /** Asks for a seen write behind every write asked for so far, and checks that it is the first the controller receives. */
    private fun TestScope.assertNothingWrittenBefore(client: ControllerClient, release: () -> Unit = {}) {
        client.store.markSeen("s1", Instant.parse("2026-10-13T08:00:00Z"))
        release()
        assertEquals("""{"seenThroughAt":"2026-10-13T08:00:00Z"}""", awaitValue { seenBodies.poll() })
    }

    @Test
    fun `marks nothing seen for the rest of the visit once the menu marks the session unread, and the next visit marks it seen`() = runViewModelTest {
        s1UnreadRefused = false
        val screen = openSeenScreen()

        // The controller holds the mark from here on, so every read after it brings s1 back unread.
        s1Json = buildS1Json(lastTurnEndedAt = AT, seenThroughAt = "2026-10-13T08:59:59.999Z")
        screen.viewModel.takeAction(screen.row, RowAction.MarkUnread("s1"))
        awaitValue { screen.viewModel.state.value?.takeIf { it.seenThrough == Instant.parse(AT) } }
        advanceTime(1.seconds)
        assertNothingWrittenBefore(screen.client)

        // The screen closes, or another opens over it, and the session is opened again.
        screen.visit.cancel()
        screen.viewModel.endVisit()
        screen.viewModel.startMarkingSeen()
        advanceTime(250.milliseconds)

        assertEquals("""{"seenThroughAt":"2026-10-13T09:00:00Z"}""", awaitValue { seenBodies.poll() })
    }

    @Test
    fun `a second mark while the first is on its way sends nothing and leaves the latch`() = runViewModelTest {
        val screen = openSeenScreen()

        // The first mark's answer is held back, so the second finds it pending.
        screen.viewModel.takeAction(screen.row, RowAction.MarkUnread("s1"))
        screen.viewModel.takeAction(screen.row, RowAction.MarkUnread("s1"))
        awaitValue { screen.viewModel.state.value?.takeIf { it.seenThrough == Instant.parse(AT) } }
        advanceTime(1.seconds)

        // Every write waits behind the held mark, which is let through once this one is asked for.
        assertNothingWrittenBefore(screen.client) { unreadRefusalReleased.countDown() }
        assertEquals(1, controller.httpTargets.count { it == "/api/v1/sessions/s1/unread" })
    }

    @Test
    fun `a refused mark ends the latch, and the turn that ended meanwhile is marked seen`() = runViewModelTest {
        val screen = openSeenScreen()
        screen.viewModel.takeAction(screen.row, RowAction.MarkUnread("s1"))
        awaitValue { screen.viewModel.state.value?.takeIf { it.seenThrough == Instant.parse(AT) } }

        // A turn ends while latched.
        s1Json = buildS1Json(lastTurnEndedAt = "2026-10-13T09:05:00Z", seenThroughAt = AT)
        screen.socket.send(buildChunk(screen.sessionSubscription, NOTHING_CHANGED))
        awaitValue { screen.viewModel.state.value?.takeIf { it.seenThrough == Instant.parse("2026-10-13T09:05:00Z") } }
        advanceTime(1.seconds)
        unreadRefusalReleased.countDown()

        // Each step waits one dwell, until the refusal has reached the screen and its point is written.
        assertEquals("""{"seenThroughAt":"2026-10-13T09:05:00Z"}""", awaitValue {
                advanceTime(250.milliseconds)
                seenBodies.poll()
            })
    }

    /**
     * Runs a ViewModel test as [runTest] does, and stops the ViewModel it started when [body]
     * ends. Its state runs on the test's virtual clock and ticks every minute, so [runTest], which
     * runs what is left after the body, would otherwise never finish.
     */
    private fun runViewModelTest(body: suspend TestScope.() -> Unit) = runTest {
        try {
            body()
        } finally {
            startedViewModel?.viewModelScope?.cancel()
        }
    }

    /**
     * Starts the client of a ViewModel test. The ViewModel and its state run on Main, on the
     * test's virtual clock; the client on its own threads. A seen write starts its call before markSeen
     * returns, so [seenCallsStarted] counts it at once.
     */
    private fun TestScope.startClient(): ControllerClient {
        Dispatchers.setMain(buildSignallingDispatcher())
        val httpClient = OkHttpClient.Builder()
            .eventListener(object : EventListener() {
                override fun callStart(call: Call) {
                    if (call.request().url.encodedPath.endsWith("/seen")) seenCallsStarted.incrementAndGet()
                }
            })
            .build()
        return ControllerClient(StoredCredentials(controller.origin.toString(), "user", "k1", "key-1"), httpClient, recommendSnackbarTimeout = { base, _ -> base }, log = {}).also { startedClient = it }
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
        val S1_WAITING_JSON = buildSessionJson("s1").replace(
            "\"openRequests\":[]",
            """"openRequests":[{"requestId":"q-push","itemId":"q-push","kind":"command_approval","detail":{"command":"git push"},"decisions":["allow","deny"]}]""",
        )
        const val NOTHING_CHANGED = """{"_tag":"invalidate","ids":[],"kind":"updated","conversationIds":{}}"""

        /** Returns s1 as the lists hold it, its last turn ended at [lastTurnEndedAt] and seen through [seenThroughAt]. */
        fun buildS1Json(lastTurnEndedAt: String, seenThroughAt: String) =
            buildSessionJson("s1").replace("\"lastActivityAt\"", "\"lastTurnEndedAt\":\"$lastTurnEndedAt\",\"seenThroughAt\":\"$seenThroughAt\",\"lastActivityAt\"")

        fun buildChunk(requestId: String, value: String) = """{"_tag":"Chunk","requestId":"$requestId","values":[$value]}"""
    }
}

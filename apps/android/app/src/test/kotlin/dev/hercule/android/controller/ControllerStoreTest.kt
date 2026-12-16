package dev.hercule.android.controller

import dev.hercule.android.wire.ConversationMessage
import dev.hercule.android.wire.ConversationSenderRole
import dev.hercule.android.wire.Invalidate
import dev.hercule.android.wire.InvalidateKind
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertNotSame
import kotlin.test.assertSame
import kotlin.time.Clock
import kotlin.time.Duration.Companion.days
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import mockwebserver3.MockResponse
import mockwebserver3.RecordedRequest
import okhttp3.Call
import okhttp3.Dispatcher
import okhttp3.EventListener
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Test

/** Tests what [ControllerStore] reads on each push, and how it merges what it reads. */
class ControllerStoreTest {
    private val controller = MockController(::respondHttp)

    // The assistants the controller lists. A test changes it to delete the assistant.
    @Volatile
    private var assistantsJson = ASSISTANT_JSON

    // The Threads and Agent sessions the controller lists. A test changes it to change s1.
    @Volatile
    private var sessionsJson = buildSessionJson("s1")

    // Replies to the next reads of conversation c1's current session, in order, each run on the
    // mock controller's thread so it can block. The default reply is session s9.
    private val c1SessionReplies = LinkedBlockingQueue<() -> String>()

    // How many times session s-old was read.
    private val sOldReads = AtomicInteger()

    // How many times session s1's transcript was read.
    private val s1TranscriptReads = AtomicInteger()

    // What happened to the seen marks session s1 was sent, in order: "sent <body>" when one
    // arrived, "answered <body>" when its reply went out.
    private val s1SeenEvents = LinkedBlockingQueue<String>()

    // Holds back the reply to s1's mark through 09:05 until a test lets it through.
    private val s1SeenReplyReleased = CountDownLatch(1)

    // The replies that take the place of the usual ones, by path. A test sets it to fail a read.
    @Volatile
    private var failingReplies: Map<String, MockResponse> = emptyMap()

    // When set, the controller holds its answers to reads of the Threads and Agent sessions until it opens.
    @Volatile
    private var sessionListHold: CountDownLatch? = null

    // When set, the controller answers the read of the live sessions with it.
    @Volatile
    private var liveSessionsRefusal: MockResponse? = null

    @After
    fun stopController() = controller.close()

    private fun respondHttp(request: RecordedRequest): MockResponse {
        val url = request.url
        failingReplies[url.encodedPath]?.let { return it }
        if (url.queryParameter("status") != null) liveSessionsRefusal?.let { return it }
        when (url.encodedPath) {
            "/api/v1/sessions/s-gone" ->
                return MockResponse.Builder().code(404).body("""{"error":{"code":"not_found","message":"No such session."}}""").build()
            "/api/v1/sessions/s-broken", "/api/v1/sessions/s-broken/seen" ->
                return MockResponse.Builder().code(500).body("""{"error":{"code":"internal","message":"The controller failed."}}""").build()
            "/api/v1/sessions/s1/seen" -> {
                val body = checkNotNull(request.body).utf8()
                s1SeenEvents += "sent $body"
                if ("09:05" in body) s1SeenReplyReleased.await(5, TimeUnit.SECONDS)
                s1SeenEvents += "answered $body"
                return MockResponse.Builder().body(body).build()
            }
        }
        val body = when {
            url.encodedPath == "/api/v1/sessions/s7" -> buildSessionJson("s7")
            url.encodedPath == "/api/v1/sessions/s8" -> buildSessionJson("s8")
            url.encodedPath == "/api/v1/sessions/s-old" -> buildSessionJson("s-old").replace("Thread s-old", "Old thread ${sOldReads.incrementAndGet()}")
            url.encodedPath == "/api/v1/assistants" -> """{"items":[$assistantsJson]}"""
            url.encodedPath == "/api/v1/sessions" && url.queryParameter("conversationId") == "c1" ->
                c1SessionReplies.poll()?.invoke() ?: buildSessionPage("s9")
            // The live sessions: a workflow step's session, numbered by how many times they were read.
            url.encodedPath == "/api/v1/sessions" && url.queryParameter("status") != null ->
                """{"items":[${buildSessionJson("s-step-${controller.httpTargets.count { "status=" in it }}")}]}"""
            url.encodedPath == "/api/v1/sessions" -> {
                sessionListHold?.await(5, TimeUnit.SECONDS)
                """{"items":[$sessionsJson]}"""
            }
            url.encodedPath == "/api/v1/sessions/s1/transcript" -> {
                s1TranscriptReads.incrementAndGet()
                """{"items":[{"position":1,"at":"$AT","event":{"_tag":"turn.started","turnId":"t1"}}]}"""
            }
            else -> """{"items":[]}"""
        }
        return MockResponse.Builder().body(body).build()
    }

    private fun TestScope.buildStore(api: ControllerApi = controller.buildApi(), log: (String) -> Unit = {}): ControllerStore {
        val scope = buildSignallingScope()
        val live = LiveConnection(api, OkHttpClient(), scope, testScheduler.timeSource, random = { 0.0 })
        return ControllerStore(api, live, scope, log)
    }

    /** Takes [count] subscribe requests from [socket] and returns their request ids by topic. */
    private fun TestScope.awaitSubscriptions(socket: MockController.ServerSocket, count: Int): Map<String, String> =
        List(count) { awaitFrame(socket) }.associate { it["payload"]!!.jsonObject.readText("topic") to it.readText("id") }

    @Test
    fun `a sender's session is read once, however often it is asked for`() = runTest {
        val store = buildStore(buildSerialApi())
        store.readSenderSession("s7")
        store.readSenderSession("s7")
        awaitValue { store.senderSessions.value["s7"] }
        store.readSenderSession("s7")
        awaitReadOfS8(store)

        assertEquals(listOf("/api/v1/sessions/s7", "/api/v1/sessions/s8"), controller.httpTargets.toList())
    }

    @Test
    fun `a sender's session that cannot be read is held as null and not read again`() = runTest {
        val store = buildStore(buildSerialApi())
        store.readSenderSession("s-gone")
        store.readSenderSession("s-broken")
        awaitValue { store.senderSessions.value.takeIf { "s-gone" in it && "s-broken" in it } }
        store.readSenderSession("s-gone")
        store.readSenderSession("s-broken")
        awaitReadOfS8(store)

        assertEquals(null, store.senderSessions.value["s-gone"])
        assertEquals(null, store.senderSessions.value["s-broken"])
        assertEquals(listOf("/api/v1/sessions/s-broken", "/api/v1/sessions/s-gone", "/api/v1/sessions/s8"), controller.httpTargets.toList().sorted())
    }

    /**
     * Returns an API that sends one request at a time, in the order they were made, so that a
     * request made before another reaches the controller first.
     */
    private fun buildSerialApi(): ControllerApi =
        controller.buildApi(OkHttpClient.Builder().dispatcher(Dispatcher().apply { maxRequests = 1 }).build())

    /**
     * Reads sender s8 and waits for its answer. With [buildSerialApi], a read asked for before it
     * would have reached the controller by then, so a test can check that no such read was made.
     */
    private fun TestScope.awaitReadOfS8(store: ControllerStore) {
        store.readSenderSession("s8")
        awaitValue { store.senderSessions.value["s8"] }
    }

    @Test
    fun `a seen mark asked for while one is being written goes out once that one is answered`() = runTest {
        val callsStarted = AtomicInteger()
        val countingClient = OkHttpClient.Builder()
            .eventListener(object : EventListener() {
                override fun callStart(call: Call) {
                    callsStarted.incrementAndGet()
                }
            })
            .build()
        val store = buildStore(controller.buildApi(countingClient))
        store.markSeen("s1", Instant.parse("2026-10-13T09:05:00Z"))
        store.markSeen("s1", Instant.parse("2026-10-13T09:10:00Z"))
        awaitValue { controller.httpTargets.peek() }
        // The first reply is held, so the second write has not started a call.
        assertEquals(1, callsStarted.get())
        s1SeenReplyReleased.countDown()

        assertEquals(
            listOf(
                """sent {"seenThroughAt":"2026-10-13T09:05:00Z"}""",
                """answered {"seenThroughAt":"2026-10-13T09:05:00Z"}""",
                """sent {"seenThroughAt":"2026-10-13T09:10:00Z"}""",
                """answered {"seenThroughAt":"2026-10-13T09:10:00Z"}""",
            ),
            awaitValue { s1SeenEvents.toList().takeIf { it.size == 4 } },
        )
    }

    @Test
    fun `a seen mark that fails is not written again by itself`() = runTest {
        val store = buildStore()
        store.markSeen("s-broken", Instant.parse("2026-10-13T09:10:00Z"))
        store.markSeen("s1", Instant.parse("2026-10-13T09:10:00Z"))
        // The writes run one at a time, so a retry of the failed one would come before s1's.
        awaitValue { s1SeenEvents.toList().takeIf { it.size == 2 } }

        assertEquals(listOf("/api/v1/sessions/s-broken/seen", "/api/v1/sessions/s1/seen"), controller.httpTargets.toList())
    }

    @Test
    fun `reads the Threads and Agent sessions with one Done cutoff, 14 days before the first read`() = runTest {
        val before = Clock.System.now()
        val store = buildStore()
        store.start()
        val socket = acceptHello(controller)
        val session = awaitSubscriptions(socket, count = 3).getValue("session")
        fun awaitDoneSince(): Instant {
            val target = awaitValue { controller.httpTargets.poll()?.takeIf { "kind=thread" in it } }
            assertEquals(true, "kind=agent" in target && "archived=false" in target, target)
            return Instant.parse(checkNotNull("http://controller$target".toHttpUrl().queryParameter("doneSince")))
        }

        socket.send(buildChunk(session, NOTHING_CHANGED))
        val first = awaitDoneSince()
        val after = Clock.System.now()
        socket.send(buildChunk(session, NOTHING_CHANGED))
        val second = awaitDoneSince()

        assertEquals(true, first in (before - 14.days)..(after - 14.days), "$first")
        assertEquals(first, second)
    }

    /**
     * Starts [store], collects its presentation, and returns the controller's socket and the
     * request ids of the store's subscriptions by topic. Projects are read when the connection
     * comes up; the sessions and the runners on the first push of their topic.
     */
    private fun TestScope.startPresentation(store: ControllerStore): Pair<MockController.ServerSocket, Map<String, String>> {
        backgroundScope.launch { store.presentation.collect {} }
        store.start()
        val socket = acceptHello(controller)
        return socket to awaitSubscriptions(socket, count = 3)
    }

    @Test
    fun `the presentation is prepared once the sessions, projects and runners are all read`() = runTest {
        val store = buildStore()
        val (socket, requestIds) = startPresentation(store)
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))
        awaitValue { store.sessions.value }
        awaitValue { store.projects.value }
        testScheduler.runCurrent()
        assertEquals(null, store.presentation.value)

        socket.send(buildChunk(requestIds.getValue("runner"), NOTHING_CHANGED))

        val presentation = awaitValue { store.presentation.value }
        assertEquals(listOf("s1"), presentation.sessions.map { it.id })
        assertEquals(listOf("s1"), presentation.groupRows.map { it.leadId })
    }

    @Test
    fun `a first read that fails says why and is logged without details, and a retry reads it again`() = runTest {
        failingReplies = mapOf(
            "/api/v1/sessions" to MockResponse.Builder().code(400)
                .body("""{"error":{"code":"validation","message":"The query string is not valid.","details":{"issues":[{"path":["doneSince"],"message":"private detail"}]}}}""")
                .build(),
            "/api/v1/projects" to MockResponse.Builder().code(503).body("not json").build(),
        )
        val logged = CopyOnWriteArrayList<String>()
        val store = buildStore(log = logged::add)
        val (socket, requestIds) = startPresentation(store)
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))

        val failures = awaitValue { store.readFailures.value.takeIf { it.size == 2 } }
        assertEquals(
            mapOf(
                StoreList.Projects to "The controller answered HTTP 503 without an error body.",
                StoreList.Sessions to "The query string is not valid.",
            ),
            failures,
        )
        assertEquals(
            setOf(
                "Reading the projects failed: internal: The controller answered HTTP 503 without an error body.",
                "Reading the sessions failed: validation: The query string is not valid.",
            ),
            logged.toSet(),
        )
        assertEquals(null, store.sessions.value)
        assertEquals(null, store.projects.value)

        failingReplies = emptyMap()
        store.retryFailedReads()

        assertEquals(listOf("s1"), awaitValue { store.sessions.value }.map { it.id })
        awaitValue { store.projects.value }
        assertEquals(emptyMap(), store.readFailures.value)
    }

    @Test
    fun `reads the live sessions only while a screen collects them, once per session push and once on its return`() = runTest {
        val store = buildStore()
        val (socket, requestIds) = startPresentation(store)
        fun liveReads() = controller.httpTargets.count { "status=" in it }
        // A push decides at once whether it reads the live sessions, before it reads the list,
        // so once the list is read the push has made every read it is going to make.
        fun pushSession(listReads: Int) {
            socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))
            awaitValue { controller.httpTargets.count { "kind=thread" in it }.takeIf { it == listReads } }
        }
        pushSession(listReads = 1)
        assertEquals(0, liveReads())

        // The Office comes on screen and reads them for the push it missed.
        val office = backgroundScope.launch { store.liveSessions.collect {} }
        assertEquals(listOf("s-step-1"), awaitValue { store.liveSessions.value }.map { it.id })
        pushSession(listReads = 2)
        awaitValue { store.liveSessions.value?.takeIf { it.single().id == "s-step-2" } }

        // The Office leaves: a push reads only the list.
        office.cancel()
        testScheduler.runCurrent()
        pushSession(listReads = 3)
        assertEquals(2, liveReads())

        // The Office comes back and reads them for the push it missed.
        backgroundScope.launch { store.liveSessions.collect {} }
        awaitValue { store.liveSessions.value?.takeIf { it.single().id == "s-step-3" } }
        assertEquals(3, liveReads())
    }

    @Test
    fun `a counts-only session push reads nothing and moves the last activity of the sessions held forward`() = runTest {
        val store = buildStore()
        val (socket, requestIds) = startPresentation(store)
        backgroundScope.launch { store.liveSessions.collect {} }
        socket.send(buildChunk(requestIds.getValue("assistant"), NOTHING_CHANGED))
        awaitValue { store.currentAssistantSessions.value["a1"] }
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))
        // The assistants push and the session push each read c1's current session.
        awaitValue { controller.httpTargets.count { "conversationId=c1" in it }.takeIf { it == 2 } }
        awaitValue { controller.httpTargets.count { "status=" in it }.takeIf { it == 1 } }
        awaitValue { store.sessions.value }
        val reads = controller.httpTargets.size
        fun s1Activity() = store.sessions.value!!.single().lastActivityAt.toString()
        fun s9Activity() = store.currentAssistantSessions.value["a1"]!!.lastActivityAt.toString()

        pushCountsOnly(socket, requestIds, "s1" to "09:00:05", "s9" to "09:00:06")
        awaitValue { s1Activity().takeIf { it == "2026-10-13T09:00:05Z" } }
        awaitValue { s9Activity().takeIf { it == "2026-10-13T09:00:06Z" } }
        // A push carrying an older time leaves the held one, and the push after it shows it was handled.
        pushCountsOnly(socket, requestIds, "s1" to "09:00:01")
        pushCountsOnly(socket, requestIds, "s9" to "09:00:07")
        awaitValue { s9Activity().takeIf { it == "2026-10-13T09:00:07Z" } }

        assertEquals("2026-10-13T09:00:05Z", s1Activity())
        assertEquals(reads, controller.httpTargets.size)
    }

    @Test
    fun `the same change from an older controller, unmarked, reads the list, the live sessions and every assistant's session`() = runTest {
        val store = buildStore()
        val (socket, requestIds) = startPresentation(store)
        backgroundScope.launch { store.liveSessions.collect {} }
        socket.send(buildChunk(requestIds.getValue("assistant"), NOTHING_CHANGED))
        awaitValue { store.currentAssistantSessions.value["a1"] }
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))
        awaitValue { controller.httpTargets.count { "conversationId=c1" in it }.takeIf { it == 2 } }
        awaitValue { controller.httpTargets.count { "status=" in it }.takeIf { it == 1 } }
        sessionsJson = buildSessionJson("s1").replace("2026-10-13T09:00:00Z\"}", "2026-10-13T09:00:05Z\"}")

        socket.send(buildChunk(requestIds.getValue("session"), S1_CHANGED))

        awaitValue { store.sessions.value?.single()?.lastActivityAt?.takeIf { it.toString() == "2026-10-13T09:00:05Z" } }
        awaitValue { controller.httpTargets.count { "status=" in it }.takeIf { it == 2 } }
        // s1 is in no conversation, so the push names no assistant's session.
        assertEquals(2, controller.httpTargets.count { "conversationId=c1" in it })
    }

    @Test
    fun `counts-only pushes that queue behind a read are written once it lands, and one that comes with another change reads again`() = runTest {
        val store = buildStore()
        val (socket, requestIds) = startPresentation(store)
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))
        awaitValue { store.sessions.value }
        fun listReads() = controller.httpTargets.count { "kind=thread" in it }
        fun s1() = store.sessions.value!!.single()

        // The controller holds the second read of the list while two counts-only pushes arrive.
        val hold = CountDownLatch(1)
        sessionListHold = hold
        sessionsJson = buildSessionJson("s1").replace("Thread s1", "Renamed")
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))
        awaitValue { listReads().takeIf { it == 2 } }
        pushCountsOnly(socket, requestIds, "s1" to "09:00:05")
        pushCountsOnly(socket, requestIds, "s1" to "09:00:04")
        sessionListHold = null
        hold.countDown()
        awaitValue { s1().takeIf { it.title == "Renamed" && it.lastActivityAt.toString() == "2026-10-13T09:00:05Z" } }
        pushCountsOnly(socket, requestIds, "s1" to "09:00:06")
        awaitValue { s1().lastActivityAt.takeIf { it.toString() == "2026-10-13T09:00:06Z" } }
        assertEquals(2, listReads())

        // A counts-only push and a title change, however they merge, read the list again.
        sessionsJson = buildSessionJson("s1").replace("Thread s1", "Renamed again").replace("2026-10-13T09:00:00Z\"}", "2026-10-13T09:00:07Z\"}")
        pushCountsOnly(socket, requestIds, "s1" to "09:00:07")
        socket.send(buildChunk(requestIds.getValue("session"), S1_CHANGED))

        val s1 = awaitValue { s1().takeIf { it.title == "Renamed again" } }
        assertEquals("2026-10-13T09:00:07Z", s1.lastActivityAt.toString())
    }

    @Test
    fun `a counts-only push that arrives while an assistant's current session is read is laid over that read`() = runTest {
        val store = buildStore()
        val (socket, requestIds) = startPresentation(store)
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))
        awaitValue { store.sessions.value }
        fun s9Activity() = store.currentAssistantSessions.value["a1"]?.lastActivityAt?.toString()
        // Holds a read of c1's current session, answered with s9 as it was at 09:00:00.
        fun holdNextRead(): CountDownLatch {
            val release = CountDownLatch(1)
            c1SessionReplies += {
                release.await(5, TimeUnit.SECONDS)
                buildSessionPage("s9")
            }
            return release
        }

        // The assistants are read after the first session push, so a1 has no session held while its first read runs.
        val first = holdNextRead()
        socket.send(buildChunk(requestIds.getValue("assistant"), NOTHING_CHANGED))
        awaitValue { controller.httpTargets.firstOrNull { "conversationId=c1" in it } }
        pushCountsOnly(socket, requestIds, "s9" to "09:00:06")
        // The session pushes are handled in order, so once s1's time shows, s9's push was handled.
        pushCountsOnly(socket, requestIds, "s1" to "09:00:05")
        awaitValue { store.sessions.value!!.single().lastActivityAt.takeIf { it.toString() == "2026-10-13T09:00:05Z" } }
        first.countDown()
        assertEquals("2026-10-13T09:00:06Z", awaitValue { s9Activity() })

        // A read of the session a1 already holds, answered with an older time, does not take its time back.
        val second = holdNextRead()
        socket.send(buildChunk(requestIds.getValue("session"), S9_IN_C1_CHANGED))
        awaitValue { controller.httpTargets.count { "conversationId=c1" in it }.takeIf { it == 2 } }
        second.countDown()
        pushCountsOnly(socket, requestIds, "s1" to "09:00:08")
        awaitValue { store.sessions.value!!.single().lastActivityAt.takeIf { it.toString() == "2026-10-13T09:00:08Z" } }
        assertEquals("2026-10-13T09:00:06Z", s9Activity())
        // And a later read that answers with another session replaces s9, time and all.
        c1SessionReplies += { buildSessionPage("s-next") }
        socket.send(buildChunk(requestIds.getValue("session"), S9_IN_C1_CHANGED))
        val next = awaitValue { store.currentAssistantSessions.value["a1"]?.takeIf { it.id == "s-next" } }
        assertEquals("2026-10-13T09:00:00Z", next.lastActivityAt.toString())
    }

    /** Sends a counts-only `session` push for threads in no conversation, or s9 in c1, with each one's new last activity on 13 October. */
    private fun pushCountsOnly(socket: MockController.ServerSocket, requestIds: Map<String, String>, vararg activity: Pair<String, String>) {
        val conversations = activity.joinToString(",") { (id) -> "\"$id\":${if (id == "s9") "\"c1\"" else "null"}" }
        val times = activity.joinToString(",") { (id, time) -> "\"$id\":\"2026-10-13T$time.000Z\"" }
        val ids = activity.joinToString(",") { (id) -> "\"$id\"" }
        socket.send(
            buildChunk(
                requestIds.getValue("session"),
                """{"_tag":"invalidate","ids":[$ids],"kind":"updated","conversationIds":{$conversations},"countsOnly":true,"lastActivityAt":{$times}}""",
            ),
        )
    }

    @Test
    fun `a failed read of the live sessions says why, and Retry reads them again`() = runTest {
        liveSessionsRefusal = MockResponse.Builder().code(503).body("""{"error":{"code":"internal","message":"The controller is busy."}}""").build()
        val store = buildStore()
        val (socket, requestIds) = startPresentation(store)
        backgroundScope.launch { store.liveSessions.collect {} }
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))

        assertEquals("The controller is busy.", awaitValue { store.readFailures.value[StoreList.LiveSessions] })

        liveSessionsRefusal = null
        store.retryFailedReads()
        assertEquals(1, awaitValue { store.liveSessions.value }.size)
        assertEquals(null, store.readFailures.value[StoreList.LiveSessions])
    }

    @Test
    fun `a list whose read fails after it was read keeps what it held`() = runTest {
        val store = buildStore()
        val (socket, requestIds) = startPresentation(store)
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))
        awaitValue { store.sessions.value }

        failingReplies = mapOf("/api/v1/sessions" to MockResponse.Builder().code(500).body("""{"error":{"code":"internal","message":"The controller failed."}}""").build())
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))

        awaitValue { store.readFailures.value[StoreList.Sessions] }
        assertEquals(listOf("s1"), store.sessions.value!!.map { it.id })
    }

    @Test
    fun `an answer that does not decode is logged without any of its text`() = runTest {
        failingReplies = mapOf("/api/v1/runners" to MockResponse.Builder().body("""{"items":"token-1234"}""").build())
        val logged = CopyOnWriteArrayList<String>()
        val store = buildStore(log = logged::add)
        val (socket, requestIds) = startPresentation(store)
        socket.send(buildChunk(requestIds.getValue("runner"), NOTHING_CHANGED))

        assertEquals(
            "The controller's answer could not be read. Updating the app may help.",
            awaitValue { store.readFailures.value[StoreList.Runners] },
        )
        val line = logged.single()
        assertEquals(true, line.startsWith("Reading the runners failed: ") && "token-1234" !in line, line)
    }

    @Test
    fun `a session push whose re-read finds the same list leaves the same presentation`() = runTest {
        val store = buildStore()
        val (socket, requestIds) = startPresentation(store)
        socket.send(buildChunk(requestIds.getValue("runner"), NOTHING_CHANGED))
        fun pushSession(reads: Int) {
            socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))
            awaitValue { controller.httpTargets.count { "kind=thread" in it }.takeIf { it == reads } }
        }
        pushSession(reads = 1)
        val first = awaitValue { store.presentation.value }

        pushSession(reads = 2)
        // The store handles one session push at a time, so the third read starts only after the
        // second one's list has been stored.
        pushSession(reads = 3)
        testScheduler.runCurrent()

        assertSame(first, store.presentation.value)
    }

    @Test
    fun `a session push whose re-read finds a changed session prepares a new presentation`() = runTest {
        val store = buildStore()
        val (socket, requestIds) = startPresentation(store)
        socket.send(buildChunk(requestIds.getValue("runner"), NOTHING_CHANGED))
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))
        awaitValue { store.presentation.value }

        sessionsJson = buildSessionJson("s1").replace("Thread s1", "Renamed")
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))

        val renamed = awaitValue { store.presentation.value?.takeIf { it.sessions.single().title == "Renamed" } }
        assertEquals("Renamed", renamed.groupRows.single().title)
    }

    @Test
    fun `an observed session is read again on a push that names it, and not on one that names another`() = runTest {
        val store = buildStore()
        val observed = mutableListOf<String?>()
        backgroundScope.launch { store.observeSession("s-old").collect { observed += it?.title } }
        store.start()
        val socket = acceptHello(controller)
        // The store and the observed session each subscribe to the session topic.
        val sessionSubscriptions = List(4) { awaitFrame(socket) }
            .filter { it["payload"]!!.jsonObject.readText("topic") == "session" }
            .map { it.readText("id") }
        fun push(value: String) = sessionSubscriptions.forEach { socket.send(buildChunk(it, value)) }
        push(NOTHING_CHANGED)
        awaitValue { observed.lastOrNull()?.takeIf { it == "Old thread 1" } }

        push("""{"_tag":"invalidate","ids":["s1"],"kind":"updated","conversationIds":{"s1":null}}""")
        push("""{"_tag":"invalidate","ids":["s-old"],"kind":"updated","conversationIds":{"s-old":null}}""")

        awaitValue { observed.lastOrNull()?.takeIf { it == "Old thread 2" } }
        assertEquals(2, sOldReads.get())

        // A counts-only push names a record that changed, so it reads that record too.
        push("""{"_tag":"invalidate","ids":["s-old"],"kind":"updated","conversationIds":{"s-old":null},"countsOnly":true,"lastActivityAt":{"s-old":"2026-10-13T09:00:05.000Z"}}""")
        assertEquals("Old thread 3", awaitValue { observed.lastOrNull()?.takeIf { it == "Old thread 3" } })
    }

    @Test
    fun `a session push for an assistant's conversation reads that assistant's session, not the threads`() = runTest {
        val store = buildStore()
        store.start()
        val socket = acceptHello(controller)
        val requestIds = awaitSubscriptions(socket, count = 3)
        socket.send(buildChunk(requestIds.getValue("assistant"), """{"_tag":"invalidate","ids":[],"kind":"updated"}"""))
        awaitValue { store.currentAssistantSessions.value["a1"] }
        socket.send(buildChunk(requestIds.getValue("session"), """{"_tag":"invalidate","ids":[],"kind":"updated","conversationIds":{}}"""))
        awaitValue { store.sessions.value }
        // Waits for the first push's last read, the assistant's session, before clearing.
        awaitValue { controller.httpTargets.toList().takeIf { targets -> targets.count { "conversationId" in it } == 2 } }
        controller.httpTargets.clear()

        socket.send(
            buildChunk(requestIds.getValue("session"), """{"_tag":"invalidate","ids":["s9"],"kind":"updated","conversationIds":{"s9":"c1"}}"""),
        )

        val target = awaitValue { controller.httpTargets.poll() }
        assertEquals("/api/v1/sessions", target.substringBefore('?'))
        assertEquals(true, "conversationId=c1" in target, target)
        assertEquals(listOf("s1"), store.sessions.value!!.map { it.id })
    }

    @Test
    fun `a slow read of an assistant's session never overwrites a newer one`() = runTest {
        val release = CountDownLatch(1)
        c1SessionReplies += {
            release.await(5, TimeUnit.SECONDS)
            buildSessionPage("s-old")
        }
        c1SessionReplies += { buildSessionPage("s-new") }
        val store = buildStore()
        store.start()
        val socket = acceptHello(controller)
        val requestIds = awaitSubscriptions(socket, count = 3)

        // The assistants push starts the first read of c1's session, which the controller holds.
        socket.send(buildChunk(requestIds.getValue("assistant"), NOTHING_CHANGED))
        awaitValue { controller.httpTargets.firstOrNull { "conversationId=c1" in it } }
        // A session push reads c1's session again, and this second read answers first.
        socket.send(buildChunk(requestIds.getValue("session"), S9_IN_C1_CHANGED))
        awaitValue { store.currentAssistantSessions.value["a1"]?.takeIf { it.id == "s-new" } }

        release.countDown()
        // The store handles one assistants push at a time, so the list is read again only
        // after the held read has answered and been handled.
        socket.send(buildChunk(requestIds.getValue("assistant"), NOTHING_CHANGED))
        awaitValue { controller.httpTargets.count { it.startsWith("/api/v1/assistants") }.takeIf { it == 2 } }

        assertEquals("s-new", store.currentAssistantSessions.value["a1"]?.id)
    }

    @Test
    fun `a read that answers after its assistant was deleted does not bring the assistant back`() = runTest {
        val store = buildStore()
        store.start()
        val socket = acceptHello(controller)
        val requestIds = awaitSubscriptions(socket, count = 3)
        socket.send(buildChunk(requestIds.getValue("assistant"), NOTHING_CHANGED))
        awaitValue { store.currentAssistantSessions.value["a1"] }

        val release = CountDownLatch(1)
        c1SessionReplies += {
            release.await(5, TimeUnit.SECONDS)
            buildSessionPage("s9")
        }
        socket.send(buildChunk(requestIds.getValue("session"), S9_IN_C1_CHANGED))
        awaitValue { controller.httpTargets.count { "conversationId=c1" in it }.takeIf { it == 2 } }
        assistantsJson = ""
        socket.send(buildChunk(requestIds.getValue("assistant"), NOTHING_CHANGED))
        awaitValue { store.assistants.value?.takeIf { it.isEmpty() } }

        release.countDown()
        // The store handles one session push at a time, so this push reads the threads only
        // after the held read has answered and been handled.
        socket.send(buildChunk(requestIds.getValue("session"), NOTHING_CHANGED))
        awaitValue { controller.httpTargets.firstOrNull { it.startsWith("/api/v1/sessions") && "conversationId" !in it } }

        assertEquals(emptyMap(), store.currentAssistantSessions.value)
    }

    @Test
    fun `a session push with an id missing from its conversations reads every assistant's session`() = runTest {
        val store = buildStore()
        store.start()
        val socket = acceptHello(controller)
        val requestIds = awaitSubscriptions(socket, count = 3)
        socket.send(buildChunk(requestIds.getValue("assistant"), NOTHING_CHANGED))
        awaitValue { store.currentAssistantSessions.value["a1"] }

        // s7 is not in conversationIds, so its conversation is unknown and could be c1.
        socket.send(
            buildChunk(requestIds.getValue("session"), """{"_tag":"invalidate","ids":["s7"],"kind":"updated","conversationIds":{}}"""),
        )

        val target = awaitValue { controller.httpTargets.filter { "conversationId=c1" in it }.getOrNull(1) }
        assertEquals("/api/v1/sessions", target.substringBefore('?'))
    }

    @Test
    fun `forgets a transcript nobody has collected for 5 s, so the next call starts afresh`() = runTest {
        val store = buildStore()
        val first = store.observeTranscript("s1")
        val collection = backgroundScope.launch { first.collect {} }
        awaitValue { first.value }

        collection.cancel()
        advanceTime(5.seconds)

        assertNotSame(first, store.observeTranscript("s1"))
    }

    @Test
    fun `a forgotten transcript stays stopped, so a late collector of it reads nothing again`() = runTest {
        val store = buildStore(buildSerialApi())
        val first = store.observeTranscript("s1")
        val collection = backgroundScope.launch { first.collect {} }
        awaitValue { first.value }
        collection.cancel()
        advanceTime(5.seconds)

        val late = backgroundScope.launch { first.collect {} }
        // Runs the late collector until it waits, so a read it started is asked for before s8's.
        testScheduler.runCurrent()
        awaitReadOfS8(store)
        late.cancel()

        assertEquals(1, s1TranscriptReads.get())
    }

    @Test
    fun `a thread's transcript streams a reply's tail until the row that holds its text lands`() = runTest {
        val store = buildStore()
        val transcripts = mutableListOf<ThreadTranscript?>()
        backgroundScope.launch { store.observeTranscript("s1").collect { transcripts += it } }
        store.start()
        val socket = acceptHello(controller)
        val requestIds = awaitSubscriptions(socket, count = 5)
        val stream = requestIds.getValue("session:s1:stream")
        val tap = requestIds.getValue("session:s1:tap")

        socket.send(buildChunk(tap, """{"_tag":"delta","items":[{"turnId":"t1","itemId":"a1","streamKind":"assistant_text","delta":"Hello"}]}"""))
        awaitValue { transcripts.lastOrNull()?.takeIf { it.tails.isNotEmpty() } }
        assertEquals(mapOf("a1" to "Hello"), transcripts.last()!!.tails)

        socket.send(
            buildChunk(
                stream,
                """{"_tag":"delta","cursor":"2","items":[{"position":2,"at":"$AT","event":
                    {"_tag":"content.delta","turnId":"t1","itemId":"a1","streamKind":"assistant_text","delta":"Hello"}}]}""",
            ),
        )

        val latest = awaitValue { transcripts.lastOrNull()?.takeIf { it.rows.size == 2 } }
        assertEquals(listOf(1L, 2L), latest.rows.map { it.position })
        assertEquals(emptyMap(), latest.tails)
    }

    @Test
    fun `a thread keeps streaming a reply when a row arrives before the last taps it holds`() = runTest {
        val store = buildStore()
        val transcripts = mutableListOf<ThreadTranscript?>()
        backgroundScope.launch { store.observeTranscript("s1").collect { transcripts += it } }
        store.start()
        val socket = acceptHello(controller)
        val requestIds = awaitSubscriptions(socket, count = 5)
        val stream = requestIds.getValue("session:s1:stream")
        val tap = requestIds.getValue("session:s1:tap")
        fun buildTapItem(itemId: String, delta: String) =
            """{"_tag":"delta","items":[{"turnId":"t1","itemId":"$itemId","streamKind":"assistant_text","delta":"$delta"}]}"""

        socket.send(buildChunk(tap, buildTapItem("a1", "Hello")))
        awaitValue { transcripts.lastOrNull()?.takeIf { it.tails["a1"] == "Hello" } }
        // The controller held " world" and " and" until the tap's chunk was acknowledged, and
        // sent the row on the stream meanwhile.
        socket.send(
            buildChunk(
                stream,
                """{"_tag":"delta","cursor":"2","items":[{"position":2,"at":"$AT","event":
                    {"_tag":"content.delta","turnId":"t1","itemId":"a1","streamKind":"assistant_text","delta":"Hello world"}}]}""",
            ),
        )
        awaitValue { transcripts.lastOrNull()?.takeIf { it.rows.size == 2 } }
        socket.send(buildChunk(tap, buildTapItem("a1", " world") + "," + buildTapItem("a1", " and")))
        socket.send(buildChunk(tap, buildTapItem("a1", " more")))

        val latest = awaitValue { transcripts.lastOrNull()?.takeIf { it.tails["a1"] == " and more" } }
        assertEquals(listOf(1L, 2L), latest.rows.map { it.position })
    }

    private fun buildMessage(position: Long, text: String = "m$position") = ConversationMessage(
        id = "id$position",
        conversationId = "c1",
        containerKey = null,
        position = position,
        senderRole = ConversationSenderRole.Owner,
        senderLabel = "ada",
        text = text,
        sessionId = null,
        turnId = null,
        itemId = null,
        actor = "user",
        createdAt = Instant.parse(AT),
    )

    @Test
    fun `a merged invalidate that includes one naming nothing names nothing`() {
        val merged = mergeInvalidates(
            Invalidate(listOf("s1"), InvalidateKind.Created, mapOf("s1" to null)),
            Invalidate(emptyList(), InvalidateKind.Updated, emptyMap()),
        )

        assertEquals(emptyList(), merged.ids)
    }

    @Test
    fun `a merged invalidate names the ids and conversations of both`() {
        val merged = mergeInvalidates(
            Invalidate(listOf("s1"), InvalidateKind.Created, mapOf("s1" to null)),
            Invalidate(listOf("s2", "s1"), InvalidateKind.Updated, mapOf("s2" to "c1", "s1" to null)),
        )

        assertEquals(listOf("s1", "s2"), merged.ids)
        assertEquals(mapOf("s1" to null, "s2" to "c1"), merged.conversationIds)
    }

    @Test
    fun `a merged invalidate is counts-only only when both are`() {
        val counts = Invalidate(listOf("s1"), InvalidateKind.Updated, mapOf("s1" to null), countsOnly = true)
        val status = Invalidate(listOf("s2"), InvalidateKind.Updated, mapOf("s2" to null))

        assertEquals(true, mergeInvalidates(counts, counts.copy(ids = listOf("s2"))).countsOnly)
        assertEquals(false, mergeInvalidates(counts, status).countsOnly)
        assertEquals(false, mergeInvalidates(status, counts).countsOnly)
    }

    @Test
    fun `a merged counts-only invalidate carries the later last activity of each session`() {
        fun at(time: String) = Instant.parse("2026-10-13T$time")
        val first = Invalidate(listOf("s1", "s2"), InvalidateKind.Updated, countsOnly = true, lastActivityAt = mapOf("s1" to at("09:00:05Z"), "s2" to at("09:00:01Z")))
        val second = Invalidate(listOf("s1", "s3"), InvalidateKind.Updated, countsOnly = true, lastActivityAt = mapOf("s1" to at("09:00:04Z"), "s3" to at("09:00:02Z")))

        assertEquals(mapOf("s1" to at("09:00:05Z"), "s2" to at("09:00:01Z"), "s3" to at("09:00:02Z")), mergeInvalidates(first, second).lastActivityAt)
        assertEquals(null, mergeInvalidates(first, second.copy(countsOnly = false)).lastActivityAt)
    }

    @Test
    fun `merges the newest page into the held messages, oldest first, replacing a message by position`() {
        val held = listOf(buildMessage(1), buildMessage(2), buildMessage(3, "old"))

        val merged = mergeConversationMessages(held, listOf(buildMessage(4), buildMessage(3, "new")))

        assertEquals(listOf(1L, 2L, 3L, 4L), merged.map { it.position })
        assertEquals("new", merged[2].text)
    }

    @Test
    fun `drops the held messages when the newest page leaves a gap after them`() {
        val held = listOf(buildMessage(1), buildMessage(2))

        val merged = mergeConversationMessages(held, listOf(buildMessage(5), buildMessage(4)))

        assertEquals(listOf(4L, 5L), merged.map { it.position })
    }

    private companion object {
        const val AT = "2026-10-13T09:00:00Z"
        const val ASSISTANT_JSON = """{"id":"a1","name":"Ada","instanceId":"i1","permissionProfileId":"p1",
            "accessMode":"auto","model":null,"createdAt":"$AT","updatedAt":"$AT","reply":"turn-end",
            "mainConversationId":"c1"}"""

        const val NOTHING_CHANGED = """{"_tag":"invalidate","ids":[],"kind":"updated","conversationIds":{}}"""
        const val S1_CHANGED = """{"_tag":"invalidate","ids":["s1"],"kind":"updated","conversationIds":{"s1":null}}"""
        const val S9_IN_C1_CHANGED = """{"_tag":"invalidate","ids":["s9"],"kind":"updated","conversationIds":{"s9":"c1"}}"""

        fun buildChunk(requestId: String, value: String) = """{"_tag":"Chunk","requestId":"$requestId","values":[$value]}"""

        /** Builds a page of conversation c1's sessions that holds only the session [id]. */
        fun buildSessionPage(id: String) = """{"items":[${buildSessionJson(id, conversationId = "c1")}]}"""
    }
}

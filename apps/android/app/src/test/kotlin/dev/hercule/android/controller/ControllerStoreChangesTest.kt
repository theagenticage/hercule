package dev.hercule.android.controller

import dev.hercule.android.wire.Session
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import mockwebserver3.MockResponse
import mockwebserver3.RecordedRequest
import okhttp3.Call
import okhttp3.EventListener
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Test

/**
 * Tests the changes of sessions [ControllerStore] lays over what it read ([ControllerStore.markDone]
 * and the others): when each shows, when it ends, and the order of the calls.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ControllerStoreChangesTest {
    private val controller = MockController(::respondHttp)

    // Session s1 as the controller lists it now. A test changes it to say what a call did.
    @Volatile
    private var s1Json = buildSessionJson("s1")

    // Replies to the next reads of the list, in order, each run on the mock controller's thread
    // so it can block. With none left, the list holds s1 as [s1Json] says.
    private val listReplies = LinkedBlockingQueue<() -> MockResponse>()

    // Replies to the next reads of session s-old, in order, as [listReplies] are.
    private val sOldReplies = LinkedBlockingQueue<() -> MockResponse>()

    // Replies to the next change calls (mark done, reopen, unread, snooze, unsnooze), in order.
    // With none left, a call works.
    private val changeReplies = LinkedBlockingQueue<() -> MockResponse>()

    // What happened to s1's seen and unread marks at the controller, in order.
    private val markEvents = LinkedBlockingQueue<String>()

    // Holds back the reply to s1's seen mark until a test lets it through.
    private val seenReleased = CountDownLatch(1)

    // The latches the tests hold replies back with, all let through after each test.
    private val latches = CopyOnWriteArrayList<CountDownLatch>()

    @After
    fun stopController() {
        seenReleased.countDown()
        latches.forEach { it.countDown() }
        controller.close()
    }

    private fun respondHttp(request: RecordedRequest): MockResponse {
        val path = request.url.encodedPath
        return when {
            path == "/api/v1/sessions" -> listReplies.poll()?.invoke() ?: respondList(s1Json)
            path == "/api/v1/sessions/s-old" -> sOldReplies.poll()?.invoke() ?: respond(S_OLD_JSON)
            path == "/api/v1/sessions/s1/seen" -> {
                seenReleased.await(5, TimeUnit.SECONDS)
                respond("{}").also { markEvents += "seen answered" }
            }
            path.substringAfterLast('/') in CHANGE_PATHS -> {
                if (path == "/api/v1/sessions/s1/unread") markEvents += "unread sent"
                changeReplies.poll()?.invoke() ?: respond(
                    when (path.substringAfterLast('/')) {
                        "unread" -> """{"seenThroughAt":"$AT"}"""
                        "snooze" -> """{"snoozedAt":"$AT"}"""
                        "unsnooze" -> "{}"
                        else -> "[]"
                    },
                )
            }
            else -> respond("""{"items":[]}""")
        }
    }

    /** Returns a reply that waits until [hold] is let through, then answers with [reply]. */
    private fun held(hold: CountDownLatch, reply: () -> MockResponse): () -> MockResponse {
        latches += hold
        return {
            hold.await(5, TimeUnit.SECONDS)
            reply()
        }
    }

    /**
     * Starts a store on [api], takes the first push of its session topic and the list read it
     * makes, and returns the store with a function that pushes `session` again.
     */
    private fun TestScope.startStore(api: ControllerApi = controller.buildApi()): Pair<ControllerStore, () -> Unit> {
        val scope = buildSignallingScope()
        val store = ControllerStore(api, LiveConnection(api, OkHttpClient(), scope, testScheduler.timeSource, random = { 0.0 }), scope)
        store.start()
        val socket = acceptHello(controller)
        val session = List(3) { awaitFrame(socket) }
            .first { it["payload"]!!.jsonObject.readText("topic") == "session" }
            .readText("id")
        val push = { socket.send(buildChunk(session, NOTHING_CHANGED)) }
        push()
        awaitValue { store.sessions.value }
        return store to push
    }

    private fun ControllerStore.readS1(): Session? = sessions.value?.find { it.id == "s1" }

    /** Waits until the controller has had [count] reads of the list. */
    private fun TestScope.awaitListReads(count: Int) =
        awaitValue { controller.httpTargets.count { it.startsWith("/api/v1/sessions?") }.takeIf { it == count } }

    @Test
    fun `a change shows before the controller answers it`() = runTest {
        changeReplies += held(CountDownLatch(1)) { respond("[]") }
        val (store, _) = startStore()

        val outcome = store.markDone(listOf("s1"))

        assertEquals("user", awaitValue { store.readS1()?.done }.by)
        assertEquals(false, outcome.isCompleted)
    }

    @Test
    fun `an answered change stays until a read of the list that started after the answer is stored`() = runTest {
        val reread = CountDownLatch(1)
        val (store, _) = startStore()
        listReplies += held(reread) { respondList(s1Json) }

        val outcome = store.markDone(listOf("s1"))
        assertEquals(ChangeOutcome.Worked, awaitValue { outcome.takeIf { it.isCompleted }?.getCompleted() })
        s1Json = DONE_S1_JSON
        awaitListReads(2)
        testScheduler.runCurrent()
        assertNotEquals(CONTROLLER_DONE_AT, assertNotNull(store.readS1()?.done).at)
        reread.countDown()

        assertEquals("user", awaitValue { store.readS1()?.done?.takeIf { it.at == CONTROLLER_DONE_AT } }.by)
    }

    @Test
    fun `a read that started before the answer and lands after it does not end the change`() = runTest {
        val call = CountDownLatch(1)
        val earlyRead = CountDownLatch(1)
        val reread = CountDownLatch(1)
        changeReplies += held(call) { respond("[]") }
        val (store, push) = startStore()
        listReplies += held(earlyRead) { respondList(buildSessionJson("s1")) }
        listReplies += held(reread) { respondList(DONE_S1_JSON) }

        val outcome = store.markDone(listOf("s1"))
        push()
        awaitListReads(2)
        call.countDown()
        awaitValue { outcome.takeIf { it.isCompleted } }
        earlyRead.countDown()
        // The store reads the list one read at a time, so the reread starts once the early read is stored.
        awaitListReads(3)
        testScheduler.runCurrent()
        assertNotNull(store.readS1()?.done)
        reread.countDown()

        assertEquals("user", awaitValue { store.readS1()?.done?.takeIf { it.at == CONTROLLER_DONE_AT } }.by)
    }

    @Test
    fun `a refused change is removed at once and the outcome says why`() = runTest {
        val call = CountDownLatch(1)
        changeReplies += held(call) { respondRefusal("That thread is archived.") }
        val (store, _) = startStore()
        val outcome = store.markDone(listOf("s1"))
        awaitValue { store.readS1()?.done }

        call.countDown()

        assertEquals(ChangeOutcome.Failed("That thread is archived."), awaitValue { outcome.takeIf { it.isCompleted }?.getCompleted() })
        awaitValue { store.readS1()?.takeIf { it.done == null } }
        assertEquals(1, controller.httpTargets.count { it.startsWith("/api/v1/sessions?") })
    }

    @Test
    fun `a change that replaced another stays when the other's call ends`() = runTest {
        val first = CountDownLatch(1)
        changeReplies += held(first) { respondRefusal("That thread is archived.") }
        changeReplies += held(CountDownLatch(1)) { respond("[]") }
        val (store, _) = startStore()
        val done = store.markDone(listOf("s1"))
        store.reopen(listOf("s1"))

        first.countDown()
        awaitValue { done.takeIf { it.isCompleted } }
        testScheduler.runCurrent()

        assertNotNull(store.readS1()?.reopenedAt)
        assertNull(store.readS1()?.done)
    }

    @Test
    fun `a mark as unread and a snooze of one session both show`() = runTest {
        s1Json = SEEN_S1_JSON
        changeReplies += held(CountDownLatch(1)) { respond("""{"seenThroughAt":"$AT"}""") }
        val (store, _) = startStore()

        store.markUnread(checkNotNull(store.readS1()))
        store.snooze(listOf("s1"), Instant.parse("2026-10-13T18:00:00Z"))

        val s1 = awaitValue { store.readS1()?.takeIf { it.snoozedAt != null } }
        assertEquals(Instant.parse("2026-10-13T08:59:59.999Z"), s1.seenThroughAt)
        assertEquals(Instant.parse("2026-10-13T18:00:00Z"), s1.snoozedUntil)
    }

    @Test
    fun `a second mark as unread while one is pending sends nothing`() = runTest {
        s1Json = SEEN_S1_JSON
        changeReplies += held(CountDownLatch(1)) { respond("""{"seenThroughAt":"$AT"}""") }
        val (store, _) = startStore()
        val s1 = checkNotNull(store.readS1())
        assertNotNull(store.markUnread(s1))

        assertNull(store.markUnread(s1))
    }

    @Test
    fun `a mark as unread waits for a seen mark of the session still on its way`() = runTest {
        s1Json = SEEN_S1_JSON
        val unreadCallsStarted = AtomicInteger()
        val countingClient = OkHttpClient.Builder()
            .eventListener(object : EventListener() {
                override fun callStart(call: Call) {
                    if (call.request().url.encodedPath.endsWith("/unread")) unreadCallsStarted.incrementAndGet()
                }
            })
            .build()
        val (store, _) = startStore(controller.buildApi(countingClient))

        store.markSeen("s1", Instant.parse(AT))
        store.markUnread(checkNotNull(store.readS1()))
        awaitValue { controller.httpTargets.find { it == "/api/v1/sessions/s1/seen" } }
        // The seen mark's reply is held, so the unread mark has not started.
        assertEquals(0, unreadCallsStarted.get())
        seenReleased.countDown()

        assertEquals(listOf("seen answered", "unread sent"), awaitValue { markEvents.toList().takeIf { it.size == 2 } })
    }

    @Test
    fun `an answered change ends 15 s after the answer when no read lands`() = runTest {
        val (store, _) = startStore()
        listReplies += held(CountDownLatch(1)) { respondList(DONE_S1_JSON) }
        val outcome = store.markDone(listOf("s1"))
        awaitValue { outcome.takeIf { it.isCompleted } }
        awaitListReads(2)

        advanceTime(15.seconds - 1.milliseconds)
        assertNotNull(store.readS1()?.done)
        advanceTime(1.milliseconds)

        assertNull(store.readS1()?.done)
    }

    @Test
    fun `a read that fails after the answer keeps the change, and the change still worked`() = runTest {
        val laterRead = CountDownLatch(1)
        val (store, push) = startStore()
        listReplies += { respondRefusal("The controller failed.") }
        listReplies += held(laterRead) { respondList(DONE_S1_JSON) }
        val outcome = store.markDone(listOf("s1"))
        awaitValue { outcome.takeIf { it.isCompleted } }
        awaitListReads(2)

        push()
        // The store reads the list one read at a time, so this read starts once the failed one is handled.
        awaitListReads(3)
        testScheduler.runCurrent()
        assertNotNull(store.readS1()?.done)
        assertEquals(ChangeOutcome.Worked, outcome.getCompleted())
        laterRead.countDown()

        assertEquals("user", awaitValue { store.readS1()?.done?.takeIf { it.at == CONTROLLER_DONE_AT } }.by)
    }

    @Test
    fun `an observed session keeps the change until its own read after the answer is stored`() = runTest {
        val recordReread = CountDownLatch(1)
        sOldReplies += { respond(S_OLD_JSON) }
        sOldReplies += held(recordReread) { respond(DONE_S_OLD_JSON) }
        val scope = buildSignallingScope()
        val api = controller.buildApi()
        val store = ControllerStore(api, LiveConnection(api, OkHttpClient(), scope, testScheduler.timeSource, random = { 0.0 }), scope)
        val observed = store.observeSession("s-old")
        backgroundScope.launch { observed.collect {} }
        store.start()
        val socket = acceptHello(controller)
        List(4) { awaitFrame(socket) }
            .filter { it["payload"]!!.jsonObject.readText("topic") == "session" }
            .forEach { socket.send(buildChunk(it.readText("id"), NOTHING_CHANGED)) }
        awaitValue { observed.value?.takeIf { store.sessions.value != null } }

        s1Json = DONE_S1_JSON
        val outcome = store.markDone(listOf("s-old"))
        awaitValue { outcome.takeIf { it.isCompleted } }
        // The list's reread, answered at once, is stored; the record's is held.
        awaitValue { store.readS1()?.done }
        awaitValue { controller.httpTargets.count { it == "/api/v1/sessions/s-old" }.takeIf { it == 2 } }
        testScheduler.runCurrent()
        assertNotNull(observed.value?.done)
        recordReread.countDown()

        assertEquals("user", awaitValue { observed.value?.done?.takeIf { it.at == CONTROLLER_DONE_AT } }.by)
    }

    private companion object {
        const val AT = "2026-10-13T09:00:00Z"
        val CONTROLLER_DONE_AT: Instant = Instant.parse("2026-10-13T10:00:00Z")
        val CHANGE_PATHS = setOf("mark-done", "reopen", "unread", "snooze", "unsnooze")
        const val NOTHING_CHANGED = """{"_tag":"invalidate","ids":[],"kind":"updated","conversationIds":{}}"""
        val DONE_S1_JSON = buildSessionJson("s1").markDone()
        val SEEN_S1_JSON = buildSessionJson("s1").replace("\"lastActivityAt\"", "\"lastTurnEndedAt\":\"$AT\",\"seenThroughAt\":\"$AT\",\"lastActivityAt\"")
        val S_OLD_JSON = buildSessionJson("s-old")
        val DONE_S_OLD_JSON = S_OLD_JSON.markDone()

        fun String.markDone() = replace("\"lastActivityAt\"", "\"done\":{\"at\":\"$CONTROLLER_DONE_AT\",\"by\":\"user\"},\"lastActivityAt\"")

        fun buildChunk(requestId: String, value: String) = """{"_tag":"Chunk","requestId":"$requestId","values":[$value]}"""

        fun respond(body: String): MockResponse = MockResponse.Builder().body(body).build()

        fun respondList(vararg sessions: String): MockResponse = respond("""{"items":[${sessions.joinToString(",")}]}""")

        fun respondRefusal(message: String): MockResponse =
            MockResponse.Builder().code(409).body("""{"error":{"code":"invalid_state","message":"$message"}}""").build()
    }
}

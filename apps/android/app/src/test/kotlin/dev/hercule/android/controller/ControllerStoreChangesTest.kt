package dev.hercule.android.controller

import dev.hercule.android.threads.ArchivePlan
import dev.hercule.android.threads.describeRows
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
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.coroutines.Deferred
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

    // Session s2 as the controller lists it now, or null while the list does not hold it.
    @Volatile
    private var s2Json: String? = null

    // Replies to the next reads of the list, in order, each run on the mock controller's thread
    // so it can block. With none left, the list holds s1 and s2 as [s1Json] and [s2Json] say.
    private val listReplies = LinkedBlockingQueue<() -> MockResponse>()

    // Replies to the next reads of session s-old, in order, as [listReplies] are.
    private val sOldReplies = LinkedBlockingQueue<() -> MockResponse>()

    // Replies to the next reads of session s2, in order, as [listReplies] are.
    private val s2Replies = LinkedBlockingQueue<() -> MockResponse>()

    // Replies to the next change calls (mark done, reopen, unread, snooze, unsnooze, pin, unpin, archive), in
    // order. With none left, a call works.
    private val changeReplies = LinkedBlockingQueue<() -> MockResponse>()

    // Replies to the next reads of workspace w1's Threads, in order, as [listReplies] are. With
    // none left, w1 holds s1 as [s1Json] says and s-old, which the list does not hold.
    private val workspaceReplies = LinkedBlockingQueue<() -> MockResponse>()

    // The bodies of the archive calls, in order.
    private val archiveBodies = LinkedBlockingQueue<String>()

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
            path == "/api/v1/sessions" && request.url.queryParameter("workspaceId") == "w1" ->
                workspaceReplies.poll()?.invoke() ?: respondList(s1Json, S_OLD_IN_W1_JSON)
            path == "/api/v1/sessions" -> listReplies.poll()?.invoke() ?: respondList(*listOfNotNull(s1Json, s2Json).toTypedArray())
            path == "/api/v1/sessions/s-old" -> sOldReplies.poll()?.invoke() ?: respond(S_OLD_JSON)
            path == "/api/v1/sessions/s2" -> s2Replies.poll()?.invoke() ?: respond(checkNotNull(s2Json))
            path == "/api/v1/sessions/s1/seen" -> {
                seenReleased.await(5, TimeUnit.SECONDS)
                respond("{}").also { markEvents += "seen answered" }
            }
            path.substringAfterLast('/') in CHANGE_PATHS -> {
                if (path == "/api/v1/sessions/s1/unread") markEvents += "unread sent"
                if (path == "/api/v1/sessions/archive") archiveBodies += checkNotNull(request.body).utf8()
                changeReplies.poll()?.invoke() ?: respond(
                    when (path.substringAfterLast('/')) {
                        "unread" -> """{"seenThroughAt":"$AT"}"""
                        "snooze" -> """{"snoozedAt":"$AT"}"""
                        "unsnooze", "pin", "unpin" -> "{}"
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
     * Starts a store on [api], with the session [observedId] observed when it is set, takes the
     * first push of the session topic and the reads it makes, and returns the store with a
     * function that pushes `session` again.
     */
    private fun TestScope.startStore(
        api: ControllerApi = controller.buildApi(),
        observedId: String? = null,
    ): Pair<ControllerStore, () -> Unit> {
        val scope = buildSignallingScope()
        val store = ControllerStore(api, LiveConnection(api, OkHttpClient(), scope, testScheduler.timeSource, random = { 0.0 }), scope)
        val observed = observedId?.let(store::observeSession)
        observed?.let { backgroundScope.launch { it.collect {} } }
        store.start()
        val socket = acceptHello(controller)
        val sessionSubscriptions = List(if (observed == null) 3 else 4) { awaitFrame(socket) }
            .filter { it["payload"]!!.jsonObject.readText("topic") == "session" }
            .map { it.readText("id") }
        val push = { sessionSubscriptions.forEach { socket.send(buildChunk(it, NOTHING_CHANGED)) } }
        push()
        awaitValue { store.sessions.value?.takeIf { observed == null || observed.value != null } }
        return store to push
    }

    private fun ControllerStore.readS1(): Session? = sessions.value?.find { it.id == "s1" }

    /** Waits until the controller has had [count] reads of the list, not counting the reads of a workspace's Threads. */
    private fun TestScope.awaitListReads(count: Int) =
        awaitValue { controller.httpTargets.count { it.startsWith("/api/v1/sessions?") && "workspaceId=" !in it }.takeIf { it == count } }

    /** Returns the plan that archives the row of s1, as the store lists it now. */
    private fun ControllerStore.planArchiveS1(): ArchivePlan =
        ArchivePlan(describeRows(listOf(checkNotNull(readS1()))), skippedWorking = 0, leftOver = 0)

    /** Waits until [outcome] is answered, and returns it. */
    private fun <T> TestScope.awaitOutcome(outcome: Deferred<T>): T = awaitValue { outcome.takeIf { it.isCompleted }?.getCompleted() }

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
        val (store, _) = startStore(observedId = "s-old")
        val observed = store.observeSession("s-old")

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

    @Test
    fun `a change of several sessions ends for all of them together`() = runTest {
        s2Json = buildSessionJson("s2")
        val recordReread = CountDownLatch(1)
        s2Replies += { respond(buildSessionJson("s2")) }
        s2Replies += held(recordReread) { respond(buildSessionJson("s2").markSnoozed()) }
        val (store, _) = startStore(observedId = "s2")
        s1Json = buildSessionJson("s1").markSnoozed()
        s2Json = buildSessionJson("s2").markSnoozed()

        val outcome = store.snooze(listOf("s1", "s2"), null)
        awaitValue { outcome.takeIf { it.isCompleted } }
        // The list's reread, answered at once, is stored; s2's record's is held.
        awaitValue { store.readS1()?.takeIf { it.title == "Snoozed s1" } }
        awaitValue { controller.httpTargets.count { it == "/api/v1/sessions/s2" }.takeIf { it == 2 } }
        testScheduler.runCurrent()
        assertEquals(listOf(true, true), store.sessions.value!!.map { it.snoozeId!!.startsWith("pending-") })
        recordReread.countDown()

        assertEquals(listOf("z1", "z1"), awaitValue { store.sessions.value?.map { it.snoozeId }?.takeIf { it == listOf("z1", "z1") } })
    }

    @Test
    fun `an unsnooze shows before the controller answers it`() = runTest {
        s1Json = buildSessionJson("s1").markSnoozed()
        changeReplies += held(CountDownLatch(1)) { respond("{}") }
        val (store, _) = startStore()
        assertEquals("z1", store.readS1()?.snoozeId)

        store.unsnooze(listOf("s1"))

        val s1 = awaitValue { store.readS1()?.takeIf { it.snoozeId == null } }
        assertNull(s1.snoozedAt)
        assertNull(s1.snoozedUntil)
    }

    @Test
    fun `a pin shows before the controller answers it, and is undone when it refuses`() = runTest {
        val call = CountDownLatch(1)
        changeReplies += held(call) { respondRefusal("Only Threads can be pinned.") }
        val (store, _) = startStore()

        val outcome = store.pin(listOf("s1"))
        awaitValue { store.readS1()?.pinnedAt }
        call.countDown()

        assertEquals(ChangeOutcome.Failed("Only Threads can be pinned."), awaitOutcome(outcome))
        assertNull(awaitValue { store.readS1()?.takeIf { it.pinnedAt == null } }.pinnedAt)
    }

    @Test
    fun `an unpin shows before the controller answers it`() = runTest {
        s1Json = buildSessionJson("s1").replace("\"lastActivityAt\"", "\"pinnedAt\":\"$AT\",\"lastActivityAt\"")
        changeReplies += held(CountDownLatch(1)) { respond("{}") }
        val (store, _) = startStore()
        assertNotNull(store.readS1()?.pinnedAt)

        store.unpin(listOf("s1"))

        assertNull(awaitValue { store.readS1()?.takeIf { it.pinnedAt == null } }.pinnedAt)
    }

    @Test
    fun `an archive sends the row's Threads and its workspace's unlisted ones, which leave the list only once it is answered`() = runTest {
        s1Json = DONE_S1_IN_W1_JSON
        val call = CountDownLatch(1)
        changeReplies += held(call) { respond("[]") }
        val (store, _) = startStore()
        listReplies += { respondList() }

        val outcome = store.archive(store.planArchiveS1())
        awaitValue { controller.httpTargets.find { it == "/api/v1/sessions/archive" } }
        testScheduler.runCurrent()
        assertNotNull(store.readS1())
        call.countDown()

        assertEquals(ArchiveOutcome.Archived("Archived"), awaitOutcome(outcome))
        awaitValue { store.sessions.value?.takeIf { sessions -> sessions.none { it.id == "s1" } } }
        assertEquals("""{"sessionIds":["s1","s-old"]}""", archiveBodies.single())
    }

    @Test
    fun `a read that started before an archive's answer and lands after it does not bring the Threads back`() = runTest {
        s1Json = DONE_S1_IN_W1_JSON
        val call = CountDownLatch(1)
        val earlyRead = CountDownLatch(1)
        val reread = CountDownLatch(1)
        changeReplies += held(call) { respond("[]") }
        val (store, push) = startStore()
        listReplies += held(earlyRead) { respondList(DONE_S1_IN_W1_JSON) }
        listReplies += held(reread) { respondList() }

        val outcome = store.archive(store.planArchiveS1())
        push()
        awaitListReads(2)
        call.countDown()
        awaitOutcome(outcome)
        earlyRead.countDown()
        // The store reads the list one read at a time, so the reread starts once the early read is stored.
        awaitListReads(3)
        testScheduler.runCurrent()

        assertNull(store.readS1())
    }

    @Test
    fun `an observed session an archive took shows archived until its own read after the answer`() = runTest {
        s1Json = DONE_S1_IN_W1_JSON
        sOldReplies += { respond(S_OLD_IN_W1_JSON) }
        sOldReplies += held(CountDownLatch(1)) { respond(S_OLD_IN_W1_JSON) }
        val (store, _) = startStore(observedId = "s-old")
        val observed = store.observeSession("s-old")

        awaitOutcome(store.archive(store.planArchiveS1()))

        assertEquals("user", awaitValue { observed.value?.archived }.by)
    }

    @Test
    fun `an archive whose first row no longer fits one call once its workspace is read sends nothing`() = runTest {
        s1Json = DONE_S1_IN_W1_JSON
        workspaceReplies += { respondList(*List(500) { buildSessionJson("w1-$it").placeInW1() }.toTypedArray()) }
        val (store, _) = startStore()

        val outcome = store.archive(store.planArchiveS1())

        assertEquals(ChangeOutcome.Failed("The first row holds more threads than one archive can take."), awaitOutcome(outcome))
        assertTrue(controller.httpTargets.none { it.endsWith("/archive") })
    }

    @Test
    fun `a refused archive leaves the Threads listed and says why`() = runTest {
        s1Json = DONE_S1_IN_W1_JSON
        changeReplies += { respondRefusal("A session of this row is working.") }
        val (store, _) = startStore()

        val outcome = store.archive(store.planArchiveS1())

        assertEquals(ChangeOutcome.Failed("A session of this row is working."), awaitOutcome(outcome))
        assertNotNull(store.readS1())
    }

    @Test
    fun `a change asked for while an archive reads its workspaces waits, and a failed read archives nothing`() = runTest {
        s1Json = DONE_S1_IN_W1_JSON
        val read = CountDownLatch(1)
        workspaceReplies += held(read) { respondRefusal("The controller failed.") }
        val reopenCallsStarted = AtomicInteger()
        val countingClient = OkHttpClient.Builder()
            .eventListener(object : EventListener() {
                override fun callStart(call: Call) {
                    if (call.request().url.encodedPath.endsWith("/reopen")) reopenCallsStarted.incrementAndGet()
                }
            })
            .build()
        val (store, _) = startStore(controller.buildApi(countingClient))

        val outcome = store.archive(store.planArchiveS1())
        awaitValue { controller.httpTargets.find { "workspaceId=w1" in it } }
        store.reopen(listOf("s1"))
        testScheduler.runCurrent()
        assertEquals(0, reopenCallsStarted.get())
        read.countDown()

        assertEquals(ChangeOutcome.Failed("The controller failed."), awaitOutcome(outcome))
        assertEquals(1, awaitValue { reopenCallsStarted.get().takeIf { it > 0 } })
        assertTrue(controller.httpTargets.none { it == "/api/v1/sessions/archive" })
    }

    private companion object {
        const val AT = "2026-10-13T09:00:00Z"
        val CONTROLLER_DONE_AT: Instant = Instant.parse("2026-10-13T10:00:00Z")
        val CHANGE_PATHS = setOf("mark-done", "reopen", "unread", "snooze", "unsnooze", "pin", "unpin", "archive")
        const val NOTHING_CHANGED = """{"_tag":"invalidate","ids":[],"kind":"updated","conversationIds":{}}"""
        val DONE_S1_JSON = buildSessionJson("s1").markDone()
        val SEEN_S1_JSON = buildSessionJson("s1").replace("\"lastActivityAt\"", "\"lastTurnEndedAt\":\"$AT\",\"seenThroughAt\":\"$AT\",\"lastActivityAt\"")
        val S_OLD_JSON = buildSessionJson("s-old")
        val DONE_S_OLD_JSON = S_OLD_JSON.markDone()
        val DONE_S1_IN_W1_JSON = buildSessionJson("s1").placeInW1().markDone()
        val S_OLD_IN_W1_JSON = S_OLD_JSON.placeInW1().markDone()

        fun String.placeInW1() = replace("\"workspaceId\":null", "\"workspaceId\":\"w1\"")

        fun String.markSnoozed() = replace("Thread ", "Snoozed ")
            .replace("\"lastActivityAt\"", "\"snoozedAt\":\"$AT\",\"snoozedUntil\":\"2026-10-13T18:00:00Z\",\"snoozeId\":\"z1\",\"lastActivityAt\"")

        fun String.markDone() = replace("\"lastActivityAt\"", "\"done\":{\"at\":\"$CONTROLLER_DONE_AT\",\"by\":\"user\"},\"lastActivityAt\"")

        fun buildChunk(requestId: String, value: String) = """{"_tag":"Chunk","requestId":"$requestId","values":[$value]}"""

        fun respond(body: String): MockResponse = MockResponse.Builder().body(body).build()

        fun respondList(vararg sessions: String): MockResponse = respond("""{"items":[${sessions.joinToString(",")}]}""")

        fun respondRefusal(message: String): MockResponse =
            MockResponse.Builder().code(409).body("""{"error":{"code":"invalid_state","message":"$message"}}""").build()
    }
}

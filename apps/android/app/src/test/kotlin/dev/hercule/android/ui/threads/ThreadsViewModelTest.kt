package dev.hercule.android.ui.threads

import androidx.lifecycle.viewModelScope
import dev.hercule.android.app.ControllerClient
import dev.hercule.android.controller.MockController
import dev.hercule.android.controller.acceptHello
import dev.hercule.android.controller.advanceTime
import dev.hercule.android.controller.awaitFrame
import dev.hercule.android.controller.awaitValue
import dev.hercule.android.controller.buildSignallingDispatcher
import dev.hercule.android.controller.readText
import dev.hercule.android.credentials.StoredCredentials
import dev.hercule.android.office.AT
import dev.hercule.android.office.buildCommandRequest
import dev.hercule.android.office.buildProject
import dev.hercule.android.office.buildSession
import dev.hercule.android.threads.SidebarBody
import dev.hercule.android.threads.SidebarLine
import dev.hercule.android.ui.ReadFailure
import dev.hercule.android.wire.Project
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionStatus
import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.ThreadDone
import dev.hercule.android.wire.WireJson
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.time.Clock
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Instant
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.MockResponse
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Test

/**
 * Tests [ThreadsViewModel] against a mock controller: the user settings decide the grouping, a
 * list that cannot be read, or a first connection that fails, says why until a retry reads it,
 * a failed settings read shows the defaults and says so, a grouping or shelf choice is drawn
 * before it is written and put back to what the controller confirmed when its latest write is
 * refused, a timed snooze
 * wakes its row at its time, and the rows the user unfolds, the quiet lines they show and the
 * session they last opened from a row are in the next view, and the badge counts every session
 * Waiting on you lists.
 *
 * The ViewModel runs on the test's virtual clock, which its [Clock] reads too, so a snooze ends
 * exactly when the test moves time past it.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class ThreadsViewModelTest {
    private val controller = MockController(::respondHttp)
    private val dispatcher = StandardTestDispatcher()
    private val clock = object : Clock {
        override fun now(): Instant = AT + dispatcher.scheduler.currentTime.milliseconds
    }

    // What the controller holds and how it answers, set by each test before the ViewModel reads.
    @Volatile
    private var sessions: List<Session> = emptyList()

    /** When set, the controller answers the read of the sessions with it. */
    @Volatile
    private var sessionsRefusal: MockResponse? = null

    @Volatile
    private var settingsReply: MockResponse = buildJsonReply("""{"controller":{},"user":{}}""")

    /** The replies to the settings writes, in order; a write past them succeeds. */
    private val updateReplies = LinkedBlockingQueue<MockResponse>()

    /** When set, holds each settings write back until a test counts it down. */
    @Volatile
    private var updateHeld: CountDownLatch? = null

    /** The bodies of the settings writes, in order. */
    private val updates = CopyOnWriteArrayList<String>()

    // Made on first use, so a test can make the controller fail before the client connects.
    private val client by lazy { ControllerClient(StoredCredentials(controller.origin.toString(), "user", "k1", "key-1"), OkHttpClient(), recommendSnackbarTimeout = { base, _ -> base }, log = {}) }
    private lateinit var viewModel: ThreadsViewModel

    @After
    fun stop() {
        viewModel.viewModelScope.cancel()
        runBlocking { client.close() }
        controller.close()
        Dispatchers.resetMain()
    }

    private fun respondHttp(request: RecordedRequest): MockResponse = when (request.url.encodedPath) {
        "/api/v1/settings" -> if (request.method == "PATCH") {
            updates += request.body!!.utf8()
            updateHeld?.await(5, TimeUnit.SECONDS)
            updateReplies.poll() ?: buildJsonReply("""{"controller":{},"user":{}}""")
        } else {
            settingsReply
        }
        "/api/v1/sessions" -> sessionsRefusal ?: buildJsonReply("""{"items":${WireJson.encodeToString(ListSerializer(Session.serializer()), sessions)}}""")
        "/api/v1/projects" -> buildJsonReply("""{"items":[${WireJson.encodeToString(Project.serializer(), WEBSHOP)}]}""")
        else -> buildJsonReply("""{"items":[]}""")
    }

    /**
     * Starts the ViewModel on the test's virtual clock, lets the store read every list, and
     * returns the states it draws, oldest first, once it draws one unless [untilDrawn] is false.
     * The client runs on its own threads, and each of its changes resumes the ViewModel on
     * Main, which signals the wait.
     */
    private fun TestScope.startViewModel(untilDrawn: Boolean = true): List<ThreadsUiState?> {
        val states = launchViewModel()
        answerFirstPushes()
        if (untilDrawn) awaitValue { states.lastOrNull() }
        return states
    }

    /** Starts the ViewModel and returns the states it draws, oldest first. */
    private fun TestScope.launchViewModel(): List<ThreadsUiState?> {
        Dispatchers.setMain(buildSignallingDispatcher())
        viewModel = ThreadsViewModel(MutableStateFlow(client), clock)
        val states = CopyOnWriteArrayList<ThreadsUiState?>()
        backgroundScope.launch { viewModel.state.collect { states += it } }
        return states
    }

    /** Accepts the live connection and answers the first push of each list's topic. */
    private fun TestScope.answerFirstPushes() {
        val socket = acceptHello(controller)
        // The first push of each list's topic triggers the first read of that list.
        val topics = mutableSetOf<String>()
        while (!topics.containsAll(setOf("session", "assistant", "runner"))) {
            val frame = awaitFrame(socket)
            val topic = frame["payload"]?.jsonObject?.get("topic")?.jsonPrimitive?.content ?: continue
            topics += topic
            socket.send("""{"_tag":"Chunk","requestId":"${frame.readText("id")}","values":[$NOTHING_CHANGED]}""")
        }
    }

    /** Collects the failures the ViewModel reports, in order. */
    private fun TestScope.collectFailures(): List<String> {
        val failures = CopyOnWriteArrayList<String>()
        backgroundScope.launch { viewModel.calls.failures.collect { failures += it } }
        return failures
    }

    @Test
    fun `groups the rows as the user settings say`() = runTest(dispatcher) {
        sessions = listOf(buildSession("s-1", projectId = WEBSHOP.id))
        settingsReply = buildJsonReply("""{"controller":{},"user":{"ui.sidebar.grouping":"project"}}""")

        val body = assertIs<SidebarBody.Project>(startViewModel().last()!!.view.body)

        assertEquals(listOf(WEBSHOP.id), body.projects.map { it.projectId })
    }

    @Test
    fun `says why the list could not be read, and draws it once a retry reads it`() = runTest(dispatcher) {
        sessions = listOf(buildSession("s-1", projectId = WEBSHOP.id))
        sessionsRefusal = MockResponse.Builder().code(400).body("""{"error":{"code":"validation","message":"The query string is not valid."}}""").build()
        val states = startViewModel(untilDrawn = false)
        val failures = CopyOnWriteArrayList<ReadFailure?>()
        backgroundScope.launch { viewModel.readFailure.collect { failures += it } }
        val refused = ReadFailure("The query string is not valid.", retrying = false)
        awaitValue { failures.lastOrNull()?.takeIf { it == refused } }
        assertEquals(null, states.lastOrNull())

        sessionsRefusal = null
        viewModel.retry()

        val body = assertIs<SidebarBody.State>(awaitValue { states.lastOrNull() }.view.body)
        assertEquals(listOf("session:s-1"), body.threads.map { it.row.key })
        // The page said it was retrying until the list could be drawn, and never went blank.
        assertEquals(listOf(null, refused, refused.copy(retrying = true)), failures.distinct())
    }

    @Test
    fun `says why the first connection failed, and draws the list once a retry connects`() = runTest(dispatcher) {
        sessions = listOf(buildSession("s-1", projectId = WEBSHOP.id))
        controller.failTickets.set(true)
        val states = launchViewModel()
        val failures = CopyOnWriteArrayList<ReadFailure?>()
        backgroundScope.launch { viewModel.readFailure.collect { failures += it } }
        val unreachable = ReadFailure("The controller is starting.", retrying = false)
        awaitValue { failures.lastOrNull()?.takeIf { it == unreachable } }
        assertEquals(null, states.lastOrNull())

        controller.failTickets.set(false)
        viewModel.retry()
        answerFirstPushes()

        val body = assertIs<SidebarBody.State>(awaitValue { states.lastOrNull() }.view.body)
        assertEquals(listOf("session:s-1"), body.threads.map { it.row.key })
        assertEquals(listOf(null, unreachable, unreachable.copy(retrying = true)), failures.distinct())
    }

    @Test
    fun `shows the defaults when the settings cannot be read, and says so once`() = runTest(dispatcher) {
        sessions = listOf(buildSession("s-1", projectId = WEBSHOP.id))
        settingsReply = MockResponse.Builder().code(500).body("""{"error":{"code":"internal","message":"boom"}}""").build()

        val states = startViewModel()
        val failures = collectFailures()
        testScheduler.runCurrent()

        val body = assertIs<SidebarBody.State>(states.last()!!.view.body)
        assertEquals(listOf("session:s-1"), body.threads.map { it.row.key })
        assertEquals(listOf("The Threads choices could not be read, so the list shows the defaults."), failures)
    }

    @Test
    fun `draws an unfolded Working shelf before the controller answers, and writes that one setting`() = runTest(dispatcher) {
        sessions = listOf(buildSession("s-busy", status = SessionStatus.Busy))
        val states = startViewModel()

        updateHeld = CountDownLatch(1)

        viewModel.setWorkingOpen(true)
        testScheduler.runCurrent()
        val drawn = assertIs<SidebarBody.State>(states.last()!!.view.body).working!!
        updateHeld!!.countDown()

        assertEquals(true to listOf("session:s-busy"), drawn.open to drawn.rows.map { it.row.key })
        assertEquals("""{"user":{"ui.sidebar.workingOpen":true}}""", awaitValue { updates.firstOrNull() })
    }

    @Test
    fun `groups the rows by project once the user picks it, and writes only the grouping`() = runTest(dispatcher) {
        sessions = listOf(buildSession("s-1", projectId = WEBSHOP.id))
        val states = startViewModel()

        viewModel.setGrouping(SidebarGrouping.Project)
        testScheduler.runCurrent()

        val body = assertIs<SidebarBody.Project>(states.last()!!.view.body)
        assertEquals(listOf(WEBSHOP.id), body.projects.map { it.projectId })
        assertEquals("""{"user":{"ui.sidebar.grouping":"project"}}""", awaitValue { updates.firstOrNull() })
    }

    @Test
    fun `puts the Working shelf back as the last write the controller took, and says why, when a write is refused`() = runTest(dispatcher) {
        sessions = listOf(buildSession("s-busy", status = SessionStatus.Busy))
        updateReplies += listOf(buildJsonReply("""{"controller":{},"user":{}}"""), REFUSED)
        val states = startViewModel()
        val failures = collectFailures()

        viewModel.setWorkingOpen(true)
        viewModel.setWorkingOpen(false)

        assertEquals("Settings are read-only.", awaitValue { failures.firstOrNull() })
        testScheduler.runCurrent()
        assertEquals(listOf("Settings are read-only."), failures.toList())
        assertEquals(true, assertIs<SidebarBody.State>(states.last()!!.view.body).working!!.open)
    }

    @Test
    fun `ends on the confirmed choice when two writes of one setting are both refused`() = runTest(dispatcher) {
        sessions = listOf(buildSession("s-busy", status = SessionStatus.Busy))
        updateReplies += listOf(REFUSED, REFUSED)
        val states = startViewModel()
        val failures = collectFailures()

        viewModel.setWorkingOpen(true)
        viewModel.setWorkingOpen(false)

        awaitValue { failures.takeIf { it.size == 2 } }
        assertEquals(false, assertIs<SidebarBody.State>(states.last()!!.view.body).working!!.open)
    }

    @Test
    fun `keeps a newer choice when an older write of the setting is refused`() = runTest(dispatcher) {
        sessions = listOf(buildSession("s-busy", status = SessionStatus.Busy))
        updateReplies += REFUSED
        val states = startViewModel()

        viewModel.setWorkingOpen(true)
        viewModel.setWorkingOpen(false)
        viewModel.setWorkingOpen(true)

        awaitValue { updates.takeIf { it.size == 3 } }
        testScheduler.runCurrent()
        assertEquals(
            listOf(true, false, true).map { """{"user":{"ui.sidebar.workingOpen":$it}}""" },
            updates.toList(),
        )
        assertEquals(true, assertIs<SidebarBody.State>(states.last()!!.view.body).working!!.open)
    }

    @Test
    fun `counts in the badge every session Waiting on you lists, Agent sessions and a Done Thread included`() = runTest(dispatcher) {
        sessions = listOf(
            // One row of two waiting sessions, the reviewer with two Requests.
            buildSession("s-lead", openRequests = listOf(buildCommandRequest("q-1", "git push"))).copy(workspaceId = "ws-1"),
            buildSession("s-review", agentId = "ag-review", kind = SessionKind.Agent, openRequests = listOf(buildCommandRequest("q-2", "pnpm test"), buildCommandRequest("q-3", "pnpm lint")))
                .copy(workspaceId = "ws-1"),
            buildSession("s-triage", agentId = "ag-triage", kind = SessionKind.Agent, openRequests = listOf(buildCommandRequest("q-4", "gh issue list"))),
            buildSession("s-done", openRequests = listOf(buildCommandRequest("q-5", "rm -rf dist"))).copy(done = ThreadDone(AT - 5.minutes, "user")),
            buildSession("s-idle"),
        )

        assertEquals(4, startViewModel().last()!!.waitingCount)
    }

    @Test
    fun `wakes a snoozed row at the end of its snooze`() = runTest(dispatcher) {
        // Before the first minute tick, so only the snooze's own timer can wake the row in time.
        val until = AT + 20.seconds
        sessions = listOf(buildSession("s-1").copy(snoozedAt = AT - 5.minutes, snoozedUntil = until, snoozeId = "z-1"))
        val states = startViewModel()
        val snoozedCount = { states.last()!!.view.snoozed?.count }
        val threadKeys = { assertIs<SidebarBody.State>(states.last()!!.view.body).threads.map { it.row.key } }

        assertEquals(1 to emptyList(), snoozedCount() to threadKeys())
        advanceTime(until - clock.now() - 1.milliseconds)
        assertEquals(1 to emptyList(), snoozedCount() to threadKeys())
        advanceTime(1.milliseconds)
        assertEquals(null to listOf("session:s-1"), snoozedCount() to threadKeys())
    }

    @Test
    fun `gives an unfolded row a line per session`() = runTest(dispatcher) {
        sessions = listOf("s-1", "s-2").map { buildSession(it).copy(workspaceId = "ws-1") }
        val states = startViewModel()

        viewModel.toggleUnfolded("workspace:ws-1")
        testScheduler.runCurrent()

        val row = assertIs<SidebarBody.State>(states.last()!!.view.body).threads.single()
        assertEquals(listOf("s-1", "s-2"), row.lines.map { assertIs<SidebarLine.Member>(it).member.sessionId })
    }

    @Test
    fun `shows every line once the quiet ones are shown, and still after the row folds and unfolds`() = runTest(dispatcher) {
        // One working Thread and three quiet ones; By project, so the working row is listed.
        sessions = (listOf(buildSession("s-1", status = SessionStatus.Busy)) + listOf("s-2", "s-3", "s-4").map(::buildSession))
            .map { it.copy(workspaceId = "ws-1") }
        settingsReply = buildJsonReply("""{"controller":{},"user":{"ui.sidebar.grouping":"project"}}""")
        val states = startViewModel()
        val lines = {
            assertIs<SidebarBody.Project>(states.last()!!.view.body).projects.single().rows.single().lines.map {
                when (it) {
                    is SidebarLine.Member -> it.member.sessionId
                    is SidebarLine.Quiet -> "${it.count} quiet"
                }
            }
        }

        viewModel.toggleUnfolded("workspace:ws-1")
        testScheduler.runCurrent()
        assertEquals(listOf("s-1", "3 quiet"), lines())

        viewModel.showQuiet("workspace:ws-1")
        viewModel.toggleUnfolded("workspace:ws-1")
        viewModel.toggleUnfolded("workspace:ws-1")
        testScheduler.runCurrent()
        assertEquals(listOf("s-1", "s-2", "s-3", "s-4"), lines())
    }

    @Test
    fun `opens a row at the session last opened from one of its lines`() = runTest(dispatcher) {
        sessions = listOf("s-1", "s-2").map { buildSession(it).copy(workspaceId = "ws-1") }
        val states = startViewModel()

        viewModel.recordOpen("workspace:ws-1", "s-2")
        testScheduler.runCurrent()

        assertEquals("s-2", assertIs<SidebarBody.State>(states.last()!!.view.body).threads.single().openId)
    }

    private companion object {
        val WEBSHOP = buildProject("p-webshop", "webshop")
        const val NOTHING_CHANGED = """{"_tag":"invalidate","ids":[],"kind":"updated","conversationIds":{}}"""

        val REFUSED: MockResponse = MockResponse.Builder().code(403).body("""{"error":{"code":"forbidden","message":"Settings are read-only."}}""").build()

        fun buildJsonReply(body: String): MockResponse = MockResponse.Builder().body(body).build()
    }
}

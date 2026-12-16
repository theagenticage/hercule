package dev.hercule.android.controller

import java.io.Closeable
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.time.Duration
import kotlin.coroutines.CoroutineContext
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Delay
import kotlinx.coroutines.DisposableHandle
import kotlinx.coroutines.InternalCoroutinesApi
import kotlinx.coroutines.Runnable
import kotlinx.coroutines.plus
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.Dispatcher
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import mockwebserver3.RecordedRequest
import okhttp3.OkHttpClient
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener

/**
 * A mock controller for the tests: it issues live socket tickets, accepts `/ws` sockets, and
 * answers every other request with [respondHttp].
 *
 * The tests run the app's coroutines on the test's virtual clock ([buildSignallingScope]) and
 * never suspend the test body: they run the scheduler by hand ([awaitValue]) each time something
 * arrives on OkHttp's threads ([TestEvents]). So virtual time moves only when a test advances it
 * ([advanceTime]), and a 30 s ping or a 10 s timeout fires exactly when the test says, never
 * while it waits on real network traffic.
 */
class MockController(
    private val respondHttp: (RecordedRequest) -> MockResponse = { MockResponse.Builder().code(404).build() },
) : Closeable {
    private val server = MockWebServer()
    private val ticketsIssued = AtomicInteger()

    /** When set, the ticket request fails with 401, as it does for a revoked API key. */
    val refuseTickets = AtomicBoolean(false)

    /** When set, the ticket request fails with 503, as it does while the controller cannot serve. */
    val failTickets = AtomicBoolean(false)

    /** How many ticket requests arrived, answered or not. */
    val ticketRequests = AtomicInteger()

    /** The sockets the app opened, in order, not yet taken by [awaitSocket]. */
    val sockets = LinkedBlockingQueue<ServerSocket>()

    /** The targets (path and query) of the HTTP requests [respondHttp] answered, in order. */
    val httpTargets = LinkedBlockingQueue<String>()

    init {
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when (request.url.encodedPath) {
                "/api/v1/auth/ws-ticket" -> {
                    ticketRequests.incrementAndGet()
                    when {
                        refuseTickets.get() -> MockResponse.Builder().code(401)
                            .body("""{"error":{"code":"unauthenticated","message":"the API key was revoked"}}""").build()
                        failTickets.get() -> MockResponse.Builder().code(503)
                            .body("""{"error":{"code":"internal","message":"The controller is starting."}}""").build()
                        else -> MockResponse.Builder().body("""{"ticket":"ticket-${ticketsIssued.incrementAndGet()}"}""").build()
                    }
                }
                "/ws" -> MockResponse.Builder().webSocketUpgrade(ServerSocket().also(sockets::add)).build()
                else -> {
                    httpTargets += request.target
                    // A test may wait for the request while respondHttp holds its reply back.
                    TestEvents.signal()
                    respondHttp(request)
                }
            }.also { TestEvents.signal() }
        }
        server.start()
    }

    /** The controller's origin, as the app stores it. */
    val origin = server.url("/")

    /** Builds an API client signed in with an API key, which sends its requests through [httpClient]. */
    fun buildApi(httpClient: OkHttpClient = OkHttpClient()): ControllerApi = ControllerApi(origin, "key-1", httpClient)

    override fun close() = server.close()

    /** The server's side of one socket: the frames the app sent, in order. */
    class ServerSocket : WebSocketListener() {
        val frames = LinkedBlockingQueue<JsonObject>()
        val closed = AtomicBoolean(false)

        /** The code of the close frame the app sent, or 0 while it sent none. */
        val closeCode = AtomicInteger(0)

        @Volatile
        lateinit var socket: WebSocket

        fun send(text: String) {
            socket.send(text)
        }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            socket = webSocket
            TestEvents.signal()
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            frames += Json.parseToJsonElement(text).jsonObject
            TestEvents.signal()
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            closeCode.set(code)
            closed.set(true)
            webSocket.close(code, null)
            TestEvents.signal()
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            closed.set(true)
            TestEvents.signal()
        }
    }
}

/**
 * Counts the events that happen off the test's thread: a request, socket or frame reaching a
 * [MockController], and a coroutine dispatched to a [buildSignallingDispatcher] from any thread,
 * such as one an HTTP reply resumes. [awaitValue] waits on it instead of on the clock.
 */
object TestEvents {
    private val lock = ReentrantLock()
    private val happened = lock.newCondition()
    private var count = 0L

    /** Records that an event happened, and wakes every waiter. */
    fun signal() = lock.withLock {
        count += 1
        happened.signalAll()
    }

    /** Returns how many events have happened so far. */
    fun read(): Long = lock.withLock { count }

    /**
     * Returns once more than [seen] events have happened. Fails when none happens before
     * [deadlineNanos] (a [System.nanoTime] value), a guard against a test that would hang.
     */
    fun awaitAfter(seen: Long, deadlineNanos: Long) = lock.withLock {
        while (count == seen) {
            val remaining = deadlineNanos - System.nanoTime()
            check(remaining > 0) { "Nothing arrived within 5 s." }
            happened.awaitNanos(remaining)
        }
    }
}

/**
 * A dispatcher on the test's virtual clock that signals [TestEvents] on every dispatch, so a
 * coroutine that another thread resumes, such as an HTTP reply's, wakes [awaitValue]. Its
 * delays are [delegate]'s, so they wait on virtual time.
 */
@OptIn(InternalCoroutinesApi::class)
private class SignallingDispatcher(private val delegate: TestDispatcher) : CoroutineDispatcher(), Delay {
    override fun isDispatchNeeded(context: CoroutineContext): Boolean = delegate.isDispatchNeeded(context)

    override fun dispatch(context: CoroutineContext, block: Runnable) {
        delegate.dispatch(context, block)
        TestEvents.signal()
    }

    override fun scheduleResumeAfterDelay(timeMillis: Long, continuation: CancellableContinuation<Unit>) =
        delegate.scheduleResumeAfterDelay(timeMillis, continuation)

    override fun invokeOnTimeout(timeMillis: Long, block: Runnable, context: CoroutineContext): DisposableHandle =
        delegate.invokeOnTimeout(timeMillis, block, context)
}

/** Returns a dispatcher on this test's scheduler that signals [TestEvents] on every dispatch. The app's coroutines under test run on it. */
fun TestScope.buildSignallingDispatcher(): CoroutineDispatcher = SignallingDispatcher(StandardTestDispatcher(testScheduler))

/** Returns a scope in [TestScope.backgroundScope] on [buildSignallingDispatcher], for the app's coroutines under test. */
fun TestScope.buildSignallingScope(): CoroutineScope = backgroundScope + buildSignallingDispatcher()

/**
 * Runs the scheduler until [poll] returns a value. Between tries it waits for the next event
 * ([TestEvents]), never for time: only an event can change what [poll] reads. Fails when 5 s of
 * real time pass with nothing arriving.
 */
fun <T : Any> TestScope.awaitValue(poll: () -> T?): T {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (true) {
        // Read before running, so an event during the run or the poll ends the wait at once.
        val seen = TestEvents.read()
        testScheduler.runCurrent()
        poll()?.let { return it }
        TestEvents.awaitAfter(seen, deadline)
    }
}

/** Moves virtual time on by [duration] and runs what became due. */
fun TestScope.advanceTime(duration: Duration) {
    testScheduler.advanceTimeBy(duration)
    testScheduler.runCurrent()
}

fun TestScope.awaitSocket(controller: MockController): MockController.ServerSocket =
    awaitValue { controller.sockets.poll() }

fun TestScope.awaitFrame(socket: MockController.ServerSocket): JsonObject = awaitValue { socket.frames.poll() }

/** Waits for the next socket, checks that it says hello first, and accepts the hello. */
fun TestScope.acceptHello(controller: MockController): MockController.ServerSocket {
    val socket = awaitSocket(controller)
    check(awaitFrame(socket).readText("tag") == "hello") { "The first request was not hello." }
    socket.send("""{"_tag":"Exit","requestId":"0","exit":{"_tag":"Success","value":{"v":1,"serverVersion":"test"}}}""")
    return socket
}

/** Returns the string at [key], failing when there is none. */
fun JsonObject.readText(key: String): String = this[key]!!.jsonPrimitive.content

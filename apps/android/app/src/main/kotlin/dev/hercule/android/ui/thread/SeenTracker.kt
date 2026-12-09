package dev.hercule.android.ui.thread

import dev.hercule.android.threads.decideMarkSeenThrough
import dev.hercule.android.wire.Session
import kotlin.time.Instant
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map

/** How long a session must stay on screen before it counts as seen, in milliseconds, as on the desktop. */
internal const val SEEN_DWELL_MILLIS = 250L

/**
 * Decides when the Thread screen marks its session seen. A port of the rules of the desktop's
 * `SeenTracker` (apps/desktop/src/renderer/screens/thread/seen-tracker.tsx), without its unread
 * latch. Make one per visit to the screen, and call [follow] each time the screen comes to the
 * front.
 */
internal class SeenTracker {
    // The point last handed to a write in this visit. It is not written again, whether its
    // write failed, or a read that started earlier brings the session back as it was before.
    private var lastWritten: Instant? = null

    /**
     * Follows [sessions], the session on screen as it changes, until cancelled. Each time the
     * point [decideMarkSeenThrough] returns has stayed for [SEEN_DWELL_MILLIS], it hands that
     * point to [write], unless the point is null or was handed already. Only a change of the
     * point starts the wait again, never another change of the session, such as streamed text.
     * Cancelling drops an unfinished wait; a point already handed to [write] is its to write.
     */
    suspend fun follow(sessions: Flow<Session?>, write: (Instant) -> Unit) {
        sessions.map { it?.let(::decideMarkSeenThrough) }.distinctUntilChanged().collectLatest { through ->
            if (through == null || through == lastWritten) return@collectLatest
            delay(SEEN_DWELL_MILLIS)
            lastWritten = through
            write(through)
        }
    }
}

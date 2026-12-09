package dev.hercule.android.ui.thread

import kotlin.time.Instant
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged

/** How long a session must stay on screen before it counts as seen, in milliseconds, as on the desktop. */
internal const val SEEN_DWELL_MILLIS = 250L

/**
 * Decides when the Thread screen marks its session seen. A port of the rules of the desktop's
 * `SeenTracker` (apps/desktop/src/renderer/screens/thread/seen-tracker.tsx), with its unread
 * latch (apps/desktop/src/renderer/app/unread-latch.ts). Make one per visit to the screen, which
 * ends when the screen closes or another screen opens over it, and call [follow] each time the
 * screen comes to the front.
 */
internal class SeenTracker {
    // The point last handed to a write in this visit. It is not written again, whether its
    // write failed, or a read that started earlier brings the session back as it was before.
    private var lastWritten: Instant? = null

    // The token of the mark as unread that holds the latch, or null while nothing does.
    private val latchedBy = MutableStateFlow<Any?>(null)

    /**
     * Latches the tracker for a mark of the session as unread, as it is sent, so it marks
     * nothing seen for the rest of the visit, and returns the mark's token for [release].
     */
    fun latch(): Any = Any().also { latchedBy.value = it }

    /** Ends the latch once the mark [mark] failed, unless a newer mark holds it. */
    fun release(mark: Any) {
        latchedBy.compareAndSet(mark, null)
    }

    /**
     * Follows [points], the point to mark the session on screen seen through
     * ([dev.hercule.android.threads.decideMarkSeenThrough] of the session drawn) as it changes,
     * until cancelled. Each time a point has stayed for [SEEN_DWELL_MILLIS], it hands that point
     * to [write], unless the point is null, was handed already, or the tracker is latched. Only a
     * change of the point or of the latch starts the wait again, never another change of the
     * screen, such as streamed text. Cancelling drops an unfinished wait; a point already handed
     * to [write] is its to write.
     */
    suspend fun follow(points: Flow<Instant?>, write: (Instant) -> Unit) {
        combine(points, latchedBy) { through, latch -> through.takeIf { latch == null } }.distinctUntilChanged().collectLatest { through ->
            if (through == null || through == lastWritten) return@collectLatest
            delay(SEEN_DWELL_MILLIS)
            // A latch set as the wait ended reaches this collector only after it, so it is read here.
            if (latchedBy.value != null) return@collectLatest
            lastWritten = through
            write(through)
        }
    }
}

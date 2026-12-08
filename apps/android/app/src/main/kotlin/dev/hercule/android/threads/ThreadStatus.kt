package dev.hercule.android.threads

import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionStatus

/**
 * The session statuses that count as still in progress: queued, starting or busy. A turn is
 * running, or the session is still being placed.
 *
 * Ported from `WORKING_STATUSES` in packages/client-core/src/threads/status.ts.
 */
internal val WORKING_STATUSES = setOf(SessionStatus.Queued, SessionStatus.Starting, SessionStatus.Busy)

/**
 * Checks whether the user marked the thread Done. A Done thread leaves its project's list for
 * the Done shelf until it is reopened. Done is the user's word about the thread, apart from its
 * session's status: a Done thread may still be running, and an exited one need not be Done.
 *
 * Ported from `isMarkedDone` in packages/client-core/src/threads/status.ts.
 */
fun isMarkedDone(session: Session): Boolean = session.done != null

/**
 * Returns why a thread cannot take input, as a phrase the composer can show after "This thread
 * can't be resumed: ", or null when the thread can take input. A thread is blocked when it is
 * archived, or when it has exited and cannot be resumed. The first reason that holds wins:
 *
 * - it is archived (even while the session is still waiting for its stop);
 * - it has no native session id, so its transcript is gone;
 * - otherwise, the runner it ran on was retired.
 *
 * The source's workspace reason is not ported: the phone reads no workspaces.
 *
 * Ported from `findResumeBlockedReason` in packages/client-core/src/threads/resume-blocked.ts.
 */
fun findResumeBlockedReason(session: Session): String? {
    if (session.archived != null) return "it is archived"
    if (session.status != SessionStatus.Exited || session.resumable) return null
    return if (session.nativeSessionId == null) "its transcript is gone" else "its runner was retired"
}

package dev.hercule.android.threads

import dev.hercule.android.office.WaitingSession
import dev.hercule.android.office.decideThreadPose
import dev.hercule.android.office.listWaitingSessions
import dev.hercule.android.wire.Project
import dev.hercule.android.wire.Runner
import dev.hercule.android.wire.Session

/**
 * Everything the app shows about the user's Threads and Agent sessions. The Threads tab, the
 * Office and the badge read the one result, so they always agree on what exists and what each
 * session is doing.
 *
 * Ported from `SessionPresentation` in packages/client-core/src/threads/session-presentation.ts,
 * without `counts`, `seatedIds` and `listedProjectIds`, which only the desktop reads.
 */
data class SessionPresentation(
    /** The Threads and Agent sessions the presentation describes: the store's list. */
    val sessions: List<Session>,
    /** One row per group of sessions, newest `lastStartedAt` first. */
    val groupRows: List<GroupRow>,
    /**
     * The Threads and Agent sessions that wait on the user, grouped or not. A Thread marked Done
     * is among them while it waits, because a question must never hide.
     * [dev.hercule.android.office.listWaiting] adds the assistants and sorts them.
     */
    val waitingSessions: List<WaitingSession>,
)

/**
 * Returns the presentation of [sessions], the store's list of Threads and Agent sessions, each
 * once, without the Threads marked Done long ago. [projects] name and place the rows, and
 * [runners] decide each session's pose and status.
 *
 * Every session's pose is decided once here, and the rows' poses use it. The result does not
 * depend on the user's choices, on the time, or on a session's streamed text.
 *
 * Ported from `prepareSessionPresentation` in
 * packages/client-core/src/threads/session-presentation.ts, without the open session, which the
 * phone does not merge, the seats and the counts.
 */
fun prepareSessionPresentation(sessions: List<Session>, projects: List<Project>, runners: List<Runner>): SessionPresentation {
    val runnersById = runners.associateBy { it.id }
    val poses = sessions.associate { it.id to decideThreadPose(it, runnersById[it.runnerId]) }
    val groupRows = describeGroupRows(buildSessionGroups(sessions), poses, projects, runners)
    return SessionPresentation(sessions, groupRows, listWaitingSessions(sessions, groupRows))
}

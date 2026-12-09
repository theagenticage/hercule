package dev.hercule.android.threads

import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionStatus
import kotlin.time.Instant

/**
 * The sessions of one workspace that the Threads tab shows as one row, as the desktop sidebar
 * does (spec 17 §The sidebar).
 *
 * Ported from `SessionGroup` in packages/client-core/src/threads/session-groups.ts.
 */
data class SessionGroup(
    /** `workspace:<id>`, or `session:<id>` for a Thread with no workspace. Unique and stable. */
    val key: String,
    /** The first Thread the list holds in the group: it names the row, and its project is the row's project. */
    val lead: Session,
    /** The group's Threads and Agent sessions, oldest created first, ties by id. The lead is among them. */
    val sessions: List<Session>,
    /**
     * When the group last started: the lead's creation, or the latest reopen of any of its
     * Threads, whichever is later. A partner's creation never moves it.
     */
    val lastStartedAt: Instant,
    /**
     * When the group was put on the Done shelf: the latest Done time of its Threads, once every
     * Thread is marked Done and every Agent session has ended (status exited); otherwise null.
     */
    val doneAt: Instant?,
)

/**
 * Returns when a thread last started: when its session was created, or when it was last
 * reopened after being marked Done, whichever is later.
 *
 * Ported from `pickLastStartedAt` in packages/client-core/src/threads/project-rows.ts.
 */
fun pickLastStartedAt(session: Session): Instant {
    val reopenedAt = session.reopenedAt
    return if (reopenedAt != null && reopenedAt > session.createdAt) reopenedAt else session.createdAt
}

/**
 * Returns the key of the group that holds [session], as [SessionGroup.key] spells it.
 *
 * Ported from `buildGroupKey` in packages/client-core/src/threads/session-groups.ts, with
 * `buildWorkspaceGroupKey` folded in.
 */
private fun buildGroupKey(session: Session): String =
    session.workspaceId?.let { "workspace:$it" } ?: "session:${session.id}"

/**
 * Returns the groups [sessions] form, newest [SessionGroup.lastStartedAt] first and groups that
 * started at the same moment in key order, so the order never depends on the order the server
 * listed the sessions in. [sessions] holds Threads and Agent sessions only, each once, as the
 * sidebar's read returns them.
 *
 * - Sessions group by their workspace id, not by the workspace's session list, which no longer
 *   lists a session that has exited.
 * - A group needs a Thread. A Thread with no workspace is a group of its own; an Agent session
 *   with no workspace, or one whose workspace holds no Thread, is left out.
 *
 * An Agent session counts as ended when its status is exited, not when it can no longer be
 * resumed: a session that exited normally can still be resumed, so its row would otherwise
 * never reach the Done shelf. An exited session is not working, which is all the shelf needs.
 *
 * Ported from `buildSessionGroups` in packages/client-core/src/threads/session-groups.ts.
 * Strings compare by UTF-16 code unit, as client-core's `compareText` does.
 */
fun buildSessionGroups(sessions: List<Session>): List<SessionGroup> =
    sessions
        .filterNot { it.workspaceId == null && it.kind == SessionKind.Agent }
        .groupBy(::buildGroupKey)
        .mapNotNull { (key, members) ->
            val ordered = members.sortedWith(compareBy<Session> { it.createdAt }.thenBy { it.id })
            val threads = ordered.filter { it.kind == SessionKind.Thread }
            val lead = threads.firstOrNull() ?: return@mapNotNull null
            // A partner's creation must not move the group, so only a partner that was reopened counts.
            val lastStartedAt = threads
                .filter { it === lead || it.reopenedAt != null }
                .maxOf(::pickLastStartedAt)
            val doneTimes = threads.mapNotNull { it.done?.at }
            val allDone = doneTimes.size == threads.size &&
                ordered.all { it.kind != SessionKind.Agent || it.status == SessionStatus.Exited }
            SessionGroup(key, lead, ordered, lastStartedAt, if (allDone) doneTimes.max() else null)
        }
        .sortedWith(compareByDescending<SessionGroup> { it.lastStartedAt }.thenBy { it.key })

/**
 * Returns the distinct project ids of [rows], in the order the Threads tab lists its projects:
 * by when the project's newest group started ([GroupRow.lastStartedAt]), newest first, and
 * projects that tie by project id. null stands for a row in no project.
 *
 * Ported from `orderGroupProjectIds` in packages/client-core/src/threads/session-groups.ts. Its
 * only caller passes group rows, so it takes those. Strings compare by UTF-16 code unit, as
 * client-core's `compareText` does.
 */
fun orderGroupProjectIds(rows: List<GroupRow>): List<String?> =
    rows.groupBy { it.projectId }
        .mapValues { (_, held) -> held.maxOf { it.lastStartedAt } }
        .entries
        .sortedWith(compareByDescending<Map.Entry<String?, Instant>> { it.value }.thenBy { it.key.orEmpty() })
        .map { it.key }

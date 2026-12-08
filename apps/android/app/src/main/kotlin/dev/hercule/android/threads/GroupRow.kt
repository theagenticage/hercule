package dev.hercule.android.threads

import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind

/**
 * Returns how many sessions [kinds] counts, with the noun that fits them: "1 thread",
 * "10 threads", "3 sessions". The noun is "thread" only when every one is a Thread: an Agent
 * session is not a Thread (GLOSSARY.md), so a list that holds one is counted in sessions.
 *
 * Ported from `formatSessionCount`, with `decideSessionsNoun` folded in, in
 * packages/client-core/src/threads/siblings.ts.
 */
fun formatSessionCount(kinds: List<SessionKind>): String {
    val noun = if (kinds.all { it == SessionKind.Thread }) "thread" else "session"
    return "${kinds.size} ${if (kinds.size == 1) noun else "${noun}s"}"
}

/**
 * Returns each session's label among the sessions of one workspace shown together: a map from
 * session id to label.
 *
 * - A session with a role is labelled with it. Sessions that share a role, ignoring case, are
 *   numbered by creation, ties by session id, so the order of [sessions] never changes a label:
 *   `review`, `review 2`, `review 3`. Each keeps its own spelling.
 * - A session with no role is labelled with its full title, which the screen cuts short. Titles
 *   are not numbered.
 *
 * The rows pass the sessions of a group ([SessionGroup.sessions]).
 *
 * Ported from `labelWorkspaceSessions` in packages/client-core/src/threads/siblings.ts. Its
 * rule for a run's step session is left out: the phone reads only Threads and Agent sessions.
 */
fun labelWorkspaceSessions(sessions: List<Session>): Map<String, String> {
    val rolesSeen = HashMap<String, Int>()
    return sessions
        .sortedWith(compareBy<Session> { it.createdAt }.thenBy { it.id })
        .associate { session ->
            val role = session.role?.trim().orEmpty()
            if (role.isEmpty()) {
                session.id to session.title
            } else {
                val roleKey = role.lowercase()
                val number = (rolesSeen[roleKey] ?: 0) + 1
                rolesSeen[roleKey] = number
                session.id to if (number == 1) role else "$role $number"
            }
        }
}

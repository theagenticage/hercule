package dev.hercule.android.threads

import dev.hercule.android.faces.Pose
import dev.hercule.android.office.formatRequestQuestion
import dev.hercule.android.wire.Project
import dev.hercule.android.wire.Runner
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionStatus
import kotlin.time.Instant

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

/** How many dots a group's row shows before it folds the rest into "+n". */
private const val MAX_DOTS = 3

/**
 * What one dot says about a session: it waits on the user, is working (queued counts as
 * working), or is quiet, which covers everything else, including a Done Thread and an ended
 * Agent session.
 *
 * Ported from `SessionDot` in packages/client-core/src/threads/group-row.ts.
 */
enum class SessionDot { Waiting, Working, Quiet }

/**
 * One session of a group, as the row's dots and unfolded lines draw it.
 *
 * Ported from `GroupMember` in packages/client-core/src/threads/group-row.ts, with the fields
 * of `SessionTab` (siblings.ts) the phone draws or decides with folded in. Left out: `seated`,
 * which only the desktop's Office drawer reads, and the harness and model.
 */
data class GroupMember(
    val sessionId: String,
    /** A Thread, or an Agent's session: the only kinds a group holds. */
    val kind: SessionKind,
    /** What the session is called among the sessions of its group, as [labelWorkspaceSessions] returns it. */
    val label: String,
    /** The session's full title. */
    val title: String,
    /** Whether [label] is the session's role rather than its title again. When false, [label] equals [title]. */
    val hasRoleLabel: Boolean,
    /**
     * The words a screen reader says for the session: "<label>, <title>, <state>" when
     * [hasRoleLabel], otherwise "<title>, <state>", where state is "done" for a Thread marked
     * Done and the pose's words otherwise.
     */
    val accessibleName: String,
    val pose: Pose,
    val status: ThreadRowStatus,
    /** When the session was last active, which an age status counts from. */
    val activityAt: Instant,
    /** Whether the session is a Thread marked Done. */
    val done: Boolean,
    /**
     * [label] when the name tells the session apart from the others, and null for the lead,
     * which the row's name already stands for, and so for the only session of a group. The
     * second line and Waiting on you both name an asking session with this.
     */
    val askerLabel: String?,
    /** Whether the session counts toward the row's status, dots and waiting. */
    val counted: Boolean,
    /**
     * Whether the session is queued, starting or busy, which is what stops the controller
     * archiving it. Unlike [dot], it holds for a Done Thread and for a session that waits on the
     * user too.
     */
    val working: Boolean,
    val dot: SessionDot,
    /**
     * Whether the session's line is drawn with the unread mark: its agent ended a turn the user
     * has not seen ([isSessionUnread]), it is not a Done Thread, and its row is unread.
     */
    val unread: Boolean,
    /** Whether the user can mark the session unread ([canMarkUnread]) and its line would then draw the mark. */
    val canMarkUnread: Boolean,
    /**
     * When the session's agent last ended a turn, or null when it never has. Unlike
     * [activityAt], it does not move while an agent streams, so rows can be ordered by it
     * without jumping.
     */
    val turnEndedAt: Instant?,
    /** The oldest open Request's question, or null when nothing waits in this session. */
    val question: String?,
)

/**
 * What waits on the user in a group, as the row's second line shows it.
 *
 * Ported from `GroupAsk` in packages/client-core/src/threads/group-row.ts.
 */
data class GroupAsk(
    /**
     * What the asking session is called in its group, such as "review", or null when the lead
     * asks or the group has one session: the line then shows the question alone.
     */
    val askerLabel: String?,
    /** The question of the asking session's oldest open Request, such as "Run git push?". */
    val question: String,
)

/**
 * The dots of a group of 2 or more sessions, and the words that describe them to accessibility
 * services. The dots also unfold the row, so a group of 2 or more always has a summary, even
 * when it has no dot to draw.
 *
 * Ported from `GroupSummary` in packages/client-core/src/threads/group-row.ts, without
 * `membersByUrgency`, which only the desktop's hover card reads.
 */
data class GroupSummary(
    /**
     * One dot per counted session, the most urgent first, at most three. A Done Thread and an
     * ended Agent session get none, so a group with no counted session shows none.
     */
    val dots: List<SessionDot>,
    /** How many counted sessions the dots leave out: the "+n" after them, or 0 for none. */
    val hiddenCount: Int,
    /**
     * Every session of the group in words, the Done and ended ones as parts of their own: "10
     * threads: 1 waiting on you, 3 working, 4 quiet, 2 done", or "3 sessions: 1 working, 1 done,
     * 1 ended".
     */
    val label: String,
)

/**
 * How much a row needs the user, the most first: a counted session waits, a result the user has
 * not seen, the rest, and the agents are working while nothing waits or is unread.
 *
 * Ported from `AttentionTier` in packages/client-core/src/threads/group-row.ts.
 */
enum class AttentionTier { Waiting, Unread, Rest, Working }

/**
 * What decides a row's place in the list.
 *
 * Ported from `RowAttention` in packages/client-core/src/threads/group-row.ts.
 */
data class RowAttention(
    val tier: AttentionTier,
    /**
     * The later of when the group last started and when its counted sessions, and its ended
     * Agent sessions while the row is live, last ended a turn. A Done Thread never counts, and
     * the time never moves while an agent streams.
     */
    val recencyAt: Instant,
    /** The newest turn end among the unread sessions, or null when the row is not unread. */
    val unreadAt: Instant?,
)

/**
 * A group's row in the Threads tab.
 *
 * Ported from `GroupRow` in packages/client-core/src/threads/group-row.ts, without the place
 * (`placeLabel`, `placeDescription`, `machine`, `branch`): the phone reads no workspaces.
 */
data class GroupRow(
    /** The group's key, which tells rows apart and stays the same across reads. */
    val key: String,
    /** The project the row sits under: the lead's, or null when the lead has none or its project no longer exists. */
    val projectId: String?,
    /** The workspace the row's sessions work in, or null for a Thread with no workspace. */
    val workspaceId: String?,
    /** The session the row opens: the lead. */
    val leadId: String,
    /** The row's name: the lead's title. */
    val title: String,
    /** The pose of the session that decides the status. */
    val pose: Pose,
    /**
     * The status of the session that asked first while a counted session waits, so the status
     * and [ask] describe the same session. Otherwise the status of the most urgent counted
     * session: working, then queued, then the rest, with the most recently active first among
     * equals. A group with no counted session shows its lead's.
     */
    val status: ThreadRowStatus,
    /**
     * The id of the session that decides [status]: the asker, else the most urgent counted
     * session, else the lead. The phone's own, with no field in client-core: the Office opens it.
     */
    val statusSessionId: String,
    /** When the status's session was last active, which an age status counts from. */
    val activityAt: Instant,
    /**
     * Whether the row holds a result the user has not seen: a counted member is unread, or an
     * ended Agent session is unread while the row still has a counted session, so a reviewer's
     * result does not vanish when it exits. A Done Thread never counts. It changes neither the
     * status, nor the dots, nor the second line.
     */
    val unread: Boolean,
    /** Where the row sits in the list's order, decided once here for every sort and filter. */
    val attention: RowAttention,
    /** What waits on the user, or null when no counted session waits. */
    val ask: GroupAsk?,
    /** Every session of the group, in the group's order: the lead first among the Threads, then by creation. */
    val members: List<GroupMember>,
    /** The Threads of the group, in the group's order, whether Done or not. */
    val threadIds: List<String>,
    /**
     * The Threads a Done press on the row marks: those not yet marked Done, in the group's
     * order. An Agent session is never among them, because it cannot be marked Done.
     */
    val doneIds: List<String>,
    /**
     * The snooze of the row, or null unless every counted session is snoozed together. It does
     * not say whether the snooze still holds, which depends on the time ([isRowSnoozed]).
     */
    val snooze: RowSnooze?,
    /**
     * When the user pinned the row: the earliest `pinnedAt` of its Threads, or null when none is
     * pinned. Pinning a row pins every Thread of it, and a Thread that joins the group later does
     * not move the row.
     */
    val pinnedAt: Instant?,
    /** The dots after the row's name, or null for a group of one session, which has no dots and does not unfold. */
    val summary: GroupSummary?,
    /** When the group last started, as [SessionGroup.lastStartedAt] says. */
    val lastStartedAt: Instant,
    /** When the group went to the Done shelf, or null while it is in its project's list. */
    val doneAt: Instant?,
)

/**
 * Returns how urgent a status is, lowest first: 0 for a waiting session, 1 for a working one, 2
 * for a queued one and 3 for the rest.
 */
private fun rankUrgency(status: ThreadRowStatus): Int = when (status) {
    ThreadRowStatus.Approval, ThreadRowStatus.Question -> 0
    ThreadRowStatus.Working -> 1
    ThreadRowStatus.Queued -> 2
    ThreadRowStatus.Offline, ThreadRowStatus.Age -> 3
}

/** Returns the dot's rank, lowest first: waiting, then working, then quiet. */
private fun rankDot(dot: SessionDot): Int = when (dot) {
    SessionDot.Waiting -> 0
    SessionDot.Working -> 1
    SessionDot.Quiet -> 2
}

/** Checks whether the session counts toward its group's row: a Thread not marked Done, or an Agent session that has not ended. */
private fun isCounted(session: Session): Boolean =
    if (session.kind == SessionKind.Thread) session.done == null else session.status != SessionStatus.Exited

/** Returns what a counted session's dot says: its pose, with queued counted as working. */
private fun decideDot(counted: Boolean, pose: Pose): SessionDot = when {
    !counted -> SessionDot.Quiet
    pose == Pose.Waiting -> SessionDot.Waiting
    pose == Pose.Working -> SessionDot.Working
    else -> SessionDot.Quiet
}

/**
 * Returns the dots and the words for [members], as [GroupSummary] describes them. Only counted
 * members get a dot; every member is in the words.
 */
private fun summarizeMembers(members: List<GroupMember>): GroupSummary {
    // `sortedBy` is stable, so equals keep the group's order.
    val counted = members.filter { it.counted }.sortedBy { rankDot(it.dot) }
    val shown = counted.take(MAX_DOTS)
    val parts = listOf(
        counted.count { it.dot == SessionDot.Waiting } to "waiting on you",
        counted.count { it.dot == SessionDot.Working } to "working",
        counted.count { it.dot == SessionDot.Quiet } to "quiet",
        members.count { it.done } to "done",
        members.count { it.kind == SessionKind.Agent && !it.counted } to "ended",
    )
        .filter { (count) -> count != 0 }
        .joinToString(", ") { (count, words) -> "$count $words" }
    return GroupSummary(
        dots = shown.map { it.dot },
        hiddenCount = counted.size - shown.size,
        label = "${formatSessionCount(members.map { it.kind })}: $parts",
    )
}

/**
 * Returns the rows of [groups], one per group and in the groups' order. Every decision that does
 * not depend on the user's choices is made here:
 *
 * - the status and the second line: when a counted session waits, the one that asked first (the
 *   one whose last activity is oldest) decides both, so they describe the same session;
 *   otherwise the status is the most urgent counted session's;
 * - the dots, none for a group of one session;
 * - the project, resolved so that a deleted project, and a lead with none, give null.
 *
 * Each session's status is decided here from its runner. Its pose comes from [poses], decided
 * once for every session, so the row's pose agrees with the rest of the app.
 *
 * Ported from `describeGroupRows` in packages/client-core/src/threads/group-row.ts, with
 * `decideGroupProjectId` (groups.ts) inlined and `findOldestOpenRequest` (oldest-request.ts)
 * read as `openRequests.firstOrNull()`, the rule `listWaiting` uses too.
 */
fun describeGroupRows(
    groups: List<SessionGroup>,
    poses: Map<String, Pose>,
    projects: List<Project>,
    runners: List<Runner>,
): List<GroupRow> {
    val listedProjectIds = projects.mapTo(HashSet()) { it.id }
    val runnersById = runners.associateBy { it.id }

    return groups.map { group ->
        val labels = labelWorkspaceSessions(group.sessions)
        val rowHasCountedMember = group.sessions.any(::isCounted)
        val members = group.sessions.map { session ->
            val pose = poses.getValue(session.id)
            val counted = isCounted(session)
            val label = labels.getValue(session.id)
            val hasRoleLabel = !session.role.isNullOrBlank()
            val done = session.done != null
            val state = if (done) "done" else pose.words
            // A Thread counts only while it is counted. An Agent session, even an ended one,
            // counts while the row still has a counted member.
            val drawsUnread = if (session.kind == SessionKind.Agent) rowHasCountedMember else counted
            GroupMember(
                sessionId = session.id,
                kind = session.kind,
                label = label,
                title = session.title,
                hasRoleLabel = hasRoleLabel,
                accessibleName = if (hasRoleLabel) "$label, ${session.title}, $state" else "${session.title}, $state",
                pose = pose,
                status = decideThreadRowStatus(session, runnersById[session.runnerId]),
                activityAt = session.lastActivityAt,
                done = done,
                askerLabel = if (session.id == group.lead.id) null else label,
                counted = counted,
                working = session.status in WORKING_STATUSES,
                dot = decideDot(counted, pose),
                unread = drawsUnread && isSessionUnread(session),
                canMarkUnread = drawsUnread && canMarkUnread(session),
                turnEndedAt = session.lastTurnEndedAt,
                question = session.openRequests.firstOrNull()?.let(::formatRequestQuestion),
            )
        }
        val countedMembers = members.filter { it.counted }

        // The session that asked first is the one that has been still the longest. It decides
        // both the status and the second line, so the two never describe different sessions.
        // `sortedBy` is stable, so equals keep the group's order.
        val asker = countedMembers.filter { it.question != null }.sortedBy { it.activityAt }.firstOrNull()
        val statusMember = asker
            ?: countedMembers
                .sortedWith(compareBy<GroupMember> { rankUrgency(it.status) }.thenByDescending { it.activityAt })
                .firstOrNull()
            ?: members.first { it.sessionId == group.lead.id }

        // A row is live while it has a counted session, and an ended Agent session counts toward
        // the time only while it is, the same rule that makes it unread.
        val recencyAt = members
            .filter { it.counted || (rowHasCountedMember && it.kind == SessionKind.Agent) }
            .mapNotNull { it.turnEndedAt }
            .fold(group.lastStartedAt, ::maxOf)
        val unreadAt = members.filter { it.unread }.mapNotNull { it.turnEndedAt }.maxOrNull()
        val unread = unreadAt != null
        val tier = when {
            asker != null -> AttentionTier.Waiting
            unread -> AttentionTier.Unread
            statusMember.pose == Pose.Working -> AttentionTier.Working
            else -> AttentionTier.Rest
        }

        GroupRow(
            key = group.key,
            projectId = group.lead.projectId?.takeIf { it in listedProjectIds },
            workspaceId = group.lead.workspaceId,
            leadId = group.lead.id,
            title = group.lead.title,
            pose = statusMember.pose,
            status = statusMember.status,
            statusSessionId = statusMember.sessionId,
            activityAt = statusMember.activityAt,
            unread = unread,
            attention = RowAttention(tier, recencyAt, unreadAt),
            ask = asker?.question?.let { GroupAsk(asker.askerLabel, it) },
            members = members,
            threadIds = members.filter { it.kind == SessionKind.Thread }.map { it.sessionId },
            doneIds = members.filter { it.kind == SessionKind.Thread && !it.done }.map { it.sessionId },
            snooze = describeRowSnooze(group.sessions.filter(::isCounted)),
            pinnedAt = group.sessions.mapNotNull { it.pinnedAt }.minOrNull(),
            summary = if (members.size < 2) null else summarizeMembers(members),
            lastStartedAt = group.lastStartedAt,
            doneAt = group.doneAt,
        )
    }
}

/**
 * One part of a row's second line. The row draws the parts in the order [buildRowSecondLine]
 * returns them, with " · " between them.
 *
 * Ported from `RowLinePart` in packages/client-core/src/threads/group-row.ts, without the place:
 * the phone reads no workspaces.
 */
sealed interface RowLinePart {
    /** The status in words, such as "Working", in the status's colour. [status] is never [ThreadRowStatus.Age]. */
    data class State(val status: ThreadRowStatus, val word: String) : RowLinePart

    /** What waits on the user, see [GroupAsk]. */
    data class Ask(val ask: GroupAsk) : RowLinePart

    /** The name of the row's project, or "No project". */
    data class Project(val name: String) : RowLinePart

    /** How long ago [at] was, which the row formats with its own clock. */
    data class Age(val at: Instant) : RowLinePart

    /** When a snoozed row wakes: [until] as a time, or null for until news. */
    data class Wake(val until: Instant?) : RowLinePart
}

/**
 * Returns the parts of the second line of [row], in the order the list draws them:
 *
 * 1. the state word, when the row has a state (every status but [ThreadRowStatus.Age]);
 * 2. the question, while a counted session waits;
 * 3. the age, only when the row has no state. The age of a working or waiting row says nothing
 *    the state word does not.
 *
 * So a working row reads "Working", a waiting row "Question · Keep the old Grafana folder?" and
 * an idle row "1h".
 *
 * [projectName] is given where nothing else names the row's project, as in the By state
 * grouping. The line is then the state word, when the row has one, else the age, then the
 * project, and the question is left out: "Working · webshop", "20m · webshop". The project comes
 * last because its name is the part that is cut.
 *
 * A row in the Snoozed shelf passes its [snooze] ([GroupRow.snooze]) and reads the wake time,
 * then the project when [projectName] is given: "Until news · webshop".
 *
 * Ported from `buildRowSecondLine` in packages/client-core/src/threads/group-row.ts, without the
 * place: where the source shows where the lead works, the phone shows nothing.
 */
fun buildRowSecondLine(row: GroupRow, projectName: String? = null, snooze: RowSnooze? = null): List<RowLinePart> {
    val project = projectName?.let(RowLinePart::Project)
    if (snooze != null) return listOfNotNull(RowLinePart.Wake(snooze.until), project)
    val state = if (row.status == ThreadRowStatus.Age) null else RowLinePart.State(row.status, describeThreadRowState(row.status))
    val age = if (state == null) RowLinePart.Age(row.activityAt) else null
    if (project != null) return listOfNotNull(state ?: age, project)
    return listOfNotNull(state, row.ask?.let(RowLinePart::Ask), age)
}

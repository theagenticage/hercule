package dev.hercule.android.office

import dev.hercule.android.faces.Pose
import dev.hercule.android.threads.GroupAsk
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.threads.GroupSummary
import dev.hercule.android.threads.SessionPresentation
import dev.hercule.android.wire.Assistant
import dev.hercule.android.wire.Project
import dev.hercule.android.wire.Runner
import dev.hercule.android.wire.RunnerLifecycle
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SessionRequest
import kotlin.time.Instant

/**
 * Everything the Office screen draws (the book's mobile/office.html), from top to bottom:
 *
 * - [receipt]: one count per lane in [lanes], in the same order, such as
 *   `["3 waiting on you", "8 working", "4 idle"]`. The screen joins them with " · " and draws
 *   the first in the waiting colour when the first lane is [OfficeLaneKind.Waiting];
 * - [fields]: the plan, one field per runner that is not retired;
 * - [lobby]: the asleep assistants, who sit in the plan's Lobby;
 * - [lanes]: the lanes that have at least one row, in the order Waiting on you, Working, Idle.
 */
data class Office(
    val receipt: List<String>,
    val fields: List<OfficeField>,
    val lobby: List<OfficeRow>,
    val lanes: List<OfficeLane>,
)

/** The kinds of lane, in the order the Office shows them, with their title and receipt words. */
enum class OfficeLaneKind(val title: String, val receiptWords: String) {
    Waiting("Waiting on you", "waiting on you"),
    Working("Working", "working"),
    Idle("Idle", "idle"),
}

/**
 * One lane of the Office: its rows and [oldestAge], the largest age among them, such as "10m".
 * The Waiting on you lane lists the colleague that has waited longest first, because its first
 * row answers inline; the other lanes list the most recently active first.
 */
data class OfficeLane(
    val kind: OfficeLaneKind,
    val rows: List<OfficeRow>,
    val oldestAge: String?,
)

/**
 * One row of the Office: a group row of the Threads tab (the sessions of one workspace in which
 * a Thread works), a waiting Agent session no group row holds, or an assistant. Exactly one of
 * [sessionId] (for a group row or an Agent session) and [assistantId] (for an assistant) tells
 * the screen what the row opens; an assistant's [sessionId] is its current session, or null
 * while it has none.
 *
 * - [key] tells rows apart across reads: the group's key ([GroupRow.key]), the Agent session's
 *   ([WaitingSession.groupKey]), or `assistant:<id>`.
 * - [sessionId] is, for a group row, the session that decides its status
 *   ([GroupRow.statusSessionId]), which a tap opens; for an Agent session, its own.
 * - [face] is seeded by the group's lead, so it keeps its look while the session a tap opens
 *   changes, by the Agent session's id, or by the assistant's id.
 * - [title] is the lead's title, the Agent session's own title, or the assistant's name.
 * - [age] is the time since the session that decides the status was last active, as
 *   [formatAge] writes it, or null for an assistant with no session.
 * - [project] is the row's project, or null for an assistant and for a row with no project or
 *   one the project list does not hold.
 * - [askerLabel] names the asking session when it is not the lead ([GroupAsk.askerLabel]), and
 *   is null otherwise, an Agent session's row included.
 * - [state] is the pose's words, and for a waiting row the question of [request] as
 *   [formatRequestQuestion] writes it, which the screen draws after [askerLabel].
 * - [request] is the oldest open Request of the session that waits, which the first waiting row
 *   answers inline; null when nothing waits.
 * - [summary] is the group's dots ([GroupRow.summary]), null for a group of one session, for
 *   an Agent session and for an assistant.
 */
data class OfficeRow(
    val key: String,
    val sessionId: String?,
    val assistantId: String?,
    val face: OfficeFace,
    val title: String,
    val pose: Pose,
    val age: String?,
    val project: Project?,
    val askerLabel: String?,
    val state: String,
    val request: SessionRequest?,
    val summary: GroupSummary?,
)

/**
 * A face to draw: [seed] and [pose]. An assistant's face is drawn with `buildAssistantLook`,
 * which adds headwear, and a thread's with `buildLook`.
 */
data class OfficeFace(val seed: String, val pose: Pose, val isAssistant: Boolean)

/**
 * One runner's field on the plan: the faces of the rows and assistants in the lanes whose
 * session runs there (a group row's is its lead's), in lane order, and its capacity line from
 * [describeCapacity].
 */
data class OfficeField(
    val runner: Runner,
    val faces: List<OfficeFace>,
    val capacity: String,
)

/**
 * Builds the Office from what the app has read:
 *
 * - [presentation]: the group rows, one Office row each; the waiting sessions, of which each
 *   that no group row holds, an Agent session, gets an Office row of its own; and the sessions,
 *   which hold each row's Request and its runner;
 * - [assistants] and [currentSessions]: each assistant and the current session of its main
 *   conversation, keyed by assistant id. An assistant missing from the map has no session yet;
 * - [runners]: every runner, retired ones included. A retired runner gets no field. A runner
 *   missing from the list counts as connected when a pose is decided;
 * - [projects]: the projects, for each row's project name;
 * - [liveSessions]: every session that has not exited, of every kind, which a runner's capacity
 *   line counts, as the desktop's Fleet counts them: run sessions too, which no lane seats;
 * - [now]: the moment every age is measured from.
 *
 * Who goes where:
 *
 * - a group row is in the lane of its pose ([GroupRow.pose]): waiting, working or idle. An
 *   asleep or away row is not shown, as the desktop's Office seats no such thread;
 * - a waiting Agent session no group row holds is in the Waiting lane, as Waiting on you on the
 *   Threads tab lists it, and its face sits on its own runner;
 * - an assistant is in the Waiting or Working lane when its pose is waiting or working, in the
 *   [Office.lobby] when it is asleep, and in the Idle lane otherwise, so an assistant that
 *   can't be reached still has a row (pose from [decideAssistantPose]).
 */
fun buildOffice(
    presentation: SessionPresentation,
    assistants: List<Assistant>,
    currentSessions: Map<String, Session>,
    runners: List<Runner>,
    projects: List<Project>,
    liveSessions: List<Session>,
    now: Instant,
): Office {
    val runnersById = runners.associateBy { it.id }
    val projectsById = projects.associateBy { it.id }
    val sessionsById = presentation.sessions.associateBy { it.id }

    val groupColleagues = presentation.groupRows.map { row ->
        val lane = when (row.pose) {
            Pose.Waiting -> OfficeLaneKind.Waiting
            Pose.Working -> OfficeLaneKind.Working
            Pose.Idle -> OfficeLaneKind.Idle
            else -> null
        }
        // Only a session with an open Request is waiting, so a waiting row's status session holds one.
        val request = if (row.pose == Pose.Waiting) sessionsById.getValue(row.statusSessionId).openRequests.first() else null
        val officeRow = OfficeRow(
            key = row.key,
            sessionId = row.statusSessionId,
            assistantId = null,
            face = OfficeFace(row.leadId, row.pose, isAssistant = false),
            title = row.title,
            pose = row.pose,
            age = formatAge(row.activityAt, now),
            project = row.projectId?.let(projectsById::get),
            askerLabel = row.ask?.askerLabel,
            state = if (request != null) formatRequestQuestion(request) else row.pose.words,
            request = request,
            summary = row.summary,
        )
        Colleague(officeRow, row.activityAt, sessionsById.getValue(row.leadId).runnerId, lane)
    }
    val groupKeys = presentation.groupRows.mapTo(HashSet()) { it.key }
    val grouplessColleagues = presentation.waitingSessions.filter { it.groupKey !in groupKeys }.map { waiting ->
        val session = sessionsById.getValue(waiting.sessionId)
        val officeRow = OfficeRow(
            key = waiting.groupKey,
            sessionId = waiting.sessionId,
            assistantId = null,
            face = OfficeFace(waiting.sessionId, Pose.Waiting, isAssistant = false),
            title = waiting.title,
            pose = Pose.Waiting,
            age = formatAge(waiting.activityAt, now),
            project = session.projectId?.let(projectsById::get),
            askerLabel = null,
            state = waiting.question,
            request = session.openRequests.first(),
            summary = null,
        )
        Colleague(officeRow, waiting.activityAt, session.runnerId, OfficeLaneKind.Waiting)
    }
    val assistantColleagues = assistants
        .sortedWith(compareBy<Assistant> { it.name }.thenBy { it.id })
        .map { assistant ->
            val session = currentSessions[assistant.id]
            val pose = decideAssistantPose(session, session?.let { runnersById[it.runnerId] })
            val lane = when (pose) {
                Pose.Waiting -> OfficeLaneKind.Waiting
                Pose.Working -> OfficeLaneKind.Working
                Pose.Asleep -> null
                else -> OfficeLaneKind.Idle
            }
            val request = session?.openRequests?.firstOrNull()
            val row = OfficeRow(
                key = "assistant:${assistant.id}",
                sessionId = session?.id,
                assistantId = assistant.id,
                face = OfficeFace(assistant.id, pose, isAssistant = true),
                title = assistant.name,
                pose = pose,
                age = session?.let { formatAge(it.lastActivityAt, now) },
                project = null,
                askerLabel = null,
                state = if (request != null) formatRequestQuestion(request) else pose.words,
                request = request,
                summary = null,
            )
            Colleague(row, session?.lastActivityAt, session?.runnerId, lane)
        }
    val colleagues = groupColleagues + grouplessColleagues + assistantColleagues

    val lanes = OfficeLaneKind.entries.mapNotNull { kind ->
        val inLane = colleagues.filter { it.lane == kind }
        if (inLane.isEmpty()) return@mapNotNull null
        // An assistant with no session has no activity time; it goes last in its lane.
        val withTimeFirst = compareBy<Colleague> { it.activityAt == null }
        val ordered = inLane.sortedWith(
            if (kind == OfficeLaneKind.Waiting) {
                withTimeFirst.thenBy { it.activityAt }.thenBy { it.row.key }
            } else {
                withTimeFirst.thenByDescending { it.activityAt }.thenBy { it.row.key }
            },
        )
        val oldest = inLane.mapNotNull { it.activityAt }.minOrNull()
        OfficeLane(kind, ordered.map { it.row }, oldest?.let { formatAge(it, now) }) to ordered
    }

    val seated = lanes.flatMap { (_, ordered) -> ordered }
    val fields = runners
        .filter { it.lifecycle != RunnerLifecycle.Retired }
        .map { runner ->
            OfficeField(
                runner = runner,
                faces = seated.filter { it.runnerId == runner.id }.map { it.row.face },
                capacity = describeCapacity(runner, liveSessions.filter { it.runnerId == runner.id }),
            )
        }

    return Office(
        receipt = lanes.map { (lane, _) -> "${lane.rows.size} ${lane.kind.receiptWords}" },
        fields = fields,
        lobby = assistantColleagues.filter { it.row.pose == Pose.Asleep }.map { it.row },
        lanes = lanes.map { (lane, _) -> lane },
    )
}

/**
 * A group row, a groupless Agent session or an assistant while the Office is built: its row; the activity time it is
 * ordered by and the runner its face sits on, both null for an assistant with no session; and
 * the lane it goes in, or null when it is in no lane.
 */
private class Colleague(val row: OfficeRow, val activityAt: Instant?, val runnerId: String?, val lane: OfficeLaneKind?)

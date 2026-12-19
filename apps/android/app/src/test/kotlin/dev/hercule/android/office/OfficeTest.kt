package dev.hercule.android.office

import dev.hercule.android.faces.Pose
import dev.hercule.android.threads.SessionPresentation
import dev.hercule.android.threads.prepareSessionPresentation
import dev.hercule.android.wire.LIVE_SESSION_STATUSES
import dev.hercule.android.wire.Question
import dev.hercule.android.wire.QuestionOption
import dev.hercule.android.wire.QuestionRequest
import dev.hercule.android.wire.RunnerLifecycle
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionStatus
import dev.hercule.android.wire.ThreadDone
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.time.Duration
import kotlin.time.Duration.Companion.minutes
import kotlin.time.Instant
import org.junit.Test

/**
 * Tests [buildOffice] on a small world modelled on the book's Office page, built through
 * [prepareSessionPresentation]. How a row's pose and status session are decided is
 * `describeGroupRows`'s, tested in GroupRowTest; these cases test where the Office puts a row.
 */
class OfficeTest {
    private val now = Instant.parse("2026-09-10T10:00:00.000Z")
    private fun ago(duration: Duration) = now - duration

    private val studio = buildRunner("r-studio", "studio-mac", maxConcurrentSessions = 6)
    private val box = buildRunner("r-box", "build-box-1", maxConcurrentSessions = 8)
    private val retired = buildRunner("r-old", "old-box", lifecycle = RunnerLifecycle.Retired)
    private val webshop = buildProject("p-web", "webshop")
    private val ops = buildProject("p-ops", "ops")

    private val push = buildCommandRequest("q-push", "git push -u origin fix/3ds-eu-cards")
    private val grafana = QuestionRequest(
        "q-grafana",
        "tool-1",
        QuestionRequest.Detail(
            listOf(
                Question(
                    "Keep the old Grafana folder?",
                    "Folder",
                    listOf(QuestionOption("Keep", ""), QuestionOption("Delete", "")),
                    multiSelect = false,
                ),
            ),
        ),
    )

    private val publish = buildCommandRequest("q-publish", "npm publish")
    private val tag = buildCommandRequest("q-tag", "git tag v2.15")

    private val sessions = listOf(
        buildSession("s-3ds", "Fix 3-D Secure checkout", SessionStatus.Busy, runnerId = studio.id, projectId = webshop.id, openRequests = listOf(push), lastActivityAt = ago(10.minutes)),
        buildSession("s-ops", "Migrate ops dashboards", SessionStatus.Idle, runnerId = studio.id, projectId = ops.id, openRequests = listOf(grafana), lastActivityAt = ago(6.minutes)),
        // A working lead whose reviewer, on another runner, waits: the row waits, and its face sits on the lead's runner.
        buildSession("s-pay", "Payout report", SessionStatus.Busy, runnerId = box.id, projectId = webshop.id, lastActivityAt = ago(1.minutes)).copy(workspaceId = "w-pay"),
        buildSession("s-pay-review", "Review the payout report", SessionStatus.Idle, agentId = "ag-review", runnerId = studio.id, openRequests = listOf(publish, tag), lastActivityAt = ago(4.minutes), kind = SessionKind.Agent)
            .copy(workspaceId = "w-pay", role = "review"),
        // A Done lead whose Agent partner works.
        buildSession("s-cart", "Refactor cart totals", SessionStatus.Idle, runnerId = box.id, projectId = webshop.id, lastActivityAt = ago(300.minutes))
            .copy(workspaceId = "w-cart", done = ThreadDone(ago(200.minutes), "user")),
        buildSession("s-cart-agent", "Check the totals", SessionStatus.Busy, agentId = "ag-check", runnerId = box.id, lastActivityAt = ago(22.minutes), kind = SessionKind.Agent).copy(workspaceId = "w-cart"),
        // Three Threads of one workspace.
        buildSession("s-hook", "Webhook retry backoff", SessionStatus.Busy, runnerId = box.id, lastActivityAt = ago(3.minutes)).copy(workspaceId = "w-hook"),
        buildSession("s-hook-2", "Backoff tests", SessionStatus.Busy, runnerId = box.id, lastActivityAt = ago(5.minutes)).copy(workspaceId = "w-hook"),
        buildSession("s-hook-3", "Backoff docs", SessionStatus.Busy, runnerId = box.id, lastActivityAt = ago(8.minutes)).copy(workspaceId = "w-hook"),
        buildSession("s-queued", "Rotate staging secrets", SessionStatus.Queued, runnerId = box.id, projectId = "p-deleted", lastActivityAt = ago(15.minutes)),
        buildSession("s-stripe", "Read the Stripe v14 changelog", SessionStatus.Idle, runnerId = studio.id, projectId = webshop.id, lastActivityAt = ago(20.minutes)),
        // Away and asleep threads are not in the Office, but still hold no slot.
        buildSession("s-gone", "An ended thread", SessionStatus.Exited, runnerId = studio.id, lastActivityAt = ago(300.minutes)),
        buildSession("s-nap", "A resumable thread", SessionStatus.Exited, resumable = true, runnerId = studio.id, lastActivityAt = ago(90.minutes)),
        // An Agent session in no workspace has no row, but holds a slot on its runner.
        buildSession("s-triage", "Triage new issues", SessionStatus.Busy, agentId = "ag-triage", runnerId = box.id, kind = SessionKind.Agent),
    )
    private val ada = buildAssistant("a-ada", "Ada")
    private val milo = buildAssistant("a-milo", "Milo")
    private val juno = buildAssistant("a-juno", "Juno")
    private val kit = buildAssistant("a-kit", "Kit")
    private val currentSessions = mapOf(
        ada.id to buildSession("s-ada", "Ada", SessionStatus.Busy, agentId = ada.id, conversationId = "c-ada", runnerId = studio.id, lastActivityAt = now, kind = SessionKind.Assistant),
        milo.id to buildSession("s-milo", "Milo", SessionStatus.Idle, agentId = milo.id, conversationId = "c-milo", runnerId = box.id, lastActivityAt = ago(40.minutes), kind = SessionKind.Assistant),
        juno.id to buildSession("s-juno", "Juno", SessionStatus.Exited, resumable = true, agentId = juno.id, conversationId = "c-juno", runnerId = studio.id, lastActivityAt = ago(120.minutes), kind = SessionKind.Assistant),
    )
    private val runners = listOf(studio, box, retired)
    private val projects = listOf(webshop, ops)

    // A workflow step's session: no list but the live sessions holds it, and no lane seats it.
    private val step = buildSession("s-step", "Run the nightly checks", SessionStatus.Busy, runnerId = studio.id, kind = SessionKind.Run)
    private val liveSessions = (sessions + currentSessions.values + step).filter { it.status in LIVE_SESSION_STATUSES }

    private val office = buildOffice(
        presentation = prepareSessionPresentation(sessions, projects, runners),
        assistants = listOf(milo, kit, juno, ada),
        currentSessions = currentSessions,
        runners = runners,
        projects = projects,
        liveSessions = liveSessions,
        now = now,
    )

    private fun readLane(kind: OfficeLaneKind) = office.lanes.single { it.kind == kind }

    @Test
    fun `counts each lane's rows in the receipt, in lane order`() {
        assertEquals(listOf("3 waiting on you", "4 working", "3 idle"), office.receipt)
        assertEquals(listOf(OfficeLaneKind.Waiting, OfficeLaneKind.Working, OfficeLaneKind.Idle), office.lanes.map { it.kind })
    }

    @Test
    fun `lists the row that waits longest first, with the question as the state`() {
        val lane = readLane(OfficeLaneKind.Waiting)
        assertEquals(listOf("s-3ds", "s-ops", "s-pay-review"), lane.rows.map { it.sessionId })
        assertEquals("10m", lane.oldestAge)
        assertEquals(
            listOf("Run git push -u origin fix/3ds-eu-cards?", "Keep the old Grafana folder?", "Run npm publish?"),
            lane.rows.map { it.state },
        )
        assertEquals(push, lane.rows.first().request)
    }

    @Test
    fun `puts a row whose reviewer waits beside a working lead in Waiting only, opening the reviewer with its oldest Request`() {
        val row = office.lanes.flatMap { it.rows }.single { it.key == "workspace:w-pay" }
        assertEquals(Pose.Waiting, row.pose)
        assertEquals("Payout report", row.title)
        assertEquals("s-pay-review", row.sessionId)
        assertEquals(OfficeFace("s-pay", Pose.Waiting, isAssistant = false), row.face)
        assertEquals("review", row.askerLabel)
        assertEquals(publish, row.request)
        assertEquals("4m", row.age)
    }

    @Test
    fun `gives each waiting Agent session that no row holds a Waiting row of its own, which opens it, its face on its own runner`() {
        val sessions = listOf(
            buildSession("s-3ds", "Fix 3-D Secure checkout", SessionStatus.Busy, runnerId = studio.id, projectId = webshop.id, openRequests = listOf(push), lastActivityAt = ago(10.minutes)),
            // Two Agent sessions in a workspace where no Thread works, so no row holds either.
            buildSession("s-release", "Ship release v2.15", SessionStatus.Idle, agentId = "ag-release", runnerId = box.id, projectId = ops.id, openRequests = listOf(publish, tag), lastActivityAt = ago(4.minutes), kind = SessionKind.Agent)
                .copy(workspaceId = "w-release"),
            buildSession("s-notes", "Write the release notes", SessionStatus.Idle, agentId = "ag-notes", runnerId = box.id, openRequests = listOf(grafana), lastActivityAt = ago(12.minutes), kind = SessionKind.Agent)
                .copy(workspaceId = "w-release"),
        )
        val office = buildOffice(prepareSessionPresentation(sessions, projects, runners), emptyList(), emptyMap(), runners, projects, sessions, now)

        assertEquals(listOf("3 waiting on you"), office.receipt)
        val lane = office.lanes.single()
        assertEquals(listOf("session:s-notes", "session:s-3ds", "session:s-release"), lane.rows.map { it.key })
        assertEquals(
            OfficeRow(
                key = "session:s-release",
                sessionId = "s-release",
                assistantId = null,
                face = OfficeFace("s-release", Pose.Waiting, isAssistant = false),
                title = "Ship release v2.15",
                pose = Pose.Waiting,
                age = "4m",
                project = ops,
                askerLabel = null,
                state = "Run npm publish?",
                request = publish,
                summary = null,
            ),
            lane.rows.last(),
        )
        assertEquals(listOf(listOf("s-3ds"), listOf("s-notes", "s-release")), office.fields.map { field -> field.faces.map { it.seed } })
    }

    @Test
    fun `lists the working rows and assistants, the most recently active first, a workspace as one row`() {
        val lane = readLane(OfficeLaneKind.Working)
        assertEquals(listOf("assistant:a-ada", "workspace:w-hook", "session:s-queued", "workspace:w-cart"), lane.rows.map { it.key })
        assertEquals(listOf("Ada", "Webhook retry backoff", "Rotate staging secrets", "Refactor cart totals"), lane.rows.map { it.title })
        assertEquals(listOf("now", "3m", "15m", "22m"), lane.rows.map { it.age })
        assertEquals("22m", lane.oldestAge)
        // A row whose project the list does not hold has none.
        assertEquals(listOf("working", "working", "working", "working"), lane.rows.map { it.state })
        assertEquals(listOf(null, null, null, "webshop"), lane.rows.map { it.project?.name })
    }

    @Test
    fun `carries a group's dots on its row, and none for a one-session row or an assistant`() {
        val rows = readLane(OfficeLaneKind.Working).rows.associateBy { it.key }
        assertEquals("3 threads: 3 working", rows.getValue("workspace:w-hook").summary?.label)
        assertNull(rows.getValue("session:s-queued").summary)
        assertNull(rows.getValue("assistant:a-ada").summary)
    }

    @Test
    fun `opens the working partner of a Done lead, with the lead's face`() {
        val row = readLane(OfficeLaneKind.Working).rows.single { it.key == "workspace:w-cart" }
        assertEquals("s-cart-agent", row.sessionId)
        assertEquals(OfficeFace("s-cart", Pose.Working, isAssistant = false), row.face)
    }

    @Test
    fun `puts an assistant with no session last in the idle lane, with no age`() {
        val lane = readLane(OfficeLaneKind.Idle)
        assertEquals(listOf("Read the Stripe v14 changelog", "Milo", "Kit"), lane.rows.map { it.title })
        assertEquals(listOf("20m", "40m", null), lane.rows.map { it.age })
        assertEquals("40m", lane.oldestAge)
        val kitRow = lane.rows.last()
        assertNull(kitRow.sessionId)
        assertEquals(OfficeFace("a-kit", Pose.Idle, isAssistant = true), kitRow.face)
        assertEquals("idle", kitRow.state)
    }

    @Test
    fun `seats the asleep assistants in the lobby and in no lane`() {
        assertEquals(listOf("a-juno"), office.lobby.map { it.assistantId })
        assertEquals(Pose.Asleep, office.lobby.single().pose)
        assertEquals("asleep", office.lobby.single().state)
        assertEquals(emptyList(), office.lanes.flatMap { it.rows }.filter { it.assistantId == "a-juno" })
    }

    @Test
    fun `draws a field per runner that is not retired, with a face per row on its lead's runner, and the capacity its live sessions take`() {
        assertEquals(listOf("r-studio", "r-box"), office.fields.map { it.runner.id })
        val (studioField, boxField) = office.fields
        assertEquals(
            listOf(
                OfficeFace("s-3ds", Pose.Waiting, isAssistant = false),
                OfficeFace("s-ops", Pose.Waiting, isAssistant = false),
                OfficeFace("a-ada", Pose.Working, isAssistant = true),
                OfficeFace("s-stripe", Pose.Idle, isAssistant = false),
            ),
            studioField.faces,
        )
        // The reviewer holds a slot on studio-mac though its row's face sits on build-box-1, and
        // the workflow step holds one though no lane seats it.
        assertEquals("6 running of 6", studioField.capacity)
        assertEquals(emptyList(), office.lanes.flatMap { it.rows }.filter { it.sessionId == step.id })
        assertEquals(listOf("s-pay", "s-hook", "s-queued", "s-cart", "a-milo"), boxField.faces.map { it.seed })
        // Each of the workspace's three Threads, the Done lead's partner and the Agent session
        // in no workspace hold a slot on build-box-1.
        assertEquals("8 running of 8 · 1 queued", boxField.capacity)
    }

    @Test
    fun `draws no lane and no count when nobody is at work`() {
        val empty = buildOffice(SessionPresentation(emptyList(), emptyList(), emptyList()), emptyList(), emptyMap(), listOf(studio), emptyList(), emptyList(), now)
        assertEquals(Office(receipt = emptyList(), fields = listOf(OfficeField(studio, emptyList(), "0 running of 6")), lobby = emptyList(), lanes = emptyList()), empty)
    }
}

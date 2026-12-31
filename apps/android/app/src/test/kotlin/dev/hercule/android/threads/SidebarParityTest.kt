package dev.hercule.android.threads

import dev.hercule.android.office.Waiting
import dev.hercule.android.office.WaitingSession
import dev.hercule.android.office.listWaiting
import dev.hercule.android.wire.Project
import dev.hercule.android.wire.Runner
import dev.hercule.android.wire.Session
import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.SidebarShow
import dev.hercule.android.wire.WireJson
import kotlin.test.fail
import kotlin.time.Instant
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Test

/**
 * Checks that the sidebar's port gives what client-core gives on whole scenarios:
 * [prepareSessionPresentation], [listWaiting] and [selectSidebar] against client-core's
 * `prepareSessionPresentation`, `listWaiting` and `selectSidebar`. A supplement to the cases each
 * port copied from its source's tests, not a replacement.
 *
 * The fixture, `threads/sidebar-parity.json`, is generated from client-core by
 * `pnpm gen:sidebar-parity` (scripts/gen-sidebar-parity-fixtures.ts, over the scenarios of
 * scripts/sidebar-parity-scenarios.ts) and must never be edited by hand. Each case holds a
 * scenario's sessions, projects and runners as the controller sends them, which this test
 * decodes with the app's own [WireJson], and client-core's result as a projection: only the
 * fields the phone ports, times in epoch milliseconds, and no `place` part on a second line.
 * This test builds the same projection from the port, field by field, and compares the two.
 */
class SidebarParityTest {
    @Test
    fun `gives the same sidebar as client-core for every case of the fixture`() {
        val fixture = WireJson.parseToJsonElement(javaClass.getResource("/threads/sidebar-parity.json")!!.readText()).jsonArray
        val failures = StringBuilder()
        var failed = 0
        for (case in fixture) {
            val fields = case.jsonObject
            val id = fields.getValue("id").jsonPrimitive.content
            val projects = WireJson.decodeFromJsonElement(ListSerializer(Project.serializer()), fields.getValue("projects"))
            val presentation = prepareSessionPresentation(
                WireJson.decodeFromJsonElement(ListSerializer(Session.serializer()), fields.getValue("sessions")),
                projects,
                WireJson.decodeFromJsonElement(ListSerializer(Runner.serializer()), fields.getValue("runners")),
            )
            val waiting = listWaiting(presentation.waitingSessions, emptyList(), emptyMap())
            val projectNames = projects.associate { it.id to it.name }
            val now = Instant.parse(fields.getValue("now").jsonPrimitive.content)
            // Each part of the case: its name, client-core's projection and the port's.
            val parts = listOf(
                Triple("groupRows", fields.getValue("groupRows"), JsonArray(presentation.groupRows.map { projectGroupRow(it, projectNames[it.projectId] ?: NO_PROJECT) })),
                Triple("waitingSessions", fields.getValue("waitingSessions"), JsonArray(presentation.waitingSessions.map(::projectWaitingSession))),
                Triple("waiting", fields.getValue("waiting"), strings(waiting.map { it.sessionId })),
            ) + fields.getValue("views").jsonArray.map { view ->
                val viewFields = view.jsonObject
                val choices = readChoices(viewFields.getValue("choices").jsonObject, now, waiting)
                Triple("view ${viewFields.getValue("id").jsonPrimitive.content}", viewFields.getValue("view"), projectView(selectSidebar(presentation, choices)))
            }
            for ((part, expected, actual) in parts) {
                if (actual == expected) continue
                failed++
                failures.append("### $id $part\n  client-core: $expected\n  port:        $actual\n\n")
            }
        }
        if (failed > 0) fail("$failed parts of the fixture differ from client-core:\n\n$failures")
    }

    private companion object {
        /** The name the second line gives a row in no project, as the generator passes it. */
        const val NO_PROJECT = "No project"

        fun ms(at: Instant?): JsonElement = at?.let { JsonPrimitive(it.toEpochMilliseconds()) } ?: JsonNull

        fun strings(values: List<String>) = JsonArray(values.map(::JsonPrimitive))

        /** Reads the choices of a view of the fixture, as the generator wrote them. */
        fun readChoices(choices: JsonObject, now: Instant, waiting: List<Waiting>): SidebarChoices {
            fun flag(name: String) = choices.getValue(name).jsonPrimitive.boolean
            fun keys(name: String) = choices.getValue(name).jsonArray.map { it.jsonPrimitive.content }.toSet()
            return SidebarChoices(
                now = now,
                waiting = waiting,
                expanded = ExpandedSections(
                    waiting = flag("expandedWaiting"),
                    projectIds = choices.getValue("expandedProjectIds").jsonArray.map { if (it is JsonNull) null else it.jsonPrimitive.content }.toSet(),
                ),
                doneShelfLimit = choices.getValue("doneShelfLimit").jsonPrimitive.intOrNull,
                unfolded = keys("unfolded"),
                quietShown = keys("quietShown"),
                lastOpen = choices.getValue("lastOpen").jsonObject.mapValues { it.value.jsonPrimitive.content },
                preferences = SidebarPreferences(
                    grouping = SidebarGrouping(choices.getValue("grouping").jsonPrimitive.content),
                    show = SidebarShow(choices.getValue("show").jsonPrimitive.content),
                    workingOpen = flag("workingOpen"),
                    snoozedOpen = flag("snoozedOpen"),
                ),
            )
        }

        fun projectParts(parts: List<RowLinePart>) = JsonArray(
            parts.map { part ->
                buildJsonObject {
                    when (part) {
                        is RowLinePart.State -> {
                            put("kind", "state")
                            put("status", part.status.name.lowercase())
                            put("word", part.word)
                        }
                        is RowLinePart.Ask -> {
                            put("kind", "ask")
                            put("askerLabel", part.ask.askerLabel)
                            put("question", part.ask.question)
                        }
                        is RowLinePart.Project -> {
                            put("kind", "project")
                            put("name", part.name)
                        }
                        is RowLinePart.Age -> {
                            put("kind", "age")
                            put("at", ms(part.at))
                        }
                        is RowLinePart.Wake -> {
                            put("kind", "wake")
                            put("until", ms(part.until))
                        }
                    }
                }
            },
        )

        fun projectGroupRow(row: GroupRow, projectName: String) = buildJsonObject {
            put("key", row.key)
            put("projectId", row.projectId)
            put("workspaceId", row.workspaceId)
            put("leadId", row.leadId)
            put("title", row.title)
            put("pose", row.pose.name.lowercase())
            put("status", row.status.name.lowercase())
            put("activityAt", ms(row.activityAt))
            put("unread", row.unread)
            put(
                "attention",
                buildJsonObject {
                    put("tier", row.attention.tier.name.lowercase())
                    put("recencyAt", ms(row.attention.recencyAt))
                    put("unreadAt", ms(row.attention.unreadAt))
                },
            )
            put(
                "ask",
                row.ask?.let {
                    buildJsonObject {
                        put("askerLabel", it.askerLabel)
                        put("question", it.question)
                    }
                } ?: JsonNull,
            )
            put(
                "snooze",
                row.snooze?.let {
                    buildJsonObject {
                        put("until", ms(it.until))
                        put("at", ms(it.at))
                    }
                } ?: JsonNull,
            )
            put("pinnedAt", ms(row.pinnedAt))
            put(
                "summary",
                row.summary?.let {
                    buildJsonObject {
                        put("dots", strings(it.dots.map { dot -> dot.name.lowercase() }))
                        put("hiddenCount", it.hiddenCount)
                        put("label", it.label)
                    }
                } ?: JsonNull,
            )
            put("threadIds", strings(row.threadIds))
            put("doneIds", strings(row.doneIds))
            put("lastStartedAt", ms(row.lastStartedAt))
            put("doneAt", ms(row.doneAt))
            put(
                "members",
                JsonArray(
                    row.members.map { member ->
                        buildJsonObject {
                            put("sessionId", member.sessionId)
                            put("kind", member.kind.wire)
                            put("label", member.label)
                            put("title", member.title)
                            put("hasRoleLabel", member.hasRoleLabel)
                            put("accessibleName", member.accessibleName)
                            put("pose", member.pose.name.lowercase())
                            put("status", member.status.name.lowercase())
                            put("activityAt", ms(member.activityAt))
                            put("done", member.done)
                            put("askerLabel", member.askerLabel)
                            put("counted", member.counted)
                            put("working", member.working)
                            put("dot", member.dot.name.lowercase())
                            put("unread", member.unread)
                            put("canMarkUnread", member.canMarkUnread)
                            put("turnEndedAt", ms(member.turnEndedAt))
                            put("question", member.question)
                        }
                    },
                ),
            )
            put("secondLine", projectParts(buildRowSecondLine(row)))
            put("secondLineWithProject", projectParts(buildRowSecondLine(row, projectName)))
            put("snoozedLine", row.snooze?.let { projectParts(buildRowSecondLine(row, snooze = it)) } ?: JsonNull)
            put("snoozedLineWithProject", row.snooze?.let { projectParts(buildRowSecondLine(row, projectName, it)) } ?: JsonNull)
        }

        fun projectWaitingSession(waiting: WaitingSession) = buildJsonObject {
            put("sessionId", waiting.sessionId)
            put("requestId", waiting.requestId)
            put("title", waiting.title)
            put("groupName", waiting.groupName)
            put("groupKey", waiting.groupKey)
            put("askerLabel", waiting.askerLabel)
            put("question", waiting.question)
            put("newestRequestId", waiting.newestRequestId)
            put("openRequestIds", strings(waiting.openRequestIds))
            put("alertBody", waiting.alertBody)
            put("activityAt", ms(waiting.activityAt))
        }

        fun projectSidebarRow(row: SidebarRow) = buildJsonObject {
            put("key", row.row.key)
            put("openId", row.openId)
            put("unfolded", row.unfolded)
            put(
                "lines",
                JsonArray(
                    row.lines.map { line ->
                        when (line) {
                            is SidebarLine.Member -> buildJsonObject { put("sessionId", line.member.sessionId) }
                            is SidebarLine.Quiet -> buildJsonObject { put("quiet", line.count) }
                        }
                    },
                ),
            )
        }

        fun projectRows(rows: List<SidebarRow>) = JsonArray(rows.map(::projectSidebarRow))

        fun projectView(view: SidebarView) = buildJsonObject {
            put(
                "waiting",
                view.waiting?.let {
                    buildJsonObject {
                        put("sessionIds", strings(it.rows.map { entry -> entry.sessionId }))
                        put("hiddenCount", it.hiddenCount)
                        put("canCollapse", it.canCollapse)
                    }
                } ?: JsonNull,
            )
            put("pinned", projectRows(view.pinned))
            put(
                "body",
                when (val body = view.body) {
                    is SidebarBody.State -> buildJsonObject {
                        put("grouping", "state")
                        put("threads", projectRows(body.threads))
                        put(
                            "working",
                            body.working?.let {
                                buildJsonObject {
                                    put("count", it.count)
                                    put("open", it.open)
                                    put("rows", projectRows(it.rows))
                                }
                            } ?: JsonNull,
                        )
                    }
                    is SidebarBody.Project -> buildJsonObject {
                        put("grouping", "project")
                        put(
                            "projects",
                            JsonArray(
                                body.projects.map { section ->
                                    buildJsonObject {
                                        put("projectId", section.projectId)
                                        put("rows", projectRows(section.rows))
                                        put("hiddenCount", section.hiddenCount)
                                        put("canCollapse", section.canCollapse)
                                        put("waitingCount", section.waitingCount)
                                    }
                                },
                            ),
                        )
                    }
                },
            )
            put(
                "snoozed",
                view.snoozed?.let {
                    buildJsonObject {
                        put("count", it.count)
                        put("open", it.open)
                        put("rows", projectRows(it.rows))
                    }
                } ?: JsonNull,
            )
            put(
                "doneShelf",
                buildJsonObject {
                    put("count", view.doneShelf.count)
                    put("open", view.doneShelf.open)
                    put("rows", projectRows(view.doneShelf.rows))
                    put("hiddenCount", view.doneShelf.hiddenCount)
                },
            )
        }
    }
}

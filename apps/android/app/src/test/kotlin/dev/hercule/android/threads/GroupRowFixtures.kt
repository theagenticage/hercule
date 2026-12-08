package dev.hercule.android.threads

import dev.hercule.android.office.MOSS_ID
import dev.hercule.android.office.buildProject
import dev.hercule.android.office.buildRunner
import dev.hercule.android.office.decideThreadPose
import dev.hercule.android.wire.Project
import dev.hercule.android.wire.Runner
import dev.hercule.android.wire.Session

/** The projects and machine of client-core's fixture (workspaces.testing.ts) that the rows read. */
internal val WEBSHOP_PROJECT: Project = buildProject("p-webshop", "webshop")
internal val OPS_PROJECT: Project = buildProject("p-ops", "ops")
internal val MOSS: Runner = buildRunner(MOSS_ID, "moss")

/**
 * Returns the rows of the groups [sessions] form, each session's pose decided from its runner,
 * as client-core's tests get them from `prepareSessionPresentation`.
 */
internal fun describeRows(
    sessions: List<Session>,
    projects: List<Project> = listOf(WEBSHOP_PROJECT, OPS_PROJECT),
    runners: List<Runner> = listOf(MOSS),
): List<GroupRow> {
    val runnersById = runners.associateBy { it.id }
    val poses = sessions.associate { it.id to decideThreadPose(it, runnersById[it.runnerId]) }
    return describeGroupRows(buildSessionGroups(sessions), poses, projects, runners)
}

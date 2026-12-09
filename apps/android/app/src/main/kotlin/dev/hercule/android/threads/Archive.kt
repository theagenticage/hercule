package dev.hercule.android.threads

import dev.hercule.android.wire.Session

/**
 * The most session ids one call takes.
 *
 * Mirrors `MAX_SESSION_IDS` in packages/contract/src/groups/session.ts.
 */
private const val MAX_SESSION_IDS = 500

/**
 * The rows an archive takes, and what the user is told about the rows it leaves.
 *
 * Ported from `ArchivePlan` in packages/client-core/src/threads/archive.ts.
 */
data class ArchivePlan(
    /** The rows to archive, the oldest marked Done first. */
    val rows: List<GroupRow>,
    /** How many rows on the shelf were left out because a session of theirs is working. */
    val skippedWorking: Int,
    /** How many rows that could be archived did not fit in the call's limit of Threads, counting the Threads the list holds. */
    val leftOver: Int,
)

/** The one `session.archive` call of a plan, or why there is none. */
sealed interface ArchiveCall {
    /** The call to make: the Threads it sends and the notice that follows it. */
    data class Ready(val sessionIds: List<String>, val notice: String) : ArchiveCall

    /** The first row alone holds more Threads than one call takes, so nothing is archived. */
    data object TooLarge : ArchiveCall {
        const val MESSAGE = "The first row holds more threads than one archive can take."
    }
}

/**
 * Returns why [row] cannot be archived, such as "Ship v2.4 is working. Stop it first.", or null
 * when it can. A row cannot be archived while any of its sessions is queued, starting or busy,
 * because archiving stops them.
 *
 * Ported from `findArchiveBlockReason` in packages/client-core/src/threads/archive.ts.
 */
fun findArchiveBlockReason(row: GroupRow): String? =
    if (row.members.any { it.working }) "${row.title} is working. Stop it first." else null

/**
 * Returns the rows "Archive all" archives out of [rows], the rows of the list:
 *
 * - only the rows on the Done shelf, all of them and not only the ones the shelf draws;
 * - the oldest marked Done first, ties in key order;
 * - not the rows that work, which are counted in [ArchivePlan.skippedWorking];
 * - whole rows only, while their Threads together stay within the limit of one call. The first
 *   row that does not fit ends the list, so the rows left over are always the newest. The
 *   Threads counted are the ones the rows hold, which can be fewer than the workspace has (see
 *   [planArchiveCall]), so the archive may still leave rows out.
 *
 * Ported from `planArchiveAll` in packages/client-core/src/threads/archive.ts.
 */
fun planArchiveAll(rows: List<GroupRow>): ArchivePlan {
    val shelf = rows.filter { it.doneAt != null }.sortedWith(compareBy<GroupRow> { it.doneAt }.thenBy { it.key })
    val idle = shelf.filter { findArchiveBlockReason(it) == null }
    val taken = mutableListOf<GroupRow>()
    var threadCount = 0
    for (row in idle) {
        threadCount += row.threadIds.size
        if (threadCount > MAX_SESSION_IDS) break
        taken += row
    }
    return ArchivePlan(taken, skippedWorking = shelf.size - idle.size, leftOver = idle.size - taken.size)
}

/**
 * Returns the confirmation's title: "Archive Ship v2.4?" for one row, "Archive 12 rows?" for several.
 *
 * Ported from `buildArchiveTitle` in packages/client-core/src/threads/archive.ts.
 */
fun buildArchiveTitle(rows: List<GroupRow>): String =
    if (rows.size == 1) "Archive ${rows.single().title}?" else "Archive ${rows.size} rows?"

/**
 * Returns the notice that follows an archive of [rowCount] rows: "Archived" for one row and
 * "Archived 12" for several. "Archive all" adds a sentence for the rows it skipped as working
 * and one for the rows it left over: "Archived 12. 2 working rows skipped. 3 rows left."
 *
 * Ported from `buildArchivedToast` in packages/client-core/src/threads/archive.ts.
 */
private fun buildArchivedNotice(rowCount: Int, skippedWorking: Int, leftOver: Int): String {
    fun noun(count: Int) = if (count == 1) "row" else "rows"
    val sentences = buildList {
        add(if (rowCount == 1) "Archived" else "Archived $rowCount")
        if (skippedWorking > 0) add("$skippedWorking working ${noun(skippedWorking)} skipped")
        if (leftOver > 0) add("$leftOver ${noun(leftOver)} left")
    }
    return if (sentences.size == 1) sentences.single() else "${sentences.joinToString(". ")}."
}

/**
 * Returns the one archive call of [plan], given [workspaceThreads], the unarchived Threads of
 * the plan's workspaces as the read returned them (the ones the rows list included), or
 * [ArchiveCall.TooLarge] when the first row alone holds more Threads than one call takes.
 *
 * The list leaves out a Thread marked Done more than 14 days ago, so a row can miss such a
 * sibling, and a workspace with one Thread left unarchived would never be cleaned up. So each
 * row's Threads are the ones it knows plus every other Thread of its workspace. Rows are then
 * taken whole, in order, while their Threads stay within the limit of one call. The first row
 * that does not fit ends the list, and the notice counts it as left.
 *
 * Ported from `archiveRows` in packages/client-core/src/threads/archive.ts, without the
 * workspace read and the call, which its caller makes.
 */
fun planArchiveCall(plan: ArchivePlan, workspaceThreads: List<Session>): ArchiveCall {
    val byWorkspace = workspaceThreads.groupBy { it.workspaceId }
    val sessionIds = mutableListOf<String>()
    var taken = 0
    for (row in plan.rows) {
        val unlisted = byWorkspace[row.workspaceId].orEmpty().map { it.id }.filter { it !in row.threadIds }
        val rowIds = row.threadIds + unlisted
        if (sessionIds.size + rowIds.size > MAX_SESSION_IDS) break
        taken += 1
        sessionIds += rowIds
    }
    if (taken == 0) return ArchiveCall.TooLarge
    return ArchiveCall.Ready(
        sessionIds,
        buildArchivedNotice(taken, plan.skippedWorking, plan.leftOver + plan.rows.size - taken),
    )
}

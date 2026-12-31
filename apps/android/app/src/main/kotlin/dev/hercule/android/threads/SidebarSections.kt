package dev.hercule.android.threads

import dev.hercule.android.office.Waiting
import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.SidebarShow
import kotlin.time.Instant

/*
 * Applies the user's choices to a SessionPresentation: which rows the Threads tab shows, in
 * which order, how many more each section hides behind its "more" row, and which lines an
 * unfolded row draws.
 *
 * - Waiting on you shows the first 3 entries of listWaiting. No choice below changes it.
 * - Pinned, below it in both groupings, holds the groups the user pinned (GroupRow.pinnedAt), the
 *   one pinned first at the top, so a new pin goes to the bottom and no pinned row moves by
 *   itself. A pinned group is in no other list of the body, whatever its agents do, and the Show
 *   choice never hides it. While it waits it is in Waiting on you as well. A pinned group that is
 *   snoozed or done is on that shelf instead, and comes back to Pinned when it wakes or is reopened.
 * - The By state grouping (the default) follows Waiting on you with one Threads list of every
 *   group that is not done and not working, with no cap: the groups with a result the user has
 *   not seen first, the one that ended a turn last first, then every other group by recencyAt,
 *   newest first. A waiting group is in Waiting on you instead, unless it also holds an unseen
 *   result. The groups whose agents work and have nothing for the user are in the Working shelf
 *   below, which is folded until the user unfolds it.
 * - The By project grouping follows it with one section per project. A project shows at most 5
 *   groups, picked and drawn in the order of orderByTier: waiting, then unread, then the rest,
 *   then working, and the most recent first inside a tier. The groups in no project are capped
 *   the same way. A section the user expanded shows every group, and says it can be collapsed
 *   again once the cap would hide some.
 * - The Show choice, in both groupings, drops the live groups that work with nothing for the
 *   user (hideWorking), or every live group that neither waits nor holds an unseen result
 *   (needsMe), and with needsMe it also closes the Snoozed and Done shelves, which hideWorking
 *   never touches.
 * - A snoozed group (isRowSnoozed) is in none of the lists above: it is in the Snoozed shelf
 *   between the body and the Done shelf, the soonest wake first, then those snoozed until news,
 *   the latest snoozed first. The shelf is folded until the user unfolds it.
 * - A group is in the lists above until it is done: every Thread marked Done and every Agent
 *   session ended. The Done shelf at the bottom lists the done groups, closed until the user
 *   opens it, then 10 at a time and 25 more on each press, the most recently done first.
 * - An unfolded row draws a line for each session, with the quiet ones folded into one
 *   "n quiet" line.
 *
 * The order never depends on a session's activityAt, which moves while an agent streams, so no
 * row moves until an agent ends a turn or a group starts.
 *
 * Ported from packages/client-core/src/threads/sidebar-sections.ts, without the open session,
 * the unread latch, the draft and the Office's seats: the phone's Threads tab has no open
 * session, so no "the open row always shows" rule applies.
 */

/** How many entries Waiting on you shows before it is expanded. */
private const val WAITING_LIMIT = 3

/** How many done groups the Done shelf shows when the user opens it. */
const val DONE_SHELF_LIMIT = 10

/** How many more done groups each press of the shelf's "Show 25 more" row shows. */
const val DONE_SHELF_STEP = 25

/** How many groups a project picks by priority before it is expanded. */
private const val PROJECT_LIMIT = 5

/**
 * Which sections the user has expanded to show every group.
 *
 * Ported from `ExpandedSections` in packages/client-core/src/threads/sidebar-sections.ts.
 */
data class ExpandedSections(
    /** Whether Waiting on you shows every entry. */
    val waiting: Boolean,
    /** The expanded projects, by id. null stands for the groups that belong to no project. */
    val projectIds: Set<String?>,
)

/**
 * What the user chose, which [selectSidebar] applies to the presentation.
 *
 * Ported from `SidebarChoices` in packages/client-core/src/threads/sidebar-sections.ts, without
 * `selectedId`, `unreadLatchId` and `draft`: the phone's Threads tab has no open session and no
 * draft.
 */
data class SidebarChoices(
    /** The time now, which decides whether a snooze has ended. */
    val now: Instant,
    /** The entries of Waiting on you, as [dev.hercule.android.office.listWaiting] returns them. */
    val waiting: List<Waiting>,
    /** The sections whose "more" row the user pressed. */
    val expanded: ExpandedSections,
    /** How many done groups the Done shelf shows, or null while it is closed. */
    val doneShelfLimit: Int?,
    /** The keys of the groups the user unfolded. */
    val unfolded: Set<String>,
    /** The keys of the groups whose "n quiet" line the user pressed. */
    val quietShown: Set<String>,
    /** The session last open in each group, by the group's key. */
    val lastOpen: Map<String, String>,
    /** How the user chose to group and filter the rows. */
    val preferences: SidebarPreferences,
)

/**
 * One line of an unfolded row: a session, or the "n quiet" line that stands for several.
 *
 * Ported from `SidebarLine` in packages/client-core/src/threads/sidebar-sections.ts, without its
 * `unread`, which always equals [GroupMember.unread] when no session is open.
 */
sealed interface SidebarLine {
    data class Member(val member: GroupMember) : SidebarLine

    data class Quiet(val count: Int) : SidebarLine
}

/**
 * A group's row as the Threads tab shows it, with the choices applied. Whether it is drawn
 * unread is [GroupRow.unread].
 *
 * Ported from `SidebarRow` in packages/client-core/src/threads/sidebar-sections.ts, without
 * `seated`, which only the desktop's Office drawer reads, and `unread`, which always equals
 * [GroupRow.unread] when no session is open.
 */
data class SidebarRow(
    val row: GroupRow,
    /** The session a tap opens: the session last open in the group while the group still holds it, else the lead. */
    val openId: String,
    /** Whether the row is unfolded: the user unfolded it, and it has more than one session. */
    val unfolded: Boolean,
    /** The lines under the row, or none while it is folded. */
    val lines: List<SidebarLine>,
)

/**
 * The Waiting on you section.
 *
 * Ported from `WaitingSection` in packages/client-core/src/threads/sidebar-sections.ts.
 */
data class WaitingSection(
    /** The sessions and assistants it shows, newest activity first. */
    val rows: List<Waiting>,
    /** How many entries it hides: the number on its "more" row, or 0 for none. */
    val hiddenCount: Int,
    /** Whether the user expanded it and the cap would hide some entries, so a "Show fewer" row collapses it again. */
    val canCollapse: Boolean,
)

/**
 * A project's section: the rows it shows, and what it hides.
 *
 * Ported from `ProjectSection` in packages/client-core/src/threads/sidebar-sections.ts, without
 * `holdsDraft`.
 */
data class ProjectSection(
    /** null for the groups that belong to no project. */
    val projectId: String?,
    /** The groups it shows, in the order of [orderByTier]. */
    val rows: List<SidebarRow>,
    /** How many groups it hides: the number on its "more" row, or 0 for none. */
    val hiddenCount: Int,
    /** Whether the user expanded it and the cap would hide some groups, so a "Show fewer" row collapses it again. */
    val canCollapse: Boolean,
    /**
     * How many counted sessions of the section's groups wait on the user, shown or hidden: the
     * number in the header's "2 need you". The rows only say it one at a time, so a capped
     * project would otherwise hide a session that needs the user.
     */
    val waitingCount: Int,
)

/**
 * The Done shelf at the bottom of the Threads tab. Each of its rows has a [GroupRow.doneAt].
 *
 * Ported from `DoneShelf` in packages/client-core/src/threads/sidebar-sections.ts, with its
 * rows plain [SidebarRow]s rather than `DoneShelfRow`s, whose `doneAt` the group row already
 * holds.
 */
data class DoneShelf(
    /** How many groups are done and not hidden by the Show choice: the number in the shelf's header. */
    val count: Int,
    /** Whether the shelf is open: the user opened it and the Show choice does not close it. A closed shelf shows no rows. */
    val open: Boolean,
    /** The groups the shelf shows, the most recently done first. */
    val rows: List<SidebarRow>,
    /** How many done groups the open shelf hides behind its "more" row, or 0 for none. */
    val hiddenCount: Int,
)

/**
 * The Working shelf of the By state grouping: the groups whose agents work and have nothing for
 * the user.
 *
 * Ported from `WorkingShelf` in packages/client-core/src/threads/sidebar-sections.ts.
 */
data class WorkingShelf(
    /** How many groups the shelf holds, shown or hidden: the number in its header. */
    val count: Int,
    /** Whether the user unfolded the shelf. */
    val open: Boolean,
    /** The groups it shows, the most recent first: all of them while it is open, else none. */
    val rows: List<SidebarRow>,
)

/**
 * The Snoozed shelf, between the body and the Done shelf.
 *
 * Ported from `SnoozedShelf` in packages/client-core/src/threads/sidebar-sections.ts.
 */
data class SnoozedShelf(
    /** How many groups are snoozed and not hidden by the Show choice: the number in the shelf's header. */
    val count: Int,
    /** Whether the user unfolded the shelf. */
    val open: Boolean,
    /**
     * The groups the shelf shows: all of them while it is open, else none. The soonest wake
     * first, then those snoozed until news, the latest snoozed first, and ties by key.
     */
    val rows: List<SidebarRow>,
)

/**
 * What the Threads tab draws between Pinned and the Snoozed shelf, which depends on how
 * the user groups the rows ([SidebarPreferences.grouping]).
 *
 * Ported from `SidebarBody` in packages/client-core/src/threads/sidebar-sections.ts, with the
 * Threads list's rows in place of its `ThreadsSection`, which held only them and the draft.
 */
sealed interface SidebarBody {
    data class State(
        /** Every group that is not done and not working, in the order of [orderUnreadFirst]. */
        val threads: List<SidebarRow>,
        /** null when no group works, because the shelf is then not drawn. */
        val working: WorkingShelf?,
    ) : SidebarBody

    data class Project(
        /** One section per project, in the order described at [buildProjectSections]. */
        val projects: List<ProjectSection>,
    ) : SidebarBody
}

/**
 * What the Threads tab draws, top to bottom: Waiting on you, Pinned, the body, the Snoozed
 * shelf, the Done shelf.
 *
 * Ported from `SidebarView` in packages/client-core/src/threads/sidebar-sections.ts, without
 * `openGroupKey`.
 */
data class SidebarView(
    /** null when nothing is waiting, because the section is then not drawn. */
    val waiting: WaitingSection?,
    /** The pinned groups that are neither snoozed nor done, the one pinned first at the top. */
    val pinned: List<SidebarRow>,
    val body: SidebarBody,
    /** null when the shelf has nothing to draw: no group is snoozed, or needsMe closes the shelf. */
    val snoozed: SnoozedShelf?,
    val doneShelf: DoneShelf,
)

/**
 * Returns the project sections, in the order the Threads tab lists them: the groups with no
 * project last, the others in the order of [orderGroupProjectIds].
 *
 * [live] is every group that is not done, which decides the projects' order whatever the Show
 * choice is; [shownLive] is those the Show choice keeps. A project with none of them is not
 * listed.
 */
private fun buildProjectSections(
    live: List<GroupRow>,
    shownLive: List<GroupRow>,
    expanded: ExpandedSections,
    showRow: (GroupRow) -> SidebarRow,
): List<ProjectSection> {
    val rowsByProject = shownLive.groupBy { it.projectId }
    // `sortedBy` is stable, so the projects keep their newest-first order.
    return orderGroupProjectIds(live)
        .filter { it in rowsByProject }
        .sortedBy { it == null }
        .map { projectId ->
            val held = orderByTier(rowsByProject.getValue(projectId))
            val isExpanded = projectId in expanded.projectIds
            val shown = if (isExpanded) held else held.take(PROJECT_LIMIT)
            ProjectSection(
                projectId = projectId,
                rows = shown.map(showRow),
                hiddenCount = held.size - shown.size,
                canCollapse = isExpanded && held.size > PROJECT_LIMIT,
                waitingCount = held.sumOf { row -> row.members.count { it.dot == SessionDot.Waiting } },
            )
        }
}

/**
 * Returns the body of the By state grouping from [rows], the groups that are not done and that
 * the Show choice keeps:
 *
 * - the Threads list holds every group that neither works nor waits, and a waiting group that is
 *   unread, in the order of [orderUnreadFirst], with no cap;
 * - the Working shelf holds the groups whose agents work, the most recent first, and is null
 *   when there are none. While it is folded it shows none.
 */
private fun buildStateBody(rows: List<GroupRow>, workingOpen: Boolean, showRow: (GroupRow) -> SidebarRow): SidebarBody {
    // The Working shelf is in the order of a project's list: every row in it has the same tier.
    val working = orderByTier(rows.filter { it.attention.tier == AttentionTier.Working })
    // A waiting group is listed in Waiting on you, so Threads leaves it out, and nothing shows
    // twice. It stays when it also holds an unseen result, which Waiting on you does not show.
    val threads = rows.filter {
        when (it.attention.tier) {
            AttentionTier.Waiting -> it.unread
            AttentionTier.Working -> false
            AttentionTier.Unread, AttentionTier.Rest -> true
        }
    }
    return SidebarBody.State(
        threads = orderUnreadFirst(threads).map(showRow),
        working = if (working.isEmpty()) null else WorkingShelf(working.size, workingOpen, if (workingOpen) working.map(showRow) else emptyList()),
    )
}

/**
 * Returns the Done shelf: every group of [rows], the done groups the Show choice keeps, the most
 * recently done first, with ties in key order. [limit] is how many the shelf shows, or null
 * while it is closed. [DoneShelf.hiddenCount] counts the groups past [limit]. A closed shelf
 * hides them all behind its header, not behind a "more" row, so it is 0 then.
 */
private fun buildDoneShelf(rows: List<GroupRow>, limit: Int?, showRow: (GroupRow) -> SidebarRow): DoneShelf {
    if (limit == null) return DoneShelf(count = rows.size, open = false, rows = emptyList(), hiddenCount = 0)
    val shown = rows.sortedWith(compareByDescending<GroupRow> { it.doneAt }.thenBy { it.key }).take(limit)
    return DoneShelf(count = rows.size, open = true, rows = shown.map(showRow), hiddenCount = rows.size - shown.size)
}

/**
 * Returns the Snoozed shelf, or null when it would draw nothing. [rows] is the snoozed groups
 * ([isRowSnoozed]), so each has a snooze: the timed ones first, the soonest wake first; then
 * those until news, the latest snoozed first; ties by key. A folded shelf shows none.
 */
private fun buildSnoozedShelf(rows: List<GroupRow>, open: Boolean, showRow: (GroupRow) -> SidebarRow): SnoozedShelf? {
    if (rows.isEmpty()) return null
    val (timed, untilNews) = rows.partition { it.snooze?.until != null }
    val sorted = timed.sortedWith(compareBy<GroupRow> { it.snooze?.until }.thenBy { it.key }) +
        untilNews.sortedWith(compareByDescending<GroupRow> { it.snooze?.at }.thenBy { it.key })
    return SnoozedShelf(count = sorted.size, open = open, rows = if (open) sorted.map(showRow) else emptyList())
}

/**
 * Returns the lines an unfolded row draws, one per session in the group's order, with the quiet
 * ones folded into one "n quiet" line when more than two are quiet and at least one other line
 * would still show. A session is quiet when it neither waits nor works and is not unread; a Done
 * Thread and an ended Agent session are quiet. A group whose sessions are all quiet shows every
 * line, because a lone "n quiet" line would only make the user press again. [quietShown] is
 * true when the user pressed the "n quiet" line, which shows every session.
 */
private fun listLines(row: GroupRow, quietShown: Boolean): List<SidebarLine> {
    val (quiet, others) = row.members.partition { it.dot == SessionDot.Quiet && !it.unread }
    val folds = quiet.size > 2 && !quietShown && others.isNotEmpty()
    if (!folds) return row.members.map(SidebarLine::Member)
    return others.map(SidebarLine::Member) + SidebarLine.Quiet(quiet.size)
}

/**
 * Returns the session a tap on [row] opens: the session last opened from it ([lastOpen], by row
 * key) while the group still holds it, else the lead.
 *
 * Ported from `pickOpenId` in
 * packages/client-core/src/threads/sidebar-sections.ts, without the open session (`selectedId`).
 */
fun pickOpenId(row: GroupRow, lastOpen: Map<String, String>): String =
    lastOpen[row.key]?.takeIf { id -> row.members.any { it.sessionId == id } } ?: row.leadId

/**
 * Returns what the Threads tab draws for [presentation] under the user's [choices], top to
 * bottom: Waiting on you ([SidebarChoices.waiting] is listWaiting's output, a Done Thread's entry
 * included, because a question never hides), the pinned groups, the body, which is the Threads
 * list and the Working shelf or one section per project, the Snoozed shelf and the Done shelf.
 *
 * Every decision is made here: which rows show, their order, the session a row opens, which
 * lines an unfolded row draws. The screen only lays the result out. A grouping this build does
 * not know acts as the default, By state.
 *
 * Ported from `selectSidebar` in packages/client-core/src/threads/sidebar-sections.ts, without
 * the open session, the unread latch, the draft and the seats (see the top of this file).
 */
fun selectSidebar(presentation: SessionPresentation, choices: SidebarChoices): SidebarView {
    val (now, waiting, expanded, doneShelfLimit, unfolded, quietShown, lastOpen, preferences) = choices
    val showRow = { row: GroupRow ->
        val isUnfolded = row.summary != null && row.key in unfolded
        SidebarRow(
            row = row,
            openId = pickOpenId(row, lastOpen),
            unfolded = isUnfolded,
            lines = if (isUnfolded) listLines(row, row.key in quietShown) else emptyList(),
        )
    }
    val needsMe = preferences.show == SidebarShow.NeedsMe
    val (done, live) = presentation.groupRows.partition { it.doneAt != null }
    val (snoozed, awake) = live.partition { isRowSnoozed(it, now) }
    val (pinned, unpinned) = awake.partition { it.pinnedAt != null }
    val shownLive = filterRowsByShow(unpinned, preferences.show)
    val shownWaiting = if (expanded.waiting) waiting else waiting.take(WAITING_LIMIT)
    return SidebarView(
        waiting = if (waiting.isEmpty()) {
            null
        } else {
            WaitingSection(shownWaiting, waiting.size - shownWaiting.size, expanded.waiting && waiting.size > WAITING_LIMIT)
        },
        pinned = pinned.sortedWith(compareBy<GroupRow> { it.pinnedAt }.thenBy { it.key }).map(showRow),
        body = if (preferences.grouping == SidebarGrouping.Project) {
            SidebarBody.Project(buildProjectSections(live, shownLive, expanded, showRow))
        } else {
            buildStateBody(shownLive, preferences.workingOpen, showRow)
        },
        // Only "Only what needs me" touches the two shelves: it closes them. A done group that
        // still runs keeps its working pose, so "Hide working" must not take it out of its shelf.
        snoozed = buildSnoozedShelf(if (needsMe) emptyList() else snoozed, preferences.snoozedOpen, showRow),
        doneShelf = buildDoneShelf(if (needsMe) emptyList() else done, doneShelfLimit.takeUnless { needsMe }, showRow),
    )
}

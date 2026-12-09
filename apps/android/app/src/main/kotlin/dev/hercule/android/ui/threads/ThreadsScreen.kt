package dev.hercule.android.ui.threads

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import dev.hercule.android.faces.Accessory
import dev.hercule.android.faces.BodyShape
import dev.hercule.android.faces.Face
import dev.hercule.android.faces.Hue
import dev.hercule.android.faces.Look
import dev.hercule.android.faces.Pose
import dev.hercule.android.office.OfficeFace
import dev.hercule.android.office.Waiting
import dev.hercule.android.office.WaitingAssistant
import dev.hercule.android.office.WaitingSession
import dev.hercule.android.office.formatAge
import dev.hercule.android.theme.BoldWeight
import dev.hercule.android.theme.MediumWeight
import dev.hercule.android.theme.RegularWeight
import dev.hercule.android.threads.DONE_SHELF_STEP
import dev.hercule.android.threads.GroupAsk
import dev.hercule.android.threads.RowLinePart
import dev.hercule.android.threads.SidebarBody
import dev.hercule.android.threads.SidebarRow
import dev.hercule.android.threads.SidebarView
import dev.hercule.android.threads.ThreadRowStatus
import dev.hercule.android.threads.buildRowSecondLine
import dev.hercule.android.threads.formatSessionCount
import dev.hercule.android.ui.BureauIcon
import dev.hercule.android.ui.BureauIcons
import dev.hercule.android.ui.ColleagueRow
import dev.hercule.android.ui.CountPill
import dev.hercule.android.ui.LaneHead
import dev.hercule.android.ui.LaneTitle
import dev.hercule.android.ui.ProjectLabel
import dev.hercule.android.ui.Tab
import dev.hercule.android.ui.TabBar
import dev.hercule.android.ui.buildUiTextStyle
import dev.hercule.android.ui.bureauColors
import dev.hercule.android.ui.drawTopHairline
import dev.hercule.android.ui.formatWake
import dev.hercule.android.ui.pickProjectTint
import dev.hercule.android.wire.Project
import dev.hercule.android.wire.SidebarShow
import java.time.ZoneId
import kotlin.time.Instant

/**
 * What the Threads screen draws:
 *
 * - [view]: the rows and sections, as `selectSidebar` selected them;
 * - [show]: the Show choice, which says why a view that holds no row is empty;
 * - [projects]: the projects, which name and tint each section and row;
 * - [now] and [zone]: the moment every age is measured from, and the time zone a snooze's end is
 *   written in;
 * - [waitingCount]: the badge on the tab bar, the Threads that wait on the user
 *   (`countWaitingThreads`).
 */
data class ThreadsUiState(
    val view: SidebarView,
    val show: SidebarShow,
    val projects: List<Project>,
    val now: Instant,
    val zone: ZoneId,
    val waitingCount: Int,
)

/**
 * Draws the Threads screen, the book's mobile/threads.html: the title, then Waiting on you, the
 * body (the Threads list and the Working shelf, or a section per project), the Snoozed shelf and
 * the Done shelf in one list, and the tab bar. When the view holds no row at all, shown or
 * hidden behind a folded shelf or a "more" row, it draws the empty state in place of the list,
 * or, when a Show choice hid every row, one line that says so with a way back.
 *
 * - [onOpenRow] opens a row's session ([SidebarRow.openId]), and [onOpenSession] the session of a
 *   Waiting on you entry.
 * - [onSetWaitingExpanded] and [onSetProjectExpanded] show every entry or row of a section, or
 *   the first few again.
 * - [onSetWorkingOpen] and [onSetSnoozedOpen] unfold or fold those shelves.
 * - [onToggleDone] opens or closes the Done shelf, and [onShowMoreDone] shows more of it.
 * - [onShowEverything] sets the Show choice back to every row.
 * - [onSelectTab] switches tabs.
 */
@Composable
fun ThreadsScreen(
    state: ThreadsUiState,
    onOpenRow: (SidebarRow) -> Unit,
    onOpenSession: (sessionId: String) -> Unit,
    onSetWaitingExpanded: (Boolean) -> Unit,
    onSetProjectExpanded: (projectId: String?, expanded: Boolean) -> Unit,
    onSetWorkingOpen: (Boolean) -> Unit,
    onSetSnoozedOpen: (Boolean) -> Unit,
    onToggleDone: () -> Unit,
    onShowMoreDone: () -> Unit,
    onShowEverything: () -> Unit,
    onSelectTab: (Tab) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = bureauColors
    val view = state.view
    val projectsById = state.projects.associateBy { it.id }
    val projectName = { projectId: String? -> projectsById[projectId]?.name ?: "No project" }
    Column(modifier.fillMaxSize().background(colors.bg)) {
        Text(
            "Threads",
            Modifier
                .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
                .padding(start = 20.dp, end = 20.dp, top = 6.dp, bottom = 10.dp),
            style = buildUiTextStyle(28.sp, BoldWeight, letterSpacing = (-0.02).em),
            color = colors.ink,
        )
        if (holdsNoRow(view)) {
            when (state.show) {
                SidebarShow.NeedsMe -> FilteredEmpty("Nothing needs you", onShowEverything, Modifier.weight(1f))
                SidebarShow.HideWorking -> FilteredEmpty("Every thread is working", onShowEverything, Modifier.weight(1f))
                else -> EmptyThreads(Modifier.weight(1f))
            }
        } else {
            LazyColumn(
                // In landscape the rows keep clear of the camera cutout and the side navigation
                // bar, as the title above them does.
                Modifier.weight(1f).fillMaxWidth().windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)),
                contentPadding = PaddingValues(start = 12.dp, end = 12.dp, bottom = 20.dp),
            ) {
                view.waiting?.let { waiting ->
                    item(key = "waiting", contentType = "head") {
                        LaneHead {
                            LaneTitle("Waiting on you")
                            CountPill(waiting.rows.size + waiting.hiddenCount, waiting = true, Modifier.offset(x = (-2).dp))
                        }
                    }
                    itemsIndexed(waiting.rows, key = { _, entry -> "waiting|${entry.sessionId}" }, contentType = { _, _ -> "row" }) { index, entry ->
                        WaitingLine(entry, state.now, onOpenSession, Modifier.drawRowHairline(index, bureauColors.lineSoft))
                    }
                    addMoreRow("waiting", waiting.hiddenCount, waiting.canCollapse, "${waiting.hiddenCount} more waiting on you", onSetWaitingExpanded)
                }
                when (val body = view.body) {
                    is SidebarBody.State -> {
                        if (body.threads.isNotEmpty()) {
                            item(key = "threads", contentType = "head") { LaneHead { LaneTitle("Threads") } }
                            addRows("threads", body.threads, state, onOpenRow) { buildRowSecondLine(it.row, projectName(it.row.projectId)) }
                        }
                        body.working?.let { working ->
                            item(key = "working", contentType = "head") { ShelfHead("Working", working.count, working.open) { onSetWorkingOpen(!working.open) } }
                            addRows("working", working.rows, state, onOpenRow) { buildRowSecondLine(it.row, projectName(it.row.projectId)) }
                        }
                    }
                    is SidebarBody.Project -> body.projects.forEach { section ->
                        val sectionKey = "project|${section.projectId}"
                        item(key = sectionKey, contentType = "head") { ProjectHead(section.projectId?.let(projectsById::get), section.waitingCount, state.projects) }
                        addRows(sectionKey, section.rows, state, onOpenRow) { buildRowSecondLine(it.row) }
                        addMoreRow(sectionKey, section.hiddenCount, section.canCollapse, "${section.hiddenCount} more") {
                            onSetProjectExpanded(section.projectId, it)
                        }
                    }
                }
                view.snoozed?.let { snoozed ->
                    item(key = "snoozed", contentType = "head") { ShelfHead("Snoozed", snoozed.count, snoozed.open) { onSetSnoozedOpen(!snoozed.open) } }
                    addRows("snoozed", snoozed.rows, state, onOpenRow) { buildRowSecondLine(it.row, projectName(it.row.projectId), it.row.snooze) }
                }
                val done = view.doneShelf
                if (done.count > 0) {
                    item(key = "done", contentType = "head") { ShelfHead("Done", done.count, done.open, onToggleDone) }
                    itemsIndexed(done.rows, key = { _, row -> "done|${row.row.key}" }, contentType = { _, _ -> "row" }) { index, row ->
                        // The book dims the whole row, the line above it included.
                        DoneRowLine(row, state, onOpenRow, Modifier.alpha(0.6f).drawRowHairline(index, bureauColors.lineSoft))
                    }
                    if (done.hiddenCount > 0) {
                        item(key = "done|more", contentType = "more") {
                            ShowMoreRow("Show ${minOf(done.hiddenCount, DONE_SHELF_STEP)} more", fewer = false, onShowMoreDone)
                        }
                    }
                }
            }
        }
        TabBar(Tab.Threads, state.waitingCount, onSelectTab)
    }
}

/**
 * Checks whether [view] holds no row anywhere: nothing waits, the body is empty, and no shelf
 * holds a row, folded or not. A view whose only rows are in a folded shelf still draws the
 * shelf's head, so the rows can be unfolded.
 */
private fun holdsNoRow(view: SidebarView): Boolean {
    val bodyIsEmpty = when (val body = view.body) {
        is SidebarBody.State -> body.threads.isEmpty() && body.working == null
        is SidebarBody.Project -> body.projects.isEmpty()
    }
    return view.waiting == null && bodyIsEmpty && view.snoozed == null && view.doneShelf.count == 0
}

/** Draws the hairline above the row at [index] of a section unless it is the first, the book's `.row + .row`. */
private fun Modifier.drawRowHairline(index: Int, color: Color): Modifier = if (index > 0) drawTopHairline(color) else this

/**
 * Adds [rows] to the list, each keyed by [sectionKey] and its row's key, because a row can be
 * listed in two sections. [buildLine] returns the parts of each row's second line.
 */
private fun LazyListScope.addRows(
    sectionKey: String,
    rows: List<SidebarRow>,
    state: ThreadsUiState,
    onOpen: (SidebarRow) -> Unit,
    buildLine: (SidebarRow) -> List<RowLinePart>,
) {
    itemsIndexed(rows, key = { _, row -> "$sectionKey|${row.row.key}" }, contentType = { _, _ -> "row" }) { index, row ->
        val line = buildLine(row)
        ColleagueRow(
            OfficeFace(seed = row.row.leadId, pose = row.row.pose, isAssistant = false),
            row.row.title,
            onOpen = { onOpen(row) },
            end = {},
            modifier = Modifier.drawRowHairline(index, bureauColors.lineSoft),
        ) {
            Text(
                buildLineText(line, state),
                style = buildUiTextStyle(12.sp, RegularWeight).copy(fontFeatureSettings = TABULAR_FIGURES),
                color = bureauColors.muted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

/**
 * Adds the last row of a capped section: "[moreLabel]" while it hides [hiddenCount] entries, or
 * "Show fewer" when [canCollapse]. [onSetExpanded] receives true to show every entry.
 */
private fun LazyListScope.addMoreRow(sectionKey: String, hiddenCount: Int, canCollapse: Boolean, moreLabel: String, onSetExpanded: (Boolean) -> Unit) {
    if (hiddenCount == 0 && !canCollapse) return
    item(key = "$sectionKey|more", contentType = "more") {
        if (canCollapse) {
            ShowMoreRow("Show fewer", fewer = true) { onSetExpanded(false) }
        } else {
            ShowMoreRow(moreLabel, fewer = false) { onSetExpanded(true) }
        }
    }
}

/**
 * Writes a row's second line from its [parts], joined by " · ", in the colours of the desktop's
 * sidebar: Working in the accent's ink, Approval and Question bold in the waiting colour, Queued
 * and Offline faint, and the question in the waiting colour, after the asking session's label in
 * bold.
 */
@Composable
private fun buildLineText(parts: List<RowLinePart>, state: ThreadsUiState): AnnotatedString {
    val colors = bureauColors
    return buildAnnotatedString {
        parts.forEachIndexed { index, part ->
            if (index > 0) append(" · ")
            when (part) {
                is RowLinePart.State -> {
                    val style = when (part.status) {
                        ThreadRowStatus.Working -> SpanStyle(color = colors.accentInk)
                        ThreadRowStatus.Approval, ThreadRowStatus.Question -> SpanStyle(color = colors.youInk, fontWeight = BoldWeight)
                        ThreadRowStatus.Queued, ThreadRowStatus.Offline, ThreadRowStatus.Age -> SpanStyle(color = colors.faint)
                    }
                    withStyle(style) { append(part.word) }
                }
                is RowLinePart.Ask -> withStyle(SpanStyle(color = colors.youInk)) { appendAsk(part.ask) }
                is RowLinePart.Project -> append(part.name)
                is RowLinePart.Age -> append(formatAge(part.at, state.now))
                is RowLinePart.Wake -> append(formatWake(part.until, state.now, state.zone))
            }
        }
    }
}

/** Appends what [ask] asks: "<label> asks · <question>" with the label in bold, or the question alone when the lead asks. */
private fun AnnotatedString.Builder.appendAsk(ask: GroupAsk) {
    ask.askerLabel?.let {
        withStyle(SpanStyle(fontWeight = BoldWeight)) { append(it) }
        append(" asks · ")
    }
    append(ask.question)
}

/**
 * Draws one entry of Waiting on you: the face of its session, waiting; the name of the row that
 * holds the session; its age; and the question in the waiting colour, after the asking session's
 * label when it is not the lead. A tap opens the asking session.
 */
@Composable
private fun WaitingLine(entry: Waiting, now: Instant, onOpen: (sessionId: String) -> Unit, modifier: Modifier) {
    val colors = bureauColors
    val (title, askerLabel) = when (entry) {
        is WaitingSession -> entry.groupName to entry.askerLabel
        is WaitingAssistant -> entry.name to null
    }
    ColleagueRow(
        OfficeFace(seed = entry.sessionId, pose = Pose.Waiting, isAssistant = false),
        title,
        onOpen = { onOpen(entry.sessionId) },
        end = { StatusWord(formatAge(entry.activityAt, now)) },
        modifier = modifier,
    ) {
        Text(
            buildAnnotatedString { appendAsk(GroupAsk(askerLabel, entry.question)) },
            style = buildUiTextStyle(12.sp, MediumWeight),
            color = colors.youInk,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * Draws a row of the Done shelf. Its second line is the project's swatch and name, or "No
 * project", then the row's session count when it holds two or more sessions ("3 threads"), then
 * the time since it was done.
 */
@Composable
private fun DoneRowLine(row: SidebarRow, state: ThreadsUiState, onOpen: (SidebarRow) -> Unit, modifier: Modifier) {
    val colors = bureauColors
    val group = row.row
    val project = state.projects.firstOrNull { it.id == group.projectId }
    val after = listOfNotNull(
        group.summary?.let { formatSessionCount(group.members.map { it.kind }) },
        // Every row of the Done shelf has a doneAt.
        formatAge(checkNotNull(group.doneAt), state.now),
    )
    ColleagueRow(
        OfficeFace(seed = group.leadId, pose = group.pose, isAssistant = false),
        group.title,
        onOpen = { onOpen(row) },
        end = {},
        modifier = modifier,
    ) {
        // A long name ellipsizes, so the session count and the age always show.
        ProjectLabel(
            project?.name ?: "No project",
            project?.let { pickProjectTint(it, state.projects, colors) },
            colors.muted,
            Modifier.weight(1f, fill = false),
        )
        Text(
            after.joinToString(" · ", prefix = " · "),
            style = buildUiTextStyle(12.sp).copy(fontFeatureSettings = TABULAR_FIGURES),
            color = colors.muted,
            maxLines = 1,
        )
    }
}

/**
 * Draws a project's head: its swatch and name, and how many of its sessions wait on the user when
 * any does. A null [project] is the rows in no project, whose swatch is an outline only.
 */
@Composable
private fun ProjectHead(project: Project?, waitingCount: Int, projects: List<Project>) {
    val colors = bureauColors
    LaneHead {
        ProjectLabel(
            project?.name ?: "No project",
            project?.let { pickProjectTint(it, projects, colors) },
            colors.muted,
            Modifier.weight(1f),
            weight = BoldWeight,
        )
        if (waitingCount > 0) {
            Text(
                if (waitingCount == 1) "1 needs you" else "$waitingCount need you",
                style = buildUiTextStyle(12.sp, MediumWeight).copy(fontFeatureSettings = TABULAR_FIGURES),
                color = colors.youInk,
            )
        }
    }
}

/**
 * Draws a shelf's head, the book's `.done-h`: the [title], the [count], and a chevron that turns
 * up while the shelf is [open]. A tap calls [onToggle].
 */
@Composable
private fun ShelfHead(title: String, count: Int, open: Boolean, onToggle: () -> Unit) {
    val colors = bureauColors
    // The book's head is 44 dp tall; 48 dp keeps the touch area Android asks for.
    LaneHead(
        Modifier
            .heightIn(min = 48.dp)
            .clickable(role = Role.Button, onClickLabel = if (open) "Hide $title threads" else "Show $title threads", onClick = onToggle),
    ) {
        LaneTitle(title)
        CountPill(count, waiting = false, Modifier.offset(x = (-2).dp))
        Spacer(Modifier.weight(1f))
        BureauIcon(BureauIcons.ChevronDown, colors.muted, Modifier.rotate(if (open) 180f else 0f))
    }
}

/** Draws the last row of a section, the book's `.more-row`: [label], and a chevron that points up when the row shows [fewer] rows. */
@Composable
private fun ShowMoreRow(label: String, fewer: Boolean, onClick: () -> Unit) {
    val colors = bureauColors
    Row(
        Modifier
            .fillMaxWidth()
            .heightIn(min = 54.dp)
            .drawTopHairline(colors.lineSoft)
            .clickable(role = Role.Button, onClick = onClick)
            .padding(8.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, Modifier.weight(1f), style = buildUiTextStyle(13.sp, MediumWeight), color = colors.ink)
        BureauIcon(BureauIcons.ChevronDown, colors.muted, Modifier.rotate(if (fewer) 180f else 0f))
    }
}

/** Draws the age at the end of a Waiting on you entry: small and faint. */
@Composable
private fun StatusWord(text: String) {
    Text(text, style = buildUiTextStyle(12.sp).copy(fontFeatureSettings = TABULAR_FIGURES), color = bureauColors.faint)
}

/** The OpenType feature for figures of one width, the book's `font-variant-numeric: tabular-nums`, so ages and counts line up. */
private const val TABULAR_FIGURES = "tnum"

/** The book's look for the assistant every new install starts with, named Hercule: crew.js `CAST.Hercule`. */
private val FirstAssistantLook = Look(Hue.Sky, BodyShape.Round, listOf(Accessory.Tache, Accessory.Homburg), headwear = null)

/**
 * Draws the empty state, the book's `.empty`: Hercule asleep, and one calm line where the list
 * would be. It scrolls, because in landscape the book's top space leaves no room for the line.
 */
@Composable
private fun EmptyThreads(modifier: Modifier) {
    val colors = bureauColors
    Column(
        modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(start = 40.dp, end = 40.dp, top = 188.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Face(FirstAssistantLook, Pose.Asleep, 56.dp, colors, Modifier.padding(bottom = 10.dp), badgeRing = colors.bg)
        Text("No threads yet", style = buildUiTextStyle(17.sp, BoldWeight), color = colors.ink)
        Text(
            "A thread you start on your Mac or from Intake shows here, under its project.",
            Modifier.widthIn(max = 270.dp),
            style = buildUiTextStyle(13.sp, lineHeight = 1.45f),
            color = colors.muted,
            textAlign = TextAlign.Center,
        )
    }
}

/**
 * Draws the list's place when the Show choice hid every row, as the desktop does: [reason], then
 * "Show everything", which calls [onShowEverything], in one centred line.
 */
@Composable
private fun FilteredEmpty(reason: String, onShowEverything: () -> Unit, modifier: Modifier) {
    val colors = bureauColors
    val style = buildUiTextStyle(13.sp)
    Row(
        modifier.fillMaxWidth().padding(horizontal = 20.dp),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.Top,
    ) {
        Row(Modifier.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("$reason · ", style = style, color = colors.muted)
            Text(
                "Show everything",
                Modifier
                    .heightIn(min = 48.dp)
                    .clickable(role = Role.Button, onClick = onShowEverything)
                    .wrapContentHeight(),
                style = buildUiTextStyle(13.sp, MediumWeight),
                color = colors.accentInk,
            )
        }
    }
}

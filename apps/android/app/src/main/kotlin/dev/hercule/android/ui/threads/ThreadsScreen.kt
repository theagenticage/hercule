package dev.hercule.android.ui.threads

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.wrapContentHeight
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.collapse
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.expand
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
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
import dev.hercule.android.threads.ArchivePlan
import dev.hercule.android.threads.AttentionTier
import dev.hercule.android.threads.DEFAULT_SIDEBAR_PREFERENCES
import dev.hercule.android.threads.DONE_SHELF_STEP
import dev.hercule.android.threads.GroupAsk
import dev.hercule.android.threads.GroupMember
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.threads.GroupSummary
import dev.hercule.android.threads.RowAction
import dev.hercule.android.threads.RowChange
import dev.hercule.android.threads.RowLinePart
import dev.hercule.android.threads.SessionDot
import dev.hercule.android.threads.SidebarBody
import dev.hercule.android.threads.SidebarLine
import dev.hercule.android.threads.SidebarPreferences
import dev.hercule.android.threads.SidebarRow
import dev.hercule.android.threads.SidebarView
import dev.hercule.android.threads.ThreadRowStatus
import dev.hercule.android.threads.buildRowSecondLine
import dev.hercule.android.threads.describeThreadRowState
import dev.hercule.android.threads.formatSessionCount
import dev.hercule.android.threads.listRowActions
import dev.hercule.android.threads.pickOpenId
import dev.hercule.android.threads.pickRowSwipes
import dev.hercule.android.threads.planArchiveAll
import dev.hercule.android.ui.BureauIcon
import dev.hercule.android.ui.BureauIcons
import dev.hercule.android.ui.ColleagueFace
import dev.hercule.android.ui.ColleagueRow
import dev.hercule.android.ui.CountPill
import dev.hercule.android.ui.IconButton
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
import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.SidebarShow
import java.time.ZoneId
import kotlin.time.Instant
import kotlinx.coroutines.launch

/**
 * What the Threads screen draws:
 *
 * - [view]: the rows and sections, as `selectSidebar` selected them;
 * - [preferences]: the sidebar preferences as drawn, a choice not yet written and a value this
 *   build does not know included, which the Arrange sheet ticks and which say why a view that
 *   holds no row is empty;
 * - [projects]: the projects, which name and tint each section and row;
 * - [now] and [zone]: the moment every age is measured from, and the time zone a snooze's end is
 *   written in;
 * - [waitingCount]: the badge on the tab bar, how many sessions wait on the user, as Waiting on
 *   you lists them (`SessionPresentation.waitingSessions`);
 * - [groupRows]: every row of the presentation by its key, drawn or not, which the row sheet looks
 *   its row up in;
 * - [lastOpen]: the session last opened from each row, by row key, which decides the session a
 *   row opens ([pickOpenId]) and so the one its sheet marks unread.
 */
data class ThreadsUiState(
    val view: SidebarView,
    val preferences: SidebarPreferences,
    val projects: List<Project>,
    val now: Instant,
    val zone: ZoneId,
    val waitingCount: Int,
    val groupRows: Map<String, GroupRow>,
    val lastOpen: Map<String, String>,
)

/**
 * Draws the Threads screen, the book's mobile/threads.html: the title with the button that opens
 * the [ArrangeSheet], then Waiting on you, Pinned, the
 * body (the Threads list and the Working shelf, or a section per project), the Snoozed shelf and
 * the Done shelf in one list, and the tab bar. When the view holds no row at all, shown or
 * hidden behind a folded shelf or a "more" row, it draws the empty state in place of the list,
 * or, when a Show choice hid every row, one line that says so with a way back.
 *
 * - [onOpenFromRow] opens a session from a row: the row's [SidebarRow.openId] on a tap on the
 *   row, a line's session on a tap on the line. It receives the row's key and the session's id.
 *   [onOpenSession] opens the session of a Waiting on you entry.
 * - [onToggleUnfolded] unfolds or folds a row of 2 or more sessions, and [onShowQuiet] shows the
 *   quiet sessions of an unfolded row's "n quiet" line; both receive the row's key.
 * - [onSetWaitingExpanded] and [onSetProjectExpanded] show every entry or row of a section, or
 *   the first few again.
 * - [onSetWorkingOpen] and [onSetSnoozedOpen] unfold or fold those shelves.
 * - [onToggleDone] opens or closes the Done shelf, and [onShowMoreDone] shows more of it.
 * - [onSetGrouping] and [onSetShow] save a choice of the Arrange sheet; the empty line's "Show
 *   everything" saves Show as all.
 * - A long press on a row that offers actions opens its [RowSheet]; [onRowAction] takes the action
 *   picked there on the row as it is then. TalkBack offers the same actions as the row's custom
 *   actions ([buildRowCustomActions]). A row swipes left and right as [pickRowSwipes] says
 *   ([SwipeRow]). Snooze, from a swipe or TalkBack, opens the sheet straight at the snooze choices.
 *   An unfolded line, a Waiting on you entry and a section's head offer nothing.
 * - Archive… in a row's sheet, and "Archive all" at the end of the open Done shelf's head, read
 *   how long an archived workspace is kept ([readArchiveKeptDays], null when the read failed, which
 *   opens nothing), then open the [ArchiveDialog], whose Archive calls [onArchive]. While it
 *   shows, it asks about the rows as they are now: the row by its key, or "Archive all"'s plan
 *   ([planArchiveAll]) made again from every row on the shelf, drawn or not.
 * - [onSelectTab] switches tabs.
 */
@Composable
fun ThreadsScreen(
    state: ThreadsUiState,
    onOpenFromRow: (rowKey: String, sessionId: String) -> Unit,
    onOpenSession: (sessionId: String) -> Unit,
    onSetWaitingExpanded: (Boolean) -> Unit,
    onSetProjectExpanded: (projectId: String?, expanded: Boolean) -> Unit,
    onSetWorkingOpen: (Boolean) -> Unit,
    onSetSnoozedOpen: (Boolean) -> Unit,
    onToggleDone: () -> Unit,
    onShowMoreDone: () -> Unit,
    onSetGrouping: (SidebarGrouping) -> Unit,
    onSetShow: (SidebarShow) -> Unit,
    onToggleUnfolded: (rowKey: String) -> Unit,
    onShowQuiet: (rowKey: String) -> Unit,
    onRowAction: (GroupRow, RowChange) -> Unit,
    readArchiveKeptDays: suspend () -> Int?,
    onArchive: (ArchivePlan) -> Unit,
    onSelectTab: (Tab) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = bureauColors
    val view = state.view
    val projectsById = state.projects.associateBy { it.id }
    val projectName = { projectId: String? -> projectsById[projectId]?.name ?: "No project" }
    val preferences = state.preferences
    var arranging by rememberSaveable { mutableStateOf(false) }
    var sheet by rememberSaveable { mutableStateOf<RowSheetOpening?>(null) }
    var archiving by rememberSaveable { mutableStateOf<ArchiveConfirmation?>(null) }
    val scope = rememberCoroutineScope()
    val askToArchive = { rowKey: String? ->
        scope.launch { readArchiveKeptDays()?.let { archiving = ArchiveConfirmation(rowKey, it) } }
        Unit
    }
    // Planned only while the head shows "Archive all" or its confirmation shows: it sorts the whole shelf.
    val archiveAll = if (view.doneShelf.open || archiving?.let { it.rowKey == null } == true) planArchiveAll(state.groupRows.values.toList()) else null
    // What a swipe or a custom action does; the sheet takes its own actions.
    val takeRowAction: (GroupRow, RowAction) -> Unit = { row, action ->
        when (action) {
            RowAction.Snooze -> sheet = RowSheetOpening(row.key, atChoices = true)
            is RowAction.Archive -> askToArchive(row.key)
            is RowChange -> onRowAction(row, action)
        }
    }
    val actions = RowTaps(onOpenFromRow, onToggleUnfolded, onShowQuiet, onLongPress = { sheet = RowSheetOpening(it, atChoices = false) }, takeRowAction)
    val showEverything = { onSetShow(SidebarShow.All) }
    Column(modifier.fillMaxSize().background(colors.bg)) {
        Row(
            Modifier
                .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
                .padding(start = 20.dp, end = 20.dp, top = 6.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                "Threads",
                Modifier.weight(1f),
                style = buildUiTextStyle(28.sp, BoldWeight, letterSpacing = (-0.02).em),
                color = colors.ink,
            )
            // Drawn on while the list is not arranged the default way, so a hidden row is never a
            // surprise, and TalkBack says so. It opens the choices and toggles nothing, so it stays a button.
            val arranged = preferences.grouping != DEFAULT_SIDEBAR_PREFERENCES.grouping || preferences.show != DEFAULT_SIDEBAR_PREFERENCES.show
            IconButton(
                BureauIcons.Filter,
                "Arrange threads",
                onClick = { arranging = true },
                modifier = Modifier.semantics { stateDescription = if (arranged) "Custom arrangement" else "Default arrangement" },
                on = arranged,
            )
        }
        if (holdsNoRow(view)) {
            when (preferences.show) {
                SidebarShow.NeedsMe -> FilteredEmpty("Nothing needs you", showEverything, Modifier.weight(1f))
                SidebarShow.HideWorking -> FilteredEmpty("Every thread is working", showEverything, Modifier.weight(1f))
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
                if (view.pinned.isNotEmpty()) {
                    item(key = "pinned", contentType = "head") { LaneHead { LaneTitle("Pinned") } }
                    addRows("pinned", view.pinned, state, actions) { SecondLine(buildRowSecondLine(it.row, projectName(it.row.projectId)), state) }
                }
                when (val body = view.body) {
                    is SidebarBody.State -> {
                        if (body.threads.isNotEmpty()) {
                            item(key = "threads", contentType = "head") { LaneHead { LaneTitle("Threads") } }
                            addRows("threads", body.threads, state, actions) { SecondLine(buildRowSecondLine(it.row, projectName(it.row.projectId)), state) }
                        }
                        body.working?.let { working ->
                            item(key = "working", contentType = "head") { ShelfHead("Working", working.count, working.open, onToggle = { onSetWorkingOpen(!working.open) }) }
                            addRows("working", working.rows, state, actions) { SecondLine(buildRowSecondLine(it.row, projectName(it.row.projectId)), state) }
                        }
                    }
                    is SidebarBody.Project -> body.projects.forEach { section ->
                        val sectionKey = "project|${section.projectId}"
                        item(key = sectionKey, contentType = "head") { ProjectHead(section.projectId?.let(projectsById::get), section.waitingCount, state.projects) }
                        addRows(sectionKey, section.rows, state, actions) { SecondLine(buildRowSecondLine(it.row), state) }
                        addMoreRow(sectionKey, section.hiddenCount, section.canCollapse, "${section.hiddenCount} more") {
                            onSetProjectExpanded(section.projectId, it)
                        }
                    }
                }
                view.snoozed?.let { snoozed ->
                    item(key = "snoozed", contentType = "head") { ShelfHead("Snoozed", snoozed.count, snoozed.open, onToggle = { onSetSnoozedOpen(!snoozed.open) }) }
                    addRows("snoozed", snoozed.rows, state, actions) {
                        SecondLine(buildRowSecondLine(it.row, projectName(it.row.projectId), it.row.snooze), state)
                    }
                }
                val done = view.doneShelf
                if (done.count > 0) {
                    item(key = "done", contentType = "head") {
                        ShelfHead("Done", done.count, done.open, onToggleDone) {
                            if (archiveAll != null) ArchiveAllButton(archiveAll) { askToArchive(null) }
                        }
                    }
                    // The book dims the whole row, the line above it included, and so its lines.
                    addRows("done", done.rows, state, actions, Modifier.alpha(0.6f)) { DoneSecondLine(it, state) }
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
    if (arranging) ArrangeSheet(preferences, onSetGrouping, onSetShow, onDismiss = { arranging = false })
    sheet?.let {
        RowSheet(
            it.rowKey,
            it.atChoices,
            state.groupRows,
            { row -> pickOpenId(row, state.lastOpen) },
            state.now,
            state.zone,
            onRowAction,
            onArchive = askToArchive,
            onDismiss = { sheet = null },
        )
    }
    archiving?.let { confirmation ->
        val plan = if (confirmation.rowKey == null) archiveAll else state.groupRows[confirmation.rowKey]?.let(::planArchiveRow)
        ArchiveDialog(plan, confirmation.keptDays, onArchive, onDismiss = { archiving = null })
    }
}

/**
 * Checks whether [view] holds no row anywhere: nothing waits or is pinned, the body is empty, and no shelf
 * holds a row, folded or not. A view whose only rows are in a folded shelf still draws the
 * shelf's head, so the rows can be unfolded.
 */
private fun holdsNoRow(view: SidebarView): Boolean {
    val bodyIsEmpty = when (val body = view.body) {
        is SidebarBody.State -> body.threads.isEmpty() && body.working == null
        is SidebarBody.Project -> body.projects.isEmpty()
    }
    return view.waiting == null && view.pinned.isEmpty() && bodyIsEmpty && view.snoozed == null && view.doneShelf.count == 0
}

/** Draws the hairline above the row at [index] of a section unless it is the first, the book's `.row + .row`. */
private fun Modifier.drawRowHairline(index: Int, color: Color): Modifier = if (index > 0) drawTopHairline(color) else this

/**
 * What a tap on a row or one of its lines does: the screen's callbacks of the same names,
 * [onLongPress], which opens the sheet of the row with the key it receives, and [onAction], which
 * takes an action of a row's swipe or custom action on it.
 */
private class RowTaps(
    val onOpenFromRow: (rowKey: String, sessionId: String) -> Unit,
    val onToggleUnfolded: (rowKey: String) -> Unit,
    val onShowQuiet: (rowKey: String) -> Unit,
    val onLongPress: (rowKey: String) -> Unit,
    val onAction: (GroupRow, RowAction) -> Unit,
)

/**
 * Adds [rows] to the list, each followed by one item per line while it is unfolded. Every item
 * is keyed by [sectionKey] and its row's key, because a row can be listed in two sections, and a
 * line by its session too. [modifier] applies to the rows and their lines alike, and
 * [secondLine] draws each row's second line.
 */
private fun LazyListScope.addRows(
    sectionKey: String,
    rows: List<SidebarRow>,
    state: ThreadsUiState,
    actions: RowTaps,
    modifier: Modifier = Modifier,
    secondLine: @Composable RowScope.(SidebarRow) -> Unit,
) {
    rows.forEachIndexed { index, row ->
        val rowKey = row.row.key
        item(key = "$sectionKey|$rowKey", contentType = "row") {
            val rowActions = listRowActions(row.row, row.openId, state.now)
            SwipeRow(pickRowSwipes(row.row, state.now), onSwipe = { actions.onAction(row.row, it) }) {
                GroupRowLine(
                    row,
                    onOpen = { actions.onOpenFromRow(rowKey, row.openId) },
                    onLongPress = { actions.onLongPress(rowKey) }.takeIf { rowActions.isNotEmpty() },
                    customActions = buildRowCustomActions(rowActions) { actions.onAction(row.row, it) },
                    onToggleUnfolded = { actions.onToggleUnfolded(rowKey) },
                    modifier = modifier.drawRowHairline(index, bureauColors.lineSoft),
                ) { secondLine(row) }
            }
        }
        row.lines.forEach { line ->
            when (line) {
                is SidebarLine.Member -> item(key = "$sectionKey|$rowKey|${line.member.sessionId}", contentType = "line") {
                    MemberLine(line.member, state, onOpen = { actions.onOpenFromRow(rowKey, line.member.sessionId) }, modifier)
                }
                is SidebarLine.Quiet -> item(key = "$sectionKey|$rowKey|quiet", contentType = "quiet") {
                    QuietLine(line.count, onShow = { actions.onShowQuiet(rowKey) }, modifier)
                }
            }
        }
    }
}

/**
 * Draws a row of one group, the book's `.row`, with the desktop's group row on its first line:
 *
 * - the face, seeded by the lead's id, in the row's pose;
 * - the unread mark and a bold title while [SidebarRow.row] is unread, which TalkBack says as the
 *   row's state; else a title in the muted ink while the row is in the working tier, which an
 *   unread row never is, so the rows that need the user stand out;
 * - for a group of 2 or more sessions, its [DotsButton], which unfolds and folds the row with
 *   [onToggleUnfolded], a target of its own beside the row's;
 * - [secondLine] under the title.
 *
 * A tap elsewhere on the row calls [onOpen], and a long press [onLongPress], unless it is null
 * because the row offers no action. TalkBack offers [customActions] on the row.
 */
@Composable
private fun GroupRowLine(
    row: SidebarRow,
    onOpen: () -> Unit,
    onLongPress: (() -> Unit)?,
    customActions: List<CustomAccessibilityAction>,
    onToggleUnfolded: () -> Unit,
    modifier: Modifier,
    secondLine: @Composable RowScope.() -> Unit,
) {
    val colors = bureauColors
    val group = row.row
    Row(
        modifier
            .fillMaxWidth()
            .heightIn(min = 62.dp)
            .combinedClickable(
                role = Role.Button,
                onClickLabel = "Open ${group.title}",
                onLongClickLabel = "Show actions",
                onLongClick = onLongPress,
                onClick = onOpen,
            )
            .semantics { if (group.unread) stateDescription = "Unread" }
            .offerCustomActions(customActions)
            .padding(horizontal = 8.dp, vertical = 9.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        ColleagueFace(OfficeFace(seed = group.leadId, pose = group.pose, isAssistant = false), 36.dp, badgeRing = colors.bg)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                if (group.unread) UnreadMark()
                Text(
                    group.title,
                    Modifier.weight(1f),
                    style = buildUiTextStyle(15.sp, if (group.unread) BoldWeight else MediumWeight),
                    color = if (group.attention.tier == AttentionTier.Working) colors.muted else colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                group.summary?.let { DotsButton(it, row.unfolded, onToggleUnfolded) }
            }
            Row(verticalAlignment = Alignment.CenterVertically, content = secondLine)
        }
    }
}

/**
 * Draws the dots of a group of 2 or more sessions ([SessionDots]), then a chevron that points
 * up while the row is [unfolded]. It is one button, touched 48 dp tall, even with no dot
 * to draw, that calls [onToggle]. TalkBack names it "<summary>. Unfold" or "<summary>. Fold" and
 * says whether the row is expanded.
 */
@Composable
private fun DotsButton(summary: GroupSummary, unfolded: Boolean, onToggle: () -> Unit) {
    val colors = bureauColors
    Row(
        Modifier
            .clickable(role = Role.Button, onClick = onToggle)
            .clearAndSetSemantics {
                contentDescription = "${summary.label}. ${if (unfolded) "Fold" else "Unfold"}"
                if (unfolded) {
                    collapse { onToggle(); true }
                } else {
                    expand { onToggle(); true }
                }
            }
            .heightIn(min = 22.dp)
            .padding(horizontal = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        SessionDots(summary)
        BureauIcon(BureauIcons.ChevronDown, colors.muted, Modifier.rotate(if (unfolded) 180f else 0f), size = 12.dp)
    }
}

/** Draws the unread mark, the desktop's `.side-unread`: a 6 dp dot in the ink. It is decorative; the row or line says "Unread" as its state. */
@Composable
private fun UnreadMark() {
    Box(Modifier.size(6.dp).background(bureauColors.ink, CircleShape))
}

/**
 * Where an unfolded row's lines start: under the row's title, past the row's 8 dp padding, its
 * 36 dp face and the 12 dp gap after it.
 */
private val LINE_INDENT = 56.dp

/**
 * Draws one session of an unfolded row, 48 dp tall: the unread mark while [GroupMember.unread],
 * its label, then its state word, or its age when it has none, and a check for a Thread marked
 * Done. TalkBack names it [GroupMember.accessibleName]. A tap calls [onOpen].
 */
@Composable
private fun MemberLine(member: GroupMember, state: ThreadsUiState, onOpen: () -> Unit, modifier: Modifier) {
    val colors = bureauColors
    val status = if (member.status == ThreadRowStatus.Age) {
        RowLinePart.Age(member.activityAt)
    } else {
        RowLinePart.State(member.status, describeThreadRowState(member.status))
    }
    Row(
        modifier
            .fillMaxWidth()
            .height(48.dp)
            .clickable(role = Role.Button, onClick = onOpen)
            .semantics {
                contentDescription = member.accessibleName
                if (member.unread) stateDescription = "Unread"
            }
            .padding(start = LINE_INDENT, end = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (member.unread) UnreadMark()
        Text(member.label, Modifier.weight(1f), style = buildUiTextStyle(13.sp), color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(
            buildLineText(listOf(status), state),
            style = buildUiTextStyle(12.sp).copy(fontFeatureSettings = TABULAR_FIGURES),
            color = colors.faint,
            maxLines = 1,
        )
        if (member.done) BureauIcon(BureauIcons.Check, colors.ok, size = 12.dp)
    }
}

/** Draws the "n quiet" line of an unfolded row, 48 dp tall, which stands for [count] quiet sessions. A tap calls [onShow], which shows them. */
@Composable
private fun QuietLine(count: Int, onShow: () -> Unit, modifier: Modifier) {
    val colors = bureauColors
    Row(
        modifier
            .fillMaxWidth()
            .height(48.dp)
            .clickable(role = Role.Button, onClick = onShow)
            .padding(start = LINE_INDENT, end = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text("$count quiet", style = buildUiTextStyle(12.sp).copy(fontFeatureSettings = TABULAR_FIGURES), color = colors.muted)
        BureauIcon(BureauIcons.ChevronDown, colors.faint, size = 12.dp)
    }
}

/** Draws a row's second line from its [parts] (see [buildLineText]), in the muted ink, cut at its end. */
@Composable
private fun SecondLine(parts: List<RowLinePart>, state: ThreadsUiState) {
    Text(
        buildLineText(parts, state),
        style = buildUiTextStyle(12.sp, RegularWeight).copy(fontFeatureSettings = TABULAR_FIGURES),
        color = bureauColors.muted,
        maxLines = 1,
        overflow = TextOverflow.Ellipsis,
    )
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
                is RowLinePart.Wake -> append(formatWake(part.until, state.now, state.zone, nameTomorrow = true))
            }
        }
    }
}

/** Appends what [ask] asks: "<label> asks · <question>" with the label in bold, or the question alone when the lead asks. */
internal fun AnnotatedString.Builder.appendAsk(ask: GroupAsk) {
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
 * Draws the second line of a row of the Done shelf: the project's swatch and name, or "No
 * project", then the row's session count when it holds two or more sessions ("3 threads"), then
 * the time since it was done.
 */
@Composable
private fun RowScope.DoneSecondLine(row: SidebarRow, state: ThreadsUiState) {
    val colors = bureauColors
    val group = row.row
    val project = state.projects.firstOrNull { it.id == group.projectId }
    val after = listOfNotNull(
        group.summary?.let { formatSessionCount(group.members.map { it.kind }) },
        // Every row of the Done shelf has a doneAt.
        formatAge(checkNotNull(group.doneAt), state.now),
    )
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
 * Draws a shelf's head, the book's `.done-h`: the [title], the [count], [end], and a chevron that
 * turns up while the shelf is [open]. [end] sits before the chevron, so every shelf's chevron
 * stays at the end, in line with the rows' chevrons. A tap calls [onToggle].
 */
@Composable
private fun ShelfHead(title: String, count: Int, open: Boolean, onToggle: () -> Unit, end: @Composable () -> Unit = {}) {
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
        end()
        BureauIcon(BureauIcons.ChevronDown, colors.muted, Modifier.rotate(if (open) 180f else 0f))
    }
}

/**
 * Draws "Archive all", the desktop's `.side-h-act`: a text button with a 48 dp touch target that
 * calls [onClick]. While [plan] takes no row it is disabled, in the faint ink, and TalkBack reads
 * why: every row on the shelf works, or the oldest that does not holds more Threads than one
 * archive takes.
 */
@Composable
private fun ArchiveAllButton(plan: ArchivePlan, onClick: () -> Unit) {
    val colors = bureauColors
    val blockReason = when {
        plan.rows.isNotEmpty() -> null
        plan.leftOver > 0 -> "No row can be archived here: the oldest one holds more than 500 threads."
        else -> "No row can be archived now: each one is working."
    }
    Box(
        Modifier
            .heightIn(min = 48.dp)
            .clickable(enabled = blockReason == null, role = Role.Button, onClick = onClick)
            .semantics { if (blockReason != null) stateDescription = blockReason }
            .padding(horizontal = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text("Archive all", style = buildUiTextStyle(13.sp, MediumWeight), color = if (blockReason == null) colors.muted else colors.faint)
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
internal const val TABULAR_FIGURES = "tnum"

/** The book's look for the assistant every new install starts with, named Hercule: crew.js `CAST.Hercule`. */
internal val FirstAssistantLook = Look(Hue.Sky, BodyShape.Round, listOf(Accessory.Tache, Accessory.Homburg), headwear = null)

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

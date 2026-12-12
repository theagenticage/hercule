package dev.hercule.android.ui.thread

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.hercule.android.faces.Pose
import dev.hercule.android.markdown.DocumentCache
import dev.hercule.android.office.OfficeFace
import dev.hercule.android.office.formatAge
import dev.hercule.android.theme.BoldWeight
import dev.hercule.android.theme.BureauScales
import dev.hercule.android.theme.MediumWeight
import dev.hercule.android.threads.ArchivePlan
import dev.hercule.android.threads.GroupRow
import dev.hercule.android.threads.RowAction
import dev.hercule.android.threads.RowChange
import dev.hercule.android.threads.listThreadMenuActions
import dev.hercule.android.ui.AgentByline
import dev.hercule.android.ui.BureauIcon
import dev.hercule.android.ui.BureauIcons
import dev.hercule.android.ui.CodeText
import dev.hercule.android.ui.ColleagueFace
import dev.hercule.android.ui.Composer
import dev.hercule.android.ui.Hairline
import dev.hercule.android.ui.IconButton
import dev.hercule.android.ui.InlineCodeStyle
import dev.hercule.android.ui.LocalToggleList
import dev.hercule.android.ui.NavBar
import dev.hercule.android.ui.SnackbarAbove
import dev.hercule.android.ui.TextRun
import dev.hercule.android.ui.UserBubble
import dev.hercule.android.ui.buildUiTextStyle
import dev.hercule.android.ui.bureauColors
import dev.hercule.android.ui.formatClockTime
import dev.hercule.android.threads.MessageSender
import dev.hercule.android.threads.SenderLink
import dev.hercule.android.ui.keepInPlaceWhenToggled
import dev.hercule.android.ui.markdown.ParsedMessage
import dev.hercule.android.ui.markdown.buildDocumentKey
import dev.hercule.android.ui.rememberListStateFollowingNewest
import dev.hercule.android.ui.markdown.MessageAuthor
import dev.hercule.android.ui.markdown.MessageMarkdown
import dev.hercule.android.ui.threads.ArchiveDialog
import dev.hercule.android.ui.threads.RowActionItems
import dev.hercule.android.ui.threads.SheetItem
import dev.hercule.android.ui.threads.planArchiveRow
import dev.hercule.android.ui.withoutReportedWidth
import dev.hercule.android.wire.ApprovalDecision
import dev.hercule.android.wire.ItemKind
import dev.hercule.android.wire.ItemStatus
import dev.hercule.android.wire.QuestionAnswers
import dev.hercule.android.wire.SessionKind
import dev.hercule.android.wire.SessionRequest
import dev.hercule.android.wire.TurnState
import java.time.ZoneId
import kotlin.math.roundToInt
import kotlin.time.Instant
import kotlinx.coroutines.launch

/**
 * What the Thread screen draws:
 *
 * - [title], [face] and [projectName] for the bar at the top, with the face's pose words;
 * - [blocks], the transcript from [buildThreadBlocks];
 * - [openRequest], the oldest open Request, docked above the composer, or null, and whether
 *   it is [openRequestAnswered] from this screen, with the answer not failed;
 * - [waitingCount], how many sessions wait on the user, as Waiting on you lists them (`SessionPresentation.waitingSessions`), on the back button;
 * - [resumeBlockedReason], why the thread cannot take input, or null when it can;
 * - [now] and [zone], to write ages and clock times;
 * - [documents], the parsed markdown of each message by its block's key, for the messages
 *   parsed already. A row whose message is missing parses it itself and stores it in
 *   [documentCache] under the session [sessionId], when given.
 */
data class ThreadUiState(
    /** The session's kind: a Thread, or an Agent session opened from the Threads list. */
    val kind: SessionKind,
    val title: String,
    val face: OfficeFace,
    val projectName: String?,
    val blocks: List<ThreadBlock>,
    val openRequest: SessionRequest?,
    val openRequestAnswered: Boolean,
    val waitingCount: Int,
    val resumeBlockedReason: String?,
    val now: Instant,
    val zone: ZoneId,
    val documents: Map<String, ParsedMessage> = emptyMap(),
    val documentCache: DocumentCache? = null,
    val sessionId: String = "",
    /** How each bubble another session's agent sent shows its sender, by sender session id. */
    val senders: Map<String, MessageSender> = emptyMap(),
    /**
     * The point to mark the session seen through
     * ([dev.hercule.android.threads.decideMarkSeenThrough]), or null when nothing needs writing.
     */
    val seenThrough: Instant? = null,
    /** The row that holds the session, or null when none does, such as for a session the list no longer holds. */
    val row: GroupRow? = null,
    /** The actions of the ⋮ menu ([listThreadMenuActions] of [row]), empty when [row] is null. */
    val menuActions: List<RowAction> = emptyList(),
)

/**
 * Draws a thread, the book's mobile/session-active.html: the bar with the thread's face and
 * title, the transcript scrolled to its newest block, the open Request docked above the
 * composer, and the composer.
 *
 * The bar ends with the ⋮ menu of the row that holds the session ([ThreadMenu]), when a row
 * does: [onRowAction] makes a change it lists on that row. Its Archive… reads how long an
 * archived workspace is kept ([readArchiveKeptDays], null when the read failed, which opens
 * nothing), then opens the [ArchiveDialog] for the row as it was at the tap, whose Archive calls
 * [onArchive].
 *
 * [onDecide] and [onAnswer] answer the docked Request; [onSend] sends the composer's text into
 * the thread, and calls its second argument when the text was not sent; [onOpenSender] opens
 * what the name of another session's agent above its message links to; [onBack] leaves the
 * screen, and [backLabel] names the back button for a screen reader by the screen it returns to,
 * such as "Back to the Office".
 *
 * A thread that cannot be resumed draws its composer disabled, with the reason as its
 * placeholder, because anything sent to it would fail.
 */
@Composable
fun ThreadScreen(
    state: ThreadUiState,
    onBack: () -> Unit,
    backLabel: String,
    onDecide: (requestId: String, ApprovalDecision) -> Unit,
    onAnswer: (requestId: String, QuestionAnswers) -> Unit,
    onSend: (text: String, onFailure: () -> Unit) -> Unit,
    onOpenSender: (SenderLink) -> Unit,
    onRowAction: (GroupRow, RowChange) -> Unit,
    readArchiveKeptDays: suspend () -> Int?,
    onArchive: (ArchivePlan) -> Unit,
    onOpenArtifacts: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = bureauColors
    // The plan is made at the tap, so Archive archives the row as it was then.
    var archiving by remember { mutableStateOf<Pair<ArchivePlan, Int>?>(null) }
    val scope = rememberCoroutineScope()
    Column(
        modifier
            .fillMaxSize()
            .background(colors.bg)
            // Only the top inset pads the whole screen. Each part takes the side insets inside
            // its own background, so in landscape the backgrounds reach the screen's edges while
            // the bar, the messages and the composer all keep clear of the cutout alike.
            .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top))
            .imePadding(),
    ) {
        NavBar(
            modifier = Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)),
            onBack = onBack,
            backLabel = backLabel,
            backBadge = state.waitingCount.takeIf { it > 0 },
            head = { ThreadHead(state) },
            trailing = {
                ThreadMenu(state.row, state.menuActions, state.now, state.zone, onOpenArtifacts, onRowAction) { row ->
                    val plan = planArchiveRow(row)
                    scope.launch { readArchiveKeptDays()?.let { archiving = plan to it } }
                }
            },
        )
        Transcript(state, onOpenSender, Modifier.weight(1f).fillMaxWidth().background(colors.surface).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal)))
        // The app's snackbar shows just above the composer, and the Request docked over it.
        SnackbarAbove {
            Column(Modifier.background(colors.surface).windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal))) {
                state.openRequest?.let { request ->
                    RequestDock(
                        request,
                        state.face,
                        state.openRequestAnswered,
                        onDecide,
                        onAnswer,
                        Modifier.padding(horizontal = 8.dp).dockUnderComposer(),
                    )
                }
                val reason = state.resumeBlockedReason
                Composer(
                    if (reason == null) "Reply or steer…" else "This thread can't be resumed: $reason.",
                    onSend,
                    Modifier.padding(start = 8.dp, end = 8.dp, bottom = 8.dp),
                    enabled = reason == null,
                )
            }
        }
    }
    archiving?.let { (plan, keptDays) -> ArchiveDialog(plan, keptDays, onArchive, onDismiss = { archiving = null }) }
}

/**
 * Draws the bar's ⋮ menu: an icon button "More" that opens Artifacts, which closes the menu and
 * calls [onOpenArtifacts], then, when there is a [row] that holds the session on screen, its
 * [actions] ([listThreadMenuActions]) at [now] in [zone] as [RowActionItems], so its Snooze shows
 * the snooze choices in the same menu. A change closes the menu and calls [onAct] with the row;
 * Archive… closes it and calls [onArchive] with the row.
 */
@Composable
private fun ThreadMenu(
    row: GroupRow?,
    actions: List<RowAction>,
    now: Instant,
    zone: ZoneId,
    onOpenArtifacts: () -> Unit,
    onAct: (GroupRow, RowChange) -> Unit,
    onArchive: (GroupRow) -> Unit,
) {
    val colors = bureauColors
    var open by rememberSaveable { mutableStateOf(false) }
    Box {
        IconButton(BureauIcons.More, "More", onClick = { open = true })
        DropdownMenu(
            expanded = open,
            onDismissRequest = { open = false },
            modifier = Modifier.width(240.dp).padding(horizontal = 6.dp),
            // The 28 dp button ends 40 dp down the 52 dp bar; this drops the menu 6 dp below the bar, as the book's `.pop`.
            offset = DpOffset(0.dp, 18.dp),
            // The book's `.pop`, opaque as the Office's menu of hidden colleagues: Android cannot blur behind a popup cheaply.
            shape = RoundedCornerShape(BureauScales.rLg),
            containerColor = colors.raised,
            tonalElevation = 0.dp,
            shadowElevation = 8.dp,
            border = BorderStroke(1.dp, colors.line),
        ) {
            SheetItem("Artifacts", onClick = {
                open = false
                onOpenArtifacts()
            })
            if (row != null) {
                RowActionItems(
                    row,
                    actions,
                    atChoices = false,
                    now,
                    zone,
                    onChange = { change ->
                        open = false
                        onAct(row, change)
                    },
                    onArchive = {
                        open = false
                        onArchive(row)
                    },
                )
            }
        }
    }
}

/**
 * Lays the dock out under the composer. The dock takes at most [DOCK_HEIGHT_SHARE] of the height
 * below the bar, so a tall Request never pushes the composer off screen; the dock scrolls
 * instead. The composer then covers the dock's last 14 dp, as the book's `margin-bottom: -14px`.
 */
fun Modifier.dockUnderComposer(): Modifier = layout { measurable, constraints ->
    val maxHeight = if (constraints.hasBoundedHeight) (constraints.maxHeight * DOCK_HEIGHT_SHARE).roundToInt() else constraints.maxHeight
    val placeable = measurable.measure(constraints.copy(maxHeight = maxOf(constraints.minHeight, maxHeight)))
    layout(placeable.width, placeable.height - 14.dp.roundToPx()) { placeable.place(0, 0) }
}

/** The share of the height below the bar that the docked Request may take. */
private const val DOCK_HEIGHT_SHARE = 0.6f

/** Draws the bar's head: the face at 30 dp, the title, and "<project> · <pose words>". */
@Composable
private fun ThreadHead(state: ThreadUiState) {
    val colors = bureauColors
    ColleagueFace(state.face, 30.dp)
    Column {
        Text(state.title, style = buildUiTextStyle(15.sp, BoldWeight, lineHeight = 1.2f), color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Text(
            buildAnnotatedString {
                state.projectName?.let { append("$it · ") }
                val waiting = state.openRequest != null
                withStyle(SpanStyle(color = if (waiting) colors.youInk else colors.muted)) { append(state.face.pose.words) }
            },
            Modifier.withoutReportedWidth(),
            style = buildUiTextStyle(11.sp, lineHeight = 1.3f),
            color = colors.muted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * Draws the transcript, newest block at the bottom and scrolled there when the screen opens, as
 * a chat opens on its latest message. A new block scrolls into view while the user is at the
 * newest one, and always when the user sent it. A work stretch's divider opens to list its items.
 */
@Composable
private fun Transcript(state: ThreadUiState, onOpenSender: (SenderLink) -> Unit, modifier: Modifier) {
    var opened by rememberSaveable { mutableStateOf(emptyList<String>()) }
    val newestBlock = state.blocks.lastOrNull()
    val list = rememberListStateFollowingNewest(newestBlock?.key, addedByUser = newestBlock is UserBlock)
    // A toggle the user taps stays under the finger while what it opens grows its row.
    CompositionLocalProvider(LocalToggleList provides list) {
        LazyColumn(
            modifier,
            list,
            reverseLayout = true,
            contentPadding = PaddingValues(16.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            // A row is reused only for a block of its own kind, whose composition has the same shape.
            items(state.blocks.asReversed(), key = { it.key }, contentType = { it::class }) { block ->
                // Each row gets only the values it draws, so a streamed token redraws the one block
                // that changed, and the minute tick redraws only the rows that show an age.
                val usesNow = block is WorkBlock || block is WaitingBlock
                // Each row draws on a layer of its own, so scrolling moves the layers and a row that
                // changed records its drawing again without the rows around it.
                Box(Modifier.graphicsLayer()) {
                    TranscriptRow(
                        block,
                        state.documents[block.key],
                        state.documentCache,
                        state.sessionId,
                        state.face,
                        state.title,
                        state.zone,
                        sender = (block as? UserBlock)?.senderSessionId?.let { state.senders[it] ?: MessageSender.Unread } ?: MessageSender.Owner,
                        onOpenSender = onOpenSender,
                        now = if (usesNow) state.now else null,
                        // Worked out again only when the opened keys or the block change, not on a token.
                        openKeys = remember(opened, block) { (block as? WorkBlock)?.let { readOpenKeys(it, opened) } ?: emptySet() },
                        onToggle = { key -> opened = if (key in opened) opened - key else opened + key },
                    )
                }
            }
        }
    }
}

/**
 * Draws one block of the transcript, with [parsed], its message's parsed markdown when it is
 * ready; otherwise the row parses it and stores it in [cache] under the session [sessionId]. An
 * agent's message is signed with the thread's [face] and
 * [title], as the book signs it; times are written in [zone]. A user message shows its [sender],
 * whose name calls [onOpenSender] with its link when tapped. [now] is given only to the blocks
 * that show an age or a running duration. [openKeys] and [onToggle] belong to a work stretch: the
 * keys of its divider and its "Thought" rows the user opened, and how one is opened or shut.
 */
@Composable
private fun TranscriptRow(
    block: ThreadBlock,
    parsed: ParsedMessage?,
    cache: DocumentCache?,
    sessionId: String,
    face: OfficeFace,
    title: String,
    zone: ZoneId,
    sender: MessageSender,
    onOpenSender: (SenderLink) -> Unit,
    now: Instant?,
    openKeys: Set<String>,
    onToggle: (String) -> Unit,
) {
    when (block) {
        is UserBlock -> {
            val author = if (block.senderSessionId == null) MessageAuthor.User else MessageAuthor.AnotherAgent
            UserBubble(
                block.text,
                // A message an artifact's page sent says so, by the title it had then.
                block.artifact?.let { "From ${it.title} · " }.orEmpty() + formatClockTime(block.at, zone),
                author,
                parsed = parsed,
                cache = cache,
                cacheKey = buildDocumentKey(sessionId, block.key, author),
                sender = sender,
                onOpenSender = onOpenSender,
                context = block.context,
            )
        }
        // Until its first word arrives, an open message is the "Writing…" line, so the thread
        // never shows a byline beside no text.
        is AgentBlock -> if (block.text.isEmpty()) {
            WritingLine()
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                AgentByline(face.copy(pose = Pose.Idle), title, formatClockTime(block.startedAt, zone))
                MessageMarkdown(
                    block.text,
                    MessageAuthor.Agent,
                    writing = block.open,
                    parsed = parsed,
                    cache = cache,
                    cacheKey = buildDocumentKey(sessionId, block.key, MessageAuthor.Agent),
                )
            }
        }
        is WorkBlock -> WorkDivider(block, checkNotNull(now), openKeys, onToggle, cache, sessionId)
        is WaitingBlock -> StatusLine(
            BureauIcons.WaitingMark,
            "Waiting on you since ${formatClockTime(block.openedAt, zone)} · ${formatAge(block.openedAt, checkNotNull(now))}",
            bureauColors.youInk,
        )
        is WarningBlock -> StatusLine(BureauIcons.Alarm, block.message, bureauColors.muted)
        is NoticeBlock -> StatusLine(BureauIcons.Info, block.message, bureauColors.muted)
        is ErrorBlock -> StatusLine(BureauIcons.Close, block.message, bureauColors.failInk)
        is EndingBlock -> StatusLine(
            BureauIcons.Stop,
            "${if (block.state == TurnState.Failed) "Failed" else "Stopped"} after ${formatDuration(block.duration)}",
            if (block.state == TurnState.Failed) bureauColors.failInk else bureauColors.muted,
        )
    }
}

/**
 * Returns the keys in [opened] that belong to [block]: its own, and the "Thought" rows of its
 * items ([buildThoughtKey]). It is the empty set, one instance, for a block nobody opened, so
 * such a row is skipped when another block opens.
 */
private fun readOpenKeys(block: WorkBlock, opened: List<String>): Set<String> {
    if (opened.isEmpty()) return emptySet()
    val keys = opened.filter { key -> key == block.key || block.items.any { buildThoughtKey(it.itemId) == key } }
    return if (keys.isEmpty()) emptySet() else keys.toSet()
}

/** Returns the key under which the transcript keeps a "Thought" row of item [itemId] open. */
private fun buildThoughtKey(itemId: String): String = "thought-$itemId"

/**
 * Draws a work stretch's divider, the book's `.worked`: "Worked for 2m 14s ›", the stretch's
 * summary, and a hairline filling the rest of the line. A tap opens it to one row per item. A
 * stretch of reasoning alone reads "Thought for 4s ›" once it ended, and opens straight to what
 * the agent thought, with no "Thought" row in between. [openKeys] holds the keys of the divider
 * and the rows the user opened, and [onToggle] opens or shuts the one with the key it is passed.
 * What the agent thought is parsed only while it is open, and kept in [cache] under the session
 * [sessionId].
 */
@Composable
private fun WorkDivider(block: WorkBlock, now: Instant, openKeys: Set<String>, onToggle: (String) -> Unit, cache: DocumentCache?, sessionId: String) {
    val colors = bureauColors
    val open = block.key in openKeys
    val what = if (block.reasoningOnly) "thinking" else "steps"
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            Modifier.fillMaxWidth().keepInPlaceWhenToggled(open).clickable(role = Role.Button, onClickLabel = if (open) "Hide the $what" else "Show the $what", onClick = { onToggle(block.key) }),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(describeWorkStretch(block, now), style = buildUiTextStyle(12.sp, MediumWeight), color = colors.muted)
                BureauIcon(if (open) BureauIcons.ChevronDown else BureauIcons.ChevronRight, colors.muted, size = 12.dp)
            }
            Text(summarizeWork(block.items).joinToString(", "), style = buildUiTextStyle(12.sp), color = colors.faint, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Hairline(Modifier.weight(1f))
        }
        if (open) {
            if (block.reasoningOnly) {
                ThoughtBox(block.items, cache, sessionId)
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    block.items.forEach { item ->
                        val thoughtKey = buildThoughtKey(item.itemId)
                        WorkItemRow(item, thoughtKey in openKeys, onToggle = { onToggle(thoughtKey) })
                        if (thoughtKey in openKeys && item.kind == ItemKind.Reasoning) {
                            Box(Modifier.padding(start = 22.dp)) { ThoughtBox(listOf(item), cache, sessionId) }
                        }
                    }
                }
            }
        }
    }
}

/**
 * Draws what the reasoning [items] thought, as Markdown, in the desktop's output box: the sunken
 * colour inside a hairline, the text at 12 sp in the muted ink ([MessageAuthor.Thought]),
 * scrolling down past ten lines. Each item is Markdown of its own, 6 dp below the one before, so a
 * fence or a list one item leaves open never runs into the next. Each is parsed here, while the
 * box is open, and kept in [cache] under [sessionId] and `thought-<itemId>`, so the screen never
 * parses a thought nobody opened.
 */
@Composable
private fun ThoughtBox(items: List<WorkItem>, cache: DocumentCache?, sessionId: String) {
    val colors = bureauColors
    val shape = RoundedCornerShape(9.dp)
    // Ten lines of 12 sp at line height 1.4, in dp at the font scale in use, so an eleventh line
    // never shows cut in half below the tenth.
    val tenLines = with(LocalDensity.current) { (12.sp * 1.4f * 10).toDp() }
    Box(
        Modifier
            .fillMaxWidth()
            .heightIn(max = tenLines + 16.dp)
            .background(colors.sunken, shape)
            .border(1.dp, colors.lineSoft, shape)
            // The inset sits outside the scrolling area, which then clips at a line's edge.
            .padding(vertical = 8.dp)
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 10.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            items.forEach { item ->
                key(item.itemId) {
                    MessageMarkdown(item.reasoningText, MessageAuthor.Thought, parsed = null, cache = cache, cacheKey = buildDocumentKey(sessionId, buildThoughtKey(item.itemId), MessageAuthor.Thought))
                }
            }
        }
    }
}

/**
 * Draws one item of an opened work stretch: an icon for its kind, its verb, and its target, as
 * code for a command or a path. A kind this build does not know gets the generic "Step" row.
 * Reasoning with text is a "Thought" row the user taps to show or hide what the agent thought,
 * which is [open] when shown; [onToggle] shows or hides it.
 */
@Composable
private fun WorkItemRow(item: WorkItem, open: Boolean, onToggle: () -> Unit) {
    val colors = bureauColors
    val (icon, verb) = when (item.kind) {
        ItemKind.CommandExecution -> BureauIcons.Terminal to "Ran"
        ItemKind.FileChange -> BureauIcons.Diff to "Edited"
        ItemKind.FileRead -> BureauIcons.File to "Read"
        ItemKind.FileSearch -> BureauIcons.File to "Searched"
        ItemKind.WebSearch -> BureauIcons.Question to "Searched the web"
        ItemKind.ToolCall -> BureauIcons.Terminal to "Used"
        ItemKind.Subagent -> BureauIcons.User to "Ran a subagent"
        ItemKind.Plan -> BureauIcons.Check to "Planned"
        ItemKind.ContextCompaction -> BureauIcons.Memory to "Compacted the context"
        ItemKind.Error -> BureauIcons.Close to "Error"
        ItemKind.Reasoning -> BureauIcons.Sparkle to "Thought"
        else -> BureauIcons.Question to "Step"
    }
    val failed = item.status == ItemStatus.Failed || item.status == ItemStatus.Declined
    // Only reasoning with text is drawn, so every reasoning row has something to open.
    val canOpen = item.kind == ItemKind.Reasoning
    val rowModifier = if (canOpen) {
        Modifier.keepInPlaceWhenToggled(open).clickable(role = Role.Button, onClickLabel = if (open) "Hide the thinking" else "Show the thinking", onClick = onToggle)
    } else {
        Modifier
    }
    Row(rowModifier, horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.Top) {
        Box(Modifier.padding(top = 2.dp)) { BureauIcon(icon, if (failed) colors.failInk else colors.faint, size = 14.dp) }
        val runs = buildList {
            add(TextRun(if (item.target.isEmpty()) verb else "$verb ", false))
            if (item.target.isNotEmpty()) add(TextRun(item.target, item.targetIsCode))
            if (item.status == ItemStatus.Failed) add(TextRun(" · failed", false))
            if (item.status == ItemStatus.Declined) add(TextRun(" · declined", false))
        }
        CodeText(
            runs,
            buildUiTextStyle(12.sp, lineHeight = 1.4f).copy(color = if (failed) colors.failInk else colors.muted),
            InlineCodeStyle(11.5.sp, colors.ink),
            Modifier.weight(1f),
            maxLines = 2,
        )
        if (canOpen) Box(Modifier.padding(top = 2.dp)) { BureauIcon(if (open) BureauIcons.ChevronDown else BureauIcons.ChevronRight, colors.faint, size = 12.dp) }
    }
}

/**
 * Draws the line that stands for an agent message whose first word has not arrived, the
 * desktop's pending note in the book's `.worked` drawing: "Writing…" in muted medium text, and a
 * hairline filling the rest of the line. A screen reader hears "Writing" once, as a status.
 */
@Composable
private fun WritingLine() {
    val colors = bureauColors
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(
            "Writing…",
            Modifier.semantics {
                liveRegion = LiveRegionMode.Polite
                contentDescription = "Writing"
            },
            style = buildUiTextStyle(12.sp, MediumWeight),
            color = colors.muted,
        )
        Hairline(Modifier.weight(1f))
    }
}

/** Draws a one-line status in the transcript: [icon] and [text], both in [color]. */
@Composable
private fun StatusLine(icon: ImageVector, text: String, color: Color) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
        BureauIcon(icon, color, size = 16.dp)
        Text(text, style = buildUiTextStyle(12.sp, MediumWeight), color = color)
    }
}

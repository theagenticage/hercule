package dev.hercule.android.threads

import dev.hercule.android.wire.Session
import kotlin.time.Instant

/**
 * A change the user asked for on a row, which [dev.hercule.android.app.RowActions] sends with the
 * ids of the row as it was at the tap: an action of the row's sheet, or a snooze choice.
 */
sealed interface RowChange

/** An action on a row of sessions, named as the row's sheet lists it. */
sealed class RowAction(val label: String) {
    /** Marks the row's Threads not yet Done ([GroupRow.doneIds]) Done. */
    data object MarkDone : RowAction("Mark done"), RowChange

    /** Reopens every Thread of the row ([GroupRow.threadIds]). */
    data object Reopen : RowAction("Reopen"), RowChange

    /** Pins every Thread of the row ([GroupRow.threadIds]). */
    data object Pin : RowAction("Pin"), RowChange

    /** Unpins every Thread of the row ([GroupRow.threadIds]). */
    data object Unpin : RowAction("Unpin"), RowChange

    /** Marks the session [sessionId] unread: the one the surface opens. */
    data class MarkUnread(val sessionId: String) : RowAction("Mark as unread"), RowChange

    /** Opens the snooze choices, each of which is a [SnoozeUntil]. */
    data object Snooze : RowAction("Snooze")

    /** Ends the snooze of the row's counted sessions. */
    data object Unsnooze : RowAction("Unsnooze"), RowChange

    /**
     * Opens the confirmation that archives the row; drawn disabled while [blockReason], why the
     * row cannot be archived ([findArchiveBlockReason]), is set.
     */
    data class Archive(val blockReason: String?) : RowAction("Archive…")
}

/** Snoozes the row's counted sessions until [until], or until they have news when it is null. */
data class SnoozeUntil(val until: Instant?) : RowChange

/**
 * What a swipe on a Threads row does: [left] for a swipe left, [right] for a swipe right, each
 * null when that swipe does nothing.
 */
data class RowSwipes(val left: RowAction?, val right: RowAction?)

/**
 * Returns what a swipe on [row] does at [now], as the Swipe left and Swipe right columns of the
 * placement table say.
 *
 * - Left: Reopen on the Done shelf, else Mark done while the row holds a Thread not yet Done.
 * - Right: Unsnooze while the row is snoozed ([isRowSnoozed]), else Snooze while it can be
 *   ([canSnoozeRow]), which a row that waits or is Done cannot.
 */
fun pickRowSwipes(row: GroupRow, now: Instant): RowSwipes = RowSwipes(
    left = when {
        row.doneAt != null -> RowAction.Reopen
        row.doneIds.isNotEmpty() -> RowAction.MarkDone
        else -> null
    },
    right = when {
        isRowSnoozed(row, now) -> RowAction.Unsnooze
        canSnoozeRow(row) -> RowAction.Snooze
        else -> null
    },
)

/**
 * Returns Pin, or Unpin while [row] is pinned ([GroupRow.pinnedAt]), or null when the row is done,
 * because the Done shelf holds it whether it is pinned or not.
 */
private fun pickPinAction(row: GroupRow): RowAction? = when {
    row.doneAt != null -> null
    row.pinnedAt == null -> RowAction.Pin
    else -> RowAction.Unpin
}

/**
 * Returns the actions the long-press sheet of [row] offers at [now], in the order the sheet lists
 * them, the same for a Threads row and an Office row alike. [openId] is
 * the session the surface opens: on a Threads row the one a tap opens, on an Office row
 * [GroupRow.statusSessionId].
 *
 * The sheet holds both swipes' actions ([pickRowSwipes]), so it can never offer less than a swipe:
 * a row on the Done shelf adds Archive…, disabled while the row works; any other row adds Pin
 * or Unpin ([pickPinAction]), and Mark as unread while the user can mark [openId] unread
 * ([GroupMember.canMarkUnread]), which a pending mark already makes false.
 *
 * An empty list means the row opens no sheet.
 */
fun listRowActions(row: GroupRow, openId: String, now: Instant): List<RowAction> {
    val swipes = pickRowSwipes(row, now)
    val done = row.doneAt != null
    return listOfNotNull(
        swipes.left,
        pickPinAction(row),
        RowAction.MarkUnread(openId).takeIf { !done && row.members.any { it.sessionId == openId && it.canMarkUnread } },
        swipes.right,
        RowAction.Archive(findArchiveBlockReason(row)).takeIf { done },
    )
}

/**
 * Returns the actions of the Thread screen's ⋮ menu for [session], the session on screen, held by
 * [row], at [now], in the order the menu lists them. The desktop's thread More menu (`ThreadMorePill` in
 * apps/desktop/src/renderer/screens/thread/archive-pills.tsx).
 *
 * - Mark done while the row holds a Thread not yet Done, else Reopen.
 * - Pin or Unpin, unless the row is done ([pickPinAction]).
 * - Mark as unread while the user can mark [session] unread ([canMarkUnread]), which a pending
 *   mark already makes false. Unlike the sheet's, it is checked on the session, not on its line,
 *   as the desktop's menu checks it, so a Done row's Agent session offers it too.
 * - Unsnooze or Snooze, as a swipe right offers them ([pickRowSwipes]).
 * - Archive…, disabled while the row works.
 */
fun listThreadMenuActions(row: GroupRow, session: Session, now: Instant): List<RowAction> = listOfNotNull(
    if (row.doneIds.isEmpty()) RowAction.Reopen else RowAction.MarkDone,
    pickPinAction(row),
    RowAction.MarkUnread(session.id).takeIf { canMarkUnread(session) },
    pickRowSwipes(row, now).right,
    RowAction.Archive(findArchiveBlockReason(row)),
)

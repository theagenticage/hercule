package dev.hercule.android.threads

import kotlin.time.Instant

/**
 * A change the user asked for on a row, which [dev.hercule.android.app.RowActions] sends with the
 * ids of the row as it was at the tap: an action of the row's sheet, or a snooze choice.
 */
sealed interface RowChange

/** An action on a row of sessions, named as the row's sheet lists it (spec 18 §Threads, "Row actions"). */
sealed class RowAction(val label: String) {
    /** Marks the row's Threads not yet Done ([GroupRow.doneIds]) Done. */
    data object MarkDone : RowAction("Mark done"), RowChange

    /** Reopens every Thread of the row ([GroupRow.threadIds]). */
    data object Reopen : RowAction("Reopen"), RowChange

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
 * Returns the actions the long-press sheet of [row] offers at [now], in the order the sheet lists
 * them, as spec 18's placement table says for a Threads row and an Office row alike. [openId] is
 * the session the surface opens: on a Threads row the one a tap opens, on an Office row
 * [GroupRow.statusSessionId].
 *
 * - A row on the Done shelf offers Reopen and Archive…, the latter disabled while the row works.
 * - Any other row offers Mark done while it holds a Thread not yet Done; Mark as unread while
 *   the user can mark [openId] unread ([GroupMember.canMarkUnread]), which a pending mark already
 *   makes false; and Unsnooze while it is snoozed ([isRowSnoozed]), else Snooze while it can be
 *   ([canSnoozeRow]).
 *
 * An empty list means the row opens no sheet.
 */
fun listRowActions(row: GroupRow, openId: String, now: Instant): List<RowAction> {
    if (row.doneAt != null) return listOf(RowAction.Reopen, RowAction.Archive(findArchiveBlockReason(row)))
    return listOfNotNull(
        RowAction.MarkDone.takeIf { row.doneIds.isNotEmpty() },
        RowAction.MarkUnread(openId).takeIf { row.members.any { it.sessionId == openId && it.canMarkUnread } },
        when {
            isRowSnoozed(row, now) -> RowAction.Unsnooze
            canSnoozeRow(row) -> RowAction.Snooze
            else -> null
        },
    )
}

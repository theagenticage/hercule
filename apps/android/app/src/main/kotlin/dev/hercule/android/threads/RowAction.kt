package dev.hercule.android.threads

/** An action on a row of sessions, named as the row's sheet lists it (spec 18 §Threads, "Row actions"). */
enum class RowAction(val label: String) {
    /** Marks the row's Threads not yet Done ([GroupRow.doneIds]) Done. */
    MarkDone("Mark done"),

    /** Reopens every Thread of the row ([GroupRow.threadIds]). */
    Reopen("Reopen"),
}

/**
 * Returns the actions the long-press sheet of [row] offers, in the order the sheet lists them,
 * as spec 18's placement table says for a Threads row and an Office row alike:
 *
 * - a row on the Done shelf offers Reopen;
 * - any other row offers Mark done while it holds a Thread not yet Done;
 * - a live row whose Threads are all Done, kept live by an Agent session, offers neither.
 *
 * An empty list means the row opens no sheet.
 */
fun listRowActions(row: GroupRow): List<RowAction> = when {
    row.doneAt != null -> listOf(RowAction.Reopen)
    row.doneIds.isNotEmpty() -> listOf(RowAction.MarkDone)
    else -> emptyList()
}

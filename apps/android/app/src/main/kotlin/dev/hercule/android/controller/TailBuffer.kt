package dev.hercule.android.controller

import dev.hercule.android.wire.HarnessEvent
import dev.hercule.android.wire.StreamKind
import dev.hercule.android.wire.TapItem
import dev.hercule.android.wire.TranscriptRow

/**
 * The streaming tails of one thread: for each assistant message, the text the token tap has
 * delivered and no stream row holds yet. A port of `packages/client-core/src/threads/tail-buffer.ts`,
 * so the app streams a reply the way the web app does.
 *
 * Two topics carry a message's text:
 *
 * - `session:<id>:tap` sends each token as it happens. It is never stored or replayed, so a
 *   token sent while nobody listens is lost.
 * - `session:<id>:stream` sends stored rows. The controller writes an item's tokens as one
 *   `content.delta` row when the item or its turn ends, or when the held text reaches 4 KB.
 *
 * Taps usually arrive before the row that holds their text. So when a row lands, its text is
 * removed from the front of the tail and the rest stays.
 *
 * A row can still arrive before the last taps it holds. The controller sends the next message
 * of a subscription only once the client has acknowledged the one before, and it does so per
 * subscription. So taps can wait for an acknowledgement on the tap while the row goes out at
 * once on the stream. When the row's text starts with the whole tail, the tail is a part of the
 * row that came early, not a gap: the tail is emptied, and the rest of the row's text is owed.
 * The next taps must match the owed text exactly, and only what follows it joins the tail. An
 * item owes the text of one row at most: a second row while text is still owed skips the item.
 *
 * A tap carries no offset, so a tail that missed taps cannot be lined up with the rows again.
 * Such an item is skipped: its tail is dropped and its taps are ignored until it completes. A
 * tap that does not match the text its item owes, and a row that lands while its item still
 * owes text, skip the item too.
 * Its text still shows, because it arrives in the rows.
 *
 * Not thread-safe: the caller serializes every call.
 */
class TailBuffer {
    private val tails = HashMap<String, String>()
    private val skipped = HashSet<String>()

    // The text a row held that came before the taps carrying it, by item. Never empty.
    private val owed = HashMap<String, String>()

    /**
     * Adds one tap to its item's tail. Only assistant text is kept: reasoning and command
     * output are not the answer. A thread shows reasoning from the stored rows only, once they
     * land, and never streams it. A tap may arrive before its item's `item.started` row.
     *
     * When the item owes text, the tap is matched against the front of the owed text instead:
     * the matched text is no longer owed, and only what follows the owed text joins the tail. A
     * tap that does not match skips the item.
     */
    fun appendTap(tap: TapItem) {
        if (tap.streamKind != StreamKind.AssistantText || tap.itemId in skipped) return
        val debt = owed[tap.itemId]
        when {
            debt == null -> tails[tap.itemId] = tails[tap.itemId].orEmpty() + tap.delta
            tap.delta.startsWith(debt) -> {
                owed -= tap.itemId
                tails[tap.itemId] = tap.delta.substring(debt.length)
            }
            debt.startsWith(tap.delta) -> owed[tap.itemId] = debt.substring(tap.delta.length)
            else -> skipItem(tap.itemId)
        }
    }

    /**
     * Applies the rows of one stream delivery that the caller's transcript does not hold yet.
     * A row applied twice would no longer match its tail, so only new rows may be passed.
     *
     * - An assistant text row removes its text from the front of its item's tail. When the
     *   row's text starts with the tail instead, the tail is emptied and the rest of the row's
     *   text is owed by the next taps. Otherwise, or when the item already owes text, the item
     *   is skipped.
     * - An `item.completed` row forgets the item, skipped or not.
     */
    fun applyRows(rows: List<TranscriptRow>) {
        for (row in rows) {
            when (val event = row.event) {
                is HarnessEvent.ItemCompleted -> {
                    tails -= event.itemId
                    owed -= event.itemId
                    skipped -= event.itemId
                }
                is HarnessEvent.ContentDelta -> {
                    if (event.streamKind != StreamKind.AssistantText || event.itemId in skipped) continue
                    val tail = tails[event.itemId].orEmpty()
                    when {
                        // Owing the text of more than one row would mean the taps lag a whole
                        // row behind, which only a gap explains, and would hold text without bound.
                        event.itemId in owed -> skipItem(event.itemId)
                        tail.startsWith(event.delta) -> tails[event.itemId] = tail.substring(event.delta.length)
                        event.delta.startsWith(tail) -> {
                            tails -= event.itemId
                            owed[event.itemId] = event.delta.substring(tail.length)
                        }
                        else -> skipItem(event.itemId)
                    }
                }
                else -> Unit
            }
        }
    }

    /**
     * Skips every item that may have missed taps or rows: the items open in [rows], and every
     * item that still has a tail or owes text. Call it with the transcript the caller holds each
     * time the tap is subscribed, first or again, and when the stream is reset.
     */
    fun skipOpenItems(rows: List<TranscriptRow>) {
        for (itemId in findOpenItemIds(rows) + tails.keys.toList() + owed.keys.toList()) skipItem(itemId)
    }

    /** Returns an item's tail, or "" for a skipped item or an item with no tail. */
    fun readTail(itemId: String): String = tails[itemId].orEmpty()

    /** Returns a copy of every tail, by item id. */
    fun copyTails(): Map<String, String> = tails.filterValues { it.isNotEmpty() }

    private fun skipItem(itemId: String) {
        tails -= itemId
        owed -= itemId
        skipped += itemId
    }
}

/** Returns the ids of the items that started in [rows] and have not completed. */
private fun findOpenItemIds(rows: List<TranscriptRow>): Set<String> {
    val open = LinkedHashSet<String>()
    for (row in rows) {
        when (val event = row.event) {
            is HarnessEvent.ItemStarted -> open += event.itemId
            is HarnessEvent.ItemCompleted -> open -= event.itemId
            else -> Unit
        }
    }
    return open
}

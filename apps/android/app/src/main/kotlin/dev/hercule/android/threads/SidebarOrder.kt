package dev.hercule.android.threads

import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.SidebarShow
import dev.hercule.android.wire.UserSettings

/**
 * The user's sidebar choices, each at its default when the user has not set it. A grouping or
 * Show value this build does not know is kept as it is; whoever reads it treats it as the default.
 *
 * Ported from `SidebarPreferences` in packages/client-core/src/threads/sidebar-order.ts.
 */
data class SidebarPreferences(
    /** How the rows are grouped: by what each needs ([SidebarGrouping.State], the default) or under their project. */
    val grouping: SidebarGrouping,
    /** Which rows show: all of them (the default), all but working ones, or only those that need the user. */
    val show: SidebarShow,
    /** Whether the Working shelf is unfolded. It starts folded. */
    val workingOpen: Boolean,
    /** Whether the Snoozed shelf is unfolded. It starts folded. */
    val snoozedOpen: Boolean,
)

/**
 * The sidebar choices of a user who has set none. This is the only place the defaults are written.
 *
 * Ported from `DEFAULT_SIDEBAR_PREFERENCES` in packages/client-core/src/threads/sidebar-order.ts.
 */
val DEFAULT_SIDEBAR_PREFERENCES = SidebarPreferences(
    grouping = SidebarGrouping.State,
    show = SidebarShow.All,
    workingOpen = false,
    snoozedOpen = false,
)

/**
 * Returns the sidebar choices in the user settings, with the default for each one that is unset.
 * A grouping or Show value this build does not know, set by a newer client, is kept as it is.
 *
 * Ported from `readSidebarPreferences` in packages/client-core/src/threads/sidebar-order.ts.
 */
fun readSidebarPreferences(user: UserSettings): SidebarPreferences = SidebarPreferences(
    grouping = user.sidebarGrouping ?: DEFAULT_SIDEBAR_PREFERENCES.grouping,
    show = user.sidebarShow ?: DEFAULT_SIDEBAR_PREFERENCES.show,
    workingOpen = user.sidebarWorkingOpen ?: DEFAULT_SIDEBAR_PREFERENCES.workingOpen,
    snoozedOpen = user.sidebarSnoozedOpen ?: DEFAULT_SIDEBAR_PREFERENCES.snoozedOpen,
)

/**
 * Returns [rows] in the order a project's section picks and draws them: by tier, then newest
 * first, then by key. Unread rows go by their newest unseen turn end, every other tier by
 * `recencyAt`. Picking the first few rows and drawing all of them use this one order, so a row
 * that is drawn first is never dropped by the pick. The tiers rank in [AttentionTier]'s order.
 *
 * Ported from `orderByTier` in packages/client-core/src/threads/sidebar-order.ts.
 */
fun orderByTier(rows: List<GroupRow>): List<GroupRow> =
    rows.sortedWith(
        compareBy<GroupRow> { it.attention.tier }
            .thenByDescending {
                val (tier, recencyAt, unreadAt) = it.attention
                if (tier == AttentionTier.Unread) unreadAt ?: recencyAt else recencyAt
            }
            .thenBy { it.key },
    )

/**
 * Returns [rows] in the order of the By state grouping's Threads list: the unread rows first,
 * newest unseen turn end first, then every other row, the waiting ones among them, newest
 * `recencyAt` first, and ties by key. A row that waits and is also unread counts as unread.
 *
 * Ported from `orderUnreadFirst` in packages/client-core/src/threads/sidebar-order.ts.
 */
fun orderUnreadFirst(rows: List<GroupRow>): List<GroupRow> =
    rows.sortedWith(
        compareBy<GroupRow> { it.attention.unreadAt == null }
            .thenByDescending { it.attention.unreadAt ?: it.attention.recencyAt }
            .thenBy { it.key },
    )

/**
 * Returns the rows [show] keeps, in their order. [SidebarShow.HideWorking] drops the rows in the
 * working tier, so a working row that waits or is unread stays. [SidebarShow.NeedsMe] keeps only
 * the waiting and unread tiers. Any other value keeps every row, as [SidebarShow.All] does: a
 * value this build does not know acts as the default.
 *
 * Ported from `filterRowsByShow` in packages/client-core/src/threads/sidebar-order.ts, without
 * its `openKey`: the phone's Threads tab has no open row.
 */
fun filterRowsByShow(rows: List<GroupRow>, show: SidebarShow): List<GroupRow> = when (show) {
    SidebarShow.HideWorking -> rows.filter { it.attention.tier != AttentionTier.Working }
    SidebarShow.NeedsMe -> rows.filter { it.attention.tier == AttentionTier.Waiting || it.attention.tier == AttentionTier.Unread }
    else -> rows
}

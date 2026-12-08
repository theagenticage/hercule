package dev.hercule.android.threads

import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.SidebarShow
import dev.hercule.android.wire.UserSettings

/**
 * The user's sidebar choices, each at its default when the user has not set it.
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

private val KNOWN_GROUPINGS = setOf(SidebarGrouping.State, SidebarGrouping.Project)
private val KNOWN_SHOWS = setOf(SidebarShow.All, SidebarShow.HideWorking, SidebarShow.NeedsMe)

/**
 * Returns the sidebar choices in the user settings, with the default for each one that is unset.
 * A grouping or Show value this build does not know, set by a newer client, also reads as the
 * default, so the rest of the sidebar sees only the values it knows.
 *
 * Ported from `readSidebarPreferences` in packages/client-core/src/threads/sidebar-order.ts.
 */
fun readSidebarPreferences(user: UserSettings): SidebarPreferences = SidebarPreferences(
    grouping = user.sidebarGrouping?.takeIf { it in KNOWN_GROUPINGS } ?: DEFAULT_SIDEBAR_PREFERENCES.grouping,
    show = user.sidebarShow?.takeIf { it in KNOWN_SHOWS } ?: DEFAULT_SIDEBAR_PREFERENCES.show,
    workingOpen = user.sidebarWorkingOpen ?: DEFAULT_SIDEBAR_PREFERENCES.workingOpen,
    snoozedOpen = user.sidebarSnoozedOpen ?: DEFAULT_SIDEBAR_PREFERENCES.snoozedOpen,
)

package dev.hercule.android.wire

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

/** The reply of `settings.read` and `settings.update`: the settings of both scopes the phone uses. */
@Serializable
data class SettingsState(val controller: ControllerSettings, val user: UserSettings)

/**
 * The controller settings the phone reads, each null while it is unset. The controller sends
 * every controller setting; the others are ignored.
 */
@Serializable
data class ControllerSettings(
    /** How many days the controller keeps an archived Thread's workspace once nobody uses it. */
    @SerialName("workspace.archivedTtlDays") val workspaceArchivedTtlDays: Int? = null,
)

/**
 * The user settings the phone reads, the sidebar choices, each null while it is unset. The
 * controller sends every user setting; the others are ignored. As the body of `settings.update`,
 * it writes only the keys that are not null.
 */
@Serializable
data class UserSettings(
    @SerialName("ui.sidebar.grouping") val sidebarGrouping: SidebarGrouping? = null,
    @SerialName("ui.sidebar.show") val sidebarShow: SidebarShow? = null,
    @SerialName("ui.sidebar.workingOpen") val sidebarWorkingOpen: Boolean? = null,
    @SerialName("ui.sidebar.snoozedOpen") val sidebarSnoozedOpen: Boolean? = null,
)

/** A partial write of the settings (`settings.update`): the phone writes only user settings. */
@Serializable
data class SettingsPatch(val user: UserSettings)

/**
 * How the sidebar groups its rows: by what each needs from the user, or under its project.
 * Unknown values decode outside the constants.
 */
@Serializable
@JvmInline
value class SidebarGrouping(val wire: String) {
    companion object {
        val State = SidebarGrouping("state")
        val Project = SidebarGrouping("project")
    }
}

/**
 * Which rows the sidebar shows: all of them, all but those whose agents are only working, or
 * only those that wait on the user or hold a result the user has not seen. Unknown values decode
 * outside the constants.
 */
@Serializable
@JvmInline
value class SidebarShow(val wire: String) {
    companion object {
        val All = SidebarShow("all")
        val HideWorking = SidebarShow("hideWorking")
        val NeedsMe = SidebarShow("needsMe")
    }
}

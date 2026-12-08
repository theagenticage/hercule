package dev.hercule.android.threads

import dev.hercule.android.wire.SidebarGrouping
import dev.hercule.android.wire.SidebarShow
import dev.hercule.android.wire.UserSettings
import kotlin.test.assertEquals
import org.junit.Test

/** Cases copied from packages/client-core/src/threads/sidebar-order.test.ts. */
class SidebarOrderTest {
    @Test
    fun `reads each unset choice as its default`() {
        assertEquals(
            SidebarPreferences(SidebarGrouping.State, SidebarShow.All, workingOpen = false, snoozedOpen = false),
            readSidebarPreferences(UserSettings()),
        )
    }

    @Test
    fun `reads the explicit values, a false workingOpen included`() {
        val user = UserSettings(
            sidebarGrouping = SidebarGrouping.Project,
            sidebarShow = SidebarShow.NeedsMe,
            sidebarWorkingOpen = true,
            sidebarSnoozedOpen = true,
        )

        assertEquals(
            SidebarPreferences(SidebarGrouping.Project, SidebarShow.NeedsMe, workingOpen = true, snoozedOpen = true),
            readSidebarPreferences(user),
        )
        assertEquals(
            SidebarPreferences(SidebarGrouping.State, SidebarShow.HideWorking, workingOpen = false, snoozedOpen = false),
            readSidebarPreferences(UserSettings(sidebarShow = SidebarShow.HideWorking, sidebarWorkingOpen = false)),
        )
    }

    // Only the phone's: the wire's open strings can hold a value a newer client set.
    @Test
    fun `keeps a grouping or Show value it does not know as it is`() {
        val user = UserSettings(sidebarGrouping = SidebarGrouping("byRunner"), sidebarShow = SidebarShow("starred"))

        assertEquals(
            SidebarPreferences(SidebarGrouping("byRunner"), SidebarShow("starred"), workingOpen = false, snoozedOpen = false),
            readSidebarPreferences(user),
        )
    }
}

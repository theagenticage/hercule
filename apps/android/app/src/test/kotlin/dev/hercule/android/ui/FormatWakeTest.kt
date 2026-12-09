package dev.hercule.android.ui

import java.time.LocalDateTime
import java.time.ZoneId
import kotlin.test.assertEquals
import kotlin.time.Instant
import org.junit.Test

/** Tests [formatWake]. The cases are copied from apps/desktop/src/renderer/app/snooze-wake.test.ts. */
class FormatWakeTest {
    private val zone = ZoneId.of("Europe/Amsterdam")

    /** Returns the instant of [time] on the clock of [zone]. */
    private fun at(time: String): Instant = Instant.fromEpochMilliseconds(LocalDateTime.parse(time).atZone(zone).toInstant().toEpochMilli())

    private val now = at("2026-12-05T14:30")

    @Test
    fun `says Until news for a snooze with no end`() {
        assertEquals("Until news", formatWake(null, now, zone, nameTomorrow = true))
    }

    @Test
    fun `writes only the time for today`() {
        assertEquals("18:00", formatWake(at("2026-12-05T18:00"), now, zone, nameTomorrow = true))
    }

    @Test
    fun `names tomorrow in the shelf and the weekday in the menu`() {
        val tomorrow = at("2026-12-06T09:00")
        assertEquals("Tomorrow 09:00", formatWake(tomorrow, now, zone, nameTomorrow = true))
        assertEquals("Sun 09:00", formatWake(tomorrow, now, zone, nameTomorrow = false))
    }

    @Test
    fun `writes the weekday within the week and the date after it`() {
        assertEquals("Mon 09:00", formatWake(at("2026-12-07T09:00"), now, zone, nameTomorrow = true))
        assertEquals("14 Dec 09:00", formatWake(at("2026-12-14T09:00"), now, zone, nameTomorrow = true))
    }
}

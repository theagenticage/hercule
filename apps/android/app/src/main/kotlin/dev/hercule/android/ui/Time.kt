package dev.hercule.android.ui

import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit
import java.util.Locale
import kotlin.time.Instant

private val ClockFormat = DateTimeFormatter.ofPattern("HH:mm")

/** Formats [at] as the clock time in [zone], such as "09:04", as the book writes a message's time. */
fun formatClockTime(at: Instant, zone: ZoneId): String =
    ClockFormat.format(java.time.Instant.ofEpochMilli(at.toEpochMilliseconds()).atZone(zone))

private val WeekdayClockFormat = DateTimeFormatter.ofPattern("EEE HH:mm", Locale.US)
private val DateClockFormat = DateTimeFormatter.ofPattern("d MMM HH:mm", Locale.US)

/**
 * Formats when a snooze ends, for [now] in [zone]:
 *
 * - "18:00" today;
 * - "Tomorrow 09:00" the next calendar day when [nameTomorrow], as the Snoozed shelf's rows
 *   write it, else its weekday, "Sat 09:00", as the snooze choices write it;
 * - "Mon 09:00" up to six days ahead;
 * - "14 Dec 09:00" further off;
 * - "Until news" for a snooze with no end ([until] is null).
 *
 * Ported from `formatWake` in apps/desktop/src/renderer/app/snooze-wake.ts.
 */
fun formatWake(until: Instant?, now: Instant, zone: ZoneId, nameTomorrow: Boolean): String {
    if (until == null) return "Until news"
    val end = java.time.Instant.ofEpochMilli(until.toEpochMilliseconds()).atZone(zone)
    val today = java.time.Instant.ofEpochMilli(now.toEpochMilliseconds()).atZone(zone).toLocalDate()
    val days = ChronoUnit.DAYS.between(today, end.toLocalDate())
    return when {
        days <= 0 -> ClockFormat.format(end)
        days == 1L && nameTomorrow -> "Tomorrow ${ClockFormat.format(end)}"
        days <= 6 -> WeekdayClockFormat.format(end)
        else -> DateClockFormat.format(end)
    }
}

package dev.hercule.android.artifacts

import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.colorspace.ColorSpaces
import dev.hercule.android.markdown.isUuidV7
import dev.hercule.android.theme.BureauColors
import dev.hercule.android.wire.ArtifactRevision
import java.util.Locale
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonPrimitive

/*
 * The rules the Android app follows to show an Artifact (spec 18, Artifacts), each ported from
 * the client code the desktop and web apps share, and the tap gate, which only the phone has.
 */

/** The Artifact Revision whose page sent a message, as the artifact line names it. */
@Immutable
data class ArtifactLine(val artifactId: String, val revision: Long, val title: String)

// JavaScript's `.` matches no line terminator, and Java's also none of U+0085, which JSON keeps.
private val ARTIFACT_LINE = Regex("""^Sent by the user's click in the artifact ("[^\n\r  ]*") \(artifact:([^@\s]+)@([1-9][0-9]*)\)\.$""")

/**
 * Splits the artifact line off the end of a sent message's [text], after a blank line or as the
 * whole text: returns the words before it and the line, or null when the text ends in none. The
 * match is for showing the message, never for trusting it.
 *
 * A port of `readArtifactLine` in packages/contract/src/prompt-context.ts, which
 * `splitPromptContext` runs before it looks for any other block.
 */
fun splitArtifactLine(text: String): Pair<String, ArtifactLine>? {
    val at = text.lastIndexOf('\n') + 1
    if (at > 0 && !text.startsWith("\n\n", at - 2)) return null
    val match = ARTIFACT_LINE.matchEntire(text.substring(at)) ?: return null
    val (quoted, id, revision) = match.destructured
    if (!isUuidV7(id)) return null
    // The pattern holds it in quotes, so it is a JSON string or no JSON at all.
    val title = try {
        Json.parseToJsonElement(quoted).jsonPrimitive.content
    } catch (_: SerializationException) {
        return null
    }
    return (if (at == 0) "" else text.substring(0, at - 2)) to ArtifactLine(id, revision.toLongOrNull() ?: return null, title)
}

/**
 * Checks whether the viewer showing [revision] of the artifact put by the session
 * [artifactSessionId] may send input. It may when the revision takes input and the viewer was
 * opened from the artifact's own thread, the one of [viewingSessionId]. The same artifact opened
 * from anywhere else never sends: a send from there would reach a thread the user is not in.
 *
 * A port of `canFrameSend` in packages/client-core/src/artifacts/frame-input.ts.
 */
fun canFrameSend(artifactSessionId: String, revision: ArtifactRevision, viewingSessionId: String?): Boolean =
    revision.takesInput && artifactSessionId == viewingSessionId

/**
 * The crew wheel, posted as `--series-1` to `--series-8`: sky, peach, mint, grape, lime, orchid,
 * teal and iris, for the dark and the light theme.
 */
private val DARK_SERIES = listOf("#3ca2e0", "#a85514", "#2ab186", "#8856a5", "#7aa950", "#a24c80", "#00b0b5", "#6462b7")
private val LIGHT_SERIES = listOf("#259cde", "#984000", "#00ac7e", "#784196", "#71a342", "#91366f", "#00abb1", "#544fa9")

/**
 * Builds the variables of a frame's `theme` message: the app's [colors] under the names the
 * frame's base sheet styles with, its fonts, the series colours of the [dark] or light theme, and
 * `color-scheme`, so a dark page has no light backdrop and its controls follow the theme.
 * The phone's own fonts are not among those the frame serves, so it asks for the desktop's, which
 * draw the same book. The book has no `--divider` and no `--control-edge` on the phone; they take
 * its soft line and its faint ink, the desktop's nearest.
 *
 * A port of `buildFrameTheme` in packages/client-core/src/artifacts/frame-theme.ts, with the
 * values the desktop reads from its style sheet taken from the phone's tokens.
 */
fun buildFrameTheme(colors: BureauColors, dark: Boolean): Map<String, String> =
    mapOf(
        "--ink" to colors.ink,
        "--muted" to colors.muted,
        "--faint" to colors.faint,
        "--accent" to colors.accent,
        "--accent-ink" to colors.accentInk,
        "--accent-fg" to colors.accentFg,
        "--surface" to colors.surface,
        "--sunken" to colors.sunken,
        "--raised" to colors.raised,
        "--line" to colors.line,
        "--line-soft" to colors.lineSoft,
        "--divider" to colors.lineSoft,
        "--hover" to colors.hover,
        "--selected" to colors.selected,
        "--ok" to colors.ok,
        "--fail" to colors.fail,
        "--control-edge" to colors.faint,
    ).mapValues { (_, color) -> formatCssColor(color) } +
        mapOf("--font-ui" to "\"Inter\", system-ui, sans-serif", "--font-mono" to "\"JetBrains Mono\", monospace") +
        (if (dark) DARK_SERIES else LIGHT_SERIES).mapIndexed { index, colour -> "--series-${index + 1}" to colour } +
        ("color-scheme" to if (dark) "dark" else "light")

/** Writes [color], which the tokens give in Display P3, as a CSS colour in the same space. */
private fun formatCssColor(color: Color): String =
    color.convert(ColorSpaces.DisplayP3).run {
        String.format(Locale.ROOT, "color(display-p3 %.4f %.4f %.4f / %.4f)", red, green, blue, alpha)
    }

/**
 * What a frame tells the viewer: that its page failed with [Error.message], or asks to send
 * [Send.text] to its thread, or to open [Open.url] outside the app.
 */
sealed interface FrameRequest {
    data class Error(val message: String) : FrameRequest

    data class Send(val text: String) : FrameRequest

    data class Open(val url: String) : FrameRequest
}

/** The longest error text the viewer shows: `MAX_FRAME_ERROR_LENGTH` in packages/client-core/src/artifacts/frame-messages.ts. */
const val MAX_FRAME_ERROR_LENGTH = 500

/** The longest text a frame may send: `MAX_PROMPT_LENGTH` in packages/contract/src/groups/session.ts. */
private const val MAX_PROMPT_LENGTH = 64 * 1024

/** The schemes a frame's link may open, outside the app. */
private val OPENABLE = Regex("^(https?|mailto):", RegexOption.IGNORE_CASE)

/**
 * Reads what a frame posted, as JSON [data]. Returns null for anything that is not an error, a
 * send or an open, a send that is empty or longer than a prompt, and a link the app does not
 * open. An error is cut to [MAX_FRAME_ERROR_LENGTH].
 *
 * A port of `readFrameMessage` in packages/client-core/src/artifacts/frame-messages.ts, for the
 * messages a full-screen viewer acts on: it has no height to follow, and needs no `ready`.
 */
fun readFrameRequest(data: String): FrameRequest? {
    val message = try {
        Json.parseToJsonElement(data) as? JsonObject
    } catch (_: SerializationException) {
        null
    } ?: return null
    fun readString(key: String): String? = (message[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
    return when (readString("type")) {
        "error" -> readString("message")?.let { FrameRequest.Error(it.take(MAX_FRAME_ERROR_LENGTH)) }
        "send" -> readString("text")?.takeIf { it.length in 1..MAX_PROMPT_LENGTH }?.let(FrameRequest::Send)
        "open" -> readString("url")?.takeIf { OPENABLE.containsMatchIn(it) }?.let(FrameRequest::Open)
        else -> null
    }
}

/**
 * Writes the message "Ask agent to fix" sends to the thread for a page's error: which revision
 * failed, by the reference the agent put, and the [error] as the page reported it.
 *
 * A port of `formatArtifactFixRequest` in packages/client-core/src/artifacts/frame-messages.ts.
 */
fun formatArtifactFixRequest(artifactId: String, revision: Long, title: String, error: String): String =
    "The artifact ${JsonPrimitive(title)} (artifact:$artifactId@$revision) shows this error. Please fix it.\n\n```\n$error\n```"

/** How long after a tap on the page a frame's send or open counts, as a browser's user activation lasts. */
const val TAP_WINDOW_MILLIS = 5_000L

/**
 * Whether a frame's send or open counts now: only within [TAP_WINDOW_MILLIS] of the last single
 * tap on the page, the phone's stand-in for the browser's user activation, which the desktop and
 * web hosts check. A scroll or a long press is no tap. Within the window, a page can send more
 * than once (spec 13, the artifact frame). [now] is the time in milliseconds, on a clock that
 * never jumps.
 */
class TapGate(private val now: () -> Long) {
    private var tappedAt: Long? = null

    /** Records a single tap on the page, now. */
    fun tap() {
        tappedAt = now()
    }

    /** Checks whether the last tap was at most [TAP_WINDOW_MILLIS] ago. */
    fun isOpen(): Boolean = tappedAt?.let { now() - it <= TAP_WINDOW_MILLIS } == true
}

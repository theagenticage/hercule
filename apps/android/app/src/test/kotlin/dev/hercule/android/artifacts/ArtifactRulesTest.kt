package dev.hercule.android.artifacts

import dev.hercule.android.theme.WhitehavenColors
import dev.hercule.android.wire.ArtifactRevision
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlinx.serialization.json.JsonNull
import org.junit.Test

/**
 * Tests the rules the phone shows an Artifact by. The cases of each port are those of its source's
 * tests, named above them; the tap gate is the phone's own.
 */
class ArtifactRulesTest {
    // packages/contract/src/prompt-context.test.ts, "the artifact line".
    private val firstId = "0199e0e7-1111-7000-8000-000000000011"
    private val line = "Sent by the user's click in the artifact \"Pick \\\"B\\\" (artifact:x@1).\" (artifact:$firstId@2)."
    private val sent = ArtifactLine(firstId, 2, "Pick \"B\" (artifact:x@1).")

    @Test
    fun `the artifact line reads back the revision and its title after the words, or alone`() {
        assertEquals("Go with B.\n" to sent, splitArtifactLine("Go with B.\n\n\n$line"))
        assertEquals("" to sent, splitArtifactLine(line))
    }

    @Test
    fun `the artifact line is not found unless it is the last line, after a blank line`() {
        assertNull(splitArtifactLine("Go with B.\n$line"))
        assertNull(splitArtifactLine("$line\n\nmore"))
        assertNull(splitArtifactLine(line.replace(firstId, "not-an-id")))
    }

    // packages/client-core/src/artifacts/frame-input.test.ts
    @Test
    fun `a revision that takes input sends from its own thread only`() {
        val own = "019b0a4e-7c3d-7a11-8f00-3c2b1a000001"
        val other = "019b0a4e-7c3d-7a11-8f00-3c2b1a000002"
        fun revision(takesInput: Boolean) = ArtifactRevision(1, "Pick a plan", takesInput, "<p>Plans</p>", JsonNull)

        assertTrue(canFrameSend(own, revision(takesInput = true), own))
        assertFalse(canFrameSend(own, revision(takesInput = true), other))
        assertFalse(canFrameSend(own, revision(takesInput = true), null))
        assertFalse(canFrameSend(own, revision(takesInput = false), own))
    }

    // packages/client-core/src/artifacts/frame-theme.test.ts
    @Test
    fun `the theme posts the app's value for each variable it reads`() {
        val vars = buildFrameTheme(WhitehavenColors, dark = false)

        assertEquals("color(display-p3 0.0872 0.1117 0.0986 / 1.0000)", vars["--ink"])
        assertEquals("\"Inter\", system-ui, sans-serif", vars["--font-ui"])
        assertEquals("\"JetBrains Mono\", monospace", vars["--font-mono"])
    }

    @Test
    fun `the theme sets the frame's colour scheme to the mode, so a dark frame has no light backdrop`() {
        assertEquals("dark", buildFrameTheme(WhitehavenColors, dark = true)["color-scheme"])
        assertEquals("light", buildFrameTheme(WhitehavenColors, dark = false)["color-scheme"])
    }

    @Test
    fun `the theme posts the crew wheel of the mode as eight series, in order`() {
        fun seriesOf(dark: Boolean) = buildFrameTheme(WhitehavenColors, dark).filterKeys { it.startsWith("--series-") }.map { "${it.key}: ${it.value}" }

        assertEquals(
            listOf(
                "--series-1: #3ca2e0",
                "--series-2: #a85514",
                "--series-3: #2ab186",
                "--series-4: #8856a5",
                "--series-5: #7aa950",
                "--series-6: #a24c80",
                "--series-7: #00b0b5",
                "--series-8: #6462b7",
            ),
            seriesOf(dark = true),
        )
        assertEquals(
            listOf(
                "--series-1: #259cde",
                "--series-2: #984000",
                "--series-3: #00ac7e",
                "--series-4: #784196",
                "--series-5: #71a342",
                "--series-6: #91366f",
                "--series-7: #00abb1",
                "--series-8: #544fa9",
            ),
            seriesOf(dark = false),
        )
    }

    // packages/client-core/src/artifacts/frame-messages.test.ts
    @Test
    fun `a frame's error, send and open are read`() {
        assertEquals(FrameRequest.Error("x is not defined (line 3)"), readFrameRequest("""{"type":"error","message":"x is not defined (line 3)"}"""))
        assertEquals(FrameRequest.Send("Go with B"), readFrameRequest("""{"type":"send","text":"Go with B"}"""))
        assertEquals(FrameRequest.Open("https://example.com/a"), readFrameRequest("""{"type":"open","url":"https://example.com/a"}"""))
    }

    @Test
    fun `what is not a send or an open is ignored`() {
        assertNull(readFrameRequest("\"ready\""))
        assertNull(readFrameRequest("""{"type":"ready"}"""))
        assertNull(readFrameRequest("""{"type":"theme","vars":{}}"""))
        assertNull(readFrameRequest("""{"type":"send","text":12}"""))
        assertNull(readFrameRequest("not json"))
    }

    @Test
    fun `the fix request names the revision by its reference and quotes the error as a code block`() {
        assertEquals(
            "The artifact \"Review \\\"time\\\"\" (artifact:0193f3a9-2e5c-7b41-9a6d-1f3a9c2e77b0@2) shows this error. Please fix it.\n\n```\nTypeError: rows is null (line 2)\n```",
            formatArtifactFixRequest("0193f3a9-2e5c-7b41-9a6d-1f3a9c2e77b0", 2, "Review \"time\"", "TypeError: rows is null (line 2)"),
        )
    }

    @Test
    fun `a long error is cut`() {
        assertEquals(FrameRequest.Error("x".repeat(500)), readFrameRequest("""{"type":"error","message":"${"x".repeat(10_000)}"}"""))
    }

    @Test
    fun `an empty send and one longer than a prompt are refused`() {
        assertNull(readFrameRequest("""{"type":"send","text":""}"""))
        assertNull(readFrameRequest("""{"type":"send","text":"${"x".repeat(64 * 1024 + 1)}"}"""))
    }

    @Test
    fun `only web and mail links open`() {
        assertEquals(FrameRequest.Open("mailto:a@example.com"), readFrameRequest("""{"type":"open","url":"mailto:a@example.com"}"""))
        assertNull(readFrameRequest("""{"type":"open","url":"javascript:alert(1)"}"""))
        assertNull(readFrameRequest("""{"type":"open","url":"file:///etc/passwd"}"""))
        assertNull(readFrameRequest("""{"type":"open","url":"hercule://session/x"}"""))
    }

    @Test
    fun `the tap gate opens for five seconds after a tap, and only after one`() {
        var now = 1_000L
        val gate = TapGate { now }
        val beforeAnyTap = gate.isOpen()

        gate.tap()
        now += 5_000
        val atFiveSeconds = gate.isOpen()
        now += 1
        val pastFiveSeconds = gate.isOpen()

        assertFalse(beforeAnyTap)
        assertTrue(atFiveSeconds)
        assertFalse(pastFiveSeconds)
    }
}

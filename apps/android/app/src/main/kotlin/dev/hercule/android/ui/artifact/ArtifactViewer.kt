package dev.hercule.android.ui.artifact

import android.annotation.SuppressLint
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.SystemClock
import android.view.GestureDetector
import android.view.MotionEvent
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.net.toUri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import dev.hercule.android.app.ControllerClient
import dev.hercule.android.artifacts.FrameRequest
import dev.hercule.android.artifacts.TapGate
import dev.hercule.android.artifacts.buildFrameTheme
import dev.hercule.android.artifacts.canFrameSend
import dev.hercule.android.artifacts.formatArtifactFixRequest
import dev.hercule.android.artifacts.readFrameRequest
import dev.hercule.android.theme.BoldWeight
import dev.hercule.android.ui.BureauButton
import dev.hercule.android.ui.ButtonSize
import dev.hercule.android.ui.CallFailures
import dev.hercule.android.ui.LocalDarkTheme
import dev.hercule.android.ui.NavBar
import dev.hercule.android.ui.STOP_AFTER_MILLIS
import dev.hercule.android.ui.buildUiTextStyle
import dev.hercule.android.ui.bureauColors
import dev.hercule.android.wire.ArtifactContextReference
import dev.hercule.android.wire.ArtifactWithRevision
import dev.hercule.android.wire.SessionInputPayload
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Reads [revision] of the artifact [artifactId] for the viewer, and sends what its page sends.
 * [viewingSessionId] is the thread the viewer was opened from, or null when none was.
 */
class ArtifactViewerViewModel(
    private val client: StateFlow<ControllerClient?>,
    artifactId: String,
    revision: Long,
    private val viewingSessionId: String?,
) : ViewModel() {
    /** The failures of the sends, for the screen to show. */
    val calls = CallFailures()

    /** The revision, or why it could not be read; null until read. A revision never changes. */
    val state: StateFlow<ArtifactRead<ArtifactWithRevision>?> =
        client.readArtifacts { it.api.readArtifact(artifactId, revision) }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(STOP_AFTER_MILLIS), null)

    /** Whether the page may send input: see [canFrameSend]. */
    fun canSend(artifact: ArtifactWithRevision): Boolean = canFrameSend(artifact.sessionId, artifact.revision, viewingSessionId)

    /**
     * Whether "Ask agent to fix" shows under an error: when the viewer was opened from the
     * artifact's own thread, the one the request goes to, as for [canSend].
     */
    fun canAskToFix(artifact: ArtifactWithRevision): Boolean = artifact.sessionId == viewingSessionId

    /** Sends [text] to [artifact]'s thread as the user's input, as the composer sends, naming the revision that sent it. */
    fun send(artifact: ArtifactWithRevision, text: String) {
        val context = listOf(ArtifactContextReference("artifact", artifact.id, artifact.revision.revision))
        calls.launchCall(viewModelScope, client.value) { it.sendSessionInput(artifact.sessionId, SessionInputPayload(text, context = context)) }
    }

    /** Asks the agent of [artifact]'s thread to fix the [error] its page showed, as the user's input with no artifact reference. */
    fun askToFix(artifact: ArtifactWithRevision, error: String) {
        val revision = artifact.revision
        val text = formatArtifactFixRequest(artifact.id, revision.revision, revision.title, error)
        calls.launchCall(viewModelScope, client.value) { it.sendSessionInput(artifact.sessionId, SessionInputPayload(text)) }
    }
}

/**
 * Draws an artifact full screen: a bar with its title, its revision and, when the page may send
 * ([input]), "can send to this thread"; under it one WebView on the controller's artifact frame
 * at [frameUrl], which draws the page; and under that the error the page
 * last reported, with "Ask agent to fix" when [onAskToFix] is set. [read] is the revision or why
 * it failed, and [onSend] sends.
 */
@Composable
fun ArtifactViewerScreen(
    read: ArtifactRead<ArtifactWithRevision>,
    frameUrl: String,
    input: Boolean,
    onBack: () -> Unit,
    onSend: (String) -> Unit,
    onAskToFix: ((String) -> Unit)?,
    onFailure: (String) -> Unit,
) {
    val colors = bureauColors
    Column(Modifier.fillMaxSize().background(colors.bg).windowInsetsPadding(WindowInsets.safeDrawing)) {
        NavBar(onBack, "Back", head = {
            val revision = (read as? ArtifactRead.Done)?.value?.revision
            if (revision != null) {
                Column(horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(revision.title, style = buildUiTextStyle(15.sp, BoldWeight), color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        listOfNotNull("Revision ${revision.revision}", "can send to this thread".takeIf { input }).joinToString(" · "),
                        style = buildUiTextStyle(12.sp),
                        color = colors.muted,
                        maxLines = 1,
                    )
                }
            }
        })
        when (read) {
            is ArtifactRead.Failed -> Text(read.reason, Modifier.fillMaxSize().background(colors.surface).padding(24.dp), style = buildUiTextStyle(14.sp), color = colors.muted)
            is ArtifactRead.Done -> {
                var error by remember { mutableStateOf<String?>(null) }
                val revision = read.value.revision
                val theme = JsonObject(buildFrameTheme(colors, LocalDarkTheme.current).mapValues { JsonPrimitive(it.value) })
                val messages = listOf(
                    JsonObject(mapOf("type" to JsonPrimitive("theme"), "vars" to theme)),
                    JsonObject(mapOf("type" to JsonPrimitive("render"), "html" to JsonPrimitive(revision.html), "data" to revision.data, "input" to JsonPrimitive(input))),
                ).map { it.toString() }
                AndroidView(
                    factory = { context -> FrameView(context, frameUrl, messages, input, onError = { error = it }, onSend, onFailure) },
                    modifier = Modifier.weight(1f).fillMaxWidth().background(colors.surface).padding(start = 12.dp, top = 12.dp, end = 12.dp),
                    onRelease = FrameView::dispose,
                )
                error?.let { message -> FrameError(message, onAskToFix?.let { ask -> { ask(message) } }) }
            }
        }
    }
}

/** Draws the error a page reported, in the failure ink, with "Ask agent to fix" when [onAskToFix] is set. */
@Composable
private fun FrameError(message: String, onAskToFix: (() -> Unit)?) {
    val colors = bureauColors
    Row(
        Modifier.fillMaxWidth().background(colors.sunken).padding(horizontal = 16.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(message, Modifier.weight(1f), style = buildUiTextStyle(13.sp), color = colors.fail, maxLines = 3, overflow = TextOverflow.Ellipsis)
        if (onAskToFix != null) BureauButton("Ask agent to fix", onAskToFix, size = ButtonSize.Small)
    }
}

/**
 * Relays messages between the viewer's port and the frame's runtime, which takes messages only
 * from its parent and posts them to it. A page shown on its own is its own parent, so the relay
 * posts the host's messages to the page's window, and hands what the page posts to itself to the
 * port. It runs in the page, like everything there, so it proves nothing: the viewer checks each
 * message again.
 */
private const val RELAY = """
// The shared frame hides overflow because its hosts resize it to fit. The WebView stays screen-sized.
document.body.style.overflowY = "auto";
addEventListener("message", function connect(event) {
  const port = event.ports[0];
  if (!port) return;
  removeEventListener("message", connect);
  port.onmessage = (message) => postMessage(JSON.parse(message.data), "*");
  addEventListener("message", (posted) => {
    const type = posted.data?.type;
    if (posted.source === window && (type === "error" || type === "send" || type === "open")) port.postMessage(JSON.stringify(posted.data));
  });
});
"""

/**
 * The WebView that shows one artifact: the frame document at [frameUrl], then, once it has
 * loaded, a message port over which it posts [messages] (the theme, then the page) and takes the
 * page's errors, sends and links. An error goes to [onError] as it comes. A send counts only when
 * [input] allows it, and a send or a link only within [TapGate]'s window after a single tap on
 * the page; a link opens outside the app. Every navigation the page starts is refused, so no
 * page can take the viewer to another address, which the frame's CSP cannot stop.
 *
 * Once [dispose]d, it closes its port and acts on nothing the page sent before.
 */
@SuppressLint("SetJavaScriptEnabled", "ViewConstructor") // The frame is the runtime and an agent's page: both are scripts, sandboxed by the frame's CSP.
internal class FrameView(
    context: Context,
    frameUrl: String,
    private val messages: List<String>,
    private val input: Boolean,
    private val onError: (String) -> Unit,
    private val onSend: (String) -> Unit,
    private val onFailure: (String) -> Unit,
) : WebView(context) {
    private val gate = TapGate(SystemClock::uptimeMillis)
    private val taps = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onSingleTapUp(event: MotionEvent): Boolean {
            gate.tap()
            return true
        }
    })
    private var port: WebMessagePort? = null
    private var disposed = false

    init {
        settings.javaScriptEnabled = true
        setBackgroundColor(Color.TRANSPARENT)
        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

            override fun onPageFinished(view: WebView, url: String) {
                if (port == null && !disposed) evaluateJavascript(RELAY) { connect() }
            }
        }
        loadUrl(frameUrl)
    }

    /** Hands the page its end of a new channel, then posts [messages] over ours. */
    private fun connect() {
        if (disposed || port != null) return
        val (ours, theirs) = createWebMessageChannel()
        port = ours
        ours.setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
            override fun onMessage(port: WebMessagePort, message: WebMessage) {
                if (!disposed) act(readFrameRequest(message.data ?: return) ?: return)
            }
        })
        postWebMessage(WebMessage("", arrayOf(theirs)), "*".toUri())
        messages.forEach { ours.postMessage(WebMessage(it)) }
    }

    private fun act(request: FrameRequest) {
        when (request) {
            is FrameRequest.Error -> onError(request.message)
            is FrameRequest.Send -> if (input && gate.isOpen()) onSend(request.text)
            is FrameRequest.Open -> if (gate.isOpen()) openOutside(request.url)
        }
    }

    /** Opens [url] in the app the phone has for it, or reports that it has none. */
    private fun openOutside(url: String) {
        try {
            context.startActivity(Intent(Intent.ACTION_VIEW, url.toUri()).addCategory(Intent.CATEGORY_BROWSABLE))
        } catch (_: ActivityNotFoundException) {
            onFailure("No app on this phone can open $url.")
        }
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (taps.onTouchEvent(event)) performClick()
        return super.onTouchEvent(event)
    }

    // A view that reads touches also takes clicks, as lint asks.
    override fun performClick(): Boolean = super.performClick()

    /** Closes the port and the WebView; nothing the page sent before counts after this. */
    fun dispose() {
        disposed = true
        port?.close()
        port = null
        destroy()
    }
}

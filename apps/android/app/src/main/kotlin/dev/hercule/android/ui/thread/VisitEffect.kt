package dev.hercule.android.ui.thread

import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect

/**
 * Calls [onEnd] once the visit to [destination] ends: when it stops being the top of
 * [backStack], because another destination was pushed over it or it was popped. That holds
 * while the screen is still drawn, as it is through the transition, and when it is no longer
 * drawn at all. A screen drawn again while it stays on top, as after a rotation, and the app
 * going to the background end no visit. A destination is matched by identity, so the same
 * thread opened again over itself is a visit of its own.
 */
@Composable
fun VisitEffect(backStack: List<Any>, destination: Any, onEnd: () -> Unit) {
    val onTop = backStack.lastOrNull() === destination
    DisposableEffect(onTop) {
        onDispose { if (onTop && backStack.lastOrNull() !== destination) onEnd() }
    }
}

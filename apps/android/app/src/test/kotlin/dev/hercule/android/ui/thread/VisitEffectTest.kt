package dev.hercule.android.ui.thread

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlin.test.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Tests when [VisitEffect] ends a visit to a thread (spec 18 §Thread, "The unread latch"): when
 * another screen is pushed over it or it is popped, whether or not it is still drawn, and never
 * when it is only drawn again while on top.
 */
@RunWith(AndroidJUnit4::class)
class VisitEffectTest {
    @get:Rule
    val compose = createComposeRule()

    /** A destination of the back stack, equal to another of the same [name], as the app's are. */
    private data class Screen(val name: String)

    private val thread = Screen("thread s1")
    private val backStack = mutableStateListOf<Any>(Screen("office"), thread)
    private var drawn by mutableStateOf(true)
    private var visitsEnded = 0

    private fun show() {
        compose.setContent {
            if (drawn) VisitEffect(backStack, thread) { visitsEnded += 1 }
        }
    }

    /** Applies [change] and lets the composition catch up. */
    private fun change(change: () -> Unit) {
        compose.runOnIdle(change)
        compose.waitForIdle()
    }

    @Test
    fun `a screen pushed over the thread ends the visit while the thread is still drawn, and popping it starts a new one`() {
        show()

        change { backStack += Screen("sender s2") }
        val afterPush = visitsEnded
        change { backStack.removeAt(backStack.lastIndex) }
        val afterPop = visitsEnded
        change { backStack += Screen("sender s2") }

        assertEquals(listOf(1, 1, 2), listOf(afterPush, afterPop, visitsEnded))
    }

    @Test
    fun `a screen pushed over the thread as it stops being drawn ends the visit`() {
        show()

        change {
            backStack += Screen("sender s2")
            drawn = false
        }

        assertEquals(1, visitsEnded)
    }

    @Test
    fun `the thread no longer drawn once the transition over it ends ends no second visit`() {
        show()

        change { backStack += Screen("sender s2") }
        change { drawn = false }

        assertEquals(1, visitsEnded)
    }

    @Test
    fun `popping the thread ends the visit`() {
        show()

        change { backStack.remove(thread) }

        assertEquals(1, visitsEnded)
    }

    @Test
    fun `drawing the thread again while it stays on top, as a rotation does, ends no visit`() {
        show()

        change { drawn = false }
        change { drawn = true }

        assertEquals(0, visitsEnded)
    }

    @Test
    fun `the same thread opened again over itself ends the first visit`() {
        show()

        change { backStack += Screen("thread s1") }

        assertEquals(1, visitsEnded)
    }
}

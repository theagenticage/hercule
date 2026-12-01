package dev.hercule.android.ui.thread

import dev.hercule.android.controller.ControllerApiException
import dev.hercule.android.wire.ApiError
import dev.hercule.android.wire.ApiErrorCode
import java.io.IOException
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.SerializationException
import org.junit.Test

/** Tests [repeatAttentionReports]: at once, every 45 seconds, past failures, and never after it stops. */
@OptIn(ExperimentalCoroutinesApi::class)
class AttentionReportsTest {
    @Test
    fun `reports at once and every 45 seconds until cancelled`() = runTest {
        var reports = 0
        val job = launch { repeatAttentionReports { reports += 1 } }

        runCurrent()
        val atOnce = reports
        advanceTimeBy(ATTENTION_RENEW_INTERVAL_MILLIS - 1)
        val beforeRenewal = reports
        advanceTimeBy(1)
        runCurrent()
        val afterRenewal = reports
        job.cancel()
        advanceTimeBy(10 * ATTENTION_RENEW_INTERVAL_MILLIS)

        assertEquals(listOf(1, 1, 2, 2), listOf(atOnce, beforeRenewal, afterRenewal, reports))
    }

    @Test
    fun `keeps reporting after a reply that does not decode, and stops when cancelled`() = runTest {
        var reports = 0
        val job = launch {
            repeatAttentionReports {
                reports += 1
                throw SerializationException("not the reply the app expects")
            }
        }

        runCurrent()
        advanceTimeBy(ATTENTION_RENEW_INTERVAL_MILLIS)
        runCurrent()
        job.cancel()
        advanceTimeBy(10 * ATTENTION_RENEW_INTERVAL_MILLIS)

        assertEquals(2, reports)
        assertTrue(job.isCancelled)
    }

    @Test
    fun `keeps reporting after a report fails`() = runTest {
        var reports = 0
        val job = launch {
            repeatAttentionReports {
                reports += 1
                if (reports == 1) throw IOException("offline")
                throw ControllerApiException(ApiError(ApiErrorCode.Internal, "down"), 500)
            }
        }

        runCurrent()
        advanceTimeBy(ATTENTION_RENEW_INTERVAL_MILLIS)
        runCurrent()
        job.cancel()

        assertEquals(2, reports)
    }
}

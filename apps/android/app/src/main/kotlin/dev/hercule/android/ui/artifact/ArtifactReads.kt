package dev.hercule.android.ui.artifact

import dev.hercule.android.app.ControllerClient
import dev.hercule.android.controller.describeCallFailure
import dev.hercule.android.controller.isCallFailure
import dev.hercule.android.ui.readFromClient
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.mapLatest
import kotlinx.coroutines.flow.onStart

/** What an Artifact screen shows: what it read, or why the read failed. */
sealed interface ArtifactRead<out T> {
    data class Done<T>(val value: T) : ArtifactRead<T>

    data class Failed(val reason: String) : ArtifactRead<Nothing>
}

/**
 * Runs [read] with the open client, and again each time [again] emits, as an [ArtifactRead]; a
 * newer read replaces one still running. Null until a client is open and the first read answers.
 */
@OptIn(ExperimentalCoroutinesApi::class)
internal fun <T> StateFlow<ControllerClient?>.readArtifacts(
    again: (ControllerClient) -> Flow<Unit> = { emptyFlow() },
    read: suspend (ControllerClient) -> T,
): Flow<ArtifactRead<T>?> =
    readFromClient { open ->
        again(open).onStart { emit(Unit) }.mapLatest {
            try {
                ArtifactRead.Done(read(open))
            } catch (e: Exception) {
                if (!isCallFailure(e)) throw e
                ArtifactRead.Failed(describeCallFailure(e))
            }
        }
    }

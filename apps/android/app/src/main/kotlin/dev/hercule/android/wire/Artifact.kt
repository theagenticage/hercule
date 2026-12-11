package dev.hercule.android.wire

import kotlin.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

/** An artifact's newest revision, as a row of `artifact.query` sums it up. */
@Serializable
data class ArtifactRevisionSummary(val revision: Long, val title: String, val at: Instant)

/** A row of `artifact.query`: an artifact, the session that put it, and its newest revision. */
@Serializable
data class ArtifactSummary(val id: String, val sessionId: String, val newest: ArtifactRevisionSummary)

/** One revision in full: the page's [html], the JSON [data] it reads as `hercule.data`, and whether it [takesInput]. */
@Serializable
data class ArtifactRevision(val revision: Long, val title: String, val takesInput: Boolean, val html: String, val data: JsonElement)

/** What `artifact.read` returns, less the summary of every revision, which the app does not read. */
@Serializable
data class ArtifactWithRevision(val id: String, val sessionId: String, val revision: ArtifactRevision)

/** The context of an input an artifact's page sent: which revision sent it. [kind] is always `artifact`. */
@Serializable
data class ArtifactContextReference(val kind: String, val artifactId: String, val revision: Long)

package dev.hercule.android.wire

import kotlinx.serialization.Serializable

/**
 * What a screen the user is looking at shows: one External Entity, Task or Thread, by its
 * id. [kind] is `entity`, `task` or `thread`.
 */
@Serializable
data class AttentionTarget(val kind: String, val id: String)

/** The body of `externalEntity.reportAttention` (`POST /api/v1/external-entities/attention`). */
@Serializable
data class EntityAttentionInput(val target: AttentionTarget)

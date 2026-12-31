package dev.hercule.android.wire

import kotlin.time.Instant
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonPrimitive

/** A session, as `session.read` and `session.query` return it. */
@Serializable
data class Session(
    val id: String,
    /** What the session is. Read it rather than testing [agentId], [runId] or [conversationId]. */
    val kind: SessionKind,
    val title: String,
    /** The session's one- or two-word name for its job, such as "review", or null when it has none. */
    val role: String?,
    val status: SessionStatus,
    /** True when the next input resumes this exited session in place, under the same id. */
    val resumable: Boolean,
    /** True when the crash-loop guard holds back the automatic resume. */
    val resumeHeld: Boolean,
    val permissionProfileId: String,
    val agentId: String?,
    val conversationId: String?,
    val runId: String?,
    val stepId: String?,
    val runnerId: String,
    val workspaceId: String?,
    val projectId: String?,
    val requestedAccessMode: AccessMode,
    /** The mode the session really runs in, which can differ from [requestedAccessMode]. */
    val accessMode: AccessMode,
    val nativeSessionId: String?,
    val modelSelection: ModelSelection,
    val parentSessionId: String?,
    /** The Requests the session's agents wait on, oldest first. Empty when none waits. */
    val openRequests: List<SessionRequest>,
    /** The Permission Requests waiting for the user's decision, oldest first. */
    val openPermissionRequests: List<PermissionRequest>,
    /** Absent until the harness reports exact usage. */
    val usage: Usage? = null,
    val toolCalls: Int,
    val createdAt: Instant,
    val startedAt: Instant?,
    val exitedAt: Instant?,
    val lastActivityAt: Instant,
    /** Set while the user has the Thread marked Done; null when it is not. New input clears it. */
    val done: ThreadDone? = null,
    /**
     * The last time the Thread was reopened after being marked Done, or null until it first is.
     * A list of Threads sorts on the later of this and [createdAt].
     */
    val reopenedAt: Instant? = null,
    /** Set once the session is archived; null otherwise. An archived Thread always has [done] too. */
    val archived: SessionArchived? = null,
    /** When the session's own agent last ended a turn, however it ended; null until one has. */
    val lastTurnEndedAt: Instant? = null,
    /**
     * How far the user has seen the session, by the same clock as [lastTurnEndedAt]; null when
     * they never have. The session is unread when [lastTurnEndedAt] is later than this.
     */
    val seenThroughAt: Instant? = null,
    /** When the user snoozed the session; null while it is not snoozed. */
    val snoozedAt: Instant? = null,
    /**
     * When the snooze ends; null with [snoozedAt] set means until the session has news. A
     * snooze whose end has passed is over, even while [snoozedAt] is still set.
     */
    val snoozedUntil: Instant? = null,
    /** The id one snooze shares among the sessions it snoozed; set exactly when [snoozedAt] is. */
    val snoozeId: String? = null,
    /** When the user pinned the Thread; null while it is not pinned. */
    val pinnedAt: Instant? = null,
)

/**
 * What a session is. A kind this build does not know decodes to a value outside the constants
 * below.
 */
@Serializable
@JvmInline
value class SessionKind(val wire: String) {
    companion object {
        /** No Agent is behind it, even when a run's step or an assistant started it. */
        val Thread = SessionKind("thread")

        /** An Agent session outside runs and assistants, such as one a Thread spawned. */
        val Agent = SessionKind("agent")

        /** An Agent session that a run's agent step started. */
        val Run = SessionKind("run")

        /** An Agent session that answers an assistant's conversation. */
        val Assistant = SessionKind("assistant")
    }
}

/**
 * The mark of a session the user has put away for good: when it was archived, and by which
 * actor. An archived session takes no input; its transcript stays readable.
 */
@Serializable
data class SessionArchived(
    val at: Instant,
    val by: String,
)

/**
 * The mark a user puts on a Thread they have finished with: when it was marked Done, and by
 * which actor, such as `user` or `session:<id>`. It is not a status: a Done Thread can still be
 * running.
 */
@Serializable
data class ThreadDone(
    val at: Instant,
    val by: String,
)

/**
 * The status of a [Session]. A status this build does not know decodes to a value outside the
 * constants below. An exited session with `resumable` true is resumed by its next input.
 */
@Serializable
@JvmInline
value class SessionStatus(val wire: String) {
    companion object {
        val Queued = SessionStatus("queued")
        val Starting = SessionStatus("starting")
        val Idle = SessionStatus("idle")
        val Busy = SessionStatus("busy")
        val Exited = SessionStatus("exited")
    }
}

/** The statuses of a session that has not exited, as the contract's `LIVE_SESSION_STATUSES` lists them. */
val LIVE_SESSION_STATUSES = listOf(SessionStatus.Queued, SessionStatus.Starting, SessionStatus.Idle, SessionStatus.Busy)

/** How much an agent may do without asking. Unknown modes decode to a value outside the constants. */
@Serializable
@JvmInline
value class AccessMode(val wire: String) {
    companion object {
        val ApprovalRequired = AccessMode("approval-required")
        val AutoAcceptEdits = AccessMode("auto-accept-edits")
        val Auto = AccessMode("auto")
        val FullAccess = AccessMode("full-access")
    }
}

/**
 * The model a session or an assistant runs under. Each option value is a JSON string or a
 * JSON boolean.
 */
@Serializable
data class ModelSelection(
    val model: String,
    val options: Map<String, JsonPrimitive>,
)

/** Token counts. The three optional fields are reported by only some harnesses. */
@Serializable
data class Usage(
    val inputTokens: Long,
    val outputTokens: Long,
    val cacheReadTokens: Long? = null,
    val cacheWriteTokens: Long? = null,
    val costUsd: Double? = null,
)

/**
 * An agent's ask for a grant its permission profile lacks. The user decides it with
 * `permission.decide`. `operation`, the call the agent wanted to make, is not modelled here.
 */
@Serializable
data class PermissionRequest(
    val id: String,
    val grant: String,
    val reason: String,
    val createdAt: Instant,
)

/** The body of `session.input` (`POST /api/v1/sessions/{id}/input`). */
@Serializable
data class SessionInputPayload(
    /** May be empty only when [attachments] holds at least one image id. */
    val text: String,
    val attachments: List<String>? = null,
    /** Switches the session to this model from this input on. */
    val model: String? = null,
    val options: Map<String, JsonPrimitive>? = null,
    /** True folds the input into a busy session's running turn. Left out, the input queues. */
    val steer: Boolean? = null,
    /** The artifact revision whose page sent the input, when one did. */
    val context: List<ArtifactContextReference>? = null,
)

/** The body of `session.markSeen` (`POST /api/v1/sessions/{id}/seen`): the point the user has seen the session through. */
@Serializable
data class SessionMarkSeenInput(val seenThroughAt: Instant)

/**
 * The body of `session.markDone`, `session.reopen`, `session.unsnooze` and `session.archive`:
 * the sessions to act on, in one call.
 */
@Serializable
data class SessionIdsInput(val sessionIds: List<String>)

/**
 * The body of `session.snooze`: the sessions to snooze and when the snooze ends. A null
 * [until] snoozes until the session has news, and is left out of the body.
 */
@Serializable
data class SessionSnoozeInput(val sessionIds: List<String>, val until: Instant? = null)

/** What `session.markUnread` answers: the point the user has now seen the session through. */
@Serializable
data class SessionMarkUnreadOutput(val seenThroughAt: Instant)

/** What `session.snooze` answers: the time the controller recorded the snooze. */
@Serializable
data class SessionSnoozeOutput(val snoozedAt: Instant)

/** What `session.input` returns: the stored input's id and what happened to it. */
@Serializable
data class SessionInputOutcome(
    val inputId: String,
    val result: SessionInputResult,
)

/** What happened to an input: it opened a turn, steered the running turn, or queued. */
@Serializable
@JvmInline
value class SessionInputResult(val wire: String) {
    companion object {
        val Opened = SessionInputResult("opened")
        val Steered = SessionInputResult("steered")
        val Queued = SessionInputResult("queued")
    }
}

/**
 * The body of `session.respondToApprovalRequest`
 * (`POST /api/v1/sessions/{id}/respond-to-approval-request`). [decision] must be one of the
 * request's own `decisions`. The response is the updated [Session].
 */
@Serializable
data class SessionRespondToApprovalRequestInput(
    val requestId: String,
    val decision: ApprovalDecision,
)

/**
 * The body of `session.respondToQuestion` (`POST /api/v1/sessions/{id}/respond-to-question`).
 * The response is the updated [Session].
 */
@Serializable
data class SessionRespondToQuestionInput(
    val requestId: String,
    val answers: QuestionAnswers,
)

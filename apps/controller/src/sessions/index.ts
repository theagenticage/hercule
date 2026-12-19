/**
 * Sessions: one run of a harness-backed agent, and the stream of events it
 * leaves behind.
 *
 * This domain owns the session rows, their lifecycle, the inputs waiting on
 * them, and the frames sent to a runner about them. It does not decide when a
 * frame is sent or over which connection; the controller daemon does.
 * `SessionService` holds the read operations and the stored-input operations
 * that a request calls directly. It also builds the frames and makes the
 * status changes that the controller daemon calls while it talks to a runner.
 */
export { ARCHIVED_REFUSAL, refuseArchived } from "./archived";
export type { WaitEndedBy } from "./approval-notification";
export {
  combineSessionObservers,
  SessionObserver,
  type DroppedInputs,
  type SessionEndReason,
  type SessionExit,
} from "./observer";
export { SessionEditObserver } from "./edit-observer";
export { SessionInputObserver } from "./input-observer";
export { carriesReviewComments, requireReviewContextGrants } from "./review-context";
export { dedupKeyRepository, type DedupOperation } from "./dedup-keys";
export { findAttachmentRefusal } from "./attachment-refusal";
export { inputRepository, type LostWakeUp, type StoredInput } from "./inputs";
export {
  buildAutoCompaction,
  buildContinuingSpec,
  buildConversationTimeouts,
  buildStepSessionTimeouts,
  buildTimeouts,
  validateOptions,
} from "./options";
export { buildOpenRequests, sessionRecordComposer } from "./records";
export { validateAnswers, validateDecision } from "./responses";
export { isResumeHeld } from "./resume-hold";
export {
  readSessionOrFail,
  sessionRepository,
  type BoardSession,
  type BoardSessionTotals,
  type SessionAccess,
  type SessionRows,
  type ReadSession,
  type StoredSession,
} from "./repository";
export {
  ACCOUNT_DELETED,
  endStrandedInputs,
  SessionService,
  SessionServiceLayer,
  type InputUpdate,
  type StartRequest,
  type TaskSource,
  type TitleParts,
} from "./service";
export { attributeEvent } from "./stream";
export { buildUnfinishedClause } from "./unfinished";
export {
  agentExists,
  readAssistantTexts,
  readRecentAssistantText,
  readTranscriptHead,
  readTranscriptRowsAfter,
} from "./transcript-log";

/**
 * `@hercule/client-core`: the public API as promises.
 *
 * The only client package that writes Effect code. The web app and the CLI
 * import `createClient` and see only promises, plain objects and the three
 * error classes below.
 */
export { joinNamesWithOr } from "./join-names";
export {
  buildAutoCompactionField,
  type AutoCompactionChoice,
  type AutoCompactionField,
} from "./auto-compaction";
export {
  APP_LINK_KINDS,
  APP_LINK_URI_PREFIX,
  describeAppLinkFallback,
  describeAppLinkKind,
  findAppLinks,
  formatAppLink,
  formatAppLinkUri,
  parseAppLinkUri,
  type AppLink,
  type AppLinkKind,
  type AppLinkMatch,
} from "./app-link";
export { startAttentionReports } from "./entity-attention";
export { describeActor, readActorSessionId, type ActorReading } from "./actor-display";
export { decideConversationActivity, type ConversationActivity } from "./assistants/activity";
export {
  canSteerOrCancelQueuedInputs,
  chooseMessageStamps,
  findAnsweredAssistantId,
  findWebConversation,
  flattenMessagePages,
  mergeNewestMessagePage,
  mergeSentMessage,
  type MessagePage,
  type MessagePages,
  type SentMessageMerge,
} from "./assistants/conversation";
export {
  buildConversationBlocks,
  collectRunningTurnRows,
  describeOpenReply,
  hasMessageAfter,
  trimToRunningTurn,
  type ConversationBlock,
  type OpenReplyBlock,
} from "./assistants/conversation-blocks";
export {
  buildAssistantDraft,
  buildAssistantUpdate,
  describeWhenAssistantChangesApply,
  dropSavedEdits,
  mergeAssistantEdits,
  NEW_ASSISTANT_NAME,
  type AssistantDraft,
} from "./assistants/form";
export { setDisallowedTool } from "./assistants/disallowed-tools";
export {
  buildHeartbeatDay,
  buildHeartbeatSchedule,
  changeHeartbeatInterval,
  computeHeartbeatNow,
  listHeartbeatIntervalChoices,
  moveHeartbeatEnd,
  moveHeartbeatStart,
  parseHeartbeatWindow,
  type HeartbeatWindow,
  type HeartbeatWindowEdit,
} from "./assistants/heartbeat";
export {
  decideAssistantPresence,
  findNewestConversationSession,
  type AssistantPresence,
} from "./assistants/presence";
export {
  formatContextFraction,
  listContextFractionChoices,
  listContextTokenChoices,
} from "./assistants/rotation";
export {
  buildMemoryWrite,
  chooseMemoryBaseVersion,
  computeMemoryFill,
  describeShrinkLoss,
  describeTopicCount,
  describeTopicNameConflict,
  describeTopicVisibility,
  dropSavedMemoryEdit,
  formatMemorySize,
  formatMemoryUsage,
  hasUnsavedMemoryEdits,
  listMemoryTopics,
  mergeMemoryEdit,
  NO_MEMORY_EDITS,
  rebaseMemoryEdit,
  removeMemoryEntry,
  replaceDocumentEdit,
  updateMemoryEntry,
  type MemoryEdit,
  type MemoryEdits,
  type MemoryFieldEditStart,
  type NewTopicDraft,
} from "./assistants/memory";
// Re-exported so the screens that show how full an unsaved memory text is
// count its characters the way the controller counts them for the caps.
export { countCharacters } from "@hercule/contract";
export { buildAssistantProviderField } from "./assistants/provider-field";
export { buildAssistantRows, decideAssistantPose, type AssistantRow } from "./assistants/rows";
export { checkImageFile, formatAttachmentSize, type ImageFile } from "./attachments/files";
export {
  addFilesToShelf,
  applyUploadOutcome,
  decideShelfTileState,
  describeSendBlock,
  EXPIRED_ATTACHMENT_MESSAGE,
  findExpiredShelfKeys,
  listUploadedAttachmentIds,
  markShelfItemFailed,
  markShelfItemsExpired,
  markShelfItemUploaded,
  markShelfItemUploading,
  removeShelfItem,
  type ShelfItem,
  type ShelfItemStatus,
  type ShelfModel,
  type ShelfTileState,
} from "./attachments/shelf";
export {
  createUploadQueue,
  UPLOAD_CONCURRENCY,
  type UploadOutcome,
  type UploadQueue,
} from "./attachments/upload-queue";
export {
  createClient,
  BRANCH_LIST_WAIT_MS,
  HARNESS_INSTALL_WAIT_MS,
  MAX_INPUT_ANSWER_WAIT_MS,
  RUNNER_FACTS_WAIT_MS,
  type FetchLike,
  type HerculeClient,
} from "./client";
export {
  buildConfigDraft,
  buildConfigFields,
  readConfigHeading,
  readConfigIssues,
  buildConfigPayload,
  type ConfigDraft,
  type ConfigIssues,
  type ConfigField,
  type ConfigJson,
  type ConfigValue,
  buildChoiceOptions,
  filterChoiceOptions,
  showsChoiceFilter,
  type ChoiceOption,
} from "./config-fields";
export {
  filterGitHubConnections,
  showsAccountBesideLabel,
  connectionNeedsAttention,
} from "./connections";
export {
  listConnectionTypes,
  listCredentialFields,
  showsPluginName,
  listSetupFlows,
  type ConnectionFeed,
  type ConnectionType,
  type CredentialField,
  type SetupFlow,
} from "./connection-types";
export {
  decideDeviceFlowStep,
  describeDeviceFlowWait,
  DEVICE_FLOW_ENDINGS,
  describeSignInEnding,
  describeSignInFailure,
  waitForDeviceFlow,
  type DeviceFlowStep,
  type DeviceFlowWatcher,
  type SignInEnding,
} from "./connection-device-flow";
export { describePasteRefusal } from "./browser-return-words";
export { readChecklist, type ChecklistBlock, type ChecklistInline } from "./checklist-text";
export {
  decideOAuthReturnPath,
  readClientValues,
  readFinishFailure,
  readPastedReturn,
  readTypedValue,
  startLocalReturnSignIn,
  type FinishFailure,
  type LocalReturn,
  type LocalReturnSignIn,
  type OAuthReturnApp,
  type OAuthReturnPath,
  type PastedReturn,
} from "./connection-oauth-return";
export {
  SUGGESTED_TOPICS,
  describeConnectionHealth,
  describeConnectionTypeName,
  summarizeConnectionType,
  listFlowSwitches,
  findOAuthConnection,
  decideFieldChoices,
  buildTopicsUpdate,
  buildRedirectUriToRegister,
  describeFeedName,
  describeFeedInterval,
  buildFeedIntervalsDraft,
  buildFeedIntervalsPayload,
  readConnectionIssues,
  summarizeConnections,
  type ConnectionActivity,
  type ConnectionHealth,
  type ConnectionsSummary,
  type FlowSwitch,
  type FieldChoices,
  type ConnectionIssues,
  type FeedIntervalsDraft,
} from "./connection-settings";
export {
  ApiError,
  ConnectionError,
  isBlockerCycle,
  isConflict,
  isInvalidState,
  isNotFound,
  isRequestClosed,
  readErrorMessage,
  readValidationIssues,
  RequestError,
} from "./errors";
export { toIdTail } from "@hercule/contract";
export {
  applyIntakeChange,
  buildIntakeOverrides,
  canResetIntakeRow,
  declaresIntakeKind,
  describeIntakeSource,
  listIntakeSegments,
  listIntakeSettingsPluginIds,
  type IntakeChange,
  type IntakeKindList,
  type IntakeKindValue,
  type IntakeSegment,
} from "./intake-settings";
export {
  describeHeldEvents,
  describeTrigger,
  describeTriggerOn,
  type TriggerReading,
} from "./trigger-display";
export { isPausedWithHeldEvents } from "./paused-trigger";
export {
  buildDiscardHeldQuestion,
  buildSpawnBoundRows,
  describeBreakerPauses,
  parseSpawnBoundDraft,
  type SpawnBoundDraft,
  type SpawnBoundRow,
} from "./spawn-bounds";
export { formatUrlWithoutScheme, isWebLink } from "./web-link";
export {
  buildSkillImportQuery,
  countSkillImportOutcomes,
  describeFolderWithoutSkills,
  describeLockedSkillSource,
  describeSkillImportSummary,
  describeSkillProposal,
  describeSkillProposedBadge,
  describeSkillProposer,
  describeSkillRevisionApplied,
  describeSkillRevisionOrigin,
  describeSkillSource,
  describeSkillSourceInFull,
  describeSkillTooLarge,
  describeSkillThirdPartyContent,
  describeUploadFolderProblem,
  findCurrentSkillRevision,
  findSkillMdSize,
  formatSkillSize,
  importSkillArchive,
  isExecutableSkillFile,
  isSkillImportRefusal,
  listSkillApprovalEffectLines,
  listSkillApprovalWarnings,
  listSkillUpdates,
  listSkillUpdateWarnings,
  mayUpdateChangeApprovals,
  describeSkillUpdateBadge,
  describeSkillFileChange,
  describeOmittedPatch,
  describeUpdateAll,
  countSkillPatchLines,
  readSkillPatchLines,
  stripFrontmatter,
  type LockedSkillSource,
  type SkillImportOutcome,
  type SkillApprovalEffectLine,
  type SkillApprovalEffectWording,
  type SkillPatchCounts,
} from "./skills";
export { filterSessionSkills } from "./session-skills";
export { containsSkillReference, splitSkillReferences, type SkillTextPart } from "./skill-text";
export { lowerFirst } from "./text";
export { formatBytes } from "./format-bytes";
export {
  parseMarkdown,
  type ColumnAlignment,
  type MarkdownBlock,
  type MarkdownInline,
  type MarkdownTableCell,
} from "./markdown";
export { extractPlainText } from "./markdown-text";
export {
  listWaiting,
  listWaitingRunSessions,
  type Waiting,
  type WaitingAssistant,
  type WaitingRunSession,
  type WaitingSession,
} from "./waiting";
export { buildIdOptions } from "./id-options";
export { readJsonObject, readStringList } from "./json-shape";
export { listJsonLines } from "./json-lines";
export { joinCommand } from "./join-command";
export { buildPastedRedirectUri } from "./mcp-server-sign-in";
export {
  buildRetireQuestion,
  findRunnerConflictField,
  buildRunnerDraft,
  buildRunnerPatch,
  type RunnerDraft,
} from "./runner-edit";
export { describeRunnerFacts, type RunnerFactsReading } from "./runner-facts";
export { formatRunnerLabel } from "./runner-label";
export { describeInputStatus } from "./input-status";
export {
  describeFailureReason,
  describeRunOrigin,
  describeRunnerWait,
  type RunnerWait,
  describeTextGenerationWait,
  type TextGenerationWait,
  describeReruns,
  type RerunsReading,
  describeRunStatus,
  describeStepDuration,
  describeStepState,
  findFailedEdge,
  findFailureMessage,
  findNamedFailedStep,
  findStepLineKind,
  formatElapsed,
  isRunLive,
  listAwaitedSignals,
  measureElapsed,
  listRerunChoices,
  type RerunChoice,
  readTimestamps,
  shouldRunRecede,
  describeStepSession,
  type StepLineKind,
  type StepRecordSession,
  type StepSessionReading,
} from "./run-display";
export {
  buildRunGraph,
  buildStepLines,
  buildTimeline,
  type EdgeTravel,
  type RunGraph,
  type RunGraphEdge,
  type RunGraphNode,
  type StepProgress,
  type StepLine,
} from "./run-graph";
export { describeRunWorkspace, type RunWorkspaceReading } from "./run-workspace";
export {
  buildRunInputDraft,
  buildRunInputs,
  decideRunFormIssues,
  hasConnectionField,
  buildRunForm,
  UNREADABLE_NUMBER,
  type RunInputDraft,
  type RunInputField,
  type RunInputIssues,
  type RunInputValue,
} from "./run-inputs";
export { createLive, type Live, type LiveInvalidatePush } from "./live/live";
export { invalidateWithoutCancelling } from "./live/invalidation";
export {
  isAwaitingFirstPush,
  onAwaitingFirstPushChange,
  subscribeAwaitingFirstPush,
} from "./live/first-push";
export { writeSessionActivity } from "./live/session-activity";
export { invalidateForWorkspacePush } from "./live/workspace-push";
export { invalidateForSessionPush } from "./live/session-list-push";
export { readEveryPage } from "./read-every-page";
export { isAnswerSendRunning, isMutationRunning } from "./mutation-running";
export { queryKeys, buildQueryKeys, type LiveQueryKey } from "./live/keys";
export { buildFetchIdentityProbe, detectLocalRunner } from "./local-runner";
export {
  buildBoundActionRows,
  chooseNotificationDestination,
  chooseNotificationMark,
  describeProducer,
  describeFailedBuildCount,
  describeResolution,
  formatDescribeLine,
  formatUnseenCount,
  isAnsweredInThread,
  isNotificationMuted,
  parseMuteKind,
  toggleMuteKey,
  type BoundActionRow,
  type NotificationDestination,
  type NotificationMark,
} from "./notifications";
export { parsePluginId } from "./plugin-id";
export {
  describeChecks,
  describeDaysAgo,
  formatBlocksAsText,
  isKnownBlock,
  UNKNOWN_BLOCK_TEXT,
} from "./signal-blocks";
export {
  decideSidebarDragEnd,
  DEFAULT_SIDEBAR_LAYOUT,
  DEFAULT_SIDEBAR_WIDTH,
  fitSidebarWidth,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  parseSidebarLayout,
  type SidebarLayout,
} from "./sidebar-layout";
export {
  CORE_SOURCE_NAME,
  decidePluginColor,
  decidePluginMark,
  namePlugin,
  type PluginColorDrawing,
  type PluginIdentity,
  type PluginMarkDrawing,
  type PluginName,
} from "./plugin-names";
export { nameSignalKind } from "./signal-kinds";
export {
  buildSignalAnswers,
  findSuggestedAnswer,
  trimAnswerEllipsis,
  type SignalAnswer,
  type SignalAnswerStyle,
} from "./signal-answers";
export { listUrgentSignals, type UrgentSignal } from "./urgent-signals";
export { listTurnResults, type TurnResult } from "./turn-results";
export { describeIgnoreRuleCatches, listPluginIgnoreRules } from "./ignore-rules";
export { describeRefusalReason } from "./plugin-refusal";
export { describeCapacity, listQueuedSessions, RUNNING_STATUSES } from "./runner-capacity";
export { runnerNeedsAttention } from "./runner-attention";
export {
  listProviderAccountHarnessChoices,
  type ProviderAccountHarnessChoice,
} from "./provider-account-harnesses";
export {
  decideProviderAccountReach,
  listProviderAccountMachines,
  type ProviderAccountMachine,
  type ProviderAccountMachineAction,
  type ProviderAccountReach,
} from "./provider-account-machines";
export {
  describeProviderAccountReach,
  type ProviderAccountReachView,
  type ReachPip,
} from "./provider-account-reach";
export {
  asksForAccountLabel,
  buildProviderAccountCreateInput,
  isAddAccountStepFilled,
  listSignInRunnerOptions,
  offersKindChoice,
  planAddAccountSteps,
  type AddAccountDraft,
  type AddAccountStep,
  type SignInRunnerChoice,
  type SignInRunnerOption,
} from "./add-provider-account";
export { buildProviderRows, type CredentialFieldOffer, type ProviderRow } from "./provider-rows";
export {
  buildProviderAccountName,
  describeProviderAccountIdentity,
  type ProviderAccountIdentityLine,
  findDefaultHarnessSnapshot,
  findHarnessLoginMethod,
  findProviderAccountKind,
  findProviderAccountNameIfAmbiguous,
  findProviderPluginId,
  listProviderAccountCredentialFields,
  signsInPerMachine,
  resolveThreadHarnessId,
  type HarnessLoginMethod,
} from "./provider-accounts";
export {
  describeAccountUsage,
  type AccountUsageGauge,
  type AccountUsageCreditLine,
  type AccountUsageLine,
  type AccountUsageTone,
  type AccountUsageWindowLine,
} from "./account-usage";
export {
  decideAccountState,
  describeCredentialExpiry,
  findCredentialReplacement,
  type AccountFix,
  type AccountState,
} from "./account-state";
export {
  decideDeviceLoginStep,
  describeDeviceLoginWait,
  startProviderLogin,
  type DeviceLogin,
  type DeviceLoginStep,
  type StartedProviderLogin,
} from "./device-login";
export {
  computeNextMinuteTick,
  countMinutesLeft,
  describeCodeExpiry,
  describeMinutes,
} from "./minutes-left";
export { isLoginCodeRejected } from "./login-code";
export { describeReadOnlySecret, WRITABLE_OWNER_KINDS } from "./secret-owners";
export { decideSessionsEmptyState, hasSignedInRunner } from "./sessions-empty-state";
export {
  createProjectWithRepositories,
  findProjectLocalRunner,
  isNewProjectCreated,
  isProjectWorkspacePending,
  reconcileProjectWorkspaces,
  type NewProjectForm,
  type NewProjectSubmission,
  type ProjectWorkspaceSelection,
  type RepositorySubmission,
} from "./new-project";
export { completeSetup, validatePasswordLength } from "./setup";
export {
  addPutOffStep,
  buildAllSetAccountOffer,
  buildAllSetRecap,
  type AllSetAccountOffer,
  findDoneSteps,
  buildFirstRunHost,
  findGitHubAccount,
  buildFirstRunLadder,
  buildProvidersStepText,
  buildRoomContents,
  decideFirstRunStep,
  FIRST_RUN_STEPS,
  type AllSetRecap,
  type FirstRunDoneSteps,
  type FirstRunHost,
  type FirstRunReads,
  type FirstRunRungStatus,
  type FirstRunStep,
  type ProvidersStepText,
  type RoomContents,
  type RoomWing,
} from "./first-run";
export { formatControllerAddress, isLoopbackOrigin } from "./controller-origin";
export { formatNameList } from "./name-list";
export {
  applyGrantChange,
  chooseNewProfileName,
  describeProfileAgents,
  describeProfileInUse,
  describeUnrestrictedGrantChange,
  formatGrantVerb,
  GRANT_FAMILY_TEXT,
  groupAgentsByProfile,
  isUnrestrictedProfile,
  readGrantFamily,
  sortProfiles,
  type GrantChange,
  type ProfileAgent,
} from "./permission-profiles";
export { chooseNewSince, choosePinOnOpen, parseSincePin, splitBySince } from "./since-marker";
export { decideOfficeSeating, type OfficeRoom, type OfficeSeating } from "./office/seating";
export {
  decideArrivedAt,
  isRestingPose,
  isSessionSeated,
  listWork,
  type OfficePose,
  type Work,
  type WorkKind,
  type Worker,
} from "./office/work";
export {
  addCompletedStep,
  findNextOnboardingStep,
  ONBOARDING_STEPS,
  type OnboardingStep,
} from "./onboarding";
export {
  chooseStamps,
  computeNextMidnight,
  formatClock,
  formatDay,
  formatDayStamp,
  formatPreciseStamp,
  formatSince,
  formatStamp,
  formatTimeContext,
  isSameDay,
} from "./time-context";
export { readPriorityGlyph, describeProvenanceTarget, shouldTaskRecede } from "./task-display";
export {
  describeBriefSource,
  findSubagentBrief,
  splitSubagentBrief,
  type BriefSource,
  type SubagentBriefSplit,
  type SubagentBrief,
} from "./subagents/brief";
export {
  decideSubagentMark,
  decideSubagentPose,
  describeSubagentLine,
  describeSubagentMeta,
  describeSubagentUse,
  describeSubagentState,
  describeSubagentStop,
  formatTokenCount,
  isSubagentWaiting,
  nameSubagentParent,
  type SubagentHue,
  type SubagentLine,
  type SubagentMark,
  type SubagentState,
  type SubagentStop,
} from "./subagents/describe";
export { nameSubagent } from "./subagents/name";
export {
  buildRequestDock,
  describeRequestAsker,
  type RequestAsker,
  type RequestAskerWords,
  type RequestDockState,
} from "./subagents/request-dock";
export { buildSpawnLines, findSpawnedSubagents, type SpawnLine } from "./subagents/spawn-lines";
export { describeStatusCard, type StatusCardText } from "./subagents/status-card";
export { describeSubagentTally, summarizeSubagents, type SubagentTally } from "./subagents/tally";
export {
  buildSubagentTree,
  listSubagentAncestors,
  listSubagentDescendants,
  type SubagentNode,
} from "./subagents/tree";
export { resolveThreadRowsMode } from "./thread-rows";
export {
  buildTextGenerationField,
  describeTextGenerationProblem,
  describeTextGenerationModel,
  describeTextGenerationRecap,
  type TextGenerationChoice,
  type TextGenerationField,
} from "./text-generation";
export { findTimeOfDayError, formatTimeOfDay } from "./time-of-day";
export { countUsedTokens, describeTokenUsage } from "./token-usage";
// The name lives in contract so the controller and the CLI can use it. The web
// app and the desktop app import their display helpers from here.
export { formatAccessMode } from "@hercule/contract";
export {
  buildAssistantAccessModeSetting,
  buildThreadDefaultAccessModeSetting,
  type AccessModeMenuItem,
  type AccessModeSetting,
} from "./threads/access-modes";
export { describeAge, findNextAgeChange, formatAge } from "./threads/age";
export {
  buildSessionAgentState,
  buildSubagentAgentState,
  type AgentState,
} from "./threads/agent-state";
export {
  buildApprovalCard,
  type ApprovalQuestion,
  type ProposedChangeLine,
  type ProposedFileChange,
  type ProposedHunk,
} from "./threads/approval";
export {
  appendSendingMessages,
  buildThreadBlocks,
  findBlockIndexAtPosition,
  type AgentBlock,
  type EndingBlock,
  type PendingBlock,
  type ThreadBlock,
  type WorkBlock,
} from "./threads/blocks";
export { MAX_UNBROKEN_CODE_WORD, splitCodeSpans } from "./threads/code-spans";
export { applyThreadChoice, type ThreadChoice } from "./threads/thread-choice";
export {
  addModelProfileAccount,
  addModelProfileEntries,
  addNewModel,
  dismissNewModel,
  makeDefaultModelProfileEntry,
  moveModelProfileAccount,
  moveModelProfileEntry,
  moveModelProfileEntryToHarness,
  offerModelProfileEntryIn,
  renameModelProfile,
  setModelProfileAccountHarness,
  setModelProfileEntryIncluded,
  takeOutModelProfileEntry,
} from "./model-profiles/profile-edits";
export {
  buildModelProfileSections,
  type ModelSection,
  type ModelSectionRow,
} from "./model-profiles/profile-sections";
export type { NewModelRow } from "./model-profiles/new-model-rows";
export type { ModelProfileHarnessChoice, SectionHarness } from "./model-profiles/profile-harnesses";
export { searchPickerModels, type PickerModels } from "./model-profiles/catalog-search";
export { opensModelBrowser } from "./model-profiles/opens-model-browser";
export {
  MODEL_CONTEXT_CHOICES,
  MODEL_PRICE_CHOICES,
  MODEL_SORT_CHOICES,
  NO_MODEL_FACETS,
  NO_MODEL_MATCHES_TEXT,
  browseModels,
  describeContextWindow,
  describeModelPrice,
  hasActiveFacets,
  indexModelCatalog,
  type ModelBrowserChoice,
  type ModelBrowserIndex,
  type ModelBrowserQuery,
  type ModelFacets,
  type ModelMaker,
  type ModelSort,
} from "./model-profiles/model-browser";
export {
  findModelProfileOrFirst,
  findProjectModelProfile,
  listAccountModelProfiles,
  listProjectsOfModelProfile,
} from "./model-profiles/profile-lookup";
export { countProfileEntries, formatProfileEntryKey } from "./model-profiles/profile-entries";
export { buildModelProfileCopyName } from "./model-profiles/profile-tabs";
export { readCachedModelProfile } from "./model-profiles/run-profile-save";
export {
  buildModelProfileUpdateOptions,
  type ModelProfileSave,
  type NewModelEdit,
  type ModelProfilesQueryKey,
} from "./model-profiles/profile-save";
export { updateModelProfile } from "./model-profiles/update-profile";
export {
  resolveThreadConfig,
  type ModelDescription,
  type OutgoingChange,
  type ResolvedActive,
  type ResolvedConfig,
  type ResolvedDraft,
  type ResolvedThread,
} from "./threads/resolve-thread";
export type { SignInTarget } from "./threads/sign-in-target";
export {
  buildComposerFields,
  buildPendingModelNote,
  describeMachineRow,
  type ComposerBlocked,
  type ComposerFields,
  type MachineRow,
  type ModelPill,
} from "./threads/composer-fields";
export { holdsMessageContent, readThreadConfig } from "./threads/config";
export {
  buildDraftView,
  type DraftAddress,
  type DraftReads,
  type DraftView,
} from "./threads/draft-view";
export type {
  MessageDraft,
  Thread,
  ThreadCatalogs,
  ThreadConfig,
  ThreadKind,
  ThreadPicks,
} from "./threads/config";
export { findNextDurationChange, formatDuration } from "./threads/duration";
export {
  buildHeadline,
  buildLanes,
  buildStepSessionRows,
  describeStartingRun,
  summarizeStepSessions,
  type LaneKind,
} from "./threads/lanes";
export {
  describeMessageMeta,
  describeWaitingNote,
  formatMessageTime,
} from "./threads/message-time";
export {
  buildThreadModelField,
  type ThreadModelField,
  type ThreadModelFieldOption,
} from "./threads/model-field";
export {
  buildModelMenu,
  type ModelMenu,
  type ModelMenuCurrent,
  type ModelMenuLane,
  type ModelMenuProblem,
  type ModelMenuProfile,
  type ModelMenuRecentRow,
  type ModelMenuRow,
  type ModelMenuView,
} from "./threads/model-menu";
export { describeModelRow } from "./threads/model-menu-details";
export { findOpenItem } from "./threads/open-item";
export {
  canSteerQueuedInputs,
  dropInputsInTranscript,
  splitQueuedInputs,
  type QueuedInputPlaces,
} from "./threads/queued-inputs";
export {
  appendUnsentMessages,
  describeWorkspaceFailure,
  findWorkspaceFailure,
  pickUnsentInputs,
  type WorkspaceFailure,
} from "./threads/unsent-inputs";
export {
  decideThreadPose,
  decideThreadRowEnd,
  decideThreadRowStatus,
  describePose,
  describeThreadRowState,
  isAbsentPose,
  POSES,
  type Pose,
  type SessionPose,
  type ThreadRowEnd,
  type ThreadRowState,
  type ThreadRowStatus,
} from "./threads/pose";
export { createTailBuffer } from "./threads/tail-buffer";
export { splitStreamingText, splitTurnProse } from "./threads/streaming-text";
export { buildStreamCursor, decideStreamDelivery, decideTapDelivery } from "./threads/thread-live";
export {
  classifyTranscriptPage,
  collectLatestTurns,
  findTranscriptAfterPosition,
  mergeTranscript,
  type TranscriptExtent,
} from "./threads/transcript";
export { isThreadCopy, ThreadCopy } from "./threads/thread-copy";
export {
  buildOptionsLabel,
  describeOptionsLabel,
  type OptionsLabel,
} from "./threads/options-label";
export { buildOptionsMenu } from "./threads/options-menu";
export { parseOptionChoice } from "./threads/option-choice";
export {
  buildRecentModel,
  parseRecentModels,
  pushRecent,
  type RecentModel,
} from "./threads/recent";
export { decideRelatedReads } from "./threads/related-reads";
export { findOldestOpenRequest } from "./threads/oldest-request";
export {
  buildPermissionRequestCard,
  buildPermissionRequestDock,
  type PermissionAnswerRow,
  type PermissionRequestCard,
} from "./threads/permission-request";
export { formatRequestQuestion } from "./threads/request-question";
export {
  changeRequestDraft,
  dropClosedRequestDrafts,
  EMPTY_REQUEST_DRAFT,
  type RequestDraft,
} from "./threads/request-drafts";
export {
  ANSWER_ATTACH_OFF_REASON,
  FOLD_QUESTION_LABEL,
  NEXT_QUESTION_LABEL,
  PREVIOUS_QUESTION_LABEL,
  REFUSED_FILE_NOTICE,
  SEND_ANSWERS_LABEL,
  TYPING_PAUSE_MS,
  UNFOLD_QUESTION_LABEL,
  buildQuestionStepper,
  describeFoldedQuestion,
  findComposerQuestion,
  decideQuestionStep,
  typeAnswerInRequestDraft,
  type ComposerQuestion,
  type QuestionStep,
  type QuestionStepper,
} from "./threads/question-composer";
export {
  buildQuestionAnswers,
  buildQuestionDraft,
  isQuestionAnswered,
  pickQuestionOption,
  typeQuestionAnswer,
  type QuestionDraft,
} from "./threads/question-draft";
export { locateShownRequest } from "./threads/shown-request";
export { createTypingGuard, type TypingGuard } from "./threads/typing-guard";
export { findResumeBlockedReason } from "./threads/resume-blocked";
export {
  archiveRows,
  buildArchiveTitle,
  findArchiveAllBlockReason,
  findArchiveBlockReason,
  planArchiveAll,
  type ArchivePlan,
} from "./threads/archive";
export { isMarkedDone } from "./threads/status";
export { buildThreadRows, type ThreadRow } from "./threads/rows";
export { describeAgent, findModelName } from "./threads/model-name";
export {
  buildThreadGroups,
  type DraftPlace,
  decideDraftPlace,
  type ProjectGroup,
  type WorkspaceGroup,
} from "./threads/groups";
export { orderProjectIdsByNewestGroup } from "./threads/session-groups";
export {
  prepareSessionPresentation,
  type SessionCounts,
  type SessionPresentation,
} from "./threads/session-presentation";
export {
  buildRowSecondLine,
  findGroupRow,
  findWorkspaceGroupRow,
  type GroupAsk,
  type GroupMember,
  type GroupRow,
  type GroupSummary,
  type RowLinePart,
  type SessionDot,
} from "./threads/group-row";
export { indexRowMembers, type RowMember } from "./threads/row-members";
export {
  canSnoozeRow,
  isRowSnoozed,
  listSnoozeChoices,
  nextSnoozeWakeAt,
  type RowSnooze,
  type SnoozeChoice,
} from "./threads/snooze";
export { canMarkUnread, decideMarkSeenThrough, isSessionUnread } from "./threads/unread";
export {
  countHiddenRows,
  DEFAULT_SIDEBAR_PREFERENCES,
  decideShownProjects,
  narrowRowsByProject,
  readSidebarPreferences,
  type ProjectZoom,
  type SidebarPreferences,
} from "./threads/sidebar-order";
export {
  abbreviateProjectName,
  countRowsByProject,
  decideRailTiles,
  moveRailTile,
  pickProjectRailTile,
  readRailTile,
  toggleRailTile,
  type ProjectRowCounts,
} from "./threads/sidebar-rail";
export {
  DONE_SHELF_LIMIT,
  DONE_SHELF_STEP,
  selectSidebar,
  type DoneShelf,
  type DoneShelfRow,
  type ExpandedSections,
  type ProjectSection,
  type SidebarBody,
  type SidebarChoices,
  type SidebarLine,
  type SidebarRow,
  type SidebarView,
  type SnoozedShelf,
  type ThreadsSection,
  type WaitingSection,
  type WorkingShelf,
} from "./threads/sidebar-sections";
export {
  buildSiblingTabs,
  describeHiddenTabs,
  isWaitingOnUser,
  listWorkspaceSessionTabs,
  type SessionTab,
  type ThreadTab,
} from "./threads/siblings";
export {
  ARTIFACTS_TAB,
  CLOSED_SIDE_PANE,
  MIN_MAIN_PANE_WIDTH,
  MIN_SIDE_PANE_WIDTH,
  SIDE_PANE_SURFACES,
  SUBAGENTS_TAB,
  closeSidePane,
  closeSidePaneTab,
  findDefaultSidePaneWidth,
  fitSidePaneWidth,
  isSameSidePaneTab,
  nameSidePaneTab,
  openSidePaneTab,
  parseSidePaneLayout,
  parseSidePaneWidth,
  resolveWorkKey,
  toggleSidePane,
  toggleSidePaneMaximized,
  toggleSidePaneTab,
  toggleChangesTab,
  type SidePaneLayout,
  type SidePaneTab,
  type SidePaneWorkspace,
} from "./threads/side-pane";
export { buildProjectPickerRows, type ProjectPickerRow } from "./threads/projects";
export { pickProjectHue, type ProjectTone } from "./threads/tone";
export {
  BRANCH_SEARCH_DELAY_MS,
  buildBranchField,
  buildBranchListing,
  isBranchReadOf,
  buildBranchListRows,
  MENU_BRANCHES_PER_KIND,
  type BranchField,
  type BranchListing,
  type BranchListRows,
  type BranchRow,
  type BranchSearch,
} from "./threads/branch-menu";
export { buildWorkspaceMenu, type WorkspaceMenu } from "./threads/workspace-menu";
export { buildThreadWorkspaceLabel } from "./threads/thread-workspace";
export { buildWorkspaceDetails, type WorkspaceDetails } from "./workspace-details";
export { describePending, describeWorkStretch, summarizeWork } from "./threads/work-summary";
export { findParkedSince, findWorkClockStart, type Wait } from "./threads/waits";
export { buildWorkRows, type WorkRow, type WorkRowIcon } from "./threads/work-rows";
export type { StepImage } from "./threads/tool-result-images";
export {
  describeRemoteRefusal,
  formatRepositoryPath,
  isClonableRemote,
  isGitHubRemote,
  parseRepositoryName,
  REMOTE_REFUSAL,
  REMOTE_USERINFO_REFUSAL,
} from "./remote";
export {
  buildComposerPlaceholder,
  type DraftSubject,
  findDraftSubject,
  isJoinable,
  formatRepoName,
  joinLabelText,
  joinPhraseText,
  listProjectRepos,
  setWorkspaceStartingRevision,
  formatWorkspaceLabel,
  type Phrase,
  type WorkspaceLabel,
  type WorkspacePick,
} from "./threads/workspaces";
export { buildDraftSkillsPreview } from "./threads/draft-skills";
export { buildSubmission } from "./threads/submission";
export { appendToMessage, buildStartCards } from "./threads/start-cards";
export {
  chooseStarterThreads,
  describeNoPlannedWork,
  type StarterThread,
} from "./threads/starter-threads";
export { buildDraftConfig, computeThreadDefaults } from "./threads/thread-defaults";
export {
  describeThreadItem,
  describeTurnDivider,
  describeTurnEnding,
  showsTurnDivider,
} from "./threads/turn-divider";
export { splitSendingTexts, type SentText } from "./threads/first-message";
export {
  buildTurns,
  isReasoningOnly,
  mayBeRunningTurn,
  type RuntimeNote,
  type ThreadItem,
  type ThreadTurn,
  type ThreadUserMessage,
} from "./threads/turns";
export {
  collectSenderSessionIds,
  describeSender,
  readInputSender,
  readSenderSession,
  OPTIONAL_READ_WAIT_MS,
  type SenderReading,
  waitForOptionalReads,
} from "./threads/sender";
export { HELD_EVENT_PREVIEW_LIMIT } from "./read-limits";
export { readUnseenNotificationCount, type NotificationCountClient } from "./notification-count";
export {
  resolveBrowserTimezone,
  resolveDisplayTimezone,
  FALLBACK_TIMEZONE,
  isSupportedTimezone,
  listSupportedTimezones,
  listTimezoneChoices,
} from "./timezone";
export { createTokenStore, type TokenStore } from "./token-store";
export {
  listWorkflowCompletions,
  type CompletionList,
  type CompletionOption,
  type WorkflowCatalog,
} from "./workflow-completion";
export {
  abbreviateEdgeCondition,
  buildWorkflowGraph,
  shortenCondition,
  type WorkflowGraphEdge,
  type WorkflowGraphNode,
} from "./workflow-graph";
export {
  decideIssueState,
  formatProblemCount,
  parseWorkflowSourceWithRanges,
  type LocatedIssue,
  type ParsedWorkflowSource,
  type WorkflowValidation,
  type WorkflowValidationState,
} from "./workflow-source";
export {
  editDraft,
  applyStoredSourceChange,
  markDraftSaved,
  type WorkflowDraft,
} from "./workflow-draft";
export {
  decideWorkflowHeaderStatus,
  INVALID_WORKFLOW_EXPLANATION,
  type WorkflowHeaderStatus,
} from "./workflow-header-status";

/**
 * The migration set, embedded in the binary.
 *
 * Migrations are forward-only and statically imported: a compiled binary has no
 * filesystem to load `.sql` files from. Adding one means writing the file,
 * importing it here, and appending an entry with the next id. Ids are never
 * reused and a landed migration is never edited.
 */
import * as Effect from "effect/Effect";
import type { ResolvedMigration } from "effect/sql/Migrator";
import initial from "./0001-initial";
import usersAndCredentials from "./0002-users-and-credentials";
import tasksAndProjects from "./0003-tasks-and-projects";
import readingTheEventLog from "./0004-reading-the-event-log";
import runners from "./0005-runners";
import runnerJoinTokens from "./0006-runner-join-tokens";
import plugins from "./0007-plugins";
import runnerLifecycle from "./0008-runner-lifecycle";
import providerInstances from "./0009-provider-instances";
import sessions from "./0010-sessions";
import queuedInputAndContinuation from "./0011-queued-input-and-continuation";
import diskWatermark from "./0012-disk-watermark";
import resumedSessionStreams from "./0013-resumed-session-streams";
import connections from "./0014-connections";
import oauthSetups from "./0015-oauth-setups";
import openRequest from "./0016-open-request";
import sessionTokens from "./0017-session-tokens";
import auditGrantOnUnrestricted from "./0018-audit-grant-on-unrestricted";
import resourcesAndWorkspaces from "./0019-resources-and-workspaces";
import agents from "./0020-agents";
import subscriptions from "./0021-subscriptions";
import eventCursorsAndMatchedInputs from "./0022-event-cursors-and-matched-inputs";
import sessionTokenOnlyWhileRunning from "./0023-session-token-only-while-running";
import workflowsAndTriggers from "./0024-workflows-and-triggers";
import runs from "./0025-runs";
import runStartGrant from "./0026-run-start-grant";
import runsByParent from "./0027-runs-by-parent";
import runsFailedByTheController from "./0028-runs-failed-by-the-controller";
import routing from "./0029-routing";
import strandedRunsCompleted from "./0030-stranded-runs-completed";
import assistants from "./0031-assistants";
import conversationMessages from "./0032-conversation-messages";
import runWorkspace from "./0033-run-workspace";
import workspaceLeases from "./0034-workspace-leases";
import originalRunId from "./0035-original-run-id";
import notifications from "./0036-notifications";
import triggerEffects from "./0037-trigger-effects";
import deviceSetups from "./0038-device-setups";
import setupTargetsByKind from "./0039-setup-targets-by-kind";
import connectionAccountId from "./0040-connection-account-id";
import taskSortRanks from "./0041-task-sort-ranks";
import connectionIngest from "./0042-connection-ingest";
import connectionUseOnAssistant from "./0043-connection-use-on-assistant";
import agentStepsAndSignalTriggers from "./0044-agent-steps-and-signal-triggers";
import sessionExitReason from "./0045-session-exit-reason";
import stepCheckoutBranch from "./0046-step-checkout-branch";
import inputSentStatus from "./0047-input-sent-status";
import subagents from "./0048-subagents";
import subagentUsageReports from "./0049-subagent-usage-reports";
import replyItemId from "./0050-reply-item-id";
import workspacePreparationInstructions from "./0051-workspace-preparation-instructions";
import workspaceRepositorySelection from "./0052-workspace-repository-selection";
import workspaceObservations from "./0053-workspace-observations";
import workspaceDisposalAndRetention from "./0054-workspace-disposal-and-retention";
import attachments from "./0055-attachments";
import exitIsNotActivity from "./0056-exit-is-not-activity";
import profileGrantsOnce from "./0057-profile-grants-once";
import promotion from "./0058-promotion";
import sessionToolResultAttachments from "./0059-session-tool-result-attachments";
import retiredIntakeSettings from "./0060-retired-intake-settings";
import permissionRequests from "./0061-permission-requests";
import assistantMemory from "./0062-assistant-memory";
import transcriptSearch from "./0063-transcript-search";
import signals from "./0064-signals";
import signalGrants from "./0065-signal-grants";
import runsByFinish from "./0066-runs-by-finish";
import sessionToolCalls from "./0067-session-tool-calls";
import signalSnoozes from "./0068-signal-snoozes";
import intakeSignals from "./0069-intake-signals";
import sessionTitleRefinement from "./0070-session-title-refinement";
import intakeSettings from "./0071-intake-settings";
import eventSearch from "./0072-event-search";
import ignoreRules from "./0073-ignore-rules";
import spawnBounds from "./0074-spawn-bounds";
import threadDone from "./0075-thread-done";
import threadStartGrant from "./0076-thread-start-grant";
import discussions from "./0077-discussions";
import discussionGrants from "./0078-discussion-grants";
import wiki from "./0079-wiki";
import wikiGrants from "./0080-wiki-grants";
import sessionEdits from "./0081-session-edits";
import eventCounts from "./0082-event-counts";
import sessionsByExit from "./0083-sessions-by-exit";
import skills from "./0084-skills";
import skillGrants from "./0085-skill-grants";
import skillUpstreamCommit from "./0086-skill-upstream-commit";
import sessionLibrarySkills from "./0087-session-library-skills";
import taskTracking from "./0088-task-tracking";
import runStepSessions from "./0089-run-step-sessions";
import handoffRun from "./0090-handoff-run";
import sessionRole from "./0091-session-role";
import sessionKind from "./0092-session-kind";
import sessionDedupKeys from "./0093-session-dedup-keys";
import qualifiedHarnessIds from "./0094-qualified-harness-ids";
import providerAccounts from "./0095-provider-accounts";
import providerAccountCredentialState from "./0096-provider-account-credential-state";
import accountUsage from "./0097-account-usage";
import providerAccountFailure from "./0098-provider-account-failure";
import sessionProcessStart from "./0099-session-process-start";
import modelCatalogsAndProfiles from "./0100-model-catalogs-and-profiles";
import projectModelProfile from "./0101-project-model-profile";
import catalogFirstRead from "./0102-catalog-first-read";
import runnerMetrics from "./0103-runner-metrics";
import archivedSessions from "./0104-archived-sessions";
import runnerMetricsHistory from "./0105-runner-metrics-history";
import eventsRunnerId from "./0106-events-runner-id";
import harnessReleases from "./0107-harness-releases";
import diskUsage from "./0108-disk-usage";
import planLabelProbedAt from "./0109-plan-label-probed-at";
import taskStages from "./0110-task-stages";
import threadTasks from "./0111-thread-tasks";
import taskBoardRank from "./0112-task-board-rank";
import taskSummaries from "./0113-task-summaries";
import externalEntities from "./0114-external-entities";
import signalThreadIndex from "./0115-signal-thread-index";
import entityHandoffs from "./0116-entity-handoffs";
import stageFacts from "./0117-stage-facts";
import initiativesAndBlockers from "./0118-initiatives-and-blockers";
import entityFields from "./0120-entity-fields";
import linkTakenAt from "./0121-link-taken-at";
import entityTakeOns from "./0122-entity-take-ons";
import sessionTaint from "./0123-session-taint";
import connectionCredentialsGeneration from "./0124-connection-credentials-generation";
import mcpServers from "./0125-mcp-servers";
import mcpGrants from "./0126-mcp-grants";
import mcpServerLists from "./0127-mcp-server-lists";
import sessionMcpGateway from "./0129-session-mcp-gateway";
import mcpServerUrlSource from "./0130-mcp-server-url-source";
import dropIntakeIndexes from "./0131-drop-intake-indexes";
import dropSignalSnoozes from "./0132-drop-signal-snoozes";
import mcpServerSignInGeneration from "./0133-mcp-server-sign-in-generation";
import wikiPageArchive from "./0134-wiki-page-archive";
import stageReports from "./0136-stage-reports";
import runnerProblems from "./0137-runner-problems";
import accountUsageScope from "./0138-account-usage-scope";
import checkoutChangeTotals from "./0139-checkout-change-totals";
import reviewComments from "./0140-review-comments";
import reviewGrants from "./0141-review-grants";
import sessionSeen from "./0142-session-seen";
import checkoutBranchLists from "./0143-checkout-branch-lists";
import reviewCommentPublication from "./0144-review-comment-publication";
import sessionSearch from "./0145-session-search";
import oauthCreatedClients from "./0146-oauth-created-clients";
import sessionLatestMessage from "./0147-session-latest-message";
import sessionSnooze from "./0148-session-snooze";
import transcriptPrefixIndex from "./0149-transcript-prefix-index";
import artifacts from "./0150-artifacts";
import artifactGrants from "./0151-artifact-grants";
import artifactFiles from "./0152-artifact-files";
import agentClaims from "./0153-agent-claims";
import connectionSourceWarning from "./0154-connection-source-warning";
import sessionLastTurnState from "./0155-session-last-turn-state";
import retiredAbsoluteTimeoutSetting from "./0156-retired-absolute-timeout-setting";
import runnerConnectionUnstableSince from "./0157-runner-connection-unstable-since";
import removeRunnerUnreachableNotifications from "./0158-remove-runner-unreachable-notifications";
import exactSessionModels from "./0159-exact-session-models";
import sessionPin from "./0160-session-pin";

export const migrations: ReadonlyArray<ResolvedMigration> = [
  [1, "initial", Effect.succeed(initial)],
  [2, "users-and-credentials", Effect.succeed(usersAndCredentials)],
  [3, "tasks-and-projects", Effect.succeed(tasksAndProjects)],
  [4, "reading-the-event-log", Effect.succeed(readingTheEventLog)],
  [5, "runners", Effect.succeed(runners)],
  [6, "runner-join-tokens", Effect.succeed(runnerJoinTokens)],
  [7, "plugins", Effect.succeed(plugins)],
  [8, "runner-lifecycle", Effect.succeed(runnerLifecycle)],
  [9, "provider-instances", Effect.succeed(providerInstances)],
  [10, "sessions", Effect.succeed(sessions)],
  [11, "queued-input-and-continuation", Effect.succeed(queuedInputAndContinuation)],
  [12, "disk-watermark", Effect.succeed(diskWatermark)],
  [13, "resumed-session-streams", Effect.succeed(resumedSessionStreams)],
  [14, "connections", Effect.succeed(connections)],
  [15, "oauth-setups", Effect.succeed(oauthSetups)],
  [16, "open-request", Effect.succeed(openRequest)],
  [17, "session-tokens", Effect.succeed(sessionTokens)],
  [18, "audit-grant-on-unrestricted", Effect.succeed(auditGrantOnUnrestricted)],
  [19, "resources-and-workspaces", Effect.succeed(resourcesAndWorkspaces)],
  [20, "agents", Effect.succeed(agents)],
  [21, "subscriptions", Effect.succeed(subscriptions)],
  [22, "event-cursors-and-matched-inputs", Effect.succeed(eventCursorsAndMatchedInputs)],
  [23, "session-token-only-while-running", Effect.succeed(sessionTokenOnlyWhileRunning)],
  [24, "workflows-and-triggers", Effect.succeed(workflowsAndTriggers)],
  [25, "runs", Effect.succeed(runs)],
  [26, "run-start-grant", Effect.succeed(runStartGrant)],
  [27, "runs-by-parent", Effect.succeed(runsByParent)],
  [28, "runs-failed-by-the-controller", Effect.succeed(runsFailedByTheController)],
  [29, "routing", Effect.succeed(routing)],
  [30, "stranded-runs-completed", Effect.succeed(strandedRunsCompleted)],
  [31, "assistants", Effect.succeed(assistants)],
  [32, "conversation-messages", Effect.succeed(conversationMessages)],
  [33, "run-workspace", Effect.succeed(runWorkspace)],
  [34, "workspace-leases", Effect.succeed(workspaceLeases)],
  [35, "original-run-id", Effect.succeed(originalRunId)],
  [36, "notifications", Effect.succeed(notifications)],
  [37, "trigger-effects", Effect.succeed(triggerEffects)],
  [38, "device-setups", Effect.succeed(deviceSetups)],
  [39, "setup-targets-by-kind", Effect.succeed(setupTargetsByKind)],
  [40, "connection-account-id", Effect.succeed(connectionAccountId)],
  [41, "task-sort-ranks", Effect.succeed(taskSortRanks)],
  [42, "connection-ingest", Effect.succeed(connectionIngest)],
  [43, "connection-use-on-assistant", Effect.succeed(connectionUseOnAssistant)],
  [44, "agent-steps-and-signal-triggers", Effect.succeed(agentStepsAndSignalTriggers)],
  [45, "session-exit-reason", Effect.succeed(sessionExitReason)],
  [46, "step-checkout-branch", Effect.succeed(stepCheckoutBranch)],
  [47, "input-sent-status", Effect.succeed(inputSentStatus)],
  [48, "subagents", Effect.succeed(subagents)],
  [49, "subagent-usage-reports", Effect.succeed(subagentUsageReports)],
  [50, "reply-item-id", Effect.succeed(replyItemId)],
  [51, "workspace-preparation-instructions", Effect.succeed(workspacePreparationInstructions)],
  [52, "workspace-repository-selection", Effect.succeed(workspaceRepositorySelection)],
  [53, "workspace-observations", Effect.succeed(workspaceObservations)],
  [54, "workspace-disposal-and-retention", Effect.succeed(workspaceDisposalAndRetention)],
  [55, "attachments", Effect.succeed(attachments)],
  [56, "exit-is-not-activity", Effect.succeed(exitIsNotActivity)],
  [57, "profile-grants-once", Effect.succeed(profileGrantsOnce)],
  [58, "promotion", Effect.succeed(promotion)],
  [59, "session-tool-result-attachments", Effect.succeed(sessionToolResultAttachments)],
  [60, "retired-intake-settings", Effect.succeed(retiredIntakeSettings)],
  [61, "permission-requests", Effect.succeed(permissionRequests)],
  [62, "assistant-memory", Effect.succeed(assistantMemory)],
  [63, "transcript-search", Effect.succeed(transcriptSearch)],
  [64, "signals", Effect.succeed(signals)],
  [65, "signal-grants", Effect.succeed(signalGrants)],
  [66, "runs-by-finish", Effect.succeed(runsByFinish)],
  [67, "session-tool-calls", Effect.succeed(sessionToolCalls)],
  [68, "signal-snoozes", Effect.succeed(signalSnoozes)],
  [69, "intake-signals", Effect.succeed(intakeSignals)],
  [70, "session-title-refinement", Effect.succeed(sessionTitleRefinement)],
  [71, "intake-settings", Effect.succeed(intakeSettings)],
  [72, "event-search", Effect.succeed(eventSearch)],
  [73, "ignore-rules", Effect.succeed(ignoreRules)],
  [74, "spawn-bounds", Effect.succeed(spawnBounds)],
  [75, "thread-done", Effect.succeed(threadDone)],
  [76, "thread-start-grant", Effect.succeed(threadStartGrant)],
  [77, "discussions", Effect.succeed(discussions)],
  [78, "discussion-grants", Effect.succeed(discussionGrants)],
  [79, "wiki", Effect.succeed(wiki)],
  [80, "wiki-grants", Effect.succeed(wikiGrants)],
  [81, "session-edits", Effect.succeed(sessionEdits)],
  [82, "event-counts", Effect.succeed(eventCounts)],
  [83, "sessions-by-exit", Effect.succeed(sessionsByExit)],
  [84, "skills", Effect.succeed(skills)],
  [85, "skill-grants", Effect.succeed(skillGrants)],
  [86, "skill-upstream-commit", Effect.succeed(skillUpstreamCommit)],
  [87, "session-library-skills", Effect.succeed(sessionLibrarySkills)],
  [88, "task-tracking", Effect.succeed(taskTracking)],
  [89, "run-step-sessions", Effect.succeed(runStepSessions)],
  [90, "handoff-run", Effect.succeed(handoffRun)],
  [91, "session-role", Effect.succeed(sessionRole)],
  [92, "session-kind", Effect.succeed(sessionKind)],
  [93, "session-dedup-keys", Effect.succeed(sessionDedupKeys)],
  [94, "qualified-harness-ids", Effect.succeed(qualifiedHarnessIds)],
  [95, "provider-accounts", Effect.succeed(providerAccounts)],
  [96, "provider-account-credential-state", Effect.succeed(providerAccountCredentialState)],
  [97, "account-usage", Effect.succeed(accountUsage)],
  [98, "provider-account-failure", Effect.succeed(providerAccountFailure)],
  [99, "session-process-start", Effect.succeed(sessionProcessStart)],
  [100, "model-catalogs-and-profiles", Effect.succeed(modelCatalogsAndProfiles)],
  [101, "project-model-profile", Effect.succeed(projectModelProfile)],
  [102, "catalog-first-read", Effect.succeed(catalogFirstRead)],
  [103, "runner-metrics", Effect.succeed(runnerMetrics)],
  [104, "archived-sessions", Effect.succeed(archivedSessions)],
  [105, "runner-metrics-history", Effect.succeed(runnerMetricsHistory)],
  [106, "events-runner-id", Effect.succeed(eventsRunnerId)],
  [107, "harness-releases", Effect.succeed(harnessReleases)],
  [108, "disk-usage", Effect.succeed(diskUsage)],
  [109, "plan-label-probed-at", Effect.succeed(planLabelProbedAt)],
  [110, "task-stages", Effect.succeed(taskStages)],
  [111, "thread-tasks", Effect.succeed(threadTasks)],
  [112, "task-board-rank", Effect.succeed(taskBoardRank)],
  [113, "task-summaries", Effect.succeed(taskSummaries)],
  [114, "external-entities", Effect.succeed(externalEntities)],
  [115, "signal-thread-index", Effect.succeed(signalThreadIndex)],
  [116, "entity-handoffs", Effect.succeed(entityHandoffs)],
  [117, "stage-facts", Effect.succeed(stageFacts)],
  [118, "initiatives-and-blockers", Effect.succeed(initiativesAndBlockers)],
  [120, "entity-fields", Effect.succeed(entityFields)],
  [121, "link-taken-at", Effect.succeed(linkTakenAt)],
  [122, "entity-take-ons", Effect.succeed(entityTakeOns)],
  [123, "session-taint", Effect.succeed(sessionTaint)],
  [124, "connection-credentials-generation", Effect.succeed(connectionCredentialsGeneration)],
  [125, "mcp-servers", Effect.succeed(mcpServers)],
  [126, "mcp-grants", Effect.succeed(mcpGrants)],
  [127, "mcp-server-lists", Effect.succeed(mcpServerLists)],
  [129, "session-mcp-gateway", Effect.succeed(sessionMcpGateway)],
  [130, "mcp-server-url-source", Effect.succeed(mcpServerUrlSource)],
  [131, "drop-intake-indexes", Effect.succeed(dropIntakeIndexes)],
  [132, "drop-signal-snoozes", Effect.succeed(dropSignalSnoozes)],
  [133, "mcp-server-sign-in-generation", Effect.succeed(mcpServerSignInGeneration)],
  [134, "wiki-page-archive", Effect.succeed(wikiPageArchive)],
  [136, "stage-reports", Effect.succeed(stageReports)],
  [137, "runner-problems", Effect.succeed(runnerProblems)],
  [138, "account-usage-scope", Effect.succeed(accountUsageScope)],
  [139, "checkout-change-totals", Effect.succeed(checkoutChangeTotals)],
  [140, "review-comments", Effect.succeed(reviewComments)],
  [141, "review-grants", Effect.succeed(reviewGrants)],
  [142, "session-seen", Effect.succeed(sessionSeen)],
  [143, "checkout-branch-lists", Effect.succeed(checkoutBranchLists)],
  [144, "review-comment-publication", Effect.succeed(reviewCommentPublication)],
  [145, "session-search", Effect.succeed(sessionSearch)],
  [146, "oauth-created-clients", Effect.succeed(oauthCreatedClients)],
  [147, "session-latest-message", Effect.succeed(sessionLatestMessage)],
  [148, "session-snooze", Effect.succeed(sessionSnooze)],
  [149, "transcript-prefix-index", Effect.succeed(transcriptPrefixIndex)],
  [150, "artifacts", Effect.succeed(artifacts)],
  [151, "artifact-grants", Effect.succeed(artifactGrants)],
  [152, "artifact-files", Effect.succeed(artifactFiles)],
  [153, "agent-claims", Effect.succeed(agentClaims)],
  [154, "connection-source-warning", Effect.succeed(connectionSourceWarning)],
  [155, "session-last-turn-state", Effect.succeed(sessionLastTurnState)],
  [156, "retired-absolute-timeout-setting", Effect.succeed(retiredAbsoluteTimeoutSetting)],
  [157, "runner-connection-unstable-since", Effect.succeed(runnerConnectionUnstableSince)],
  [
    158,
    "remove-runner-unreachable-notifications",
    Effect.succeed(removeRunnerUnreachableNotifications),
  ],
  [159, "exact-session-models", Effect.succeed(exactSessionModels)],
  [160, "session-pin", Effect.succeed(sessionPin)],
];

/** The schema version of this binary: the highest embedded migration id. */
export const binaryVersion: number = migrations.reduce((highest, [id]) => Math.max(highest, id), 0);

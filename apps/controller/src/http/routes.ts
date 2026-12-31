/**
 * The derived routes: one line per operation.
 *
 * A handler calls its service method and does nothing else. The method is on
 * its domain's service, or on a controller daemon use case when the operation
 * reaches a runner. The one thing a handler adds is what the service layer
 * must not do: it converts any failure that is not one of the contract's
 * errors, such as a database error or a bug, into `internal`. So the errors
 * on the wire stay the contract's fixed set, while the service keeps its
 * precise error types.
 *
 * Every group is handled here, because Effect's HttpApi builds routes for a
 * whole API or for none.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import {
  api,
  createInternalError,
  isApiError,
  type ApiError,
  type Internal,
} from "@hercule/contract";
import { AgentService, AgentServiceLayer } from "../agents";
import { AssistantResponderLayer, AssistantService, AssistantServiceLayer } from "../assistants";
import { AttachmentService, AttachmentServiceLayer } from "../attachments";
import { Auth, AuthLayer } from "../auth";
import { DiscussionService, DiscussionServiceLayer } from "../discussions";
import { LiveTopicsLayer, WsTickets, WsTicketsLayer } from "../live";
import { MemoryService, MemoryServiceLayer } from "../memory";
import { WikiPageService, WikiPageServiceLayer } from "../wiki";
import { SkillService, SkillServiceLayer } from "../skills";
import { McpGatewayLayer } from "../mcp-gateway";
import {
  McpServerCallsLayer,
  McpServerChecksLayer,
  McpServerService,
  McpServerServiceLayer,
} from "../mcp-servers";
import { ApiKeys, ApiKeysLayer } from "../credentials";
import { EventKinds, EventKindsLayer, EventService, EventServiceLayer } from "../events";
import { ConnectionService } from "../connections";
import {
  ConversationMessagesLayer,
  ConversationService,
  ConversationServiceLayer,
} from "../conversations";
import { Controller, ControllerLayer } from "../controller";
import {
  PromotionService,
  PromotionServiceLayer,
  PromotionTokensLayer,
  PromotionTransferLayer,
} from "../promotion";
import {
  BoundOperationsLayer,
  BranchLinksLayer,
  ArrivalLayer,
  TextGenerationTargetChangesLayer,
  AssistantSessionsLayer,
  DiscussionInputsLayer,
  DiscussionInputsReferenceFill,
  DispatchLayer,
  EntityAttention,
  EntityAttentionLayer,
  EntityObservationsLayer,
  PromotionFleetLayer,
  InboundLayer,
  Live,
  LiveLayer,
  Enrichment,
  EnrichmentLayer,
  EventRouterLayer,
  PipelineLayer,
  Placement,
  SignalBuildFailuresLayer,
  SignalEntitiesLayer,
  PermissionRequests,
  PermissionRequestsLayer,
  PlacementLayer,
  FactsRefresh,
  FactsRefreshLayer,
  HarnessInstall,
  HarnessInstallLayer,
  ProviderAccountRunnerOperations,
  ProviderAccountRunnerOperationsLayer,
  SessionSkills,
  SessionSkillsLayer,
  ProfileRemoval,
  ProfileRemovalLayer,
  McpServerListHoldersLayer,
  Provisioning,
  ProvisioningLayer,
  WorkspaceDiffs,
  WorkspaceDiffsLayer,
  RepositoryBranches,
  RepositoryBranchesLayer,
  TextGenerationLayer,
  Retirement,
  RetirementLayer,
  RunExecutorLayer,
  RunServiceReferenceFill,
  McpServerServiceReferenceFill,
  RunTargetsLayer,
  TaskBoardFactsLayer,
  TaskDetailFactsLayer,
  TaskServiceWithPortsLayer,
  TaskRunsLayer,
  TriggeredRunsLayer,
  WorkflowServiceWithPortsLayer,
  WorkspaceStepsLayer,
} from "../daemon";
import { NotificationService, NotificationServiceLayer } from "../notifications";
import {
  IgnoreRuleService,
  IgnoreRuleServiceLayer,
  SignalClaimsLayer,
  SignalHandoffsLayer,
  SignalRaisesLayer,
  SignalService,
  SignalServiceLayer,
} from "../signals";
import { Profiles, ProfilesLayer } from "../permissions";
import { EntityLookupsLayer, EntityRefreshLayer, EventKindCatalogLayer, Plugins } from "../plugins";
import {
  ExternalEntityHandoffs,
  ExternalEntityHandoffsLayer,
  ExternalEntityService,
  ExternalEntityServiceLayer,
} from "../external-entities";
import { Secret, SecretLayer } from "../secrets";
import { SessionService } from "../sessions";
import { SubscriptionService, SubscriptionServiceLayer } from "../subscriptions";
import { SettingsOperations, SettingsOperationsLayer } from "../settings";
import { LastTextGenerationFailureLayer, TextGenerationModelsLayer } from "../text-generation";
import { InitiativeService, InitiativeServiceLayer } from "../initiatives";
import { TriageService, TriageServiceLayer } from "../triage";
import { ReviewCommentService, ReviewCommentServiceLayer } from "../review-comments";
import { ArtifactService, ArtifactServiceLayer } from "../artifacts";
import { ProjectService, ProjectServiceLayer } from "../projects";
import { ResourceService, ResourceServiceLayer } from "../resources";
import { WorkspaceService } from "../workspaces";
import { HarnessService, HarnessServiceLayer } from "../harnesses";
import { ModelProfileService, ModelProfileServiceLayer } from "../model-profiles";
import { ProviderAccountService } from "../provider-accounts";
import { ProviderService, ProviderServiceLayer } from "../providers";
import { RunnerJoinLayer, RunnerService, RunnerServiceLayer } from "../runners";
import { RunnerMetricsService, RunnerMetricsServiceLayer } from "../runner-metrics";
import { RunService, RunServiceLayer } from "../runs";
import { Setup, SetupLayer } from "../setup";
import { TaskBoard, TaskBoardLayer, TaskDetails, TaskDetailsLayer, TaskService } from "../tasks";
import { User, UserLayer } from "../users";
import {
  CronTriggerSchedulerLayer,
  TriggerEffectsLayer,
  TriggerHealthLayer,
  WorkflowService,
} from "../workflows";
import { buildAttachmentResponse } from "./attachment-response";
import { ListenerDrainLayer } from "./drain";

/**
 * Wraps a handler's service call: the contract's errors pass through, and
 * every other failure is logged and becomes `internal`.
 */
export const withApiErrors = <A, E, R>(
  self: Effect.Effect<A, E, R>,
): Effect.Effect<A, Extract<E, ApiError> | Internal, R> =>
  Effect.catch(self, (error): Effect.Effect<never, Extract<E, ApiError> | Internal> =>
    isApiError(error)
      ? Effect.fail(error as Extract<E, ApiError>)
      : Effect.andThen(
          Effect.logError("An operation failed with something the caller cannot act on", error),
          Effect.fail(createInternalError("something went wrong")),
        ),
  );

const setupRoutes = HttpApiBuilder.group(api, "setup", (handlers) =>
  Effect.gen(function* () {
    const setup = yield* Setup;
    return handlers
      .handle("read", () => withApiErrors(setup.state()))
      .handle("complete", ({ payload }) => withApiErrors(setup.complete(payload)));
  }),
);

const authRoutes = HttpApiBuilder.group(api, "auth", (handlers) =>
  Effect.gen(function* () {
    const auth = yield* Auth;
    const tickets = yield* WsTickets;
    return handlers
      .handle("login", ({ payload }) => withApiErrors(auth.login(payload)))
      .handle("logout", () => withApiErrors(auth.logout()))
      .handle("wsTicket", () =>
        withApiErrors(Effect.map(tickets.issue(), (ticket) => ({ ticket }))),
      );
  }),
);

const apiKeyRoutes = HttpApiBuilder.group(api, "apiKey", (handlers) =>
  Effect.gen(function* () {
    const apiKeys = yield* ApiKeys;
    return handlers
      .handle("query", ({ query }) => withApiErrors(apiKeys.query(query)))
      .handle("create", ({ payload }) => withApiErrors(apiKeys.create(payload)))
      .handle("revoke", ({ params }) => withApiErrors(apiKeys.revoke(params)));
  }),
);

const userRoutes = HttpApiBuilder.group(api, "user", (handlers) =>
  Effect.gen(function* () {
    const user = yield* User;
    return handlers
      .handle("read", () => withApiErrors(user.read()))
      .handle("setPassword", ({ payload }) => withApiErrors(user.setPassword(payload)));
  }),
);

const settingsRoutes = HttpApiBuilder.group(api, "settings", (handlers) =>
  Effect.gen(function* () {
    const settings = yield* SettingsOperations;
    return handlers
      .handle("read", () => withApiErrors(settings.read()))
      .handle("update", ({ payload }) => withApiErrors(settings.update(payload)));
  }),
);

const profileRoutes = HttpApiBuilder.group(api, "profile", (handlers) =>
  Effect.gen(function* () {
    const profiles = yield* Profiles;
    // A profile can be deleted only when no session or agent still uses it.
    // Both are other domains' rows, so the delete is a controller daemon use
    // case.
    const removal = yield* ProfileRemoval;
    return handlers
      .handle("query", ({ query }) => withApiErrors(profiles.query(query)))
      .handle("read", ({ params }) => withApiErrors(profiles.read(params)))
      .handle("create", ({ payload }) => withApiErrors(profiles.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(profiles.update({ id: params.id, ...payload })),
      )
      .handle("delete", ({ params }) => withApiErrors(removal.deleteProfile(params)));
  }),
);

// Asking for a grant and deciding one read the asking session, another
// domain's row, so both are a controller daemon use case.
const permissionRoutes = HttpApiBuilder.group(api, "permission", (handlers) =>
  Effect.gen(function* () {
    const requests = yield* PermissionRequests;
    return handlers
      .handle("request", ({ payload }) => withApiErrors(requests.request(payload)))
      .handle("decide", ({ params, payload }) =>
        withApiErrors(requests.decide({ requestId: params.id, outcome: payload.outcome })),
      );
  }),
);

const secretRoutes = HttpApiBuilder.group(api, "secret", (handlers) =>
  Effect.gen(function* () {
    const secret = yield* Secret;
    return handlers
      .handle("query", ({ query }) => withApiErrors(secret.query(query)))
      .handle("set", ({ params, payload }) =>
        withApiErrors(secret.set({ ...params, value: payload.value })),
      )
      .handle("delete", ({ params }) => withApiErrors(secret.delete(params)));
  }),
);

/**
 * The connection service is not in `operationLayers`: it reads the plugin
 * host, and a request must see the host instance that the boot registered
 * plugins into.
 */
const connectionRoutes = HttpApiBuilder.group(api, "connection", (handlers) =>
  Effect.gen(function* () {
    const connections = yield* ConnectionService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(connections.query(query)))
      .handle("read", ({ params }) => withApiErrors(connections.read(params.id)))
      .handle("create", ({ payload }) => withApiErrors(connections.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(connections.update({ id: params.id, ...payload })),
      )
      .handle("delete", ({ params }) => withApiErrors(connections.delete(params.id)))
      .handle("setCredentials", ({ params, payload }) =>
        withApiErrors(connections.setCredentials({ id: params.id, ...payload })),
      )
      .handle("listChoices", ({ params }) => withApiErrors(connections.listChoices(params)))
      .handle("startOAuth", ({ payload }) => withApiErrors(connections.startOAuth(payload)))
      .handle("finishOAuth", ({ payload }) => withApiErrors(connections.finishOAuth(payload)))
      .handle("startDeviceFlow", ({ payload }) =>
        withApiErrors(connections.startDeviceFlow(payload)),
      )
      .handle("pollDeviceFlow", ({ payload }) =>
        withApiErrors(connections.pollDeviceFlow(payload)),
      );
  }),
);

const triageRoutes = HttpApiBuilder.group(api, "triage", (handlers) =>
  Effect.gen(function* () {
    const triage = yield* TriageService;
    return handlers
      .handle("read", () => withApiErrors(triage.read()))
      .handle("setUp", ({ payload }) => withApiErrors(triage.setUp(payload)))
      .handle("update", ({ payload }) => withApiErrors(triage.update(payload)));
  }),
);

const initiativeRoutes = HttpApiBuilder.group(api, "initiative", (handlers) =>
  Effect.gen(function* () {
    const initiatives = yield* InitiativeService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(initiatives.query(query)))
      .handle("read", ({ params }) => withApiErrors(initiatives.read(params.id)))
      .handle("create", ({ payload }) => withApiErrors(initiatives.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(initiatives.update(params.id, payload)),
      )
      .handle("close", ({ params }) => withApiErrors(initiatives.close(params.id)))
      .handle("reopen", ({ params }) => withApiErrors(initiatives.reopen(params.id)))
      .handle("delete", ({ params }) => withApiErrors(initiatives.delete(params.id)));
  }),
);

const taskRoutes = HttpApiBuilder.group(api, "task", (handlers) =>
  Effect.gen(function* () {
    const tasks = yield* TaskService;
    const board = yield* TaskBoard;
    const details = yield* TaskDetails;
    const runs = yield* RunService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(tasks.query(query)))
      .handle("queryBoard", () => withApiErrors(board.query()))
      .handle("readAttention", () => withApiErrors(tasks.readAttention()))
      .handle("readDetail", ({ params }) => withApiErrors(details.read(params.id)))
      .handle("read", ({ params }) => withApiErrors(tasks.read(params.id)))
      .handle("create", ({ payload }) => withApiErrors(tasks.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(tasks.update({ taskId: params.id, ...payload })),
      )
      .handle("move", ({ params, payload }) =>
        withApiErrors(tasks.move({ id: params.id, ...payload })),
      )
      .handle("reportStage", ({ payload }) => withApiErrors(tasks.reportStage(payload)))
      .handle("linkEntity", ({ params, payload }) =>
        withApiErrors(tasks.linkEntity({ id: params.id, ...payload })),
      )
      .handle("unlinkEntity", ({ params, payload }) =>
        withApiErrors(tasks.unlinkEntity({ id: params.id, ...payload })),
      )
      .handle("merge", ({ params, payload }) => withApiErrors(tasks.merge(params.id, payload)))
      .handle("checkMerge", ({ params, query }) =>
        withApiErrors(tasks.checkMerge(params.id, query.intoTaskId)),
      )
      .handle("addBlocker", ({ params, payload }) =>
        withApiErrors(tasks.addBlocker(params.id, payload.blockedByTaskId)),
      )
      .handle("removeBlocker", ({ params }) =>
        withApiErrors(tasks.removeBlocker(params.id, params.blockedByTaskId)),
      )
      .handle("undoTryAgain", ({ params, payload }) =>
        withApiErrors(runs.undoTryAgain(params.id, payload)),
      )
      .handle("delete", ({ params }) => withApiErrors(tasks.delete(params.id)));
  }),
);

const externalEntityRoutes = HttpApiBuilder.group(api, "externalEntity", (handlers) =>
  Effect.gen(function* () {
    const entities = yield* ExternalEntityService;
    const handoffs = yield* ExternalEntityHandoffs;
    const attention = yield* EntityAttention;
    return handlers
      .handle("queryInbox", ({ payload }) => withApiErrors(entities.queryInbox(payload)))
      .handle("countInbox", () => withApiErrors(entities.countInbox()))
      .handle("readInboxOutline", () => withApiErrors(entities.readInboxOutline()))
      .handle("readInboxGroup", ({ payload }) =>
        withApiErrors(entities.readInboxGroup(payload.ref)),
      )
      .handle("suggestInboxValues", ({ payload }) =>
        withApiErrors(entities.suggestInboxValues(payload)),
      )
      .handle("matchProject", ({ payload }) => withApiErrors(entities.matchProject(payload)))
      .handle("readCards", ({ payload }) => withApiErrors(entities.readCards(payload)))
      .handle("listForTask", ({ params }) => withApiErrors(entities.listForTask(params.taskId)))
      .handle("search", ({ query }) => withApiErrors(entities.search(query)))
      .handle("listSuggestions", ({ query }) => withApiErrors(entities.listSuggestions(query)))
      .handle("read", ({ params }) => withApiErrors(entities.read(params.id)))
      .handle("readBlocks", ({ params }) => withApiErrors(entities.readBlocks(params.id)))
      .handle("readChanges", ({ params, query }) =>
        withApiErrors(entities.readChanges(params.id, query.cursor ?? null)),
      )
      .handle("readReviewThreads", ({ params }) =>
        withApiErrors(entities.readReviewThreads(params.id)),
      )
      .handle("takeOn", ({ params }) => withApiErrors(entities.takeOn(params.id)))
      .handle("undoTakeOn", ({ params, payload }) =>
        withApiErrors(entities.undoTakeOn(params.id, payload.taskId)),
      )
      .handle("takeOnTogether", ({ payload }) => withApiErrors(entities.takeOnTogether(payload)))
      .handle("undoTakeOnTogether", ({ payload }) =>
        withApiErrors(entities.undoTakeOnTogether(payload)),
      )
      .handle("handOff", ({ params, payload }) =>
        withApiErrors(handoffs.handOff(params.id, payload)),
      )
      .handle("undoHandOff", ({ params }) => withApiErrors(handoffs.undoHandOff(params.runId)))
      .handle("reportAttention", ({ payload }) =>
        withApiErrors(attention.reportAttention(payload.target)),
      )
      .handle("dismiss", ({ payload }) => withApiErrors(entities.dismiss(payload)))
      .handle("restore", ({ payload }) => withApiErrors(entities.restore(payload)))
      .handle("addToWork", ({ payload }) => withApiErrors(entities.addToWork(payload)))
      .handle("link", ({ payload }) => withApiErrors(entities.link(payload)))
      .handle("unlink", ({ payload }) => withApiErrors(entities.unlink(payload)));
  }),
);

const notificationRoutes = HttpApiBuilder.group(api, "notification", (handlers) =>
  Effect.gen(function* () {
    const notifications = yield* NotificationService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(notifications.query(query)))
      .handle("count", ({ query }) => withApiErrors(notifications.count(query)))
      .handle("read", ({ params }) => withApiErrors(notifications.read(params.id)))
      .handle("create", ({ payload }) => withApiErrors(notifications.create(payload)))
      .handle("withdraw", ({ params, payload }) =>
        withApiErrors(notifications.withdraw({ id: params.id, ...payload })),
      )
      .handle("act", ({ params, payload }) =>
        withApiErrors(notifications.act({ id: params.id, ...payload })),
      );
  }),
);

const signalRoutes = HttpApiBuilder.group(api, "signal", (handlers) =>
  Effect.gen(function* () {
    const signals = yield* SignalService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(signals.query(query)))
      .handle("read", ({ params }) => withApiErrors(signals.read(params.id)))
      .handle("raise", ({ payload }) => withApiErrors(signals.raise(payload)))
      .handle("act", ({ params, payload }) =>
        withApiErrors(signals.act({ id: params.id, ...payload })),
      )
      .handle("handOff", ({ params, payload }) =>
        withApiErrors(signals.handOff({ id: params.id, ...payload })),
      )
      .handle("withdraw", ({ params, payload }) =>
        withApiErrors(signals.withdraw({ id: params.id, ...payload })),
      )
      .handle("markDone", ({ payload }) => withApiErrors(signals.markDone(payload)));
  }),
);

const ignoreRuleRoutes = HttpApiBuilder.group(api, "ignoreRule", (handlers) =>
  Effect.gen(function* () {
    const ignoreRules = yield* IgnoreRuleService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(ignoreRules.query(query)))
      .handle("create", ({ payload }) => withApiErrors(ignoreRules.create(payload)))
      .handle("delete", ({ params }) => withApiErrors(ignoreRules.delete(params.id)));
  }),
);

const agentRoutes = HttpApiBuilder.group(api, "agent", (handlers) =>
  Effect.gen(function* () {
    const agents = yield* AgentService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(agents.query(query)))
      .handle("read", ({ params }) => withApiErrors(agents.read(params.id)))
      .handle("create", ({ payload }) => withApiErrors(agents.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(agents.update({ id: params.id, ...payload })),
      )
      .handle("delete", ({ params }) => withApiErrors(agents.delete(params.id)));
  }),
);

const assistantRoutes = HttpApiBuilder.group(api, "assistant", (handlers) =>
  Effect.gen(function* () {
    const assistants = yield* AssistantService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(assistants.query(query)))
      .handle("read", ({ params }) => withApiErrors(assistants.read(params.id)))
      .handle("create", ({ payload }) => withApiErrors(assistants.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(assistants.update({ id: params.id, ...payload })),
      )
      .handle("delete", ({ params }) => withApiErrors(assistants.delete(params.id)));
  }),
);

const discussionRoutes = HttpApiBuilder.group(api, "discussion", (handlers) =>
  Effect.gen(function* () {
    const discussions = yield* DiscussionService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(discussions.query(query)))
      .handle("read", ({ params, query }) =>
        withApiErrors(discussions.read(params.id, query.fromPostId)),
      )
      .handle("create", ({ payload }) => withApiErrors(discussions.create(payload)))
      .handle("post", ({ params, payload }) =>
        withApiErrors(discussions.post(params.id, payload.text)),
      );
  }),
);

const memoryRoutes = HttpApiBuilder.group(api, "memory", (handlers) =>
  Effect.gen(function* () {
    const memory = yield* MemoryService;
    return handlers
      .handle("list", ({ params }) => withApiErrors(memory.list(params)))
      .handle("search", ({ params, query }) =>
        withApiErrors(memory.search({ ...params, ...query })),
      )
      .handle("read", ({ params }) => withApiErrors(memory.read(params)))
      .handle("write", ({ params, payload }) =>
        withApiErrors(memory.write({ ...params, ...payload })),
      )
      .handle("append", ({ params, payload }) =>
        withApiErrors(memory.append({ ...params, ...payload })),
      )
      .handle("delete", ({ params }) => withApiErrors(memory.delete(params)));
  }),
);

const wikiPageRoutes = HttpApiBuilder.group(api, "wikiPage", (handlers) =>
  Effect.gen(function* () {
    const wiki = yield* WikiPageService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(wiki.query(query)))
      .handle("read", ({ params, query }) => withApiErrors(wiki.read({ ...params, ...query })))
      .handle("create", ({ payload }) => withApiErrors(wiki.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(wiki.update({ ...params, ...payload })),
      )
      .handle("archive", ({ params, payload }) =>
        withApiErrors(wiki.archive({ ...params, ...payload })),
      )
      .handle("restore", ({ params }) => withApiErrors(wiki.restore(params)));
  }),
);

const mcpServerRoutes = HttpApiBuilder.group(api, "mcpServer", (handlers) =>
  Effect.gen(function* () {
    const mcpServers = yield* McpServerService;
    return handlers
      .handle("query", () => withApiErrors(mcpServers.query()))
      .handle("read", ({ params }) => withApiErrors(mcpServers.read(params.id)))
      .handle("create", ({ payload }) => withApiErrors(mcpServers.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(mcpServers.update({ ...params, ...payload })),
      )
      .handle("delete", ({ params }) => withApiErrors(mcpServers.delete(params.id)))
      .handle("check", ({ params }) => withApiErrors(mcpServers.check(params.id)))
      .handle("setToken", ({ params, payload }) =>
        withApiErrors(mcpServers.setToken({ ...params, ...payload })),
      )
      .handle("startSignIn", ({ params, payload }) =>
        withApiErrors(mcpServers.startSignIn({ ...params, ...payload })),
      )
      .handle("finishSignIn", ({ params, payload }) =>
        withApiErrors(mcpServers.finishSignIn({ ...params, ...payload })),
      );
  }),
);

const skillRoutes = HttpApiBuilder.group(api, "skill", (handlers) =>
  Effect.gen(function* () {
    const skills = yield* SkillService;
    return handlers
      .handle("query", () => withApiErrors(skills.query()))
      .handle("read", ({ params }) => withApiErrors(skills.read(params.name)))
      .handle("import", ({ query, payload }) => withApiErrors(skills.import(query, payload)))
      .handle("propose", ({ query, payload }) => withApiErrors(skills.propose(query, payload)))
      .handle("delete", ({ params }) => withApiErrors(skills.delete(params.name)))
      .handle("check", ({ payload }) => withApiErrors(skills.check(payload)))
      .handle("diff", ({ params }) => withApiErrors(skills.diff(params)))
      .handle("apply", ({ params }) => withApiErrors(skills.apply(params)))
      .handle("reject", ({ params }) => withApiErrors(skills.reject(params)))
      .handle("applyUpdates", ({ payload }) => withApiErrors(skills.applyUpdates(payload)));
  }),
);

const conversationRoutes = HttpApiBuilder.group(api, "conversation", (handlers) =>
  Effect.gen(function* () {
    const conversations = yield* ConversationService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(conversations.query(query)))
      .handle("read", ({ params }) => withApiErrors(conversations.read(params.id)))
      .handle("queryMessages", ({ params, query }) =>
        withApiErrors(conversations.queryMessages({ conversationId: params.id, ...query })),
      )
      .handle("send", ({ params, payload }) =>
        withApiErrors(conversations.send({ conversationId: params.id, ...payload })),
      );
  }),
);

const projectRoutes = HttpApiBuilder.group(api, "project", (handlers) =>
  Effect.gen(function* () {
    const projects = yield* ProjectService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(projects.query(query)))
      .handle("read", ({ params }) => withApiErrors(projects.read(params.id)))
      .handle("create", ({ payload }) => withApiErrors(projects.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(projects.update({ id: params.id, ...payload })),
      )
      .handle("delete", ({ params }) => withApiErrors(projects.delete(params.id)));
  }),
);

const resourceRoutes = HttpApiBuilder.group(api, "resource", (handlers) =>
  Effect.gen(function* () {
    const resources = yield* ResourceService;
    // Listing branches asks a runner, so it is a controller daemon use case.
    const branches = yield* RepositoryBranches;
    return handlers
      .handle("query", ({ query }) => withApiErrors(resources.query(query)))
      .handle("read", ({ params }) => withApiErrors(resources.read(params.id)))
      .handle("listBranches", ({ params, query }) =>
        withApiErrors(branches.listBranches(params.id, query)),
      )
      .handle("create", ({ payload }) => withApiErrors(resources.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(resources.update({ id: params.id, ...payload })),
      )
      .handle("delete", ({ params }) => withApiErrors(resources.delete(params.id)));
  }),
);

const workspaceRoutes = HttpApiBuilder.group(api, "workspace", (handlers) =>
  Effect.gen(function* () {
    const workspaces = yield* WorkspaceService;
    // Provisioning and disposing of a workspace do more than write rows: the
    // runner holding the directory has to be told.
    const provisioning = yield* Provisioning;
    // A checkout's changes are read from its runner, not from a row.
    const diffs = yield* WorkspaceDiffs;
    return handlers
      .handle("query", ({ query }) => withApiErrors(workspaces.query(query)))
      .handle("read", ({ params }) => withApiErrors(workspaces.read(params.id)))
      .handle("provision", ({ payload }) => withApiErrors(provisioning.provisionWorkspace(payload)))
      .handle("attach", ({ payload }) => withApiErrors(provisioning.attachWorkspace(payload)))
      .handle("inspect", ({ params }) => withApiErrors(provisioning.inspectWorkspace(params.id)))
      .handle("readChanges", ({ params, query }) =>
        withApiErrors(diffs.readChanges({ id: params.id, ...query })),
      )
      .handle("readFileDiff", ({ params, query }) =>
        withApiErrors(diffs.readFileDiff({ id: params.id, ...query })),
      )
      .handle("readFileDiffs", ({ params, payload }) =>
        withApiErrors(diffs.readFileDiffs({ id: params.id, ...payload })),
      )
      .handle("dispose", ({ params, payload }) =>
        withApiErrors(provisioning.disposeWorkspace(params.id, payload)),
      )
      .handle("disposeMany", ({ payload }) =>
        withApiErrors(provisioning.disposeWorkspaces(payload)),
      )
      .handle("detach", ({ params }) => withApiErrors(provisioning.detachWorkspace(params.id)));
  }),
);

const eventRoutes = HttpApiBuilder.group(api, "event", (handlers) =>
  Effect.gen(function* () {
    const events = yield* EventService;
    const enrichment = yield* Enrichment;
    return handlers
      .handle("query", ({ query }) => withApiErrors(events.query(query)))
      .handle("read", ({ params }) => withApiErrors(events.read(params.id)))
      .handle("countByConnection", () => withApiErrors(events.countByConnection()))
      .handle("emit", ({ payload }) => withApiErrors(events.emit(payload)))
      .handle("enrich", ({ params, payload }) =>
        withApiErrors(enrichment.enrichEvent({ id: params.id, ...payload })),
      );
  }),
);

const subscriptionRoutes = HttpApiBuilder.group(api, "subscription", (handlers) =>
  Effect.gen(function* () {
    const subscriptions = yield* SubscriptionService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(subscriptions.query(query)))
      .handle("create", ({ payload }) => withApiErrors(subscriptions.create(payload)))
      .handle("cancel", ({ params }) => withApiErrors(subscriptions.cancel(params.id)));
  }),
);

const workflowRoutes = HttpApiBuilder.group(api, "workflow", (handlers) =>
  Effect.gen(function* () {
    const workflows = yield* WorkflowService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(workflows.query(query)))
      .handle("read", ({ params }) => withApiErrors(workflows.read(params.id)))
      .handle("create", ({ payload }) => withApiErrors(workflows.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(workflows.update({ id: params.id, ...payload })),
      )
      .handle("delete", ({ params }) => withApiErrors(workflows.delete(params.id)))
      .handle("validate", ({ payload }) => withApiErrors(workflows.validate(payload)));
  }),
);

const runRoutes = HttpApiBuilder.group(api, "run", (handlers) =>
  Effect.gen(function* () {
    const runs = yield* RunService;
    return handlers
      .handle("start", ({ payload }) => withApiErrors(runs.start(payload)))
      .handle("rerun", ({ params, payload }) => withApiErrors(runs.rerun(params.id, payload)))
      .handle("query", ({ query }) => withApiErrors(runs.query(query)))
      .handle("read", ({ params }) => withApiErrors(runs.read(params.id)))
      .handle("cancel", ({ params, payload }) => withApiErrors(runs.cancel(params.id, payload)));
  }),
);

/**
 * A trigger is declared in its workflow's YAML, and its row is written together
 * with the workflow, so the workflow service lists, pauses and resumes
 * triggers. The routes are a separate group only because the operations are
 * `trigger.*`.
 */
const triggerRoutes = HttpApiBuilder.group(api, "trigger", (handlers) =>
  Effect.gen(function* () {
    const workflows = yield* WorkflowService;
    return handlers
      .handle("query", ({ query }) => withApiErrors(workflows.queryTriggers(query)))
      .handle("pause", ({ params }) => withApiErrors(workflows.pauseTrigger(params)))
      .handle("resume", ({ params, payload }) =>
        withApiErrors(workflows.resumeTrigger({ ...params, ...payload })),
      );
  }),
);

/**
 * The action catalog belongs to the plugins domain, because plugins and the
 * core register their actions into it at boot. The routes are a separate group
 * only because the operation is `workflowAction.query`.
 */
const workflowActionRoutes = HttpApiBuilder.group(api, "workflowAction", (handlers) =>
  Effect.gen(function* () {
    const plugins = yield* Plugins;
    return handlers.handle("query", () => withApiErrors(plugins.queryWorkflowActions()));
  }),
);

const eventKindRoutes = HttpApiBuilder.group(api, "eventKind", (handlers) =>
  Effect.gen(function* () {
    const eventKinds = yield* EventKinds;
    return handlers.handle("query", () => withApiErrors(eventKinds.query()));
  }),
);

const runnerRoutes = HttpApiBuilder.group(api, "runner", (handlers) =>
  Effect.gen(function* () {
    const runners = yield* RunnerService;
    // Probing is about a Provider Account, and the frame it sends goes out
    // from the controller daemon, like the install of a harness and the
    // request for a runner's facts.
    const providerAccountOperations = yield* ProviderAccountRunnerOperations;
    const harnessInstall = yield* HarnessInstall;
    const factsRefresh = yield* FactsRefresh;
    // Retiring a runner does more than update its row: the sessions it hosted
    // and the workspaces it held end with it, and the runner is told.
    const retirement = yield* Retirement;
    return handlers
      .handle("query", ({ query }) => withApiErrors(runners.query(query)))
      .handle("read", ({ params }) => withApiErrors(runners.read(params.id)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(runners.update({ id: params.id, ...payload })),
      )
      .handle("drain", ({ params }) => withApiErrors(runners.drain(params.id)))
      .handle("undrain", ({ params }) => withApiErrors(runners.undrain(params.id)))
      .handle("retire", ({ params, payload }) =>
        withApiErrors(retirement.retireRunner({ id: params.id, ...payload })),
      )
      .handle("refreshFacts", ({ params }) => withApiErrors(factsRefresh.refreshFacts(params.id)))
      .handle("probe", ({ params, payload }) =>
        withApiErrors(providerAccountOperations.probe({ runnerId: params.id, ...payload })),
      )
      .handle("installHarness", ({ params, payload }) =>
        withApiErrors(harnessInstall.installHarness({ runnerId: params.id, ...payload })),
      )
      .handle("createJoinToken", () => withApiErrors(runners.createJoinToken()))
      .handle("queryJoinTokens", () => withApiErrors(runners.queryJoinTokens()))
      .handle("revokeJoinToken", ({ params }) => withApiErrors(runners.revokeJoinToken(params.id)));
  }),
);

const runnerMetricsRoutes = HttpApiBuilder.group(api, "runnerMetrics", (handlers) =>
  Effect.gen(function* () {
    const runnerMetrics = yield* RunnerMetricsService;
    return handlers.handle("query", ({ query }) => withApiErrors(runnerMetrics.query(query)));
  }),
);

const pluginRoutes = HttpApiBuilder.group(api, "plugin", (handlers) =>
  Effect.gen(function* () {
    const plugins = yield* Plugins;
    return handlers
      .handle("query", () => withApiErrors(plugins.query()))
      .handle("read", ({ params }) => withApiErrors(plugins.read(params.id)))
      .handle("enable", ({ params }) => withApiErrors(plugins.enable(params.id)))
      .handle("disable", ({ params }) => withApiErrors(plugins.disable(params.id)))
      .handle("retry", ({ params }) => withApiErrors(plugins.retry(params.id)))
      .handle("resetState", ({ params }) => withApiErrors(plugins.resetState(params.id)))
      .handle("configure", ({ params, payload }) =>
        withApiErrors(plugins.configure(params.id, payload)),
      )
      .handle("updateIntake", ({ params, payload }) =>
        withApiErrors(plugins.updateIntake(params.id, payload)),
      );
  }),
);

const harnessRoutes = HttpApiBuilder.group(api, "harness", (handlers) =>
  Effect.gen(function* () {
    const harnesses = yield* HarnessService;
    return handlers.handle("query", () => withApiErrors(harnesses.query()));
  }),
);

const providerRoutes = HttpApiBuilder.group(api, "provider", (handlers) =>
  Effect.gen(function* () {
    const providers = yield* ProviderService;
    return handlers.handle("query", () => withApiErrors(providers.query()));
  }),
);

const providerAccountRoutes = HttpApiBuilder.group(api, "providerAccount", (handlers) =>
  Effect.gen(function* () {
    const providerAccounts = yield* ProviderAccountService;
    // Signing in sends a frame to a runner, and a new key or token has the
    // account probed again, so the controller daemon runs those.
    const operations = yield* ProviderAccountRunnerOperations;
    return (
      handlers
        .handle("query", () => withApiErrors(providerAccounts.query()))
        .handle("read", ({ params }) => withApiErrors(providerAccounts.read(params.id)))
        .handle("create", ({ payload }) => withApiErrors(operations.create(payload)))
        .handle("update", ({ params, payload }) =>
          withApiErrors(operations.update({ id: params.id, ...payload })),
        )
        .handle("delete", ({ params }) => withApiErrors(providerAccounts.delete(params.id)))
        .handle("signIn", ({ params, payload }) =>
          withApiErrors(operations.signIn({ id: params.id, ...payload })),
        )
        .handle("submitSignInCode", ({ params, payload }) =>
          withApiErrors(operations.submitSignInCode({ id: params.id, ...payload })),
        )
        .handle("readCatalog", ({ params }) =>
          withApiErrors(providerAccounts.readCatalog(params.id)),
        )
        // A refresh reads the catalog by probing a runner, so the daemon runs it.
        .handle("refresh", ({ params }) => withApiErrors(operations.refresh(params.id)))
    );
  }),
);

const modelProfileRoutes = HttpApiBuilder.group(api, "modelProfile", (handlers) =>
  Effect.gen(function* () {
    const modelProfiles = yield* ModelProfileService;
    return handlers
      .handle("query", () => withApiErrors(modelProfiles.query()))
      .handle("read", ({ params }) => withApiErrors(modelProfiles.read(params.id)))
      .handle("create", ({ payload }) => withApiErrors(modelProfiles.create(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(modelProfiles.update({ id: params.id, ...payload })),
      )
      .handle("delete", ({ params }) => withApiErrors(modelProfiles.delete(params.id)));
  }),
);

const sessionRoutes = HttpApiBuilder.group(api, "session", (handlers) =>
  Effect.gen(function* () {
    const sessions = yield* SessionService;
    // Spawning a session does more than write its row: what it runs under,
    // which runner hosts it and which workspace it starts in are decided by a
    // controller daemon use case.
    const placement = yield* Placement;
    // So is every operation that reaches the session's runner, and
    // `session.update`, whose model selection goes out with the next frame
    // and whose options are validated against that runner's model catalog.
    const live = yield* Live;
    // Listing a session's skills reads the repository part live from its
    // runner, so a controller daemon use case answers it too.
    const skills = yield* SessionSkills;
    return handlers
      .handle("query", ({ query }) => withApiErrors(sessions.query(query)))
      .handle("read", ({ params }) => withApiErrors(sessions.read(params.id)))
      .handle("querySubagents", ({ params, query }) =>
        withApiErrors(sessions.querySubagents({ id: params.id, ...query })),
      )
      .handle("querySkills", ({ params }) => withApiErrors(skills.querySkills(params.id)))
      .handle("previewSkills", ({ query }) => withApiErrors(skills.previewSkills(query)))
      .handle("spawn", ({ payload }) => withApiErrors(placement.placeSession(payload)))
      .handle("update", ({ params, payload }) =>
        withApiErrors(live.update({ id: params.id, ...payload })),
      )
      .handle("input", ({ params, payload }) =>
        withApiErrors(live.input({ id: params.id, ...payload })),
      )
      .handle("interrupt", ({ params, payload }) =>
        withApiErrors(live.interrupt({ id: params.id, ...payload })),
      )
      .handle("respondToApprovalRequest", ({ params, payload }) =>
        withApiErrors(live.respondToApprovalRequest({ id: params.id, ...payload })),
      )
      .handle("respondToQuestion", ({ params, payload }) =>
        withApiErrors(live.respondToQuestion({ id: params.id, ...payload })),
      )
      .handle("stop", ({ params }) => withApiErrors(live.stop(params.id)))
      .handle("continue", ({ params, payload }) =>
        withApiErrors(placement.continueSession({ id: params.id, ...payload })),
      )
      .handle("markDone", ({ payload }) => withApiErrors(sessions.markDone(payload)))
      .handle("moveToTask", ({ params, payload }) =>
        withApiErrors(sessions.moveToTask(params.id, payload)),
      )
      .handle("markSeen", ({ params, payload }) =>
        withApiErrors(sessions.markSeen(params.id, payload)),
      )
      .handle("markUnread", ({ params }) => withApiErrors(sessions.markUnread(params.id)))
      .handle("snooze", ({ payload }) => withApiErrors(sessions.snooze(payload)))
      .handle("unsnooze", ({ payload }) => withApiErrors(sessions.unsnooze(payload)))
      .handle("pin", ({ payload }) => withApiErrors(sessions.pin(payload)))
      .handle("unpin", ({ payload }) => withApiErrors(sessions.unpin(payload)))
      .handle("reopen", ({ payload }) => withApiErrors(sessions.reopen(payload)))
      .handle("archive", ({ payload }) => withApiErrors(live.archive(payload)));
  }),
);

/**
 * A session's inputs are part of the session's state, so the session service
 * serves them; the group is separate because the operations are `input.*`.
 * Steering is the exception: it sends a row to the runner, which is the
 * controller daemon's job.
 */
const inputRoutes = HttpApiBuilder.group(api, "input", (handlers) =>
  Effect.gen(function* () {
    const sessions = yield* SessionService;
    const live = yield* Live;
    return handlers
      .handle("query", ({ params, query }) =>
        withApiErrors(sessions.queryInputs({ id: params.id, ...query })),
      )
      .handle("update", ({ params, payload }) =>
        withApiErrors(sessions.updateInput({ ...params, ...payload })),
      )
      .handle("cancel", ({ params }) =>
        withApiErrors(sessions.cancelInput(params.id, params.inputId)),
      )
      .handle("steer", ({ params }) => withApiErrors(live.steer(params.id, params.inputId)));
  }),
);

const reviewCommentRoutes = HttpApiBuilder.group(api, "reviewComment", (handlers) =>
  Effect.gen(function* () {
    const comments = yield* ReviewCommentService;
    return handlers
      .handle("create", ({ params, payload }) => withApiErrors(comments.create(params.id, payload)))
      .handle("query", ({ params, query }) => withApiErrors(comments.query(params.id, query)))
      .handle("read", ({ params }) => withApiErrors(comments.read(params.id)))
      .handle("update", ({ params, payload }) => withApiErrors(comments.update(params.id, payload)))
      .handle("include", ({ params, payload }) =>
        withApiErrors(comments.include(params.id, payload)),
      )
      .handle("publish", ({ params }) => withApiErrors(comments.publish(params.id)))
      .handle("delete", ({ params }) => withApiErrors(Effect.as(comments.delete(params.id), {})));
  }),
);

const artifactRoutes = HttpApiBuilder.group(api, "artifact", (handlers) =>
  Effect.gen(function* () {
    const artifacts = yield* ArtifactService;
    return handlers
      .handle("put", ({ payload }) => withApiErrors(artifacts.put(payload)))
      .handle("query", ({ query }) => withApiErrors(artifacts.query(query)))
      .handle("read", ({ params, query }) =>
        withApiErrors(artifacts.read({ ...params, ...query })),
      );
  }),
);

/**
 * The images a user attaches to an input. The content is streamed from its
 * file (`buildAttachmentResponse`).
 */
const attachmentRoutes = HttpApiBuilder.group(api, "attachment", (handlers) =>
  Effect.gen(function* () {
    const attachments = yield* AttachmentService;
    return handlers
      .handle("create", ({ query, payload }) =>
        withApiErrors(attachments.create({ name: query.name, bytes: payload })),
      )
      .handle("readContent", ({ params }) =>
        withApiErrors(Effect.flatMap(attachments.readContent(params.id), buildAttachmentResponse)),
      )
      .handle("delete", ({ params }) => withApiErrors(attachments.delete(params.id)));
  }),
);

/**
 * A transcript is the session's own stream, so the session service serves
 * it; the group is separate because the operation is `transcript.read`.
 */
const transcriptRoutes = HttpApiBuilder.group(api, "transcript", (handlers) =>
  Effect.gen(function* () {
    const sessions = yield* SessionService;
    return handlers
      .handle("read", ({ params, query }) =>
        withApiErrors(sessions.transcript({ id: params.id, ...query })),
      )
      .handle("query", ({ query }) => withApiErrors(sessions.queryPassages(query)));
  }),
);

const controllerRoutes = HttpApiBuilder.group(api, "controller", (handlers) =>
  Effect.gen(function* () {
    const controller = yield* Controller;
    const promotion = yield* PromotionService;
    return handlers
      .handle("read", () => withApiErrors(controller.read()))
      .handle("update", ({ payload }) => withApiErrors(controller.update(payload)))
      .handle("createPromotionToken", () => withApiErrors(promotion.createPromotionToken()));
  }),
);

/**
 * Builds the `EventKinds` service. The events domain lists the event kinds that
 * the plugins domain registered. The plugins domain already imports the events
 * domain to append to the event log, so the events domain cannot import the
 * plugins domain. The two are wired together here, where the whole controller
 * is assembled.
 */
const McpServerCallsWithChangesLayer = McpServerCallsLayer.pipe(Layer.provide(LiveTopicsLayer));

const EventKindsOperationLayer = EventKindsLayer.pipe(Layer.provide(EventKindCatalogLayer));

/**
 * The workflows domain's services: the workflow service, the trigger health,
 * and the rule the Scheduler applies to cron triggers.
 *
 * - The workflow service validates each trigger against the same list of
 *   event kinds that `eventKind.query` returns, and asks the runs domain,
 *   through the controller daemon, whether a workflow still has an unfinished
 *   run.
 * - The Scheduler records a trigger it cannot schedule on the trigger's
 *   health. The event router records there too, so the trigger health is
 *   merged next to the other two.
 *
 * The domain's trigger effects start runs, so they are built above the run
 * domain instead (see the event pipeline below).
 */
const WorkflowDomainLayer = Layer.mergeAll(
  WorkflowServiceWithPortsLayer,
  CronTriggerSchedulerLayer,
).pipe(Layer.provideMerge(TriggerHealthLayer));

/**
 * Dispatch with the Task service it reads a lead's Task title from. A layer is
 * built once, so this shares the Task service with every other group.
 */
const DispatchWithTasksLayer = DispatchLayer.pipe(Layer.provide(TaskServiceWithPortsLayer));

/**
 * The External Entity service with the services it is built from: the task
 * service, which makes the Task of a thing taken on, and the plugin host's
 * lookups, which read a thing at its source. Placement uses it to start a
 * Thread on a new Task made from things, so placement is provided this one
 * layer below and the whole controller builds one External Entity service.
 */
const ExternalEntityDomainLayer = ExternalEntityServiceLayer.pipe(
  Layer.provide(EntityLookupsLayer),
  Layer.provide(TaskServiceWithPortsLayer),
);

/**
 * The Review Comment service, provided the External Entity service it posts
 * comments through. Every group that needs the service shares this layer.
 */
const ReviewCommentDomainLayer = ReviewCommentServiceLayer.pipe(
  Layer.provide(ExternalEntityDomainLayer),
);

/**
 * Placement, provided the External Entity service it needs. It is one layer
 * so every group that uses placement shares one instance of it.
 */
const PlacementDomainLayer = PlacementLayer.pipe(
  Layer.provide(ExternalEntityDomainLayer),
  Layer.provide(SettingsOperationsLayer),
);

/**
 * The run service with the services it is built from.
 *
 * - The run service reads workflows and calls the task service from its
 *   steps, so both domains are provided to it rather than merged next to it.
 * - A run's execution is carried out by the controller daemon's Run Executor,
 *   apart from any request, so the live topics' listener is provided to the
 *   service as well.
 * - A run's workspace steps reach their runners through the controller
 *   daemon's Workspace Steps, which opens and stops the sessions of agent
 *   steps through placement and `Live`.
 *
 * Several groups below are provided this one layer. A layer is built once
 * however many times it is provided, so they all share one run service, and
 * Workspace Steps shares placement, `Live` and dispatch with the group that
 * serves sessions.
 */
const RunDomainLayer = RunServiceLayer.pipe(
  Layer.provideMerge(WorkflowDomainLayer),
  Layer.provideMerge(TaskServiceWithPortsLayer),
  Layer.provideMerge(RunExecutorLayer),
  Layer.provideMerge(
    WorkspaceStepsLayer.pipe(
      Layer.provide(
        Layer.mergeAll(PlacementDomainLayer, LiveLayer).pipe(
          Layer.provide(DispatchWithTasksLayer),
          Layer.provide(ReviewCommentDomainLayer),
        ),
      ),
    ),
  ),
  Layer.provide(LiveTopicsLayer),
);

/**
 * The Permission Request use case, with the profile service its `profile`
 * outcome edits through. It serves the `permission` routes and is the
 * notification answers' way to `permission.decide`. Both are provided this
 * one layer, so it is built once.
 */
const PermissionRequestsDomainLayer = PermissionRequestsLayer.pipe(
  Layer.provideMerge(ProfilesLayer),
);

/**
 * What text generation resolves and remembers: which model the setting means
 * now, and the last failure. The controller service shows both in
 * `ControllerInfo`, and the `TextGeneration` service in the controller daemon
 * writes the failure, so both are provided this one layer. A layer is built
 * once however many times it is provided, so they share one last failure.
 */
const TextGenerationStatusLayer = Layer.mergeAll(
  TextGenerationModelsLayer,
  LastTextGenerationFailureLayer,
);

/**
 * The controller daemon's `BoundOperations`, which checks and runs the
 * operation of a chosen answer. The operation can be a task, run, live
 * session, Permission Request or Ignore Rule operation, so the port gets the
 * run layers, which include the task service, the Permission Request use
 * case and the Ignore Rule service. The
 * notification and signal services run answers through it, and
 * `SignalRaises` checks a plugin's answers with it. All three are provided
 * this one layer, so it is built once.
 */
/**
 * The Ignore Rule service, with the claims on signals. The signal service
 * takes a claim while an action, a withdrawal or Done works on a signal, and
 * a new Ignore Rule leaves a claimed signal open, so both services must read
 * one set of claims. They are each provided `SignalClaimsLayer`, and a layer
 * is built once however many times it is provided, so they share it.
 */
const IgnoreRuleDomainLayer = IgnoreRuleServiceLayer.pipe(Layer.provide(SignalClaimsLayer));

const BoundOperationsDomainLayer = BoundOperationsLayer.pipe(
  Layer.provide(SignalHandoffsLayer.pipe(Layer.provide(RunDomainLayer))),
  Layer.provide(RunDomainLayer),
  Layer.provide(PermissionRequestsDomainLayer),
  Layer.provide(IgnoreRuleDomainLayer),
);

/**
 * The signal service, with the claims on signals it takes. The handoff of an
 * External Entity ends signals through it too, so both are provided this one
 * layer and share one instance. It still needs `BoundOperations`, which the
 * group that holds both provides.
 */
const SignalServiceDomainLayer = SignalServiceLayer.pipe(
  Layer.provide(SignalClaimsLayer),
  Layer.provide(SignalEntitiesLayer),
);

/**
 * The MCP Server service. Deleting a server removes it from the lists that
 * hold it, through the controller daemon, which reaches the Projects and
 * Sessions the domain cannot import. The checks are merged into the output
 * because the controller daemon's scheduler requests them too, and a check
 * must be one instance to run at most once per server. It is one layer
 * because the operations and the Connection service's observer must share
 * one instance.
 */
const McpServerDomainLayer = McpServerServiceLayer.pipe(
  Layer.provideMerge(McpServerChecksLayer),
  Layer.provide(McpServerListHoldersLayer.pipe(Layer.provide(ProjectServiceLayer))),
);

/**
 * Every service an operation uses, together with the controller daemon. The
 * listener starts the controller daemon's drivers, so they are built here
 * rather than a second time elsewhere. It is one list because otherwise a
 * controller could boot without a layer an operation needs, and nothing would
 * show it until a request used that operation.
 *
 * Eight services are left out on purpose: `Plugins`,
 * `ProviderAccountService`, `SessionService`, `WorkspaceService`,
 * `RunnerConnections`, `ProviderAccountProbes`, `ProviderAccountProbing` and
 * `PromotionState`. They must be the instances the boot built. A second
 * instance would have no plugins, no connections, none of the state a
 * session's stream is coalesced in, none of the device logins being waited
 * for, and no promotion phase, and would write over the same rows the
 * drivers use. The handlers get them from the boot.
 *
 * The text generation status is provided once, around the whole list, so
 * `controller.read` reads the last failure the text generation service writes.
 */
const operationServices = Layer.mergeAll(
  AuthLayer,
  ApiKeysLayer,
  UserLayer,
  SecretLayer,
  ControllerLayer,
  PromotionServiceLayer,
  PromotionTokensLayer,
  // The controller daemon's promotion preview asks the transfer whether a
  // token may preview, so the transfer is provided to it rather than merged
  // next to it.
  PromotionFleetLayer.pipe(Layer.provideMerge(PromotionTransferLayer)),
  SettingsOperationsLayer,
  HarnessServiceLayer,
  ProviderServiceLayer,
  // Deleting a Model Profile clears it from the projects that name it, so the
  // project service is provided to it rather than merged next to it.
  ModelProfileServiceLayer.pipe(Layer.provideMerge(ProjectServiceLayer)),
  // Deleting an Initiative clears it from its Tasks through the task service.
  InitiativeServiceLayer.pipe(Layer.provide(TaskServiceWithPortsLayer)),
  // The controller daemon's profile removal uses the profile service, so the
  // profile service is provided to it rather than merged next to it.
  ProfileRemovalLayer.pipe(Layer.provideMerge(ProfilesLayer)),
  PermissionRequestsDomainLayer,
  AgentServiceLayer,
  // Triage writes its workflow, Agent and profile through their own services,
  // and reads its runs through the run service. Each layer is built once, so
  // these are the instances every other group uses.
  TriageServiceLayer.pipe(
    Layer.provide(Layer.mergeAll(RunDomainLayer, ProfilesLayer, AgentServiceLayer)),
  ),
  MemoryServiceLayer,
  WikiPageServiceLayer,
  ArtifactServiceLayer,
  SkillServiceLayer,
  McpServerDomainLayer,
  // The gateway's calls to outside MCP servers. They follow the committed
  // changes of servers and Connections to close the sessions of a server that
  // lost its destination.
  McpServerCallsWithChangesLayer,
  // The route `/mcp` hands every request to the gateway, which answers a
  // session's harness from the session's list of servers.
  McpGatewayLayer.pipe(
    Layer.provide(LiveTopicsLayer),
    Layer.provide(McpServerCallsWithChangesLayer),
  ),
  // The board's read gets each Task's sessions and runs from the runs and
  // sessions repositories, which the controller daemon connects to the tasks
  // domain.
  TaskBoardLayer.pipe(Layer.provide(TaskBoardFactsLayer)),
  // The details pane's read gets the Task's sessions and runs the same way, and
  // the card's facts and the newest runs from the ports above.
  TaskDetailsLayer.pipe(
    Layer.provide(Layer.mergeAll(TaskBoardFactsLayer, TaskRunsLayer, TaskDetailFactsLayer)),
  ),
  // Taking an entity on makes a Task through the task service, and reading a
  // thing at its source goes through the plugin host's lookups.
  ExternalEntityDomainLayer,
  // Attention reads what a screen in view shows through the plugins'
  // Entity Refresh, which stores it through the Entity Observations port, as
  // a poll's refresh does, and asks Branch Links for the screen's branches.
  // It keeps in memory what it read last, so it is one instance, built here.
  EntityAttentionLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        EntityRefreshLayer.pipe(Layer.provide(EntityObservationsLayer)),
        BranchLinksLayer.pipe(Layer.provide(TaskServiceWithPortsLayer)),
      ),
    ),
  ),
  ResourceServiceLayer,
  // The controller daemon's retirement uses the runner service, so the runner
  // service is provided to it rather than merged next to it. Retiring a runner
  // fails the runs pinned to it, so the run service is provided too.
  RetirementLayer.pipe(Layer.provideMerge(RunnerServiceLayer), Layer.provide(RunDomainLayer)),
  // A runner that connects is sent the workspace steps still running on it,
  // and wakes the runs waiting for a runner.
  ArrivalLayer.pipe(Layer.provide(RunDomainLayer)),
  HarnessInstallLayer,
  FactsRefreshLayer,
  RunnerJoinLayer,
  RunnerMetricsServiceLayer,
  // The inbound driver uses both dispatch and `Live`, placement uses dispatch,
  // and matched inputs are delivered through `Live` too. Setup creates the
  // first assistant, and so does the creation of the first account. So those are provided to the group rather than merged
  // next to it, each above what it uses:
  //
  // - an assistant's create makes its conversation;
  // - a conversation hands each sent message to the assistant's responder;
  // - the assistant's responder and its delete reach sessions through the
  //   controller daemon's `AssistantSessions`, which uses placement and `Live`;
  // - the responder writes the notice for a message it could not deliver
  //   through `ConversationMessages`, as a send appends. An assistant's
  //   replies and its other notices are written by the session service
  //   itself, through the sessions domain's `SessionObserver` port, which
  //   boot provides with the session service;
  // - the inbound driver tells a session about its Discussions at a turn's
  //   end through the controller daemon's `DiscussionInputs`, which uses the
  //   Discussion service and `Live`;
  // - the session service records the files its sessions edit through the
  //   sessions domain's `SessionEditObserver` port, and each session that an
  //   Edit Overlap puts into a Discussion is told through `DiscussionInputs`.
  //   The session service is built before `DiscussionInputs`, so the port
  //   holds a reference that `DiscussionInputsReferenceFill` sets once
  //   `DiscussionInputs` is built;
  // - placement and `Live` both use dispatch, which is provided last.
  //
  // The inbound driver hands a workspace step's result to the run service.
  // The notification and signal services run the operation of a chosen
  // answer through their `BoundOperations` port, which the controller daemon
  // implements, and which sits in this group because it uses `Live`. The
  // notification service counts a failed signal build's signals through the
  // controller daemon's `SignalBuildFailures`.
  Layer.mergeAll(
    InboundLayer.pipe(Layer.provide(RunDomainLayer)),
    Layer.mergeAll(
      NotificationServiceLayer.pipe(Layer.provide(SignalBuildFailuresLayer)),
      SignalServiceDomainLayer,
      // A handoff of an External Entity starts a run, writes a Task, and ends
      // signals through the signal service, under the one set of claims the
      // signal service and the Ignore Rule service share.
      ExternalEntityHandoffsLayer.pipe(
        Layer.provide(RunDomainLayer),
        Layer.provide(TaskServiceWithPortsLayer),
        Layer.provide(SignalServiceDomainLayer),
        Layer.provide(SignalClaimsLayer),
      ),
    ).pipe(Layer.provide(BoundOperationsDomainLayer)),
    IgnoreRuleDomainLayer,
    DiscussionInputsReferenceFill,
    SetupLayer,
    // Creating an account creates the default assistant when none exists.
    ProviderAccountRunnerOperationsLayer,
    // The events service reads the registered event kinds from the plugins
    // domain. The plugins domain appends to the event log, so the events
    // domain cannot import it; the two are wired together here, where the
    // whole controller is assembled. Enrichment writes through the events
    // service, so the events service is provided to it rather than merged
    // next to it. The pipeline and enrichment share one router, so the router
    // is provided to both. Both record a start trigger's match as a trigger
    // effect, and its failed filter on its health. The pipeline also starts
    // the runs of the matches, and the trigger effects start them through
    // the run service (`TriggeredRunsLayer`), so the trigger effects are
    // provided above the run domain. The pipeline raises Intake's signals
    // through `SignalRaises`, which checks a plugin's answers through
    // `BoundOperations`.
    Layer.mergeAll(
      PipelineLayer,
      EnrichmentLayer.pipe(
        Layer.provideMerge(EventServiceLayer.pipe(Layer.provide(EventKindCatalogLayer))),
      ),
    ).pipe(
      Layer.provideMerge(EventRouterLayer),
      Layer.provide(TriggerEffectsLayer.pipe(Layer.provide(TriggeredRunsLayer))),
      Layer.provide(
        SignalRaisesLayer.pipe(
          Layer.provide(BoundOperationsDomainLayer),
          Layer.provide(SignalEntitiesLayer),
        ),
      ),
      Layer.provide(RunDomainLayer),
    ),
  ).pipe(
    Layer.provideMerge(AssistantServiceLayer),
    Layer.provideMerge(ConversationServiceLayer),
    Layer.provideMerge(AssistantResponderLayer),
    Layer.provideMerge(AssistantSessionsLayer),
    Layer.provideMerge(PlacementDomainLayer),
    Layer.provideMerge(DiscussionInputsLayer.pipe(Layer.provideMerge(DiscussionServiceLayer))),
    Layer.provideMerge(LiveLayer),
    Layer.provideMerge(ConversationMessagesLayer),
    Layer.provideMerge(DispatchWithTasksLayer),
    // `Live` checks and marks the Review Comments a message carries, and the
    // routes serve the comments' own operations.
    Layer.provideMerge(ReviewCommentDomainLayer),
  ),
  ProvisioningLayer,
  WorkspaceDiffsLayer,
  SessionSkillsLayer,
  RepositoryBranchesLayer,
  // The subscription service checks a run target through its Run Targets
  // port: the controller daemon answers it with RunService.read, which checks
  // that the run exists and that the caller may read it, and then tells
  // whether the run has ended.
  SubscriptionServiceLayer.pipe(Layer.provide(RunTargetsLayer), Layer.provide(RunDomainLayer)),
  EventKindsOperationLayer,
  RunDomainLayer,
  // The session service's observer fails an agent step through the run
  // service, which is built here, after the session service. So the observer
  // holds a reference that this layer sets once the run service is built.
  RunServiceReferenceFill.pipe(Layer.provide(RunDomainLayer)),
  // The Connection service's observer adds a plugin's MCP server for a new
  // Connection through the MCP Server service, which is built here, after the
  // Connection service. So the observer holds a reference that this layer
  // sets once the MCP Server service is built.
  McpServerServiceReferenceFill.pipe(Layer.provide(McpServerDomainLayer)),
  LiveTopicsLayer,
  WsTicketsLayer,
  AttachmentServiceLayer,
);

/** Every service an operation uses. */
export const operationLayers = operationServices.pipe(
  Layer.provideMerge(TextGenerationLayer),
  // A text generation waiting for a runner looks again on the changes that
  // arrivals, placements and retirements announce, so the drivers above and
  // `TextGeneration` share this one layer.
  Layer.provideMerge(TextGenerationTargetChangesLayer),
  // Also offered to the drivers: the summary writer asks it whether a text
  // generation could run now.
  Layer.provideMerge(TextGenerationStatusLayer),
  // One drain for the listener and for the routes that upgrade a socket.
  Layer.provideMerge(ListenerDrainLayer),
);

/** The handlers of every group, which `HttpApiBuilder.layer(api)` needs to build routes. */
export const handlerLayers = Layer.mergeAll(
  setupRoutes,
  authRoutes,
  apiKeyRoutes,
  userRoutes,
  settingsRoutes,
  profileRoutes,
  permissionRoutes,
  secretRoutes,
  controllerRoutes,
  taskRoutes,
  initiativeRoutes,
  triageRoutes,
  externalEntityRoutes,
  notificationRoutes,
  signalRoutes,
  ignoreRuleRoutes,
  agentRoutes,
  assistantRoutes,
  memoryRoutes,
  discussionRoutes,
  wikiPageRoutes,
  skillRoutes,
  mcpServerRoutes,
  conversationRoutes,
  projectRoutes,
  resourceRoutes,
  workspaceRoutes,
  connectionRoutes,
  eventRoutes,
  subscriptionRoutes,
  workflowRoutes,
  triggerRoutes,
  workflowActionRoutes,
  eventKindRoutes,
  runRoutes,
  runnerRoutes,
  runnerMetricsRoutes,
  pluginRoutes,
  harnessRoutes,
  providerRoutes,
  providerAccountRoutes,
  modelProfileRoutes,
  sessionRoutes,
  inputRoutes,
  reviewCommentRoutes,
  artifactRoutes,
  transcriptRoutes,
  attachmentRoutes,
);

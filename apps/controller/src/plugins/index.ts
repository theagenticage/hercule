/**
 * Plugins: the compiled-in registry, the host that loads it at each boot, and
 * the contribution catalog the rest of the system reads instead of the live
 * plugin.
 */
export { EventKindCatalogLayer } from "./event-kinds";
export { PluginConfigsLayer, PluginHost, PluginHostLayer, type LoadedPlugin } from "./host";
export {
  computeIngestFingerprint,
  IngestLoops,
  IngestLoopsLayer,
  type RunningIngest,
} from "./ingest";
export type { RegisteredHarness } from "./harnesses";
export type { RegisteredMcpServer } from "./mcp-servers";
export {
  decideProviderAccountHarness,
  decideTextGenerationHarness,
  listCredentialVariables,
} from "./harness-support";
export { findAccountKind, findCredentialSecretName, type RegisteredProvider } from "./providers";
export { IngestExecutor } from "./ingest-executor";
export { deriveCatalogJsonSchema } from "./json-schema";
export {
  EntityLookups,
  EntityLookupsLayer,
  type BlocksOutcome,
  type DecidedResolution,
  type LookupObservation,
  type PublishOutcome,
  type ReadOutcome,
  type SearchOutcome,
  type Unreadable,
} from "./entity-lookups";
export { EntityRefresh, EntityRefreshLayer, type RefreshRequest } from "./entity-refresh";
export { EntityObservations, type EntityReporter } from "./entity-observations";
export {
  buildRecognizedTarget,
  buildScopedRecognition,
  findUrlTarget,
  type ListActiveSources,
  type PluginRecognition,
  type RecognizedTarget,
  type RecognizeText,
  type ScopedTarget,
} from "./entity-recognition";
export { OpenSignals } from "./open-signals";
export { PluginObserver } from "./observer";
export type { RegisteredEventSource } from "./event-sources";
export { BUILD_TIMEOUT_SECONDS, signalBuilds } from "./signal-build";
export type { RegisteredSavedQuery } from "./saved-queries";
export { listAskingKinds, type RegisteredSignalKind } from "./signal-kinds";
export { pluginRepository, type CatalogEntityKind } from "./repository";
export { registry } from "./registry";
export { Plugins, PluginsLayer } from "./service";
export {
  CONNECTION_PARAM,
  executePluginAction,
  isBuiltInControllerActionId,
  separateConnectionParam,
  runsInWorkspace,
  WORKSPACE_ACTION_IDS,
  type BuiltInControllerActionId,
  type RegisteredWorkflowAction,
  type WorkspaceActionId,
} from "./workflow-actions";

/**
 * The plugin host: loads the compiled-in registry at boot.
 *
 * Every manifest is read before any plugin code runs, so a plugin that cannot
 * be loaded cannot stop the boot. Registration has no side effects, so the
 * catalog is rewritten in full rather than diffed. Each plugin's status is
 * kept in memory only: `errored` is about this process, and the next boot
 * tries again.
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import type * as JsonSchema from "effect/JsonSchema";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import * as Semaphore from "effect/Semaphore";
import {
  deriveConfigJsonSchema,
  ConnectionType,
  ConnectionValidationFailed,
  decodeAgainst,
  HOST_API,
  PluginError,
  PluginManifest,
  listChoiceFields,
  MAX_CONTRIBUTION_NAME_LENGTH,
  type ActivationContext,
  type ConnectionTypeContribution,
  type Deactivate,
  type KeyValueStore,
  type Plugin,
  type PluginCapability,
  type PluginMark,
  type PluginSecrets,
  type QualifiedEntityKindDeclaration,
  type RegistrationHost,
} from "@hercule/plugin-host";
import {
  createDecodeValidationError,
  MAX_CLIENT_VALUES,
  SignInRedirectUri,
  summarizeCause,
  truncateMessage,
  type IntakeOverrides,
  type IntakeSettings,
  type PluginRefusalReason,
  type PluginStatus,
  type Validation,
} from "@hercule/contract";
import { nowIso, withTransaction } from "../db";
import { AuditLog } from "../events";
import { Notifier } from "../notifications";
import { currentStampOrSystem } from "../actor";
import { Secrets, type SecretOwner } from "../secrets";
// The types a plugin declares, and what it reaches its own connections through,
// both live in the connections domain: everything they touch is there. This is
// the only direction the two point in.
import {
  ActivePlugins,
  ConnectionTypes,
  CATCHER_PATH,
  OAUTH_TOKENS,
  REDIRECT_URI_PATHS,
  PluginConfigs,
  type RegisteredConnectionType,
} from "../connections";
import { toPluginError, describeFieldIssues } from "./errors";
import { registerHarnessContribution, type RegisteredHarness } from "./harnesses";
import { registerProviderContribution, type RegisteredProvider } from "./providers";
import {
  registerEventSourceContribution,
  type RegisteredEventKind,
  type RegisteredEventSource,
} from "./event-sources";
import { applyIntakeOverrides, createPluginNotLoadedError, PluginIntake } from "../intake-settings";
import type { RegisteredSignalKind } from "./signal-kinds";
import { checkPluginMark } from "./mark";
import { IngestLoops, IngestLoopsLayer } from "./ingest";
import {
  checkMcpServerConnectionTypes,
  registerMcpServerContribution,
  type RegisteredMcpServer,
} from "./mcp-servers";
import type { IngestExecutor } from "./ingest-executor";
import type { EntityObservations } from "./entity-observations";
import type { OpenSignals } from "./open-signals";
import { PromotionState } from "../promotion";
import { pluginRepository, type NewContribution } from "./repository";
import {
  CORE_CONTRIBUTION_OWNER,
  registerBuiltInWorkflowActions,
  registerWorkflowActionContribution,
  type RegisteredWorkflowAction,
} from "./workflow-actions";

/**
 * The capabilities this build implements. The manifest schema accepts every
 * capability name the system will ever have, so a plugin written for a later
 * build gets the `refused` status here, with the capability named, instead of
 * being activated without what it asked for.
 */
const IMPLEMENTED: ReadonlyArray<PluginCapability> = [
  "harnesses",
  "providers",
  "kv",
  "secrets",
  "connections",
  "event-sources",
  "events",
  "resources",
  "entities",
  "workflow-actions",
  "mcp-servers",
];

/**
 * How long a plugin's `deactivate` may run, in seconds. A `deactivate` that
 * hangs would otherwise hold the host's gate and keep the controller from
 * shutting down. A timeout counts as a failed deactivate.
 */
export const DEACTIVATE_TIMEOUT_SECONDS = 10;

/**
 * How long a plugin's `activate` may run, in seconds. `activate` opens the
 * plugin's channel connections, so it may wait on the network. One that hangs
 * would otherwise hold the host's gate, and with it every other lifecycle
 * change and the controller's shutdown. A timeout counts as a failed activate.
 */
export const ACTIVATE_TIMEOUT_SECONDS = 30;

/** The body of a `core.plugin-error` notification. */
const PLUGIN_ERROR_BODY = "The error is shown on the plugin's card under Settings > Plugins.";

export interface LoadedPlugin {
  readonly id: string;
  readonly displayName: string;
  readonly hostApi: number;
  readonly capabilities: ReadonlyArray<PluginCapability>;
  /** The plugin's mark, absent when it declares none or the check dropped it. */
  readonly mark?: PluginMark;
  /** Why the check dropped the plugin's mark, as one sentence. */
  readonly markError?: string;
  /** Absent for a `refused` plugin: the schema is derived only after the manifest is accepted. */
  readonly configSchema?: JsonSchema.JsonSchema;
  readonly status: PluginStatus;
}

interface Entry extends LoadedPlugin {
  readonly plugin: Plugin;
  /**
   * The decoded copy, never the plugin's own object: every scope is derived
   * from the id, and a getter on the plugin's object could return a different
   * id after it was checked.
   */
  readonly manifest: PluginManifest;
  readonly deactivate: Deactivate | undefined;
  /**
   * Whether this process may start the plugin. False after a failed
   * `register`, which left no contributions to run, or a failed teardown,
   * which left running parts a second `activate` would add to. Both need a
   * restart.
   */
  readonly startable: boolean;
  /**
   * The number of the plugin's current activation, new each time `activate`
   * succeeds, so a stop and a start in between can be told apart from no
   * change at all. Absent before the first activation.
   */
  readonly activation?: number;
  /**
   * Whether `register` ran to the end. False for a `refused` plugin, whose
   * code never ran, and for a plugin whose `register` failed. Neither has a
   * registered event source, so its kinds are unknown.
   */
  readonly registered: boolean;
}

const toLoadedPlugin = (entry: Entry): LoadedPlugin => ({
  id: entry.id,
  displayName: entry.displayName,
  hostApi: entry.hostApi,
  capabilities: entry.capabilities,
  ...(entry.mark === undefined ? {} : { mark: entry.mark }),
  ...(entry.markError === undefined ? {} : { markError: entry.markError }),
  ...(entry.configSchema === undefined ? {} : { configSchema: entry.configSchema }),
  status: entry.status,
});

/** The names of the extension points registered in this file. */
const CONNECTION_TYPE = "connection-type";

// Decodes the serializable part of a connection type. `validate` is removed
// first: it is a function, and no catalog column can hold one.
const decodeConnectionType = Schema.decodeUnknownEffect(ConnectionType, {
  errors: "all",
  onExcessProperty: "error",
});

/**
 * Wraps a connection type's `validate` so that an empty `accountId` fails the
 * validation. Returns the wrapped function; a non-empty `accountId` passes
 * through unchanged.
 *
 * A reconnect compares the stored account id with the new one, and an empty
 * id would match any other empty id, so the check would let another account
 * in. An empty id is a bug in the plugin rather than a problem with the
 * credentials, and the message says so.
 */
const refuseEmptyAccountId = (
  validate: ConnectionTypeContribution["validate"],
  type: string,
  pluginId: string,
): ConnectionTypeContribution["validate"] => {
  const message =
    `the connection type ${type} returned an empty account id, so the account cannot be ` +
    `checked on a reconnect. This is a bug in the plugin ${pluginId}: report it to its author`;
  return (credentials) =>
    Effect.flatMap(validate(credentials), (account) =>
      account.accountId === ""
        ? Effect.fail(new ConnectionValidationFailed({ message }))
        : Effect.succeed(account),
    );
};

/**
 * Dies when `value` is empty. A defect, not a failure: the API a plugin
 * programs against declares no error here, and the host treats either as that
 * plugin's crash.
 */
const assertNonEmpty = (what: string, value: string): Effect.Effect<void> =>
  value.length === 0
    ? Effect.die(new PluginError({ message: `A plugin ${what} cannot be empty.` }))
    : Effect.void;

/**
 * Returns a name for a manifest in an error message: its id, or its registry
 * position when the id is not a string. The id is the most useful name, but it
 * is also the field most likely to be invalid.
 */
const describeManifestName = (manifest: unknown, index: number): string => {
  const id = (manifest as { readonly id?: unknown } | null | undefined)?.id;
  return typeof id === "string" ? `"${id}"` : `at registry position ${String(index)}`;
};

/**
 * Decodes a plugin's manifest. Dies when it is invalid: a compiled-in plugin
 * with an invalid manifest is a build mistake, so it stops the boot with the
 * error, rather than being listed with the `refused` status.
 */
const decodeManifest = (manifest: unknown, index: number): Effect.Effect<PluginManifest> =>
  Schema.decodeUnknownEffect(PluginManifest, { errors: "all" })(manifest).pipe(
    Effect.catchTag("SchemaError", (error) =>
      Effect.die(
        new Error(
          `The plugin ${describeManifestName(manifest, index)} has an invalid manifest: ${describeFieldIssues(error)}`,
        ),
      ),
    ),
  );

/**
 * Only a Connection's config form can load choices from the external account,
 * through the connection type's `listChoices`. A `choices` field anywhere else
 * would render as a plain input with no explanation, so it is refused at
 * registration.
 */
const CHOICES_ARE_CONNECTION_ONLY =
  "a config field that loads its choices from the account is supported on a connection type only";

/**
 * Checks that a connection type declares what each of its token flows needs,
 * and nothing it has no step for. Returns the reason the type is refused, or
 * `undefined` when it is accepted.
 *
 * - An `oauth` step needs the `oauth` declaration, and a `device` step needs
 *   the `device` declaration. Without it the flow has nowhere to go.
 * - A declaration with no step for it is refused too, because nothing could
 *   ever use it.
 * - A type cannot offer both: a refresh would not know which client issued
 *   the tokens it holds.
 */
const checkFlowDeclarations = (type: ConnectionType): string | undefined => {
  const hasStep = (kind: "oauth" | "device"): boolean =>
    type.setup.some((step) => step.kind === kind);
  for (const kind of ["oauth", "device"] as const) {
    if (hasStep(kind) && type[kind] === undefined) {
      return `the ${kind} step needs the ${kind} declaration`;
    }
    if (!hasStep(kind) && type[kind] !== undefined) {
      return `the ${kind} declaration needs a ${kind} step to use it`;
    }
  }
  if (hasStep("oauth") && hasStep("device")) {
    return "a type offers a redirect flow or a device flow, not both";
  }
  return undefined;
};

/**
 * Checks that no pasted credential field uses the name the core stores a
 * token set under. Returns the reason the type is refused, or `undefined`
 * when it is accepted.
 *
 * A connection's secrets carry no other mark of how they were obtained: the
 * core reads a secret named `oauth.tokens` as the token set from a redirect
 * flow or a device flow. A pasted value under that name would be parsed as a
 * token set, fail, and send a working connection to `needs-reauth`.
 */
const checkCredentialFieldNames = (type: ConnectionType): string | undefined => {
  const reserved = type.setup.some(
    (step) =>
      step.kind === "credentials" && step.fields.some((field) => field.name === OAUTH_TOKENS),
  );
  return reserved
    ? `the credential field name ${OAUTH_TOKENS} is reserved for the tokens of a redirect flow or a device flow: choose another name`
    : undefined;
};

/**
 * Checks that a redirect URI on the catcher's path is one the desktop app's
 * catcher can be sent to, by the rules of `SignInRedirectUri`, which every
 * start with an address on the user's machine must pass. A URI without a port
 * stands for every port, so one concrete port stands in for it.
 */
const isCatcherRegistration = (url: URL): boolean =>
  Schema.is(SignInRedirectUri)(
    url.port === "" ? `${url.protocol}//${url.hostname}:1${url.pathname}` : url.href,
  );

/** The hostnames a public client's redirect URIs may use: the loopback names of this machine. */
const LOOPBACK_HOSTNAMES: ReadonlyArray<string> = ["localhost", "127.0.0.1", "[::1]"];

/**
 * Checks that the public client a type's redirect flow declares can work.
 * Returns the reason the type is refused, or `undefined` when it is accepted
 * or declares no public client.
 *
 * - A shipped client's id must not be empty, because the provider would
 *   refuse it.
 * - A client created at setup needs `createOAuthClient` to create it, and
 *   `createOAuthClient` needs that declaration, so the two come together.
 *   Its fields need names that are not empty, are all different, and are not
 *   the name the core stores a token set under, because the user fills the
 *   fields in by name and the core hands the plugin the values by name.
 * - There must be at least one redirect URI, because a start is refused from
 *   any origin whose redirect URI is not one of them.
 * - Each redirect URI must be an `http` or `https` URL on a loopback host
 *   (`localhost`, `127.0.0.1` or `[::1]`), because a client id is safe in a
 *   plugin only when the provider sends codes to this machine (spec 13
 *   section 3.1). On any other host a code could cross a network over plain
 *   http.
 * - Each redirect URI must have no query and no fragment, and its path must
 *   be one of the two the core can receive a return on: the controller's
 *   callback path, or the path of the desktop app's own catcher. A URI on the
 *   catcher's path must follow the rules of `SignInRedirectUri`: plain http on
 *   `127.0.0.1`, with no port or a port from 1 to 65535, because that is all
 *   the catcher listens on and all a start with an address on the user's
 *   machine accepts.
 */
const checkPublicClient = (type: ConnectionType, createsClients: boolean): string | undefined => {
  const client = type.oauth?.publicClient;
  if (client === undefined) {
    return createsClients
      ? "createOAuthClient needs oauth.publicClient.createdAtSetup to say what the user pastes"
      : undefined;
  }
  if ("clientId" in client) {
    if (createsClients) {
      return "createOAuthClient is for a client created at setup: declare oauth.publicClient.createdAtSetup instead of a shipped clientId";
    }
    if (client.clientId === "") return "the public client's clientId is empty";
  } else {
    if (!createsClients) {
      return "oauth.publicClient.createdAtSetup needs a createOAuthClient function to create the client";
    }
    const names = client.createdAtSetup.fields.map((field) => field.name);
    if (names.length === 0) {
      return "oauth.publicClient.createdAtSetup has no fields: declare what the user pastes, or ship a clientId";
    }
    // The start operation takes at most this many values, so a type with more
    // fields could never be set up.
    if (names.length > MAX_CLIENT_VALUES) {
      return `oauth.publicClient.createdAtSetup has ${String(names.length)} fields, and a setup takes at most ${String(MAX_CLIENT_VALUES)}`;
    }
    const tooLong = names.find((name) => name.length > MAX_CONTRIBUTION_NAME_LENGTH);
    if (tooLong !== undefined) {
      return `a field name of oauth.publicClient.createdAtSetup is ${String(tooLong.length)} characters, and the most allowed is ${String(MAX_CONTRIBUTION_NAME_LENGTH)}`;
    }
    const duplicate = names.find((name, index) => names.indexOf(name) !== index);
    if (duplicate !== undefined) {
      return `oauth.publicClient.createdAtSetup names the field ${duplicate} twice`;
    }
    if (names.includes(OAUTH_TOKENS)) {
      return `the field name ${OAUTH_TOKENS} is reserved for the tokens of a redirect flow: choose another name`;
    }
  }
  if (client.redirectUris.length === 0) return "the public client has no redirectUris";
  const unusable = client.redirectUris.find((uri) => {
    const url = URL.parse(uri);
    return (
      url === null ||
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      !LOOPBACK_HOSTNAMES.includes(url.hostname) ||
      url.search !== "" ||
      url.hash !== "" ||
      !REDIRECT_URI_PATHS.includes(url.pathname) ||
      // The desktop app's catcher listens on plain http at the loopback
      // address, so a `/callback` URI on any other scheme or host could never
      // be the address a sign-in returns to.
      (url.pathname === CATCHER_PATH && !isCatcherRegistration(url)) ||
      uri !== `${url.origin}${url.pathname}`
    );
  });
  return unusable === undefined
    ? undefined
    : `the public client's redirect URI ${unusable} is not an http or https URL on localhost, 127.0.0.1 or [::1] with no query or fragment and a path of ${REDIRECT_URI_PATHS.join(" or ")}`;
};

/**
 * Checks what can be decided from the manifest alone, before any plugin code
 * runs. Returns the config's JSON Schema, or the reason the plugin is
 * `refused`.
 */
const inspectManifest = (
  manifest: PluginManifest,
): Result.Result<JsonSchema.JsonSchema, PluginRefusalReason> => {
  if (manifest.hostApi !== HOST_API) {
    return Result.fail({ kind: "hostApi", expected: HOST_API, actual: manifest.hostApi });
  }
  const missing = manifest.capabilities.find((capability) => !IMPLEMENTED.includes(capability));
  if (missing !== undefined) {
    return Result.fail({ kind: "unimplementedCapability", capability: missing });
  }
  if (listChoiceFields(manifest.configSchema).length > 0) {
    return Result.fail({
      kind: "unsupportedConfigSchema",
      message: truncateMessage(`the plugin's own config: ${CHOICES_ARE_CONNECTION_ONLY}`),
    });
  }
  return Result.mapError(deriveConfigJsonSchema(manifest.configSchema), (error) => ({
    kind: "unsupportedConfigSchema",
    message: truncateMessage(error.message),
  }));
};

/**
 * Builds the registration API for one plugin, with only the capabilities its
 * manifest asks for. It offers registration only, so a plugin cannot reach
 * runtime services before the catalog exists. A duplicate contribution id is
 * caught in the caller's array, not by the primary key, where the failed
 * insert would lose every other plugin's rows too.
 *
 * The id of a harness, a provider or a connection type joins the plugin's id and
 * the word it declared. Two plugins may each declare a type `gmail` and still get two
 * different types, so no plugin can take a name from another.
 */
const buildRegistrationHost = (
  manifest: PluginManifest,
  declared: Array<NewContribution>,
  liveHarnesses: Array<RegisteredHarness>,
  liveProviders: Array<RegisteredProvider>,
  types: Array<Omit<RegisteredConnectionType, "feeds">>,
  kinds: Map<string, RegisteredEventKind>,
  sources: Array<RegisteredEventSource>,
  actions: Map<string, RegisteredWorkflowAction>,
  mcpServers: Array<RegisteredMcpServer>,
  otherPluginsSources: ReadonlyArray<RegisteredEventSource>,
): RegistrationHost => ({
  ...(manifest.capabilities.includes("harnesses")
    ? {
        harnesses: {
          register: (definition) =>
            registerHarnessContribution(manifest, definition, declared, liveHarnesses),
        },
      }
    : {}),
  ...(manifest.capabilities.includes("providers")
    ? {
        providers: {
          register: (definition, options) =>
            registerProviderContribution(manifest, definition, declared, liveProviders, options),
        },
      }
    : {}),
  ...(manifest.capabilities.includes("connections")
    ? {
        connections: {
          registerType: (contribution: ConnectionTypeContribution) =>
            Effect.gen(function* () {
              // Everything except `validate`, `listChoices` and `createOAuthClient`, which no JSON
              // column can hold, so they are kept in memory instead.
              const { validate, listChoices, createOAuthClient, ...serializable } = contribution;
              // The decode below keeps only one variant of a public client, so
              // a declaration with both is checked before it.
              const declaredClient = (
                serializable.oauth as { readonly publicClient?: object } | undefined
              )?.publicClient;
              if (
                typeof declaredClient === "object" &&
                declaredClient !== null &&
                "clientId" in declaredClient &&
                "createdAtSetup" in declaredClient
              ) {
                return yield* Effect.fail(
                  new PluginError({
                    message: `the connection type ${manifest.id}/${serializable.type}: oauth.publicClient declares both a clientId and createdAtSetup: declare one`,
                  }),
                );
              }
              const decoded = yield* decodeConnectionType(serializable).pipe(
                Effect.mapError(toPluginError),
              );
              // The id the catalog, the stored rows and every lookup use. Nothing
              // splits it again: a type's plugin is read from the entry
              // registered here, never parsed out of the id.
              const type = `${manifest.id}/${decoded.type}`;
              if (
                declared.some((row) => row.extensionPoint === CONNECTION_TYPE && row.id === type)
              ) {
                return yield* Effect.fail(
                  new PluginError({
                    message: `the ${CONNECTION_TYPE} contribution ${type} is registered twice`,
                  }),
                );
              }
              const declarationFailure =
                checkFlowDeclarations(decoded) ??
                checkCredentialFieldNames(decoded) ??
                checkPublicClient(decoded, createOAuthClient !== undefined);
              if (declarationFailure !== undefined) {
                return yield* Effect.fail(
                  new PluginError({
                    message: `the connection type ${type}: ${declarationFailure}`,
                  }),
                );
              }
              // A config schema goes into the catalog as the JSON Schema the
              // generated form is built from. The Effect Schema stays in memory,
              // where a connection's stored config is decoded against it.
              if (
                decoded.configSchema !== undefined &&
                listChoices === undefined &&
                listChoiceFields(decoded.configSchema).length > 0
              ) {
                return yield* Effect.fail(
                  new PluginError({
                    message: `the connection type ${type}: a config field is marked choices but the type has no listChoices to load them`,
                  }),
                );
              }
              const configSchema =
                decoded.configSchema === undefined
                  ? undefined
                  : deriveConfigJsonSchema(decoded.configSchema);
              if (configSchema !== undefined && Result.isFailure(configSchema)) {
                return yield* Effect.fail(
                  new PluginError({
                    message: `the connection type ${type}: ${configSchema.failure.message}`,
                  }),
                );
              }
              declared.push({
                owner: manifest.id,
                extensionPoint: CONNECTION_TYPE,
                id: type,
                definition: {
                  ...decoded,
                  type,
                  ...(configSchema === undefined ? {} : { configSchema: configSchema.success }),
                },
              });
              // The decoded copy, so the rest of the controller reads what the
              // schema accepted rather than the plugin's own object.
              types.push({
                pluginId: manifest.id,
                contribution: {
                  ...decoded,
                  type,
                  validate: refuseEmptyAccountId(validate, type, manifest.id),
                  ...(listChoices === undefined ? {} : { listChoices }),
                  ...(createOAuthClient === undefined ? {} : { createOAuthClient }),
                },
              });
            }),
        },
      }
    : {}),
  ...(manifest.capabilities.includes("event-sources")
    ? {
        eventSources: {
          register: (contribution) =>
            registerEventSourceContribution(
              manifest,
              contribution,
              declared,
              kinds,
              sources,
              otherPluginsSources,
            ),
        },
      }
    : {}),
  ...(manifest.capabilities.includes("workflow-actions")
    ? {
        workflowActions: {
          register: (contribution) =>
            registerWorkflowActionContribution(manifest.id, contribution, declared, actions),
        },
      }
    : {}),
  ...(manifest.capabilities.includes("mcp-servers")
    ? {
        mcpServers: {
          register: (contribution) =>
            registerMcpServerContribution(manifest, contribution, declared, mcpServers),
        },
      }
    : {}),
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const repository = yield* pluginRepository;
  const secrets = yield* Secrets;
  const connectionTypes = yield* ConnectionTypes;
  const audit = yield* AuditLog;
  const notifier = yield* Notifier;
  const ingest = yield* IngestLoops;
  const promotion = yield* PromotionState;
  const entries = yield* Ref.make<ReadonlyMap<string, Entry>>(new Map());
  // Not guarded by `gate`, unlike everything else here: registration has no
  // side effects and runs only at boot, so this does not change after boot.
  const harnesses = yield* Ref.make<ReadonlyArray<RegisteredHarness>>([]);
  /** Every provider this boot registered, in registry order. Set at boot, like the harnesses. */
  const providers = yield* Ref.make<ReadonlyArray<RegisteredProvider>>([]);
  /** Every event kind this boot registered, by name. Set at boot, like the harnesses. */
  const eventKinds = yield* Ref.make<ReadonlyMap<string, RegisteredEventKind>>(new Map());
  /** Every event source this boot registered, in registry order. Set at boot, like the harnesses. */
  const eventSources = yield* Ref.make<ReadonlyArray<RegisteredEventSource>>([]);
  /**
   * Every workflow action this boot registered, built-in ones included, keyed
   * by the qualified id a step uses. Set at boot, like the harnesses.
   */
  const workflowActions = yield* Ref.make<ReadonlyMap<string, RegisteredWorkflowAction>>(new Map());
  /** Every MCP server this boot registered, in registry order. Set at boot, like the harnesses. */
  const mcpServers = yield* Ref.make<ReadonlyArray<RegisteredMcpServer>>([]);
  /**
   * One permit for the whole host, held across a lifecycle change's reads,
   * plugin hooks and writes. Without it, two changes could interleave while
   * one waits inside a hook, and the second would act on state the first had
   * already changed. One permit per plugin would not be enough: a change
   * touches rows the whole host shares.
   */
  const gate = yield* Semaphore.make(1);

  // The number the next successful activation of any plugin gets.
  let nextActivation = 1;

  const patchEntry = (id: string, change: Partial<Entry>): Effect.Effect<void> =>
    Ref.update(entries, (current) => {
      const entry = current.get(id);
      if (entry === undefined) return current;
      const next = new Map(current);
      next.set(id, { ...entry, ...change });
      return next;
    });

  /**
   * Returns the ids of the plugins that are running now. A plugin is active
   * only while it is enabled and its activation succeeded. Disabling a plugin
   * stops it before the enabled flag is written.
   */
  const listActivePluginIds: Effect.Effect<ReadonlySet<string>> = Effect.map(
    Ref.get(entries),
    (booted) =>
      new Set(
        [...booted.values()]
          .filter((entry) => entry.status._tag === "active")
          .map((entry) => entry.id),
      ),
  );

  const markErrored = (
    id: string,
    phase: "activate" | "deactivate",
    message: string,
  ): Effect.Effect<void, SqlError> =>
    Effect.gen(function* () {
      yield* patchEntry(id, {
        status: { _tag: "errored", message },
        deactivate: undefined,
        // Whatever a failed teardown left behind is still running, so the
        // plugin must not start again until this process exits.
        ...(phase === "deactivate" ? { startable: false } : {}),
      });
      const at = yield* nowIso;
      // Activation during boot has no actor, so the entry is stamped with the
      // system rather than blaming whoever logged in last. Every other call
      // comes from a request, and is stamped with its actor.
      const actor = yield* currentStampOrSystem;
      const displayName = (yield* Ref.get(entries)).get(id)?.displayName ?? id;
      yield* withTransaction(
        sql,
        Effect.gen(function* () {
          yield* audit.append({
            kind: "plugin.errored",
            actor,
            payload: { pluginId: id, phase, message },
            record: { topic: "plugin", id },
            at,
          });
          yield* notifier.createCoreNotification({
            kind: "core.plugin-error",
            title: `${displayName} could not ${phase === "activate" ? "start" : "stop"}`,
            // The plugin's own error text stays out of the notification:
            // agent profiles read notifications, and the text is the
            // plugin's, so it may carry a credential. The plugin card
            // shows it to the user.
            body: PLUGIN_ERROR_BODY,
            subject: [{ kind: "plugin", id }],
          });
        }),
      );
    });

  /**
   * Runs a plugin's write to its key-value store or its secrets once the
   * promotion gate lets it. A plugin writes from its own work, such as an
   * ingest poll or a workflow action, which the gate does not always count
   * already. While a promotion freezes the controller, the database refuses
   * writes, so the write waits until the freeze ends. Once the controller is
   * sealed, its data lives on the new machine, so the write is dropped, and
   * the drop is logged. The plugin API declares that these calls cannot fail.
   */
  const writeWhenServing = (pluginId: string, write: Effect.Effect<void>): Effect.Effect<void> =>
    promotion.whenServingOr(write, () =>
      Effect.logWarning(
        "Dropped a plugin's write to its own storage, because this controller is sealed",
      ).pipe(Effect.annotateLogs({ pluginId })),
    );

  /**
   * Builds a plugin's key-value store. Each write runs in its own
   * transaction, because the controller's database refuses a write outside one.
   * A failed statement dies rather than failing: the plugin API declares that
   * these calls cannot fail, and a plugin cannot do anything useful about a
   * broken database.
   */
  const buildKeyValueStore = (pluginId: string): KeyValueStore => ({
    get: (key) =>
      Effect.andThen(assertNonEmpty("key", key), Effect.orDie(repository.kvGet(pluginId, key))),
    set: (key, value) =>
      Effect.andThen(
        assertNonEmpty("key", key),
        writeWhenServing(
          pluginId,
          Effect.orDie(withTransaction(sql, repository.kvSet(pluginId, key, value))),
        ),
      ),
    delete: (key) =>
      Effect.andThen(
        assertNonEmpty("key", key),
        writeWhenServing(
          pluginId,
          Effect.orDie(withTransaction(sql, repository.kvDelete(pluginId, key))),
        ),
      ),
    list: () => Effect.orDie(repository.kvKeys(pluginId)),
  });

  /** Builds a plugin's secret store. The owner is fixed here, so nothing a plugin passes can widen its scope. */
  const buildPluginSecrets = (pluginId: string): PluginSecrets => {
    const owner: SecretOwner = { kind: "plugin", id: pluginId };
    return {
      get: (name) =>
        Effect.andThen(assertNonEmpty("name", name), Effect.orDie(secrets.get(owner, name))),
      set: (name, value) =>
        Effect.andThen(
          assertNonEmpty("name", name),
          writeWhenServing(
            pluginId,
            Effect.orDie(withTransaction(sql, Effect.asVoid(secrets.set(owner, name, value)))),
          ),
        ),
      delete: (name) =>
        Effect.andThen(
          assertNonEmpty("name", name),
          writeWhenServing(
            pluginId,
            Effect.orDie(withTransaction(sql, Effect.asVoid(secrets.delete(owner, name)))),
          ),
        ),
      list: () =>
        Effect.map(Effect.orDie(secrets.refs(owner.kind, [owner.id])), (grouped) =>
          (grouped.get(owner.id) ?? []).map((ref) => ref.name),
        ),
    };
  };

  /** Builds the runtime APIs for the capabilities this manifest asks for, and no others. */
  const buildActivationContext = (
    manifest: PluginManifest,
    config: unknown,
  ): ActivationContext => ({
    config,
    ...(manifest.capabilities.includes("kv") ? { kv: buildKeyValueStore(manifest.id) } : {}),
    ...(manifest.capabilities.includes("secrets")
      ? { secrets: buildPluginSecrets(manifest.id) }
      : {}),
    ...(manifest.capabilities.includes("connections")
      ? { connections: connectionTypes.runtimeFor(manifest.id) }
      : {}),
  });

  /**
   * Runs a plugin's `register`, and returns its status: `inactive` on
   * success, `errored` otherwise. Catches a typed failure, a throw before the
   * Effect starts, and a crash inside it: plugin code is treated like
   * third-party code, and one plugin breaking must affect only that plugin.
   */
  const registerPass = (
    plugin: Plugin,
    manifest: PluginManifest,
    declared: Array<NewContribution>,
    liveHarnesses: Array<RegisteredHarness>,
    liveProviders: Array<RegisteredProvider>,
    types: Array<Omit<RegisteredConnectionType, "feeds">>,
    kinds: Map<string, RegisteredEventKind>,
    sources: Array<RegisteredEventSource>,
    actions: Map<string, RegisteredWorkflowAction>,
    servers: Array<RegisteredMcpServer>,
    otherPluginsSources: ReadonlyArray<RegisteredEventSource>,
  ): Effect.Effect<PluginStatus> =>
    Effect.suspend(() =>
      plugin.register(
        buildRegistrationHost(
          manifest,
          declared,
          liveHarnesses,
          liveProviders,
          types,
          kinds,
          sources,
          actions,
          servers,
          otherPluginsSources,
        ),
      ),
    ).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          checkMcpServerConnectionTypes(
            servers,
            types.map((type) => type.contribution.type),
          ),
        ),
      ),
      Effect.as<PluginStatus>({ _tag: "inactive" }),
      Effect.catchCause((cause) =>
        Effect.succeed<PluginStatus>({ _tag: "errored", message: summarizeCause(cause) }),
      ),
    );

  /**
   * Starts or stops one plugin to match its stored state: started when it is
   * enabled, stopped otherwise. A stored config the schema no longer accepts
   * marks the plugin errored, naming the field: `activate` needs a decoded
   * config, and there is no correct value to pass instead.
   */
  const refresh = (id: string): Effect.Effect<void, SqlError> =>
    Effect.gen(function* () {
      const entry = (yield* Ref.get(entries)).get(id);
      if (entry === undefined) return;
      // Read here rather than passed in, so the plugin starts with the state
      // the database holds after the caller's write.
      const state = yield* Effect.catchTag(repository.state(id), "SchemaError", Effect.die);
      // Starting a plugin this process cannot start would run a second instance
      // next to whatever the last one left behind.
      if (!state.enabled || !entry.startable) {
        if (entry.startable) {
          yield* patchEntry(id, { status: { _tag: "inactive" }, deactivate: undefined });
        }
        return;
      }

      const config = yield* decodeAgainst(entry.manifest.configSchema, state.config);
      // `activate` runs in a child fiber and only the wait for it is timed out.
      // A caller that was interrupted while this ran as part of a commit has
      // its interrupt held back until the commit is done, and a child fiber
      // does not see it: `activate` is cut by the timeout, never by the hang-up.
      const activation = yield* Effect.forkChild(
        Effect.suspend(() => entry.plugin.activate(buildActivationContext(entry.manifest, config))),
      );
      const finished = yield* Fiber.await(activation).pipe(
        Effect.timeoutOption(Duration.seconds(ACTIVATE_TIMEOUT_SECONDS)),
      );
      if (Option.isNone(finished)) {
        // Do not wait for the child to stop: a plugin that ignores the interrupt would hold the gate again.
        yield* Effect.forkDetach(Fiber.interrupt(activation));
        return yield* markErrored(
          id,
          "activate",
          `activate did not return within ${ACTIVATE_TIMEOUT_SECONDS} seconds`,
        );
      }
      const exit = finished.value;
      yield* Exit.isSuccess(exit)
        ? patchEntry(id, {
            status: { _tag: "active" },
            deactivate: exit.value,
            activation: nextActivation++,
          })
        : markErrored(id, "activate", summarizeCause(exit.cause));
    }).pipe(
      Effect.catchTag("SchemaError", (error) =>
        markErrored(id, "activate", describeFieldIssues(error)),
      ),
    );

  /**
   * Stops one plugin. Returns whether it is cleanly stopped: a failed
   * deactivate leaves running parts that only a restart clears, and the
   * caller must not start the plugin again on top of them.
   *
   * The plugin's ingest handles are closed first, so no poll runs into a
   * plugin that has already stopped.
   */
  const stop = (id: string): Effect.Effect<boolean, SqlError> =>
    Effect.gen(function* () {
      yield* ingest.closePluginIngests(id);
      const entry = (yield* Ref.get(entries)).get(id);
      if (entry === undefined) return true;
      if (entry.deactivate === undefined) {
        // Already stopped, unless an earlier teardown failed and left parts
        // running.
        if (entry.startable) yield* patchEntry(id, { status: { _tag: "inactive" } });
        return entry.startable;
      }
      // `deactivate` is made interruptible so the timeout can stop it even
      // inside the shutdown finalizer, which runs uninterruptibly.
      return yield* Effect.interruptible(entry.deactivate).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(DEACTIVATE_TIMEOUT_SECONDS),
          orElse: () =>
            Effect.fail(
              new PluginError({
                message: `deactivate did not return within ${DEACTIVATE_TIMEOUT_SECONDS} seconds`,
              }),
            ),
        }),
        Effect.matchCauseEffect({
          onSuccess: () =>
            Effect.as(
              patchEntry(id, { status: { _tag: "inactive" }, deactivate: undefined }),
              true,
            ),
          onFailure: (cause) =>
            Effect.as(markErrored(id, "deactivate", summarizeCause(cause)), false),
        }),
      );
    });

  // At shutdown, stop every running plugin, so its ingest handles close and
  // its `deactivate` releases what `activate` acquired. The Ingest Executor
  // is provided below the host, so it is released after the host and the
  // ingests are still running for this to close. A failure is logged, so one
  // plugin cannot keep the others from stopping.
  yield* Effect.addFinalizer(() =>
    gate.withPermits(1)(
      Effect.flatMap(Ref.get(entries), (all) =>
        Effect.forEach(
          [...all.values()].filter((entry) => entry.deactivate !== undefined),
          (entry) =>
            Effect.catchCause(stop(entry.id), (cause) =>
              Effect.logError(`The plugin ${entry.id} failed to stop at shutdown`, cause),
            ),
          { discard: true },
        ),
      ),
    ),
  );

  /**
   * Returns the Intake settings a plugin gives before the user chooses
   * anything: each event kind is as available to triage as the plugin
   * declared it, and every signal kind is on. Kinds are in the order the
   * plugin declares them, whatever the status of the plugin: the Intake
   * settings of a disabled plugin are still shown and still written. Both
   * lists are empty for a plugin whose registration failed or was refused,
   * because none of its sources was registered.
   */
  const readDefaultIntakeSettings = (pluginId: string): Effect.Effect<IntakeSettings> =>
    Effect.map(Ref.get(eventSources), (sources) => {
      const own = sources.filter((source) => source.pluginId === pluginId);
      return {
        eventKinds: own.flatMap((source) =>
          [...source.kinds.values()].map(({ kind, description, availableToTriage }) => ({
            kind,
            description,
            on: availableToTriage,
            level: "default" as const,
          })),
        ),
        signalKinds: own.flatMap((source) =>
          source.signalKinds.map(({ kind, label, description, matchFields }) => ({
            kind,
            label,
            description,
            // A field's path is how the plugin reads the value from an event,
            // which no client needs.
            matchFields: matchFields.map((field) => ({ name: field.name, label: field.label })),
            on: true,
            level: "default" as const,
          })),
        ),
      };
    });

  /**
   * Returns the event sources of every active plugin, in registry order. The
   * ingest loops open these sources only: a plugin that is disabled, or that
   * failed to start, ingests nothing.
   */
  const listActiveEventSources = (): Effect.Effect<ReadonlyArray<RegisteredEventSource>> =>
    Effect.map(Effect.zip(Ref.get(eventSources), listActivePluginIds), ([sources, active]) =>
      sources.filter((source) => active.has(source.pluginId)),
    );

  return {
    /**
     * Loads the registry in four steps: check each manifest, register, write
     * the catalog, then activate.
     *
     * A plugin that fails registration keeps none of what it declared, so the
     * catalog never holds half a plugin. Activation runs here rather than in
     * the background, so when `boot` returns, every plugin has been tried.
     */
    boot: (registry: ReadonlyArray<Plugin>): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        const booted = new Map<string, Entry>();
        const catalog: Array<NewContribution> = [];
        const registeredHarnesses: Array<RegisteredHarness> = [];
        const registeredProviders: Array<RegisteredProvider> = [];
        const registeredTypes: Array<RegisteredConnectionType> = [];
        const registeredKinds = new Map<string, RegisteredEventKind>();
        const registeredSources: Array<RegisteredEventSource> = [];
        const registeredActions = new Map<string, RegisteredWorkflowAction>();
        const registeredServers: Array<RegisteredMcpServer> = [];
        // The built-in actions go into the same catalog as the plugins'
        // actions, so every reader finds all actions in one list.
        registerBuiltInWorkflowActions(catalog, registeredActions);

        for (const [index, plugin] of registry.entries()) {
          const manifest = yield* decodeManifest(plugin.manifest, index);
          if (booted.has(manifest.id)) {
            // The id scopes KV keys, secrets and contributions, so two plugins
            // with one id would share all three. The registry is compiled in,
            // so this is a build mistake.
            return yield* Effect.die(
              new Error(`The plugin registry lists ${manifest.id} more than once.`),
            );
          }
          if (manifest.id === CORE_CONTRIBUTION_OWNER) {
            // The built-in contributions are stored under this owner id. A
            // plugin with the same id would control whether they are enabled.
            return yield* Effect.die(
              new Error(
                `The plugin registry lists a plugin with the id ${CORE_CONTRIBUTION_OWNER}. ` +
                  "That id is reserved for the built-in contributions. Give the plugin another id.",
              ),
            );
          }
          const facts = {
            plugin,
            manifest,
            deactivate: undefined,
            startable: true,
            registered: false,
            id: manifest.id,
            displayName: manifest.displayName,
            hostApi: manifest.hostApi,
            capabilities: manifest.capabilities,
            ...checkPluginMark(manifest.mark),
          };

          const inspected = inspectManifest(manifest);
          if (Result.isFailure(inspected)) {
            booted.set(manifest.id, {
              ...facts,
              status: { _tag: "refused", reason: inspected.failure },
            });
            continue;
          }

          const declared: Array<NewContribution> = [];
          const liveHarnesses: Array<RegisteredHarness> = [];
          const liveProviders: Array<RegisteredProvider> = [];
          // A plugin may register a type's event source before or after the
          // type itself, so each type gets its feeds once the pass is over.
          const types: Array<Omit<RegisteredConnectionType, "feeds">> = [];
          const kinds = new Map<string, RegisteredEventKind>();
          const sources: Array<RegisteredEventSource> = [];
          const actions = new Map<string, RegisteredWorkflowAction>();
          const servers: Array<RegisteredMcpServer> = [];
          const status = yield* registerPass(
            plugin,
            manifest,
            declared,
            liveHarnesses,
            liveProviders,
            types,
            kinds,
            sources,
            actions,
            servers,
            registeredSources,
          );
          const registered = status._tag !== "errored";
          if (registered) {
            catalog.push(...declared);
            registeredHarnesses.push(...liveHarnesses);
            registeredProviders.push(...liveProviders);
            registeredTypes.push(
              ...types.map((type) => ({
                ...type,
                feeds:
                  sources.find((source) => source.connectionType === type.contribution.type)
                    ?.feeds ?? {},
              })),
            );
            for (const [kind, entry] of kinds) registeredKinds.set(kind, entry);
            registeredSources.push(...sources);
            for (const [id, action] of actions) registeredActions.set(id, action);
            registeredServers.push(...servers);
          }
          booted.set(manifest.id, {
            ...facts,
            startable: registered,
            registered,
            configSchema: inspected.success,
            status,
          });
        }

        const at = yield* nowIso;
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* repository.ensure([...booted.keys()], at);
            yield* repository.rewriteCatalog(catalog);
          }),
        );
        yield* Ref.set(entries, booted);
        yield* Ref.set(harnesses, registeredHarnesses);
        yield* Ref.set(providers, registeredProviders);
        yield* Ref.set(eventKinds, registeredKinds);
        yield* Ref.set(eventSources, registeredSources);
        yield* Ref.set(workflowActions, registeredActions);
        yield* Ref.set(mcpServers, registeredServers);
        yield* connectionTypes.replace(registeredTypes);

        yield* gate.withPermits(1)(
          Effect.forEach(
            [...booted].filter(([, entry]) => entry.status._tag === "inactive"),
            ([id]) => refresh(id),
            { discard: true },
          ),
        );
      }),

    /** Returns a plugin's status, or `None` for an id this boot did not load. */
    status: (id: string): Effect.Effect<Option.Option<PluginStatus>> =>
      Effect.map(Ref.get(entries), (booted) => {
        const entry = booted.get(id);
        return entry === undefined ? Option.none() : Option.some(entry.status);
      }),

    /** Returns every plugin the last boot loaded, in registry order. */
    loaded: (): Effect.Effect<ReadonlyArray<LoadedPlugin>> =>
      Effect.map(Ref.get(entries), (booted) => [...booted.values()].map(toLoadedPlugin)),

    /** Returns every harness this boot registered, in registry order. */
    harnesses: (): Effect.Effect<ReadonlyArray<RegisteredHarness>> => Ref.get(harnesses),

    /** Returns every provider this boot registered, in registry order. */
    providers: (): Effect.Effect<ReadonlyArray<RegisteredProvider>> => Ref.get(providers),

    /** Returns every event kind this boot registered, by name. */
    eventKinds: (): Effect.Effect<ReadonlyMap<string, RegisteredEventKind>> => Ref.get(eventKinds),

    /**
     * Returns the event kinds of every active plugin. A trigger can use only
     * these kinds. A plugin that is disabled, or that failed to start, ingests
     * no events, so a trigger on one of its kinds could never match.
     */
    listActiveEventKinds: (): Effect.Effect<ReadonlyArray<RegisteredEventKind>> =>
      Effect.map(Effect.zip(Ref.get(eventKinds), listActivePluginIds), ([kinds, active]) =>
        [...kinds.values()].filter((kind) => active.has(kind.pluginId)),
      ),

    listActiveEventSources,

    readDefaultIntakeSettings,

    /**
     * Returns the entity kinds a plugin declares, qualified, in the order it
     * declares them, whatever the status of the plugin. They are empty for a
     * plugin whose registration failed or was refused, because none of its
     * sources was registered.
     */
    listEntityKinds: (
      pluginId: string,
    ): Effect.Effect<ReadonlyArray<QualifiedEntityKindDeclaration>> =>
      Effect.map(Ref.get(eventSources), (sources) =>
        sources
          .filter((source) => source.pluginId === pluginId)
          .flatMap((source) => source.entityKinds),
      ),

    /**
     * Returns the Intake settings in effect at the plugin's level: the
     * plugin's defaults with the user's choices for the plugin on top. The
     * caller passes the stored choices, so a caller that already holds them
     * does not read them twice.
     */
    readPluginIntakeSettings: (
      pluginId: string,
      overrides: IntakeOverrides,
    ): Effect.Effect<IntakeSettings> =>
      Effect.map(readDefaultIntakeSettings(pluginId), (defaults) =>
        applyIntakeOverrides(defaults, overrides, "plugin"),
      ),

    /**
     * Returns whether the plugin's `register` ran to the end in this process.
     * It is false for a `refused` plugin, for a plugin whose `register`
     * failed, and for an id this boot did not load. Such a plugin has no
     * registered kinds.
     */
    isRegistered: (pluginId: string): Effect.Effect<boolean> =>
      Effect.map(Ref.get(entries), (booted) => booted.get(pluginId)?.registered ?? false),

    /**
     * Returns the signal kind with this qualified name, such as
     * `github/review-requested`, whatever the status of its plugin, or `None`
     * when no plugin this boot loaded declared it. A signal whose raise was
     * decided before its plugin stopped is still written, from its event, so
     * the lookup does not filter by status.
     */
    findSignalKind: (kind: string): Effect.Effect<Option.Option<RegisteredSignalKind>> =>
      Effect.map(Ref.get(eventSources), (sources) =>
        Option.fromUndefinedOr(
          sources
            .flatMap((source) => source.signalKinds)
            .find((registered) => registered.kind === kind),
        ),
      ),

    /**
     * Returns the workflow actions that new work may use, sorted by id: the
     * built-in actions and the actions of every active plugin. Saving a
     * workflow and starting a run read this list, so the actions of a plugin
     * that is disabled, or that failed to start, are left out.
     *
     * A run that has already started looks up its actions with
     * `findWorkflowAction` instead, because it finishes its frozen plan.
     */
    listActiveWorkflowActions: (): Effect.Effect<ReadonlyArray<RegisteredWorkflowAction>> =>
      Effect.map(Effect.zip(Ref.get(workflowActions), listActivePluginIds), ([actions, active]) =>
        [...actions.values()]
          .filter((action) => action.owner === CORE_CONTRIBUTION_OWNER || active.has(action.owner))
          .sort((left, right) => left.id.localeCompare(right.id)),
      ),

    /**
     * Returns the workflow action with this id, whatever the status of its
     * plugin, or `None` when no plugin this boot loaded registered it.
     *
     * A run that has already started executes its steps with this lookup. Its
     * plan was frozen when it started, so it finishes even when a plugin it
     * uses is disabled, or failed to start, in the meantime.
     */
    findWorkflowAction: (id: string): Effect.Effect<Option.Option<RegisteredWorkflowAction>> =>
      Effect.map(Ref.get(workflowActions), (actions) => Option.fromUndefinedOr(actions.get(id))),

    /**
     * Returns the MCP server with this qualified id, whatever the status of
     * its plugin, or `None` when no plugin this boot loaded registered it. The
     * caller decides what a plugin that is not active means, with `isActive`.
     */
    findMcpServer: (id: string): Effect.Effect<Option.Option<RegisteredMcpServer>> =>
      Effect.map(Ref.get(mcpServers), (servers) =>
        Option.fromUndefinedOr(servers.find((server) => server.id === id)),
      ),

    /** Returns every MCP server this boot registered, whatever the status of its plugin. */
    listMcpServers: (): Effect.Effect<ReadonlyArray<RegisteredMcpServer>> => Ref.get(mcpServers),

    /** Checks whether the plugin is running, as `listActivePluginIds` defines it. */
    isActive: (pluginId: string): Effect.Effect<boolean> =>
      Effect.map(listActivePluginIds, (active) => active.has(pluginId)),

    /**
     * Returns the number of the plugin's current activation while it is
     * running, or undefined while it is not. A plugin stopped and started
     * again has a new number, so work that began under one activation can
     * check that it still runs under the same one before it writes.
     */
    readActivation: (pluginId: string): Effect.Effect<number | undefined> =>
      Effect.map(Ref.get(entries), (booted) => {
        const entry = booted.get(pluginId);
        return entry?.status._tag === "active" ? entry.activation : undefined;
      }),

    /**
     * Returns the qualified names of the Connection types of every active
     * plugin. A workflow input can take a Connection of only these types,
     * because a plugin that is disabled, or that failed to start, cannot act
     * through its Connections.
     */
    listActiveConnectionTypes: (): Effect.Effect<ReadonlyArray<string>> =>
      Effect.map(Effect.zip(connectionTypes.list(), listActivePluginIds), ([types, active]) =>
        types.filter((type) => active.has(type.pluginId)).map((type) => type.contribution.type),
      ),

    refresh,
    stop,

    serialized: <A, E, R>(move: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      gate.withPermits(1)(move),

    /** Checks whether this process can still start the plugin, or only a restart can. */
    startable: (id: string): Effect.Effect<boolean> =>
      Effect.map(Ref.get(entries), (booted) => booted.get(id)?.startable ?? false),

    /** Validates a config the way `activate` decodes it, without starting the plugin. */
    validate: (id: string, config: Schema.Json): Effect.Effect<void, Validation> =>
      Effect.flatMap(Ref.get(entries), (booted) => {
        const entry = booted.get(id);
        // Every caller has already read the plugin, so an unknown id is a
        // mistake in the controller rather than a bad request.
        return entry === undefined
          ? Effect.die(new Error(`No plugin named ${id} was loaded.`))
          : Effect.asVoid(
              Effect.mapError(
                decodeAgainst(entry.manifest.configSchema, config),
                createDecodeValidationError,
              ),
            );
      }),
  };
});

export class PluginHost extends Context.Service<PluginHost, Effect.Success<typeof make>>()(
  "hercule/controller/plugins/PluginHost",
) {}

/**
 * Provides the connections domain's `ActivePlugins` service from the plugin
 * host. The interface is declared in the connections domain, so the
 * connections domain does not import this one.
 */
const ActivePluginsLayer: Layer.Layer<ActivePlugins, never, PluginHost> = Layer.effect(
  ActivePlugins,
)(
  Effect.map(PluginHost, (host) => ({
    isActive: (pluginId: string) => host.isActive(pluginId),
  })),
);

/**
 * Provides the plugins domain's `PluginIntake` service: a plugin's declared
 * kinds from the host, with the user's choices for the plugin on top. The
 * interface is declared in the intake settings domain, so the connections
 * domain does not import this one.
 */
const PluginIntakeLayer: Layer.Layer<PluginIntake, never, SqlClient.SqlClient | PluginHost> =
  Layer.effect(PluginIntake)(
    Effect.gen(function* () {
      const host = yield* PluginHost;
      const repository = yield* pluginRepository;
      const read = (pluginId: string) =>
        Effect.gen(function* () {
          const { intake } = yield* Effect.catchTag(
            repository.state(pluginId),
            "SchemaError",
            Effect.die,
          );
          return yield* host.readPluginIntakeSettings(pluginId, intake);
        });
      return {
        read,
        readBeforeWrite: (pluginId: string) =>
          Effect.gen(function* () {
            if (!(yield* host.isRegistered(pluginId))) {
              return yield* Effect.fail(createPluginNotLoadedError(pluginId));
            }
            return yield* read(pluginId);
          }),
      };
    }),
  );

/**
 * Provides the plugin host, the ingest loops it closes when a plugin stops,
 * the connections domain's view of which plugins are running, and the
 * `PluginIntake` service that reads from the host. The ingest loops need an
 * Ingest Executor, which the controller daemon provides.
 */
export const PluginHostLayer: Layer.Layer<
  PluginHost | IngestLoops | ActivePlugins | PluginIntake,
  never,
  | SqlClient.SqlClient
  | Secrets
  | AuditLog
  | Notifier
  | ConnectionTypes
  | IngestExecutor
  | OpenSignals
  | EntityObservations
  | PromotionState
> = Layer.mergeAll(ActivePluginsLayer, PluginIntakeLayer).pipe(
  Layer.provideMerge(Layer.effect(PluginHost)(make).pipe(Layer.provideMerge(IngestLoopsLayer))),
);

/**
 * Provides the connections domain's `PluginConfigs` service, which reads a
 * plugin's stored config. The plugins domain owns the table, so it provides
 * the service. The interface is declared in the connections domain, so the
 * connections domain does not import this one.
 */
export const PluginConfigsLayer: Layer.Layer<PluginConfigs, never, SqlClient.SqlClient> =
  Layer.effect(PluginConfigs)(
    Effect.map(pluginRepository, (repository) => ({
      of: (id: string) =>
        Effect.map(
          Effect.catchTag(repository.state(id), "SchemaError", Effect.die),
          (state) => state.config,
        ),
    })),
  );

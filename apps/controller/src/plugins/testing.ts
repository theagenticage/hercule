/**
 * Test helpers shared by every plugin test: a running host and a configurable
 * fixture plugin. When each file had its own copy, the copies drifted apart,
 * and a reader had to check what each file had changed.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer, Option, Schema } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  HOST_API,
  PluginError,
  registerConnectionType,
  registerEventSource,
  registerMcpServer,
  registerWorkflowAction,
  type ActionContext,
  type ActivationContext,
  type Deactivate,
  type EntityLookup,
  type AuthError,
  type EntityKindDeclaration,
  type EventSourceContribution,
  type IngestConnection,
  type FeedDeclaration,
  type IngestContext,
  type McpServerContribution,
  type PollResult,
  type Plugin,
  type PluginCapability,
  type HarnessDefinition,
  type ProviderDefinition,
  type ProviderRegistrationOptions,
  type RegistrationHost,
  type WorkflowActionContribution,
} from "@hercule/plugin-host";
import { CurrentActor, type Actor } from "../actor";
import { buildHomePaths, HerculeHome } from "../config";
import { TestDatabase } from "../db/testing";
import { AuditLogLayer, PlatformEventsLayer } from "../events";
import { NotificationServiceTestLayer } from "../notifications/testing";
import { masterKeyLayer, SecretLayer, secretsLayer } from "../secrets";
import type { ConnectionStatus } from "@hercule/contract";
import { connectionRepository, ConnectionTypesLayer, type StoredConnection } from "../connections";
import { EntityObservationsLayer, IngestExecutorLayer, OpenSignalsLayer } from "../daemon/ingest";
import { nowIso, withTransaction } from "../db";
import { ServingPromotionStateLayer } from "../promotion/testing";
import { PluginConfigsLayer, PluginHostLayer, PluginsLayer } from "./index";
import { PluginObserver } from "./observer";

/**
 * Returns the plugin with every harness it registers declaring
 * `textGeneration: "unsupported"`, as the Antigravity harness does. Use it to
 * make a plugin from a shared fixture set unable to make text generations
 * without rebuilding that fixture.
 */
export const declareNoTextGeneration = (plugin: Plugin): Plugin => ({
  ...plugin,
  register: (host) => {
    const harnesses = host.harnesses;
    if (harnesses === undefined) return plugin.register(host);
    return plugin.register({
      ...host,
      harnesses: {
        ...harnesses,
        register: (definition) =>
          harnesses.register({
            ...definition,
            declared: { ...definition.declared, textGeneration: "unsupported" },
          }),
      },
    });
  },
});

/**
 * Builds a harness definition that supports everything natively and, unless
 * `runs` says otherwise, runs no provider. `declared` replaces the capabilities
 * it names, for a harness that lacks one.
 */
export const buildHarnessDefinition = (
  id: string,
  runs: HarnessDefinition["runs"] = [],
  declared: Partial<HarnessDefinition["declared"]> = {},
): HarnessDefinition => ({
  id,
  displayName: `Harness ${id}`,
  binaryName: "harness",
  releaseSource: { kind: "npm", package: "harness" },
  declared: {
    steering: "native",
    fork: "native",
    modelSwitch: "in-session",
    accessModes: {
      "approval-required": "native",
      "auto-accept-edits": "native",
      auto: "native",
      "full-access": "native",
    },
    mcpPassthrough: "native",
    disallowedTools: "native",
    structuredOutput: "supported",
    textGeneration: "supported",
    autoCompactTokenLimit: "native",
    ...declared,
  },
  runs,
});

/**
 * Builds a provider definition with one `api-key` account kind, entered as a
 * single `apiKey` field and a key check, that runs in the harnesses named by
 * `harnesses` (qualified ids). The first of them is the provider's default
 * harness.
 */
export const buildProviderDefinition = (
  id: string,
  harnesses: ReadonlyArray<string> = ["alpha/alpha"],
): ProviderDefinition => ({
  id,
  displayName: `Provider ${id}`,
  kinds: [
    {
      id: "api-key",
      title: "API key",
      description: `A key for provider ${id}.`,
      setup: [{ kind: "credentials", fields: [{ name: "apiKey", label: "API key" }] }],
      harnesses,
      keyCheck: {
        url: "https://api.example.com/v1/models",
        headers: { authorization: "Bearer {apiKey}" },
      },
    },
  ],
  defaultHarnessId: harnesses[0] ?? "alpha/alpha",
  catalogSource: { kind: "harness-probe", harnessId: harnesses[0] ?? "alpha/alpha" },
  defaultSelection: "current-models",
});

/**
 * Builds a plugin that registers the given harnesses and, for each one, a
 * provider of its own with one account kind (`subscription`, signed in on each
 * machine) that only that harness runs. A test controller can then give every
 * harness one account that runs in it, as a real controller has an account for
 * each harness a user can sign in to. A harness that already lists what it
 * runs keeps its own `runs`.
 */
export const buildPluginWithProviderPerHarness = (
  pluginId: string,
  definitions: ReadonlyArray<HarnessDefinition>,
): Plugin =>
  createPluginFixture({
    id: pluginId,
    capabilities: ["harnesses", "providers"],
    definitions: definitions.map((definition) => ({
      ...definition,
      runs:
        definition.runs.length > 0
          ? definition.runs
          : [
              {
                providerId: `${pluginId}/${definition.id}`,
                kinds: [{ kind: SUBSCRIPTION_KIND, modelArgument: "{model}" }],
                models: "all",
              },
            ],
    })),
    providers: definitions.map((definition) => ({
      id: definition.id,
      displayName: `Provider ${definition.id}`,
      kinds: [
        {
          id: SUBSCRIPTION_KIND,
          title: "Subscription",
          description: "A plan signed in on each machine.",
          setup: [{ kind: "harness-login", method: "sign-in" }],
          harnesses: [`${pluginId}/${definition.id}`],
        },
      ],
      defaultHarnessId: `${pluginId}/${definition.id}`,
      catalogSource: { kind: "harness-probe", harnessId: `${pluginId}/${definition.id}` },
      defaultSelection: "current-models",
    })),
  }).plugin;

const SUBSCRIPTION_KIND = "subscription";

/**
 * Provides a `HerculeHome` in a new temporary folder, which is deleted when the
 * scope of the layer closes. Each build of the layer gets its own folder.
 */
const TemporaryHomeLayer = Layer.effect(
  HerculeHome,
  Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "hercule-plugins-"))),
    (home) => Effect.sync(() => rmSync(home, { recursive: true, force: true })),
  ).pipe(Effect.map((home) => buildHomePaths(home, join(home, "data")))),
);

/**
 * Builds the real plugin services on a temporary database file, including a real
 * master key file, with a `PluginObserver` that does nothing. A plugin's
 * secrets are rows in the secrets table, so the encryption is part of what
 * is tested.
 *
 * The folder with the key file is deleted when the scope of the layer closes.
 */
export const buildPluginStack = () =>
  PluginsLayer.pipe(
    // This stack stores no workflows, so no one listens to a status change.
    Layer.provide(Layer.succeed(PluginObserver)({ pluginStatusChanged: () => Effect.void })),
    Layer.provideMerge(
      PluginHostLayer.pipe(
        Layer.provide(IngestExecutorLayer),
        // Merged, so a test can build an ingest context of its own.
        Layer.provideMerge(OpenSignalsLayer),
        // The ingest records Task facts, which are Platform Events. Only the
        // ingest gets the writer: a service of its own in the stack's output
        // changes how the layers above it are built.
        Layer.provideMerge(EntityObservationsLayer.pipe(Layer.provide(PlatformEventsLayer))),
      ),
    ),
    Layer.provideMerge(ConnectionTypesLayer),
    Layer.provideMerge(PluginConfigsLayer),
    Layer.provideMerge(SecretLayer),
    Layer.provideMerge(secretsLayer.pipe(Layer.provide(masterKeyLayer("file")))),
    Layer.provideMerge(NotificationServiceTestLayer),
    Layer.provideMerge(AuditLogLayer),
    Layer.provideMerge(ServingPromotionStateLayer),
    Layer.provideMerge(TestDatabase),
    Layer.provideMerge(TemporaryHomeLayer),
  );

/** The actor every call runs as, the same as a request through the API. */
export const USER: Actor = {
  _tag: "user",
  userId: "0199f0b7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199f0b7-0001-7000-8000-000000000000", tokenHash: "x" },
};

/** Runs an effect as `USER`. */
export const asUser = Effect.provideService(CurrentActor, USER);

export interface Fixture {
  readonly plugin: Plugin;
  /** The `activate` and `deactivate` calls, in the order the plugin received them. */
  readonly calls: Array<string>;
  readonly contexts: Array<ActivationContext>;
  readonly hosts: Array<RegistrationHost>;
  /** Whether an instance the plugin started is still up. */
  running: () => boolean;
}

/**
 * Creates a fixture plugin that behaves as the options say, and records every
 * call it receives. By default the plugin starts and stays up, so a test sets
 * only the options it varies.
 */
export const createPluginFixture = (options: {
  readonly id: string;
  readonly hostApi?: number;
  readonly capabilities?: ReadonlyArray<PluginCapability>;
  readonly configSchema?: Schema.Top;
  /** The harnesses to register, in order. By default, one harness named after the plugin. */
  readonly definitions?: ReadonlyArray<HarnessDefinition>;
  /** The providers to register, in order. By default, none. */
  readonly providers?: ReadonlyArray<ProviderDefinition>;
  /** What the plugin passes beside each provider it registers. By default, nothing. */
  readonly providerOptions?: ProviderRegistrationOptions;
  /** A message to fail `register` with, after registering, where a plugin's own work would go. */
  readonly registerFails?: string;
  /** How many `activate` calls fail before the first one that succeeds. */
  readonly activateFailures?: number;
  /** The message the returned deactivate fails with, when it fails. */
  readonly deactivateFails?: string;
  /** Whether the returned deactivate never returns, like a plugin stuck on a lock. */
  readonly deactivateHangs?: boolean;
  /** Whether `activate` never returns, like a plugin waiting on a network connection. */
  readonly activateHangs?: boolean;
  /** Whether the hooks yield, so a second caller can interleave with them. */
  readonly slow?: boolean;
  /** A hook that misbehaves in a way the options above cannot express. */
  readonly register?: Plugin["register"];
}): Fixture => {
  const calls: Array<string> = [];
  const contexts: Array<ActivationContext> = [];
  const hosts: Array<RegistrationHost> = [];
  const definitions = options.definitions ?? [buildHarnessDefinition(options.id)];
  let remainingFailures = options.activateFailures ?? 0;
  let up = false;
  const pause = options.slow === true ? Effect.yieldNow : Effect.void;

  const plugin: Plugin = {
    manifest: {
      id: options.id,
      displayName: `Plugin ${options.id}`,
      hostApi: options.hostApi ?? HOST_API,
      capabilities: options.capabilities ?? ["harnesses"],
      configSchema: options.configSchema ?? Schema.Struct({}),
    },
    register:
      options.register ??
      ((host) =>
        Effect.gen(function* () {
          hosts.push(host);
          for (const definition of definitions) {
            if (host.harnesses !== undefined) yield* host.harnesses.register(definition);
          }
          for (const definition of options.providers ?? []) {
            if (host.providers !== undefined)
              yield* host.providers.register(definition, options.providerOptions);
          }
          if (options.registerFails !== undefined) {
            return yield* Effect.fail(new PluginError({ message: options.registerFails }));
          }
        })),
    activate: (ctx) =>
      Effect.suspend(() => {
        calls.push("activate");
        contexts.push(ctx);
        if (options.activateHangs === true) return Effect.never;
        if (remainingFailures > 0) {
          remainingFailures -= 1;
          return Effect.fail(new PluginError({ message: `${options.id} could not start` }));
        }
        up = true;
        return Effect.as(
          pause,
          Effect.suspend(() => {
            calls.push("deactivate");
            if (options.deactivateHangs === true) return Effect.never;
            if (options.deactivateFails !== undefined) {
              return Effect.fail(new PluginError({ message: options.deactivateFails }));
            }
            up = false;
            return pause;
          }),
        );
      }),
  };

  return { plugin, calls, contexts, hosts, running: () => up };
};

/** The workflow action that `notesPlugin` declares, with its unqualified id. */
export const NOTE_APPEND_ACTION: WorkflowActionContribution = {
  id: "note.append",
  displayName: "Append a note",
  description: "Appends one line of text to the notes of the run.",
  input: Schema.Struct({ text: Schema.String, pinned: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ noteId: Schema.String }),
  execute: () => Effect.succeed({ noteId: "note-1" }),
};

/** The qualified id a step uses to call `NOTE_APPEND_ACTION`: the host prefixes the plugin id. */
export const NOTE_APPEND_ACTION_ID = "notes/note.append";

/** Builds a plugin that declares one workflow action and does nothing else. */
export const buildActionPlugin = (id: string, action: WorkflowActionContribution): Plugin => ({
  manifest: {
    id,
    displayName: `Plugin ${id}`,
    hostApi: HOST_API,
    capabilities: ["workflow-actions"],
    configSchema: Schema.Struct({}),
  },
  register: (host) => registerWorkflowAction(host, action),
  activate: () => Effect.succeed(Effect.void),
});

/** Where a test plugin's MCP server is reached: the endpoint, and the origin the plugin declares for it. */
export interface DeskUpstream {
  readonly url: string;
  readonly origin: string;
}

const UNREACHABLE_DESK_UPSTREAM: DeskUpstream = {
  url: "https://mcp.desk.example/mcp",
  origin: "https://mcp.desk.example",
};

/**
 * The MCP server of `buildMcpServerPlugin`, with the Connection type
 * `<plugin id>/desk`. Its requests carry the Connection's token, a pasted
 * `token` or an OAuth `accessToken`, as a Bearer `Authorization` header.
 */
export const buildDeskMcpServer = (
  pluginId: string,
  upstream: DeskUpstream = UNREACHABLE_DESK_UPSTREAM,
): McpServerContribution => ({
  id: "desk",
  displayName: "Desk",
  description: "Read and update Desk tickets.",
  connectionType: `${pluginId}/desk`,
  origin: upstream.origin,
  buildUpstreamRequest: ({ credentials }) => ({
    url: upstream.url,
    headers: {
      Authorization: `Bearer ${credentials["token"] ?? credentials["accessToken"] ?? ""}`,
    },
  }),
});

/**
 * Builds a plugin, named after its id (`acme` is "Acme"), that registers the
 * Connection type `desk` and one MCP server, the server first when
 * `serverFirst` is true. The server is `buildDeskMcpServer` unless `server`
 * replaces it, and `registerType: false` leaves the Connection type out. The
 * manifest requests `connections` and `mcp-servers` unless `capabilities`
 * replaces them.
 *
 * The Connection holds a pasted `token`, or, when `deviceProviderUrl` is
 * given, OAuth tokens that refresh at that provider. Every Connection is of
 * the account `desk-1` unless `accountIsToken` makes the token the account.
 */
export const buildMcpServerPlugin = (
  id: string,
  options: {
    readonly server?: McpServerContribution;
    readonly serverFirst?: boolean;
    readonly registerType?: boolean;
    readonly capabilities?: ReadonlyArray<PluginCapability>;
    readonly deviceProviderUrl?: string;
    /** Makes the pasted `token` the external account's id, so each token is a new account. */
    readonly accountIsToken?: true;
  } = {},
): Plugin => ({
  manifest: {
    id,
    displayName: `${id.slice(0, 1).toUpperCase()}${id.slice(1)}`,
    hostApi: HOST_API,
    capabilities: options.capabilities ?? ["connections", "mcp-servers"],
    configSchema: Schema.Struct({}),
  },
  register: (host) => {
    const providerUrl = options.deviceProviderUrl;
    const registerType =
      options.registerType === false
        ? Effect.void
        : registerConnectionType(host, {
            type: "desk",
            displayName: "Desk",
            ...(providerUrl === undefined
              ? {
                  setup: [
                    {
                      kind: "credentials",
                      fields: [{ name: "token", label: "Token", secret: true }],
                    },
                  ],
                }
              : {
                  setup: [{ kind: "device" }],
                  device: {
                    clientId: "desk-client",
                    deviceCodeUrl: `${providerUrl}/device/code`,
                    tokenUrl: `${providerUrl}/token`,
                    scopes: [],
                  },
                }),
            validate: (credentials) =>
              Effect.succeed({
                displayName: "Desk",
                accountId:
                  options.accountIsToken === true ? (credentials["token"] ?? "desk-1") : "desk-1",
              }),
          });
    const server = registerMcpServer(host, options.server ?? buildDeskMcpServer(id));
    return options.serverFirst === true
      ? Effect.andThen(server, registerType)
      : Effect.andThen(registerType, server);
  },
  activate: () => Effect.succeed(Effect.void),
});

/** A plugin with the id `notes` that declares `NOTE_APPEND_ACTION`, for tests of action steps. */
export const notesPlugin: Plugin = buildActionPlugin("notes", NOTE_APPEND_ACTION);

/** The qualified Connection type that `buildForgePlugin` declares. */
export const FORGE_CONNECTION_TYPE = "forge/forge";

/** The qualified id a step uses to call the review action of `buildForgePlugin`. */
export const FORGE_REVIEW_ACTION_ID = "forge/pr.review";

/** The verdicts the forge review action accepts, as a GitHub review does. */
export const FORGE_REVIEW_VERDICTS = ["approve", "request-changes", "comment"] as const;

/** The forge plugin, and every `ActionContext` its review action was called with. */
export interface ForgePlugin {
  readonly plugin: Plugin;
  readonly contexts: ReadonlyArray<ActionContext>;
  /** The decoded input of every call, in the same order as `contexts`. */
  readonly inputs: ReadonlyArray<unknown>;
}

/**
 * Builds a plugin with the id `forge`, for tests of an action that acts
 * through a Connection. It declares:
 *
 * - the Connection type `forge/forge`, set up by pasting a `token`, or
 *   through a redirect flow when `tokenUrl` is given. The redirect flow lets
 *   a test give a Connection a token set whose refresh goes to `tokenUrl`;
 * - the workflow action `forge/pr.review`, which acts through a `forge/forge`
 *   Connection, takes a `verdict` from a fixed list, and records the context
 *   and input of every call.
 *
 * The plugin config accepts `clientId`, which a refresh needs. When
 * `reviewHeldUntil` is given, every review records its call and then waits
 * for that promise before it returns, so a test can act while one runs.
 * `reviewOutcome` replaces the review's outcome line, which is
 * "Reviewed: <verdict>" by default. `describeFailure` makes the review's
 * `describe` throw, or return only blank text.
 */
export const buildForgePlugin = (
  options: {
    readonly tokenUrl?: string;
    readonly reviewHeldUntil?: Promise<void>;
    readonly reviewOutcome?: string;
    /** Makes the review action's `describe` throw, or return only blank text, as a plugin bug would. */
    readonly describeFailure?: "throws" | "blank";
  } = {},
): ForgePlugin => {
  const contexts: Array<ActionContext> = [];
  const inputs: Array<unknown> = [];
  const { tokenUrl, reviewHeldUntil, reviewOutcome, describeFailure } = options;
  const plugin: Plugin = {
    manifest: {
      id: "forge",
      displayName: "Forge",
      hostApi: HOST_API,
      capabilities: ["connections", "workflow-actions"],
      configSchema: Schema.Struct({ clientId: Schema.optionalKey(Schema.String) }),
    },
    register: (host) =>
      Effect.andThen(
        registerConnectionType(host, {
          type: "forge",
          displayName: "Forge",
          setup: [
            { kind: "credentials", fields: [{ name: "token", label: "Token", secret: true }] },
            ...(tokenUrl === undefined ? [] : [{ kind: "oauth" as const }]),
          ],
          ...(tokenUrl === undefined
            ? {}
            : { oauth: { authorizationUrl: tokenUrl, tokenUrl, scopes: ["repo"] } }),
          validate: () => Effect.succeed({ displayName: "octocat", accountId: "1" }),
        }),
        registerWorkflowAction(host, {
          id: "pr.review",
          displayName: "Review a pull request",
          description: "Submits a review with a verdict on a pull request.",
          connection: { type: FORGE_CONNECTION_TYPE },
          input: Schema.Struct({
            verdict: Schema.Literals(FORGE_REVIEW_VERDICTS),
            body: Schema.optionalKey(Schema.String),
          }),
          output: Schema.Struct({ reviewed: Schema.Boolean }),
          usableIn: ["workflow.step", "signal.answer"],
          describe: (input) => {
            if (describeFailure === "throws") throw new Error("describe failed");
            if (describeFailure === "blank") return [{ kind: "text", text: " " }];
            return [
              { kind: "text", text: "Submit a " },
              { kind: "marked", text: String((input as { verdict?: unknown }).verdict) },
              { kind: "text", text: " review" },
            ];
          },
          outcome: (input) =>
            reviewOutcome ?? `Reviewed: ${String((input as { verdict?: unknown }).verdict)}`,
          execute: (input, context) =>
            Effect.sync(() => {
              contexts.push(context);
              inputs.push(input);
            }).pipe(
              Effect.andThen(
                reviewHeldUntil === undefined ? Effect.void : Effect.promise(() => reviewHeldUntil),
              ),
              Effect.as({ reviewed: true }),
            ),
        }),
      ),
    activate: () => Effect.succeed(Effect.void),
  };
  return { plugin, contexts, inputs };
};

/**
 * An event source's `open` whose handle polls nothing and closes at once, for
 * a test about anything but ingest.
 */
export const IDLE_INGEST_OPEN: EventSourceContribution["open"] = () =>
  Effect.succeed({ poll: () => Effect.succeed({}), close: Effect.void });

/** The one feed of a source whose handle is `IDLE_INGEST_OPEN`'s: a source must declare one. */
export const IDLE_FEEDS: Record<string, FeedDeclaration> = {
  idle: { defaultIntervalSeconds: 3600 },
};

/** The plugin id, Connection type and event kind of `createEventSourceFixture`'s plugin. */
export const EVENT_SOURCE_FIXTURE = {
  pluginId: "acme",
  connectionType: "acme/acme",
  kind: "acme.thing.done",
} as const;

export interface EventSourceFixture {
  readonly plugin: Plugin;
  /**
   * What the source was asked to do, in order: `open`, `poll <feed>` when a
   * poll starts, `polled <feed>` when it ends, and `close`.
   */
  readonly calls: Array<string>;
  /** The `IngestConnection` and `IngestContext` of every open, in order. */
  readonly opened: Array<{
    readonly connection: IngestConnection;
    readonly context: IngestContext;
  }>;
  /** Decides how each open ends. By default it succeeds. A test replaces it to make opens fail. */
  open: () => Effect.Effect<void, AuthError | PluginError>;
  /** Decides how each poll ends. By default it succeeds with no hint. */
  poll: (feed: string) => Effect.Effect<PollResult, AuthError | PluginError>;
  /** Decides how each close ends. By default it returns at once. */
  close: () => Effect.Effect<void>;
  /** Returns the most polls that were running at one time. */
  readonly countMostPollsAtOnce: () => number;
}

/**
 * Creates a plugin with one Connection type, `acme/acme`, and one event source
 * for it that emits `acme.thing.done`. The source records every call, and a
 * test decides how each open and poll ends by replacing `open` and `poll`.
 */
export const createEventSourceFixture = (
  options: {
    readonly feeds?: Record<string, FeedDeclaration>;
    readonly capabilities?: ReadonlyArray<PluginCapability>;
    /** The External Entity kinds the source declares. The manifest needs the `entities` capability then. */
    readonly entityKinds?: ReadonlyArray<EntityKindDeclaration>;
    /** Gives the Connection type a device flow whose token endpoint is at this base address, so its tokens can be refreshed. */
    readonly deviceProviderUrl?: string;
  } = {},
): EventSourceFixture => {
  let running = 0;
  let most = 0;
  const fixture: EventSourceFixture = {
    calls: [],
    opened: [],
    open: () => Effect.void,
    poll: () => Effect.succeed({}),
    close: () => Effect.void,
    countMostPollsAtOnce: () => most,
    plugin: {
      manifest: {
        id: EVENT_SOURCE_FIXTURE.pluginId,
        displayName: "Acme",
        hostApi: HOST_API,
        capabilities: options.capabilities ?? ["connections", "event-sources", "events"],
        configSchema: Schema.Struct({}),
      },
      register: (host) =>
        Effect.andThen(
          registerConnectionType(host, {
            type: "acme",
            displayName: "Acme",
            ...(options.deviceProviderUrl === undefined
              ? { setup: [] }
              : {
                  setup: [{ kind: "device" as const }],
                  device: {
                    clientId: "acme-client",
                    deviceCodeUrl: `${options.deviceProviderUrl}/device/code`,
                    tokenUrl: `${options.deviceProviderUrl}/token`,
                    scopes: [],
                  },
                }),
            configSchema: Schema.Struct({ project: Schema.optionalKey(Schema.String) }),
            validate: () => Effect.succeed({ displayName: "Acme", accountId: "acme-1" }),
          }),
          registerEventSource(host, {
            id: "acme",
            connectionType: EVENT_SOURCE_FIXTURE.connectionType,
            feeds: options.feeds ?? { notifications: { defaultIntervalSeconds: 60 } },
            ...(options.entityKinds === undefined ? {} : { entityKinds: options.entityKinds }),
            kinds: {
              [EVENT_SOURCE_FIXTURE.kind]: {
                description: "Something was done in Acme.",
                schema: Schema.Struct({ title: Schema.String }),
                availableToTriage: true,
              },
            },
            open: (connection, context) =>
              Effect.suspend(() => {
                fixture.calls.push("open");
                fixture.opened.push({ connection, context });
                return Effect.as(fixture.open(), {
                  poll: (feed: string) =>
                    Effect.suspend(() => {
                      fixture.calls.push(`poll ${feed}`);
                      running += 1;
                      most = Math.max(most, running);
                      return fixture.poll(feed);
                    }).pipe(
                      Effect.ensuring(
                        Effect.sync(() => {
                          running -= 1;
                          fixture.calls.push(`polled ${feed}`);
                        }),
                      ),
                    ),
                  close: Effect.suspend(() => {
                    fixture.calls.push("close");
                    return fixture.close();
                  }),
                });
              }),
          }),
        ),
      activate: () => Effect.succeed(Effect.void),
    },
  };
  return fixture;
};

/**
 * Inserts a `connected` Connection of the fixture's type, with the label and
 * feed intervals given, and returns it as the repository reads it back.
 */
export const insertFixtureConnection = (
  options: {
    readonly label?: string;
    readonly feedIntervals?: Readonly<Record<string, number>>;
  } = {},
): Effect.Effect<StoredConnection, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const connections = yield* connectionRepository;
    const at = yield* nowIso;
    return yield* withTransaction(
      sql,
      Effect.gen(function* () {
        const inserted = yield* connections.insert({
          pluginId: EVENT_SOURCE_FIXTURE.pluginId,
          type: EVENT_SOURCE_FIXTURE.connectionType,
          label: options.label ?? "work",
          displayName: "Acme",
          accountId: "acme-1",
          labels: [],
          config: {},
          at,
        });
        if (options.feedIntervals !== undefined) {
          yield* connections.update(inserted.id, { feedIntervals: options.feedIntervals }, at);
        }
        return Option.getOrThrow(yield* connections.one(inserted.id));
      }),
    );
  });

/**
 * Builds a plugin with one Connection type, and one event source with
 * `lookup` and the entity kind `ticket` (refs `tracker:ticket:`). `deactivate`
 * runs when the plugin stops; by default it returns at once.
 */
export const buildLookupPlugin = (
  id: string,
  lookup: EntityLookup | undefined,
  deactivate: Deactivate = Effect.void,
): Plugin => ({
  manifest: {
    id,
    displayName: id,
    hostApi: HOST_API,
    capabilities: ["connections", "event-sources", "events", "entities"],
    configSchema: Schema.Struct({}),
  },
  register: (host) =>
    Effect.andThen(
      registerConnectionType(host, {
        type: id,
        displayName: id,
        setup: [],
        validate: () => Effect.succeed({ displayName: id, accountId: id }),
      }),
      registerEventSource(host, {
        id,
        connectionType: `${id}/${id}`,
        feeds: IDLE_FEEDS,
        kinds: {
          [`${id}.thing.done`]: {
            description: "Something was done.",
            schema: Schema.Struct({ title: Schema.String }),
            availableToTriage: true,
          },
        },
        entityKinds: [
          {
            word: "ticket",
            noun: "Ticket",
            refPrefix: "tracker:ticket:",
            pace: "slow",
            patience: 48,
            identifier: "{key}",
            person: null,
            owner: null,
            status: null,
            facts: [],
            reasons: {},
          },
        ],
        ...(lookup === undefined ? {} : { entityLookup: lookup }),
        open: IDLE_INGEST_OPEN,
      }),
    ),
  activate: () => Effect.succeed(deactivate),
});

/** Inserts a Connection of `buildLookupPlugin`'s plugin `pluginId`, named by `accountId`, created at the `order`th second. */
export const insertLookupConnection = (
  pluginId: string,
  accountId: string,
  order: number,
  status: ConnectionStatus = "connected",
): Effect.Effect<StoredConnection, never, SqlClient.SqlClient> =>
  Effect.orDie(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const connections = yield* connectionRepository;
      const at = new Date(Date.UTC(2026, 0, 1, 0, 0, order)).toISOString();
      return yield* withTransaction(
        sql,
        Effect.gen(function* () {
          const inserted = yield* connections.insert({
            pluginId,
            type: `${pluginId}/${pluginId}`,
            label: accountId,
            displayName: accountId,
            accountId,
            labels: [],
            config: {},
            at,
          });
          if (status !== "connected") yield* connections.update(inserted.id, { status }, at);
          return inserted;
        }),
      );
    }),
  );

/**
 * The plugin id, Connection type, event kinds and signal kinds of
 * `createIntakeFixture`'s plugin. `opened` is available to triage by default
 * and `labeled` is not. Both signal kinds start on.
 */
export const INTAKE_FIXTURE = {
  pluginId: "intaked",
  connectionType: "intaked/intaked",
  opened: "intaked.opened",
  labeled: "intaked.labeled",
  asked: "intaked/asked",
  mentioned: "intaked/mentioned",
} as const;

/** One of the fixture's signal kinds. The rule never raises, because these tests read only the settings. */
const buildIntakeSignalKind = (word: string, label: string) => ({
  word,
  label,
  description: `${label}, as the fixture describes it.`,
  noun: word,
  asks: true,
  from: [INTAKE_FIXTURE.opened],
  rule: '"no"',
  guidance: "Never raised.",
  threadRef: '"thread"',
  namesYou: true,
  priority: "high" as const,
  matchFields: [{ name: "title", label: "Title", path: "event.payload.title" }],
  ends: [],
  build: () => Effect.fail(new PluginError({ message: "The fixture builds no signals" })),
});

/**
 * Creates a plugin that declares what Intake settings are about: a Connection
 * type, an event source with two event kinds, one available to triage by
 * default and one not, and two signal kinds. `calls` records every `activate`
 * and `deactivate`, so a test can check that a settings change never restarts
 * the plugin.
 */
export const createIntakeFixture = (): {
  readonly plugin: Plugin;
  readonly calls: Array<string>;
} => {
  const calls: Array<string> = [];
  const plugin: Plugin = {
    manifest: {
      id: INTAKE_FIXTURE.pluginId,
      displayName: "Intaked",
      hostApi: HOST_API,
      capabilities: ["connections", "event-sources", "events"],
      configSchema: Schema.Struct({}),
    },
    register: (host) =>
      Effect.andThen(
        registerConnectionType(host, {
          type: "intaked",
          displayName: "Intaked",
          setup: [
            { kind: "credentials", fields: [{ name: "token", label: "Token", secret: true }] },
          ],
          validate: (credentials: Record<string, string>) =>
            Effect.succeed({
              displayName: "Intaked",
              accountId: credentials["token"] ?? "intaked-1",
            }),
        }),
        registerEventSource(host, {
          id: "intaked",
          connectionType: INTAKE_FIXTURE.connectionType,
          feeds: IDLE_FEEDS,
          open: IDLE_INGEST_OPEN,
          kinds: {
            [INTAKE_FIXTURE.opened]: {
              description: "Something was opened.",
              schema: Schema.Struct({ title: Schema.String }),
              availableToTriage: true,
            },
            [INTAKE_FIXTURE.labeled]: {
              description: "Something was labeled.",
              schema: Schema.Struct({ title: Schema.String }),
              availableToTriage: false,
            },
          },
          signalKinds: [
            buildIntakeSignalKind("asked", "Asked"),
            buildIntakeSignalKind("mentioned", "Mentioned"),
          ],
        }),
      ),
    activate: () =>
      Effect.sync(() => {
        calls.push("activate");
        return Effect.sync(() => {
          calls.push("deactivate");
        });
      }),
  };
  return { plugin, calls };
};

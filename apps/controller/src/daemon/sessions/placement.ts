/**
 * Placing a session: deciding what it runs under, which runner hosts it, and
 * which workspace it works in.
 *
 * All of that is decided before any row exists. Then the session, its first
 * input, its audit entry and its workspace are written in one transaction.
 * The runner is told about the workspace only after that commit.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  lintOutputSchema,
  OutputSchema,
  readForkHarnessIds,
  type AccessMode,
  type ModelSelection,
  type SessionSpec,
  type WorkspaceProvision,
  type WorkspaceStepKey,
} from "@hercule/protocol";
import {
  ACCESS_MODE_CHAIN,
  appendPromptContext,
  createForbiddenError,
  Id,
  createInvalidStateError,
  createNotFoundError,
  findNearestSupportedAccessMode,
  flattenToOneLine,
  MAX_PROMPT_LENGTH,
  MEMORY_CORE,
  refuseEmptyPrompt,
  SESSION_CONTINUE_FIELDS,
  SessionSpawnInput,
  createValidationError,
  createDecodeValidationError,
  InvalidState,
  type Conflict,
  type EntityContextReference,
  type Forbidden,
  type NotFound,
  type Session,
  type SpawnWorkspace,
  type Unauthenticated,
  type Validation,
} from "@hercule/contract";
import { agentRepository, type StoredAgent } from "../../agents";
import {
  CurrentActor,
  requireGrant,
  type Actor,
  type SessionActor,
  type UserActor,
} from "../../actor";
import { mintUuid, nowIso, uuidToString, withTransaction } from "../../db";
import { ExternalEntityService } from "../../external-entities";
import { mcpServerListRule, requireMcpManage } from "../../mcp-servers";
import { memoryRepository, renderSessionMemory } from "../../memory";
import { modelProfileRepository } from "../../model-profiles";
import { PermissionProfiles, type GrantsError, type PermissionProfile } from "../../permissions";
import { deriveCatalogJsonSchema, PluginHost, type RegisteredHarness } from "../../plugins";
import { projectRepository } from "../../projects";
import { PromotionState } from "../../promotion";
import {
  findRunnerRefusal,
  findModels,
  resolveExactModel,
  ProviderAccountRunners,
  providerAccountRepository,
  resolveProviderAccountHarness,
  type AccountRunners,
} from "../../provider-accounts";
import { resourceRepository } from "../../resources";
import {
  DRAINING,
  NO_SUCH_RUNNER,
  RETIRED,
  RunnerConnections,
  runnerRepository,
} from "../../runners";
import {
  buildAutoCompaction,
  buildContinuingSpec,
  buildConversationTimeouts,
  buildStepSessionTimeouts,
  readSessionOrFail,
  sessionRecordComposer,
  SessionService,
  sessionRepository,
  buildThreadAndAgentTimeouts,
  type StoredSession,
  validateOptions,
  dedupKeyRepository,
  type DedupOperation,
  type TaskSource,
  type TitleParts,
} from "../../sessions";
import { Settings, SettingsOperations, type SettingError } from "../../settings";
import { buildThreadBranch, WorkspaceService } from "../../workspaces";
import { TextGeneration } from "../../text-generation";
import { makeForkAfterCommit } from "./after-commit";
import { Dispatch } from "./dispatch";
import { resumable } from "./resuming";

const ContinueInput = Schema.Struct({ id: Id, ...SESSION_CONTINUE_FIELDS }).check(
  refuseEmptyPrompt,
);

type ContinueInput = Schema.Schema.Type<typeof ContinueInput>;

const decodeSpawn = Schema.decodeUnknownEffect(SessionSpawnInput);
const decodeContinue = Schema.decodeUnknownEffect(ContinueInput);

/**
 * How many characters of a Thread's first message go to the model that writes
 * its title. A title needs the gist, not the whole message, and a pasted log
 * would only make the call slower and dearer.
 */
const MAX_TITLE_INPUT_LENGTH = 4000;

/** What the model is told when it writes a Thread's title and role. */
const THREAD_TITLE_INSTRUCTIONS =
  "The input is the first message a user sent to a coding assistant. " +
  "Write a short title for the conversation it starts.\n" +
  "- Use at most 6 words.\n" +
  "- Write the title in the language of the message.\n" +
  "- Name the task or the topic. Do not address the assistant, and do not use quotes or a final period.\n" +
  "- Set needsRefinement to true when the message is too vague or too short to title well, " +
  'such as a greeting or "help me". Still write your best title.\n' +
  "- Set role to the job of the conversation in a word or two, " +
  'such as "migration", "fix", "feature", "review", "tests" or "API docs".\n' +
  "- Write the role in lowercase, unless it is a name, and in the language of the message. " +
  "Do not use quotes or a final period.\n" +
  "- Leave role empty when the message is too vague to name a job.";

/**
 * The answer the model gives for a Thread's title and role.
 *
 * `role` has no length limit here, like `title`. A `maxLength` may be outside
 * the strict JSON Schema subset every harness shares, and an answer that
 * misses the schema fails the whole call as `invalid-output`, which would lose
 * a good title over a long role. The service drops a role that is too long.
 */
const ThreadTitleAndRole = Schema.Struct({
  title: Schema.String,
  needsRefinement: Schema.Boolean,
  role: Schema.String,
});

/**
 * `ThreadTitleAndRole` as the JSON Schema a text generation sends to the
 * harness. It is derived once, when this module loads: it never changes, so a
 * schema that did not fit a request frame would fail every test that loads it.
 */
const THREAD_TITLE_AND_ROLE_OUTPUT_SCHEMA = Schema.decodeUnknownSync(OutputSchema)(
  deriveCatalogJsonSchema(ThreadTitleAndRole),
);

const decodeThreadTitleAndRole = Schema.decodeUnknownEffect(ThreadTitleAndRole);

const NO_SUCH_PROFILE = "no such permission profile";

const NO_SUCH_AGENT = "no such agent";

/**
 * The refusal of `session.continue` on a session that answers an assistant's
 * conversation. A fork would be a second session answering the same
 * conversation, outside its messages.
 */
const CONVERSATION_FORK_REFUSED =
  "forking a conversation's session is not supported; " +
  "to branch off, spawn a Thread with `session.spawn` and give it the context it needs";

/**
 * The error message for a spawn from an assistant. An assistant's sessions
 * are started by its conversation, never by a spawn.
 */
const ASSISTANT_SPAWN_REFUSED =
  "an assistant's sessions belong to its conversation; send it a message with conversation.send";

/** The error message when a session spawns from an Agent with more grants than the session has. */
const NOT_ITS_GRANTS =
  "a session may only spawn from an agent whose profile grants no more than its own; " +
  "spawn from an agent on a narrower profile, or let the user spawn this one";

/** The error message when a session asks for a more permissive access mode than the Agent's. */
const NOT_ITS_ACCESS_MODE =
  "a session may only spawn from an agent at or below the access mode the agent itself names; " +
  "send accessMode at or below the agent's, or leave it out";

/**
 * Fails with a validation error when a spawn from an Agent sets
 * `providerAccountId`, `harnessId` or `permissionProfileId`. Those fields
 * always come from the Agent: if a call could override them, it would open a
 * session the Agent never described.
 *
 * Every other per-spawn field may override the Agent's value, so no other
 * field is rejected for having a value. The access mode is an
 * override too. Which modes a caller may ask for depends on the actor, not on
 * the field, and `mayRunOn` below checks that.
 */
const refuseAgentOwnedFields = (spawn: SessionSpawnInput): Effect.Effect<void, Validation> => {
  for (const field of ["providerAccountId", "harnessId", "permissionProfileId"] as const) {
    if (spawn[field] !== undefined) {
      return Effect.fail(
        createValidationError([
          { path: [field], message: `${field} comes from the agent this session is spawned from` },
        ]),
      );
    }
  }
  return Effect.void;
};

const NO_SUCH_PROJECT_NAMED = "no such project";

/**
 * The error message when a spawn from an Agent gives a list of MCP Servers.
 * An Agent's session has an empty list until Agents can have one.
 */
const AGENT_MCP_SERVERS_REFUSED =
  "an agent's session cannot have MCP servers yet (#222); leave mcpServerIds out, or spawn a Thread without agentId";

/** The error message when a session starts a Thread on a new Task made from things. */
const NEW_TASK_IS_THE_USERS =
  "only the user may start a Thread on a new Task made from things, because taking things on is the user's own act; " +
  "ask the user to start it, or start the Thread without newTask";

/** The error message when a session without the `thread.start` grant starts a Thread. */
const START_THREAD_NEEDS_GRANT =
  "only the user, or a session that holds the thread.start grant, may start a Thread, " +
  "because a Thread may run at any access mode and, on the local runner, sees the user's own material; " +
  "ask for thread.start with a Permission Request, or send agentId to spawn from an Agent";

/** The error message when a session without the `thread.start` grant forks a Thread. */
const FORK_THREAD_NEEDS_GRANT =
  "only the user, or a session that holds the thread.start grant, may fork a Thread, " +
  "because the fork is a new Thread; " +
  "ask for thread.start with a Permission Request, or spawn from an Agent with agentId instead";

/**
 * The error message when a run or a plugin starts or forks a Thread. Unlike a
 * session, it has no permission profile, so there is nothing the user could
 * give `thread.start` on.
 */
const THREAD_NEEDS_A_PROFILE =
  "only the user, or a session that holds the thread.start grant, may start or fork a Thread, " +
  "and a run or a plugin has no permission profile to hold that grant; " +
  "send agentId to spawn from an Agent instead";

/** The error message when a session starts a Thread on a profile wider than its own. */
const THREAD_PROFILE_NOT_ITS_GRANTS =
  "a session may only start a Thread on a permission profile that grants no more than its own " +
  "(grants a Permission Request gave only this session do not count), " +
  "because a Thread on a wider profile would hand the session grants it does not have; " +
  "name a profile no wider than the session's own, or leave permissionProfileId out to use the session's own";

/** The error message when a session continues a session on a different permission profile. */
const NOT_ITS_PROFILE = "a session may only continue a session on its own permission profile";

/**
 * Added to a placement refusal when the spawn followed its calling session to
 * that session's runner, because the call itself named no runner and the
 * refusal would otherwise blame a runner the caller never chose.
 */
const FOLLOWED_CALLER =
  "the spawn runs on the calling session's runner because the call named none; " +
  "send runnerId to run it on another runner";

/**
 * Returns the workspace a session's spawn works in. The call's own workspace
 * wins. When the call names none, the spawn joins the calling session's
 * workspace if it runs on the caller's runner and the caller has a workspace,
 * because a session usually spawns another to work on the same files, such as
 * a reviewer. A spawn on another runner cannot reach those files, so it gets
 * no workspace unless the call asks for one.
 */
const chooseWorkspaceNextToCaller = (
  caller: StoredSession,
  call: SessionSpawnInput,
): SpawnWorkspace | undefined => {
  if (call.workspace !== undefined) return call.workspace;
  const onCallersRunner = call.runnerId === undefined || call.runnerId === caller.runnerId;
  if (caller.workspaceId === null || !onCallersRunner) return undefined;
  return { kind: "existing", workspaceId: caller.workspaceId };
};

/** The shipped profile a Thread takes when the user has not set `thread.profileId`. */
const DEFAULT_PROFILE = "unrestricted";

const DEFAULT_ACCESS_MODE: AccessMode = "approval-required";

/**
 * What a Thread takes when the call and the Agent set no value for a field.
 * A field is undefined when the source has no value for it.
 */
interface ThreadDefaults {
  readonly providerAccountId: string | undefined;
  /**
   * The harness to run in. It applies only to a session on
   * `providerAccountId`: a harness belongs to its account.
   */
  readonly harnessId: string | undefined;
  readonly model: string | undefined;
  /** The options that belong to `model`. */
  readonly options: ModelSelection["options"] | undefined;
  readonly accessMode: AccessMode | undefined;
  readonly permissionProfileId: string | undefined;
  readonly projectId: string | undefined;
  /** The GitHub Connection the Thread pushes as when its workspace names none. */
  readonly githubConnectionId: string | undefined;
}

/**
 * Checks whether the user or a session may start or fork a Thread: the user
 * always may, and a session may when its grants include `thread.start`.
 *
 * Run and plugin actors are refused before this check, with a message of
 * their own: they have no permission profile, so the user has nothing to give
 * them the grant on. That is also why `checkActorHoldsGrant` is not used
 * here: it lets a run pass every grant.
 */
const mayStartThread = (actor: UserActor | SessionActor): boolean =>
  actor._tag === "user" || actor.grants.includes("thread.start");

/** The errors both a spawn and a continue can fail with. */
type Refusal =
  | Unauthenticated
  | Forbidden
  | Validation
  | SqlError
  | InvalidState
  | SettingError
  | Schema.SchemaError;

/**
 * The errors of a spawn, which also reads permission profiles (a fork takes
 * its parent's profile) and, for a new Task made from things, refuses a thing
 * that is already on an active Task.
 */
type PlaceError = Refusal | GrantsError | Conflict;

/** The errors of a continue, which also fails when the parent session does not exist. */
type ContinueError = Refusal | NotFound;

/**
 * Everything needed to open one session on a runner, for both a spawn and a
 * continue.
 */
interface Placing {
  readonly permissionProfileId: string;
  /** The Agent the session was spawned from, or undefined for a Thread. */
  readonly agentId: string | undefined;
  /** The assistant's conversation the session answers, or undefined for any other session. */
  readonly conversationId: string | undefined;
  /** The workflow run's agent step the session runs, or undefined for any other session. */
  readonly step: WorkspaceStepKey | undefined;
  readonly runnerId: string;
  /** The qualified id of the harness the session runs in, resolved before the session is written. */
  readonly harnessId: string;
  readonly requestedAccessMode: AccessMode;
  readonly parentSessionId: string | undefined;
  /** The spec the runner receives. Its workspace id is filled in while placing. */
  readonly spec: SessionSpec;
  readonly prompt: string;
  /** The things a spawn told the agent about, stored on its first input; absent for none. */
  readonly context?: ReadonlyArray<EntityContextReference>;
  /** The ids of the prompt's images, from `attachment.create`, in order. */
  readonly attachments: ReadonlyArray<string>;
  /** The session's title, or undefined to take it from the prompt. */
  readonly title: string | undefined;
  /** The words and the first thing's title of a prompt with a context block; undefined when the prompt is all words. */
  readonly titleParts?: TitleParts | undefined;
  /** The session's role, or undefined for none. */
  readonly role: string | undefined;
  /**
   * The ids of the servers in the session's own list, checked or copied from a
   * list that was, in list order. Absent for a session that places with none.
   */
  readonly mcpServerIds?: ReadonlyArray<string>;
  readonly kind: "session.spawned" | "session.continued";
  /** The audit entry's payload, beyond the new session's id. */
  readonly payload: Readonly<Record<string, unknown>>;
  readonly projectId: string | undefined;
  /** How the session gets its Task; `SessionService.create` applies it. */
  readonly taskSource: TaskSource;
  /** The workspace the session asked for. When undefined, the spec's workspace is kept. */
  readonly workspace: SpawnWorkspace | undefined;
  /** The GitHub connection the session pushes as when its workspace names none. */
  readonly fallbackGithubConnectionId: string | undefined;
  /**
   * The branch the session's start switches a joined workspace's checkout
   * to, or undefined to take the branch from the workspace it opens. Only a
   * workflow run's first workspace step sets it.
   */
  readonly checkoutBranch: string | undefined;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* SessionService;
  const rows = yield* sessionRepository;
  const dedupKeys = yield* dedupKeyRepository;
  const agents = yield* agentRepository;
  const memory = yield* memoryRepository;
  const recordComposer = yield* sessionRecordComposer;
  const workspaces = yield* WorkspaceService;
  const resources = yield* resourceRepository;
  const projectRows = yield* projectRepository;
  const modelProfiles = yield* modelProfileRepository;
  const providerAccounts = yield* providerAccountRepository;
  const accountRunners = yield* ProviderAccountRunners;
  const host = yield* PluginHost;
  const runners = yield* runnerRepository;
  const connections = yield* RunnerConnections;
  const profiles = yield* PermissionProfiles;
  const settings = yield* Settings;
  const settingsOperations = yield* SettingsOperations;
  const mcpServerLists = yield* mcpServerListRule;
  const promotion = yield* PromotionState;
  const one = readSessionOrFail(rows);
  const resumableNativeSession = yield* resumable;
  const { dispatch } = yield* Dispatch;
  const textGeneration = yield* TextGeneration;
  const externalEntities = yield* ExternalEntityService;
  const forkAfterCommit = yield* makeForkAfterCommit;

  /** Resolves an account and a harness (`resolveProviderAccountHarness`) in this layer's context. */
  const resolveHarnessChoice = (providerAccountId: string, harnessId: string | undefined) =>
    resolveProviderAccountHarness(providerAccountId, harnessId).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(PluginHost, host),
    );

  /**
   * Starts writing a title and a role for a new Thread on a background fiber,
   * from its first message, and returns at once. The turn never waits for
   * them and never fails because of them: when the generation fails, the
   * service has already recorded why, and the Thread keeps the cut-short
   * title it was given from the message, and the role it was spawned with, if
   * any.
   *
   * `titleInput` is what the model reads: the user's words when there are
   * any, and the whole message otherwise, so text that came from outside
   * Hercule stays away from the title model when the user wrote something.
   *
   * `madeTaskId` is the Task made for this Thread, if the join made one. It is
   * handed on to `setGeneratedTitleAndRole`, which renames that Task together
   * with the Thread.
   */
  const startThreadTitle = (
    sessionId: string,
    titleInput: string,
    madeTaskId: string | undefined,
  ): Effect.Effect<void> =>
    forkAfterCommit(
      "Generating a Thread title failed",
      Effect.gen(function* () {
        // The service checks the answer against the JSON Schema, and
        // `ThreadTitleAndRole` has no check that JSON Schema leaves out, so the
        // answer always decodes. Either failure keeps the cut-short title.
        const answer = yield* Effect.option(
          textGeneration
            .generate({
              caller: "core:sessions",
              purpose: "thread.title",
              instructions: THREAD_TITLE_INSTRUCTIONS,
              input: titleInput.slice(0, MAX_TITLE_INPUT_LENGTH),
              outputSchema: THREAD_TITLE_AND_ROLE_OUTPUT_SCHEMA,
              // A title is only worth having soon; the Thread keeps its
              // cut-short title instead.
              whenNoRunner: "fail",
            })
            .pipe(Effect.flatMap(decodeThreadTitleAndRole)),
        );
        if (Option.isNone(answer)) return;
        yield* promotion.whenServing(
          sessions.setGeneratedTitleAndRole(sessionId, answer.value, madeTaskId),
        );
      }),
    );

  /**
   * Chooses the runner for a session when the caller did not name one: the
   * first placeable runner that can run the account in the session's harness
   * (`available`). Fails with an invalid state error when there is none. The
   * message says what is missing when no runner could run the account at all,
   * and otherwise that the runners that could are not taking work now.
   */
  const choosePlacement = (
    available: AccountRunners,
  ): Effect.Effect<string, InvalidState | SqlError> =>
    Effect.gen(function* () {
      const placeable = yield* runners.placeable();
      const found = available.runnerIds.find((runnerId) => placeable.has(runnerId));
      if (found === undefined) {
        return yield* Effect.fail(
          createInvalidStateError(
            available.noRunnerMessage ??
              `no connected runner can take a session on ${available.subject} right now; ` +
                "every machine that can run it is offline, draining or reserved",
          ),
        );
      }
      return found;
    });

  /**
   * Checks the runner the caller named and returns its id. Fails when the
   * runner does not exist, is draining or retired, or cannot run the account
   * in the harness (`available`).
   *
   * A named runner is used even when it is reserved, full, or not connected
   * right now. It is checked on its own, the way `continue` checks the runner
   * it is pinned to, and not filtered through `placeable`, which is only for
   * the automatic choice above. Whether the runner can start the session now
   * is for dispatch to decide; until then, the session waits in its queue.
   */
  const chooseExplicitRunner = (
    runnerId: string,
    available: AccountRunners,
  ): Effect.Effect<string, InvalidState | Validation | SqlError> =>
    Effect.gen(function* () {
      const found = yield* runners.read(runnerId);
      if (Option.isNone(found)) {
        return yield* Effect.fail(
          createValidationError([{ path: ["runnerId"], message: NO_SUCH_RUNNER }]),
        );
      }
      const runner = found.value;
      if (runner.lifecycle !== "active") {
        return yield* Effect.fail(
          createInvalidStateError(runner.lifecycle === "retired" ? RETIRED : DRAINING),
        );
      }
      const refusal = findRunnerRefusal(available, runnerId);
      if (refusal !== null) return yield* Effect.fail(createInvalidStateError(refusal));
      return runnerId;
    });

  /**
   * Resolves the harness, the runner, the access mode and the model a new
   * session on `providerAccountId` starts with, in this order:
   *
   * 0. the harness: the one requested, or else the account's default. The
   *    session stores it, so it runs in the same harness for good. The
   *    output schema is checked against it (`requireUsableOutputSchema`):
   *    the harness must give a structured result, and the schema must stay
   *    inside the supported subset. That happens before a runner is chosen,
   *    so the answer is the same when no machine is connected;
   * 1. the runner: the one named, or else the first placeable runner that can
   *    run the account in the harness (`ProviderAccountRunners`);
   * 2. the access mode: the nearest one at or below the requested mode that
   *    the harness supports;
   * 3. the model: the one requested, or else the default model of the
   *    account in that harness, with the requested options checked against
   *    it. An alias becomes the exact model it names. The model list is the
   *    chosen runner's, else the newest any runner reported (`findModels`).
   *
   * Returns the harness id, the runner id, the access mode and the model
   * selection. Fails with `InvalidState` when no runner can take the session,
   * the harness supports no such access mode, or no model was requested and
   * no runner has reported a model list for the account in the harness yet,
   * and with `Validation` for an unknown account, harness, runner or
   * option, or for an output schema that the harness cannot give a result for
   * or that breaks the supported subset (on the path `outputSchema`).
   */
  const resolveStartSettings = (request: {
    readonly providerAccountId: string;
    /** The harness to run in, or undefined for the account's default. */
    readonly harnessId: string | undefined;
    /** The runner the session must run on, or undefined to let placement choose. */
    readonly runnerId: string | undefined;
    readonly requestedAccessMode: AccessMode;
    /** The model asked for, or undefined for the runner's default. */
    readonly model: string | undefined;
    readonly options: ModelSelection["options"];
    /** The schema the session's result must match, or undefined for none. */
    readonly outputSchema: SessionSpec["outputSchema"];
  }): Effect.Effect<
    {
      readonly harnessId: string;
      readonly runnerId: string;
      readonly accessMode: AccessMode;
      readonly modelSelection: ModelSelection;
      /** How the harness takes a token limit to compact at, for `buildAutoCompaction`. */
      readonly autoCompactTokenLimit: RegisteredHarness["declared"]["autoCompactTokenLimit"];
    },
    InvalidState | Validation | SqlError | Schema.SchemaError
  > =>
    Effect.gen(function* () {
      const { harnessId, definition } = yield* resolveHarnessChoice(
        request.providerAccountId,
        request.harnessId,
      );
      yield* requireUsableOutputSchema(request.outputSchema, definition);
      const available = yield* accountRunners.list(request.providerAccountId, harnessId);
      const hostingRunnerId = yield* request.runnerId === undefined
        ? choosePlacement(available)
        : chooseExplicitRunner(request.runnerId, available);
      const accessMode = findNearestSupportedAccessMode(
        request.requestedAccessMode,
        definition.declared.accessModes,
      );
      if (accessMode === undefined) {
        return yield* Effect.fail(
          createInvalidStateError(
            `${definition.displayName} supports no access mode at or below ${request.requestedAccessMode}`,
          ),
        );
      }
      const models = findModels(
        yield* providerAccounts.listHarnessSnapshots(request.providerAccountId, harnessId),
        hostingRunnerId,
      );
      // The session stores the exact model, not the alias an Agent or a caller
      // may have named, so a later release never moves it to another model.
      const model =
        request.model === undefined
          ? (models.find((one) => one.isDefault) ?? models[0])?.slug
          : resolveExactModel(models, request.model);
      if (model === undefined) {
        return yield* Effect.fail(
          createInvalidStateError(
            `No model list for ${available.subject} yet. Try again in a moment.`,
          ),
        );
      }
      // Options are validated against the model, wherever they came from. An
      // option the model does not offer is rejected by name, even when it
      // came from the Agent, rather than silently dropped.
      yield* validateOptions(models, model, request.options);
      return {
        harnessId,
        runnerId: hostingRunnerId,
        accessMode,
        modelSelection: { model, options: request.options },
        autoCompactTokenLimit: definition.declared.autoCompactTokenLimit,
      };
    });

  /**
   * Reads the Agent a spawn names, and the permission profile it gives its
   * sessions. Fails with not found when the Agent does not exist, and with an
   * invalid state error when it is an assistant or its profile no longer
   * exists.
   *
   * The profile is read, not trusted from the agent row. The session's token
   * carries that profile, and a deleted profile would give a token that
   * resolves to no actor.
   */
  const readAgentWithProfileOrFail = (
    agentId: string,
  ): Effect.Effect<
    { readonly agent: StoredAgent; readonly profile: PermissionProfile },
    NotFound | InvalidState | GrantsError | SqlError
  > =>
    Effect.gen(function* () {
      const row = yield* agents.read(agentId);
      if (Option.isNone(row)) return yield* Effect.fail(createNotFoundError(NO_SUCH_AGENT));
      const agent = row.value;
      if (agent.kind === "assistant") {
        return yield* Effect.fail(createInvalidStateError(ASSISTANT_SPAWN_REFUSED));
      }
      const profile = yield* profiles.getById(agent.permissionProfileId);
      if (Option.isNone(profile)) {
        return yield* Effect.fail(
          createInvalidStateError(
            `the agent's permission profile ${agent.permissionProfileId} no longer exists; ` +
              "point the agent at another profile, then spawn again",
          ),
        );
      }
      return { agent, profile: profile.value };
    });

  /**
   * Checks whether this actor may spawn from an Agent with this profile.
   *
   * A session may spawn from an Agent only if the Agent's profile grants no
   * more than the session's own profile. The rule lets an assistant hand work
   * to a worker with fewer grants. A grant the user gave only this session,
   * through a Permission Request decided `session`, does not count: the user
   * gave it to this session, not to the sessions it spawns. Without it, a session could spawn from an Agent
   * with more grants and give it any prompt, which would widen what the
   * session can do. The user has every grant, so the check passes for every profile.
   *
   * Any other kind of actor is rejected on purpose, so the future run and
   * plugin actors must come with a rule of their own.
   */
  const mayRunAs = (actor: Actor, profile: PermissionProfile): boolean => {
    switch (actor._tag) {
      case "user":
        return true;
      case "session":
        return profile.grants.every((grant) => actor.profileGrants.includes(grant));
      default:
        return false;
    }
  };

  /**
   * Checks whether this actor may open the session with the access mode the
   * call asked for. A per-spawn `accessMode` may override the Agent's access
   * mode.
   *
   * - The user may ask for any mode.
   * - A session may ask only for the Agent's mode or a less permissive one.
   *   Otherwise a session could give a worker more access to the machine than
   *   the Agent was configured for. This is the same escalation the grant
   *   rule above prevents, on the other axis.
   *
   * The order is the one `findNearestSupportedAccessMode` uses, so "more
   * permissive" means the same here as in the harness fallback.
   */
  const mayRunOn = (actor: Actor, requested: AccessMode | undefined, agent: StoredAgent): boolean =>
    actor._tag !== "session" ||
    requested === undefined ||
    ACCESS_MODE_CHAIN.indexOf(requested) <= ACCESS_MODE_CHAIN.indexOf(agent.accessMode);

  /**
   * Checks that a session may run with this output schema in this harness.
   * Succeeds when there is no schema. Otherwise fails with a validation error
   * on `outputSchema`, and names the first problem that applies:
   *
   * 1. the harness cannot give a structured result: one issue, and the schema
   *    is not looked at;
   * 2. the schema breaks a rule of the subset that every harness giving
   *    structured results supports: one issue for each rule it breaks.
   *
   * The check runs before anything is written, so a refused schema leaves no
   * session behind.
   */
  const requireUsableOutputSchema = (
    schema: SessionSpec["outputSchema"],
    definition: Pick<RegisteredHarness, "displayName" | "declared">,
  ): Effect.Effect<void, Validation> => {
    if (schema === undefined) return Effect.void;
    if (definition.declared.structuredOutput === "unsupported") {
      return Effect.fail(
        createValidationError([
          {
            path: ["outputSchema"],
            message: `${definition.displayName} cannot give a structured result. Leave out the output schema, or run on another harness.`,
          },
        ]),
      );
    }
    const issues = lintOutputSchema(schema);
    return issues.length === 0
      ? Effect.void
      : Effect.fail(
          createValidationError(
            issues.map((issue) => ({ path: ["outputSchema"], message: issue })),
          ),
        );
  };

  /**
   * Returns the permission profile that `permissionProfileId` names. Fails
   * with a validation error when no such profile exists.
   */
  const readNamedProfileOrFail = (
    profileId: string,
  ): Effect.Effect<PermissionProfile, Validation | GrantsError | SqlError> =>
    Effect.gen(function* () {
      const found = yield* profiles.getById(profileId);
      if (Option.isNone(found)) {
        return yield* Effect.fail(
          createValidationError([{ path: ["permissionProfileId"], message: NO_SUCH_PROFILE }]),
        );
      }
      return found.value;
    });

  /**
   * Returns the values a Thread the user starts takes for the fields the call
   * leaves out: the user's `thread.*` settings and
   * `github.defaultConnectionId`. There is no setting for options or a
   * project, so those are undefined.
   *
   * The account setting is in one of three states:
   *
   * - Unset: the user never saved an account. `providerAccountId` is
   *   undefined and the saved model applies to whichever account the Thread
   *   ends up on, because the user chose a model without choosing an account.
   * - Set to an existing account: the model and harness belong to that account
   *   and apply only to a Thread on it (see `threadDefaultsFit`).
   * - Dangling: set to an account that was deleted. The account, its harness
   *   and its model are all dropped, so the Thread falls through to the next
   *   rule instead of failing. A model and a harness mean nothing without
   *   their account. The setting can dangle because it is a plain string.
   */
  const readUserThreadDefaults = (
    userId: string,
  ): Effect.Effect<ThreadDefaults, SettingError | SqlError> =>
    Effect.gen(function* () {
      const values = yield* settings.allForUser(userId);
      const savedProviderAccountId = values["thread.providerAccountId"];
      const isDangling =
        savedProviderAccountId !== undefined &&
        Option.isNone(yield* providerAccounts.one(savedProviderAccountId));
      return {
        providerAccountId: isDangling ? undefined : savedProviderAccountId,
        harnessId: isDangling ? undefined : (values["thread.harnessId"] ?? undefined),
        model: isDangling ? undefined : values["thread.model"],
        options: undefined,
        accessMode: values["thread.accessMode"],
        permissionProfileId: values["thread.profileId"],
        projectId: undefined,
        githubConnectionId: values["github.defaultConnectionId"] ?? undefined,
      };
    });

  /**
   * Returns the values a Thread a session starts takes for the fields the
   * call leaves out, copied from the calling session's row:
   *
   * - The account and the harness are the caller's. The model and options are
   *   copied only when the Thread runs on the caller's account and in the
   *   caller's harness (the call names neither, or names the caller's),
   *   because a model belongs to its account in its harness and options to
   *   their model.
   * - The Agent-only fields of the row (system prompt, disallowed tools,
   *   output schema) are never copied: a Thread has no Agent.
   * - When the call names no project, the caller's project is copied only
   *   while it exists. A caller whose project was deleted is listed with the
   *   Threads in no project, so a Thread with no project still sits next to
   *   it.
   *
   * A session does not read the user's settings. Its actor carries no user id
   * and a session has no owner, and sessions copy their values instead of
   * referencing them (ADR 0030).
   */
  const copyCallerThreadDefaults = (
    caller: StoredSession,
    call: SessionSpawnInput,
  ): Effect.Effect<ThreadDefaults, SqlError> =>
    Effect.gen(function* () {
      const sameAccount =
        call.providerAccountId === undefined || call.providerAccountId === caller.providerAccountId;
      const sameHarness = call.harnessId === undefined || call.harnessId === caller.harnessId;
      const sameModelSource = sameAccount && sameHarness;
      return {
        providerAccountId: caller.providerAccountId,
        harnessId: caller.harnessId,
        model: sameModelSource ? caller.modelSelection.model : undefined,
        options: sameModelSource ? caller.modelSelection.options : undefined,
        accessMode: caller.requestedAccessMode,
        permissionProfileId: caller.permissionProfileId,
        projectId:
          call.projectId === undefined &&
          caller.projectId !== null &&
          (yield* resources.liveProjects([caller.projectId])).length > 0
            ? caller.projectId
            : undefined,
        githubConnectionId: caller.githubConnectionId ?? undefined,
      };
    });

  /**
   * Returns the thread defaults with the account, harness, model and options
   * of the Model Profile's default entry in their place, as one selection.
   * Returns the defaults unchanged when the project names no profile
   * (`modelProfileId` is `undefined`), names one that no longer exists, or
   * names an empty one (no default entry).
   *
   * The harness is the one the entry or its section names, else undefined,
   * which means the account's default harness. The user's or the calling
   * session's options are dropped because they belong to another model. The
   * entry stays the choice even when it cannot run now, so no other entry
   * runs in its place. Placement then applies its ordinary account, harness
   * and runner checks to the entry, as to any model source. It does not check
   * that the model is in the account's Model Catalog, for any source (an
   * explicit model, the thread default, an Agent's model or this entry). A
   * client greys the entry out from its resolved problem before the start.
   *
   * This checks no grant, because the caller is starting a Thread, not
   * reading the profile.
   */
  const applyProjectDefaultEntry = (
    defaults: ThreadDefaults,
    modelProfileId: string | undefined,
  ): Effect.Effect<ThreadDefaults, SqlError | Schema.SchemaError> =>
    Effect.gen(function* () {
      if (modelProfileId === undefined) return defaults;
      const entry = yield* modelProfiles.readStartingEntry(modelProfileId);
      if (Option.isNone(entry)) return defaults;
      return { ...defaults, ...entry.value, options: undefined };
    });

  /**
   * Checks whether two requested harnesses are the same harness on one
   * account. `undefined` means the account's default harness, so it equals a
   * harness id that names that default. Returns `false` when the account does
   * not exist, because nothing then runs on it.
   */
  const isSameHarnessOnProviderAccount = (
    providerAccountId: string,
    first: string | undefined,
    second: string | undefined,
  ): Effect.Effect<boolean, SqlError> =>
    Effect.gen(function* () {
      if (first !== undefined && second !== undefined) return first === second;
      const account = yield* providerAccounts.one(providerAccountId);
      return (
        Option.isSome(account) &&
        (first ?? account.value.defaultHarnessId) === (second ?? account.value.defaultHarnessId)
      );
    });

  /**
   * Returns the id of the oldest Provider Account that can run on some
   * runner, in its default harness. A Thread uses it when the user has not
   * set `thread.providerAccountId`. When no account can run anywhere it
   * returns the oldest account anyway, so that placing the session fails
   * with the reason that account cannot run, such as a missing sign-in.
   * Fails with an invalid state error when there is no account at all.
   */
  const pickRunnableProviderAccount = (): Effect.Effect<string, InvalidState | SqlError> =>
    Effect.gen(function* () {
      const all = yield* providerAccounts.list();
      const available = yield* accountRunners.listMany(
        all.map((account) => ({
          providerAccountId: account.id,
          harnessId: account.defaultHarnessId,
        })),
      );
      const runnable = available.findIndex((one) => one.runnerIds.length > 0);
      const chosen = all[Math.max(runnable, 0)];
      if (chosen === undefined) {
        return yield* Effect.fail(
          createInvalidStateError("there is no provider account; add one in Settings › Providers"),
        );
      }
      return chosen.id;
    });

  const readThreadProfileId = (): Effect.Effect<string, InvalidState | GrantsError | SqlError> =>
    Effect.flatMap(
      profiles.getByName(DEFAULT_PROFILE),
      Option.match({
        // Boot creates this profile, so it is missing only if someone edited
        // the database.
        onNone: () =>
          Effect.fail(
            createInvalidStateError(`the ${DEFAULT_PROFILE} permission profile is missing`),
          ),
        onSome: (profile) => Effect.succeed(profile.id),
      }),
    );

  /**
   * Checks a list of MCP Server ids the spawn was given, and returns it.
   * Fails with `Validation`.
   */
  const checkMcpServerIds = (
    ids: ReadonlyArray<string>,
  ): Effect.Effect<ReadonlyArray<string>, Validation | SqlError> =>
    Effect.as(mcpServerLists.checkList(ids, ["mcpServerIds"]), ids);

  /**
   * Returns the ids of the MCP Servers a Thread starts with when its spawn
   * gives no list:
   *
   * - a Thread a session starts gets a copy of the calling session's list;
   * - a Thread the user starts gets the list of its Project, or, when it has
   *   no Project, the user's setting `thread.mcpServerIds`. A Thread in a
   *   Project never reads the setting.
   *
   * The caller's and the Project's list are copied as they are: they were
   * checked when they were written, and a delete of a server removes it from
   * them in its own transaction. The setting is not rewritten by a delete, so
   * the read drops the ids of deleted servers
   * (`SettingsOperations.readThreadMcpServerIds`). Nothing else can have
   * changed in it, because a server's name is fixed. Run it inside the
   * transaction that writes the session, so a server deleted at the same
   * moment cannot slip into the list.
   */
  const chooseDefaultMcpServerIds = (
    actor: Actor,
    caller: StoredSession | undefined,
    project: Option.Option<{ readonly mcpServerIds: ReadonlyArray<string> }>,
  ): Effect.Effect<ReadonlyArray<string>, SettingError | SqlError> =>
    Effect.gen(function* () {
      if (caller !== undefined) return caller.mcpServers.map((entry) => entry.mcpServerId);
      if (Option.isSome(project)) return project.value.mcpServerIds;
      // A run or a plugin cannot start a Thread (refused before this), so the
      // actor here is the user.
      if (actor._tag !== "user") return [];
      return yield* settingsOperations.readThreadMcpServerIds(actor.userId);
    });

  /**
   * Writes the workspace and the session `sessionId` in one transaction,
   * joining the caller's when there is one. The caller mints the id, so a
   * Task made for the session before this runs can already name it as its
   * lead. Returns the workspace frame the runner must be told about after the
   * commit, if any, and the id of the Task made for the session, if any
   * (`SessionService.create` decides the session's Task).
   */
  const writeSession = (
    sessionId: string,
    open: Placing,
  ): Effect.Effect<
    {
      readonly frame: WorkspaceProvision | undefined;
      readonly madeTaskId: string | undefined;
    },
    Validation | NotFound | InvalidState | SqlError
  > =>
    Effect.gen(function* () {
      const { frame, madeTaskId } = yield* withTransaction(
        sql,
        Effect.gen(function* () {
          const at = yield* nowIso;
          // Read the Agent again, this time inside the transaction. Deleting
          // an agent is rejected while a session spawned from it runs, and a
          // spawn that is still being placed must not get around that check.
          if (open.agentId !== undefined && Option.isNone(yield* agents.read(open.agentId))) {
            return yield* Effect.fail(createNotFoundError(NO_SUCH_AGENT));
          }
          // The workspaces domain decides everything about where the session
          // works: what the request means, how the checkouts are laid out,
          // what the thread's branch is called and which Connection the work
          // uses.
          const opened = yield* workspaces.openFor({
            holder: { kind: "session", id: sessionId },
            wish: open.workspace,
            heldWorkspaceId: open.spec.workspaceId,
            runnerId: open.runnerId,
            projectId: open.projectId,
            branch: buildThreadBranch(sessionId),
            at,
          });
          const { madeTaskId } = yield* sessions.create({
            id: sessionId,
            permissionProfileId: open.permissionProfileId,
            agentId: open.agentId,
            conversationId: open.conversationId,
            step: open.step,
            runnerId: open.runnerId,
            harnessId: open.harnessId,
            requestedAccessMode: open.requestedAccessMode,
            parentSessionId: open.parentSessionId,
            spec: { ...open.spec, workspaceId: opened.workspaceId },
            prompt: open.prompt,
            ...(open.context === undefined ? {} : { context: open.context }),
            attachments: open.attachments,
            title: open.title,
            titleParts: open.titleParts,
            role: open.role,
            mcpServerIds: open.mcpServerIds,
            kind: open.kind,
            payload: open.payload,
            projectId: open.projectId,
            taskSource: open.taskSource,
            checkoutBranch: open.checkoutBranch ?? opened.checkoutBranch,
            // A session pushes as one GitHub account, chosen here: the
            // workspace's own connection if it has one, otherwise the
            // caller's fallback. The fallback is the user's default GitHub
            // Connection for a Thread the user starts and for a conversation
            // session, the calling session's connection for a Thread a session
            // starts, the parent's connection for a fork, and none for a spawn
            // from an Agent.
            githubConnectionId: opened.designatedConnectionId ?? open.fallbackGithubConnectionId,
            at,
          });
          return { frame: opened.frame, madeTaskId };
        }),
      );
      return { frame, madeTaskId };
    });

  /**
   * Tells the runner about a new session's workspace, then dispatches, which
   * may start the session. Runs after the commit that wrote the session, so a
   * runner is never told about a row that could still roll back.
   */
  const tellRunnerAndDispatch = (
    runnerId: string,
    frame: WorkspaceProvision | undefined,
  ): Effect.Effect<void, SqlError> =>
    Effect.gen(function* () {
      // In the order the runner needs them: it provisions the workspace, and
      // the session is dispatched once the runner reports the workspace ready.
      if (frame !== undefined) yield* connections.tell(runnerId, frame);
      yield* dispatch(runnerId);
    });

  /**
   * Reads the session as it is now and returns it as the record the API
   * answers with. Dies when there is no such session: callers pass the id of
   * a session they just wrote or that a dedup key recorded, and sessions are
   * never deleted.
   */
  const readSessionRecord = (sessionId: string): Effect.Effect<Session, SqlError> =>
    Effect.gen(function* () {
      const stored = yield* rows.read(sessionId);
      if (Option.isNone(stored)) {
        return yield* Effect.die(`session ${sessionId} does not exist`);
      }
      return (yield* recordComposer)(stored.value);
    });

  /**
   * Prepares and writes the session of a `session.spawn` or `session.continue`
   * in one transaction, then starts it. Returns the new session. For a new
   * Thread with a text message, it also starts the call that generates the
   * Thread's title and role, and tells it which Task was made for the Thread,
   * so that Task takes the generated title too.
   *
   * The session also joins its Task in this transaction (`writeSession`), so a
   * retried call with the same `dedupKey` makes no second Task. Fails with
   * `NotFound` or `InvalidState` when the call named a Task that is missing,
   * deleted or finished.
   *
   * `sessionId` is the id the new session gets. The caller mints it, so
   * `prepare` can name the session in a Task it makes for it first
   * (`session.spawn` with `newTask`).
   *
   * `prepare` builds the `Placing` and is the part of the call that can be
   * refused. It runs inside the transaction, so it may wait on nothing but the
   * database and short local checks. The
   * runner is told only after the commit.
   *
   * With a `dedupKey`, the key is looked up in the same transaction, before
   * `prepare`. A repeat of the same actor's call returns the first call's
   * session as it is now and places nothing. A new key is recorded in the
   * transaction that writes the session. The controller has one writer, so
   * two overlapping calls with one key run one after the other, and the
   * second finds the first's key.
   *
   * Waits while a promotion freezes the controller, around the transaction
   * and the runner work together, so a freeze cannot slip in between the
   * commit and telling the runner.
   */
  const place = <E>(
    operation: DedupOperation,
    dedupKey: string | undefined,
    sessionId: string,
    prepare: Effect.Effect<Placing, E>,
  ): Effect.Effect<Session, E | Validation | NotFound | InvalidState | SqlError> =>
    promotion.whenServing(
      Effect.gen(function* () {
        const saved = yield* withTransaction(
          sql,
          Effect.gen(function* () {
            if (dedupKey !== undefined) {
              const existingSessionId = yield* dedupKeys.findResultId(operation, dedupKey);
              if (existingSessionId !== undefined) {
                return { _tag: "existing" as const, sessionId: existingSessionId };
              }
            }
            const open = yield* prepare;
            const written = yield* writeSession(sessionId, open);
            if (dedupKey !== undefined) {
              yield* dedupKeys.recordDedupKey(operation, dedupKey, sessionId);
            }
            return { _tag: "created" as const, open, ...written };
          }),
        );
        if (saved._tag === "existing") return yield* readSessionRecord(saved.sessionId);
        const { open, frame, madeTaskId } = saved;
        yield* tellRunnerAndDispatch(open.runnerId, frame);
        // Read back instead of using the inserted row, so the caller sees
        // `starting` when dispatch started the session at once, not `queued`.
        const session = yield* readSessionRecord(sessionId);
        // Only a Thread gets a generated title and role: an Agent's session is
        // titled by its caller's work, and a message with only images has no
        // text to title. The call also runs when spawn gave a role, because
        // the title still needs it. A fork of a Thread is a Thread.
        if (open.agentId === undefined && open.prompt.trim() !== "") {
          const words = open.titleParts?.words ?? open.prompt;
          yield* startThreadTitle(
            session.id,
            words.trim() === "" ? open.prompt : words,
            madeTaskId,
          );
        }
        return session;
      }),
    );

  return {
    /**
     * Places a new session that answers an assistant's conversation, with
     * `text` as its first input, inside the caller's transaction. Returns the
     * start, which the caller runs after its commit: it tells the runner and
     * dispatches, so a runner never hears of a session that could roll back.
     *
     * The session runs as the assistant's agent row describes it, with no
     * workspace and no per-call override:
     *
     * - its system prompt starts with the assistant's name, so a rename takes
     *   effect at the next session without editing the persona;
     * - its timeouts include the idle unload, so an unused conversation
     *   frees its runner slot;
     * - it pushes to GitHub as the user's default Connection, if one is set;
     * - it starts with the assistant's memory, `core` in full and the index
     *   of its topics, and with the harness's automatic compaction off,
     *   because the controller rotates the session instead.
     *
     * The memory is read once, here. A resumed session keeps the spec it was
     * placed with (`buildContinuingSpec` copies it), so it keeps the memory
     * it started with, and the assistant's writes since then reach its
     * sessions at the next rotation, which places a new session. The session
     * that made the writes already knows them.
     *
     * It checks no grant: the caller is `conversation.send`, which has
     * checked its own. Fails with `InvalidState` when no runner can take the
     * session or the assistant's profile no longer exists.
     */
    placeConversationSession: (request: {
      readonly conversationId: string;
      readonly assistantId: string;
      readonly text: string;
    }): Effect.Effect<
      Effect.Effect<void, SqlError>,
      | InvalidState
      | NotFound
      | Validation
      | GrantsError
      | SettingError
      | SqlError
      | Schema.SchemaError
    > =>
      Effect.gen(function* () {
        const user = yield* CurrentActor;
        if (user._tag !== "user") {
          return yield* Effect.die("a conversation session is started only by the user's send");
        }
        const row = yield* agents.read(request.assistantId);
        if (Option.isNone(row)) return yield* Effect.fail(createNotFoundError(NO_SUCH_AGENT));
        const agent = row.value;
        if (Option.isNone(yield* profiles.getById(agent.permissionProfileId))) {
          return yield* Effect.fail(
            createInvalidStateError(
              `the assistant's permission profile ${agent.permissionProfileId} no longer exists; ` +
                "point the assistant at another profile, then send again",
            ),
          );
        }
        const { harnessId, runnerId, accessMode, modelSelection } = yield* resolveStartSettings({
          providerAccountId: agent.providerAccountId,
          harnessId: agent.harnessId ?? undefined,
          runnerId: undefined,
          requestedAccessMode: agent.accessMode,
          model: agent.model?.model,
          options: agent.model?.options ?? {},
          outputSchema: undefined,
        });
        const defaults = yield* settings.allForUser(user.userId);
        const core = yield* memory.read(agent.id, MEMORY_CORE);
        const memoryIndex = yield* memory.list(agent.id);

        const spec = {
          providerAccountId: agent.providerAccountId,
          workspaceId: null,
          modelSelection,
          accessMode,
          systemPrompt: `Your name is ${agent.name}.\n\n${agent.systemPrompt}`,
          memory: renderSessionMemory(
            Option.match(core, { onNone: () => "", onSome: (document) => document.body }),
            memoryIndex,
          ),
          autoCompaction: false,
          ...(agent.disallowedTools.length === 0 ? {} : { disallowedTools: agent.disallowedTools }),
          timeouts: buildConversationTimeouts(yield* settings.all()),
        } satisfies SessionSpec;

        const { frame } = yield* writeSession(uuidToString(mintUuid()), {
          permissionProfileId: agent.permissionProfileId,
          agentId: agent.id,
          conversationId: request.conversationId,
          step: undefined,
          runnerId,
          harnessId,
          requestedAccessMode: agent.accessMode,
          parentSessionId: undefined,
          spec,
          prompt: request.text,
          attachments: [],
          title: undefined,
          role: undefined,
          kind: "session.spawned",
          projectId: undefined,
          taskSource: { _tag: "fixed", taskId: undefined },
          workspace: undefined,
          fallbackGithubConnectionId: defaults["github.defaultConnectionId"] ?? undefined,
          checkoutBranch: undefined,
          payload: {
            providerAccountId: agent.providerAccountId,
            harnessId,
            runnerId,
            requestedAccessMode: agent.accessMode,
            accessMode,
            agentId: agent.id,
            conversationId: request.conversationId,
          },
        });
        return tellRunnerAndDispatch(runnerId, frame);
      }),

    /**
     * Places a new session for one iteration of a workflow run's agent step,
     * with `prompt` as its first input, inside the caller's transaction.
     * Returns the new session's id and its start, which the caller runs after
     * its commit: it tells the runner and dispatches.
     *
     * The session runs on the run's runner, in the run's workspace when the
     * run has one, and takes its lease on that workspace. It belongs to the
     * run's Task (`taskId`) as it is, even when that Task is finished, and
     * joins no other. Its start switches the workspace's checkout to
     * `checkoutBranch` when that is set. The run engine sets `checkoutBranch`
     * only for the run's first workspace step.
     *
     * Each setting is the step's value if the step sets one, otherwise the
     * Agent's: the model with its options, and the access mode. The Agent
     * gives the account, the harness, the permission profile, the system
     * prompt and the disallowed tools. The step's output schema goes on the spec, and so
     * does an idle unload of a few seconds, so the session frees its runner
     * slot soon after each of its turns ends (`buildStepSessionTimeouts`),
     * and so does the controller's compaction token limit when the harness
     * takes one (`buildAutoCompaction`), as for any session but an
     * assistant's.
     *
     * It checks no grant: the caller is the run's execution, and the user
     * gave the run this step by saving the workflow. The current actor must
     * be the step's run. Fails with `NotFound` or `InvalidState` when the
     * Agent no longer exists or cannot be run, and with `InvalidState` or
     * `Validation` when the run's runner cannot host the Agent's account or
     * its settings.
     */
    placeStepSession: (request: {
      readonly step: WorkspaceStepKey;
      readonly agentId: string;
      readonly model: string | undefined;
      readonly options: ModelSelection["options"] | undefined;
      readonly accessMode: AccessMode | undefined;
      readonly outputSchema: SessionSpec["outputSchema"];
      readonly runnerId: string;
      readonly workspaceId: string | null;
      readonly checkoutBranch: string | undefined;
      readonly prompt: string;
      readonly title: string;
      /** The Task of the step's run, if the run has one. The session takes it as it is. */
      readonly taskId: string | undefined;
    }): Effect.Effect<
      { readonly sessionId: string; readonly start: Effect.Effect<void, SqlError> },
      | InvalidState
      | NotFound
      | Validation
      | GrantsError
      | SettingError
      | SqlError
      | Schema.SchemaError
    > =>
      Effect.gen(function* () {
        // The session is stamped with the current actor, so a session placed
        // by anyone but the step's own run would be attributed wrongly.
        const actor = yield* CurrentActor;
        if (actor._tag !== "run" || actor.runId !== request.step.runId) {
          return yield* Effect.die("an agent step's session is placed only by its own run");
        }
        const { agent } = yield* readAgentWithProfileOrFail(request.agentId);
        const requestedAccessMode = request.accessMode ?? agent.accessMode;
        // A model and its options are one selection, as for a spawn: the
        // Agent's options apply only when the Agent's model is used.
        const agentSelection = request.model === undefined ? agent.model : undefined;
        const { harnessId, runnerId, accessMode, modelSelection, autoCompactTokenLimit } =
          yield* resolveStartSettings({
            providerAccountId: agent.providerAccountId,
            harnessId: agent.harnessId ?? undefined,
            runnerId: request.runnerId,
            requestedAccessMode,
            model: request.model ?? agentSelection?.model,
            options: request.options ?? agentSelection?.options ?? {},
            outputSchema: request.outputSchema,
          });

        const controller = yield* settings.all();
        const spec = {
          providerAccountId: agent.providerAccountId,
          // The session joins the run's workspace: `writeSession` opens no
          // workspace of its own when it is given none, and keeps this one.
          workspaceId: request.workspaceId,
          modelSelection,
          accessMode,
          systemPrompt: agent.systemPrompt,
          ...buildAutoCompaction(controller, autoCompactTokenLimit),
          ...(agent.disallowedTools.length === 0 ? {} : { disallowedTools: agent.disallowedTools }),
          ...(request.outputSchema === undefined ? {} : { outputSchema: request.outputSchema }),
          timeouts: buildStepSessionTimeouts(controller),
        } satisfies SessionSpec;

        const sessionId = uuidToString(mintUuid());
        const { frame } = yield* writeSession(sessionId, {
          permissionProfileId: agent.permissionProfileId,
          agentId: agent.id,
          conversationId: undefined,
          step: request.step,
          runnerId,
          harnessId,
          requestedAccessMode,
          parentSessionId: undefined,
          spec,
          prompt: request.prompt,
          attachments: [],
          title: request.title,
          role: undefined,
          kind: "session.spawned",
          projectId: undefined,
          taskSource: { _tag: "fixed", taskId: request.taskId },
          workspace: undefined,
          fallbackGithubConnectionId: undefined,
          checkoutBranch: request.checkoutBranch,
          payload: {
            providerAccountId: agent.providerAccountId,
            harnessId,
            runnerId,
            requestedAccessMode,
            accessMode,
            agentId: agent.id,
            runId: request.step.runId,
            stepId: request.step.stepId,
          },
        });
        return { sessionId, start: tellRunnerAndDispatch(runnerId, frame) };
      }),

    /**
     * Spawns one session: from an Agent, or a Thread when the call names no
     * Agent. Returns the new session.
     *
     * Each field is resolved once, in this order of precedence:
     *
     * 1. the value in this call;
     * 2. the Agent's value, or for a Thread the Thread's defaults
     *    (`readUserThreadDefaults`, `copyCallerThreadDefaults`): the user's
     *    `thread.*` settings when the user starts it, the calling session's
     *    own values when a session does. When the call names no model and the
     *    Thread's project has a Model Profile with a default entry, that entry
     *    replaces the Thread defaults' account, harness, model and options
     *    (`applyProjectDefaultEntry`), whoever starts the Thread. An Agent
     *    keeps its own entry;
     * 3. the account's default (for the harness), or for the account the
     *    oldest account that is signed in on some runner.
     *
     * The harness has its own order: the call's, else the Agent's, else the
     * Thread default's when the session runs on that default's account (the
     * user's `thread.harnessId`, or the calling session's own harness for a
     * session's spawn), else the account's default harness. A session stores
     * the concrete harness it was placed in.
     *
     * There is one order only, so there is one answer to "what does this
     * session run under". The model and its options are resolved together, as
     * one selection.
     *
     * Only the user, or a session that holds the `thread.start` grant, may
     * open a Thread; the static check on `session.spawn` cannot tell a Thread
     * from a spawn from an Agent, so this method checks it. A session's
     * overrides are free except for the permission profile: it must grant no
     * more than the session's own profile, or the session could start a Thread
     * on `unrestricted` and drive it. An Agent has a profile of its own, so any
     * actor may spawn from an Agent, up to the grants that actor has, and at
     * or below the Agent's access mode. The user's overrides are unrestricted.
     *
     * Where the session runs depends on who spawns it:
     *
     * - The user, a run or a plugin: placement chooses the runner unless the
     *   call names one, and the session gets the workspace the call asks
     *   for, or none.
     * - A session: the spawn runs on the caller's runner unless the call
     *   names one, and in the caller's workspace unless the call names a
     *   workspace or another runner (`chooseWorkspaceNextToCaller`). The
     *   caller's runner counts as named, so a reserved runner takes the
     *   spawn and a draining one refuses it.
     *
     * A requested new workspace is provisioned before the harness starts in
     * it.
     *
     * With a `dedupKey` the caller can retry safely. A repeat by the same
     * actor returns the first call's session, read as it is now, and places
     * nothing; no other field of the repeat is compared. The key is looked up
     * after the grant check and the decode, before anything is read at a
     * source, and again in the transaction that writes the session and before
     * anything else in it, so a repeat succeeds even when the call could no
     * longer be placed.
     *
     * With `newTask`, the Thread starts on a new Task made from External
     * Entities, in the same transaction as the session. Only the user may
     * send it: a session fails with `Forbidden`. Before the transaction, the
     * things are prepared as `takeOn` prepares one, so a thing Hercule holds
     * only in part is read at its source (`prepareThingsForTask`); an unknown
     * thing fails with `NotFound` and one that cannot be taken on with
     * `InvalidState`. Inside it, `takeOnAsOneTask` stores what was read and
     * makes the Task. A thing that changed since the read, or is already on an
     * active Task, fails the call with `Conflict`. Nothing is written when
     * the call fails.
     *
     * With `context`, the controller appends a block that describes those
     * things after the user's words (`buildPromptContext`), and that text is
     * the session's first input. `context` needs `task.read` and
     * `signal.query`, refused before any source is read, and works with or
     * without `newTask`: the two lists are independent. The block's origin is
     * read before the transaction, because the group read scans the link graph
     * and stays off the writer. Its entries are read after the take-on, inside
     * the transaction. A prompt that grows past
     * `MAX_PROMPT_LENGTH` fails with `Validation` at `context`. The Thread's
     * title is made from the user's words (`titleParts` and `buildTitle`), and
     * so is its generation (`startThreadTitle`). A Thread with context and no
     * words gets a title from the first thing, and a generated one from the
     * block.
     */
    placeSession: (input: SessionSpawnInput): Effect.Effect<Session, PlaceError | NotFound> =>
      Effect.gen(function* () {
        const actor = yield* requireGrant("session.spawn");
        const decoded = yield* Effect.mapError(decodeSpawn(input), createDecodeValidationError);
        if (decoded.newTask !== undefined && actor._tag !== "user") {
          return yield* Effect.fail(createForbiddenError("session.spawn", NEW_TASK_IS_THE_USERS));
        }
        if (decoded.mcpServerIds !== undefined) {
          yield* requireMcpManage;
          if (decoded.agentId !== undefined) {
            return yield* Effect.fail(
              createValidationError([
                { path: ["mcpServerIds"], message: AGENT_MCP_SERVERS_REFUSED },
              ]),
            );
          }
        }
        // A repeat of a call that already committed returns its session before
        // anything is read: the things may have become unreadable since (the
        // plugin was disabled, the account lost access), and the repeat must
        // still succeed. The same lookup runs again inside `place`'s
        // transaction, which is the one that decides.
        const contextEntityIds = decoded.context?.map((reference) => reference.entityId);
        if (
          (decoded.newTask !== undefined || contextEntityIds !== undefined) &&
          decoded.dedupKey !== undefined
        ) {
          const savedId = yield* dedupKeys.findResultId("session.spawn", decoded.dedupKey);
          if (savedId !== undefined) return yield* readSessionRecord(savedId);
        }
        // The origin of the context is read here, outside the transaction,
        // because deciding it scans the link graph and that must not run on
        // the single writer. The read also checks the grants the context
        // needs, so a caller without them is refused before any source is
        // read for `newTask`.
        const context =
          contextEntityIds === undefined
            ? undefined
            : {
                entityIds: contextEntityIds,
                labelRef: yield* externalEntities.readGroupLabelRef(contextEntityIds),
              };
        // Reading the things at their source can take seconds, so it happens
        // here, before the transaction that writes the session.
        const prepared =
          decoded.newTask === undefined
            ? undefined
            : yield* externalEntities.prepareThingsForTask(decoded.newTask.entityIds);
        // Minted here so the Task `newTask` makes can name the Thread as its lead.
        const sessionId = uuidToString(mintUuid());
        const prepareSpawn = Effect.gen(function* () {
          if (decoded.agentId !== undefined) yield* refuseAgentOwnedFields(decoded);
          // The calling session, when a session spawns: its spawn runs next to
          // it unless the call says where.
          const caller = actor._tag === "session" ? yield* one(actor.sessionId) : undefined;
          const spawnedFrom =
            decoded.agentId === undefined
              ? undefined
              : yield* readAgentWithProfileOrFail(decoded.agentId);
          const agent = spawnedFrom?.agent;
          // The Thread's defaults: undefined for a spawn from an Agent, which
          // takes every default from the Agent.
          let threadDefaults: ThreadDefaults | undefined;
          if (spawnedFrom === undefined) {
            if (actor._tag !== "user" && actor._tag !== "session") {
              return yield* Effect.fail(
                createForbiddenError("session.spawn", THREAD_NEEDS_A_PROFILE),
              );
            }
            if (!mayStartThread(actor)) {
              return yield* Effect.fail(
                createForbiddenError("thread.start", START_THREAD_NEEDS_GRANT),
              );
            }
            if (decoded.workspace?.kind === "primary" && decoded.workspace.branch !== undefined) {
              return yield* Effect.fail(
                createValidationError([
                  {
                    path: ["workspace", "branch"],
                    message:
                      "Threads leave the existing checkout's branch unchanged. Omit branch to share its files, or choose an ephemeral workspace with startingRevision for separate work.",
                  },
                ]),
              );
            }
            if (decoded.permissionProfileId !== undefined) {
              const named = yield* readNamedProfileOrFail(decoded.permissionProfileId);
              if (!mayRunAs(actor, named)) {
                return yield* Effect.fail(
                  createForbiddenError("thread.start", THREAD_PROFILE_NOT_ITS_GRANTS),
                );
              }
            }
            // `caller` is the session's row whenever the actor is a session.
            if (actor._tag === "user") threadDefaults = yield* readUserThreadDefaults(actor.userId);
            else if (caller !== undefined) {
              threadDefaults = yield* copyCallerThreadDefaults(caller, decoded);
            }
          } else {
            if (!mayRunAs(actor, spawnedFrom.profile)) {
              return yield* Effect.fail(createForbiddenError("session.spawn", NOT_ITS_GRANTS));
            }
            if (!mayRunOn(actor, decoded.accessMode, spawnedFrom.agent)) {
              return yield* Effect.fail(createForbiddenError("session.spawn", NOT_ITS_ACCESS_MODE));
            }
          }
          const projectId = decoded.projectId ?? threadDefaults?.projectId;
          // A project the call names must be live. One inherited from the
          // caller was checked when its defaults were copied.
          const project =
            projectId === undefined ? Option.none() : yield* projectRows.live(projectId);
          if (decoded.projectId !== undefined && Option.isNone(project)) {
            return yield* Effect.fail(
              createValidationError([{ path: ["projectId"], message: NO_SUCH_PROJECT_NAMED }]),
            );
          }
          // An Agent's session has no MCP Servers yet.
          const mcpServerIds =
            decoded.mcpServerIds !== undefined
              ? yield* checkMcpServerIds(decoded.mcpServerIds)
              : agent === undefined
                ? yield* chooseDefaultMcpServerIds(actor, caller, project)
                : [];
          // A Thread that names no model starts on its project's default entry
          // when the project has a profile. An Agent
          // keeps its own entry.
          if (
            threadDefaults !== undefined &&
            decoded.model === undefined &&
            Option.isSome(project)
          ) {
            threadDefaults = yield* applyProjectDefaultEntry(
              threadDefaults,
              project.value.modelProfileId,
            );
          }
          // A session's spawn runs on the caller's runner and in the caller's
          // workspace unless the call names its own. The user's and the
          // system's spawns name everything they want, and placement chooses
          // the rest.
          const workspace =
            caller === undefined ? decoded.workspace : chooseWorkspaceNextToCaller(caller, decoded);
          // Read before placement: an existing workspace decides which runner the
          // session runs on, because that is where its files are.
          const pinnedTo =
            workspace?.kind === "existing"
              ? yield* workspaces.machineFor(workspace.workspaceId, decoded.runnerId)
              : undefined;
          // An override applies to this session only and is not written back to
          // the settings.
          const providerAccountId =
            decoded.providerAccountId ??
            agent?.providerAccountId ??
            threadDefaults?.providerAccountId ??
            (yield* pickRunnableProviderAccount());
          // A harness default belongs to its account, so it applies only when
          // the session runs on that account. `undefined` means the account's
          // default harness.
          const requestedHarnessId =
            decoded.harnessId ??
            agent?.harnessId ??
            (providerAccountId === threadDefaults?.providerAccountId
              ? threadDefaults?.harnessId
              : undefined);
          const requestedAccessMode =
            decoded.accessMode ??
            agent?.accessMode ??
            threadDefaults?.accessMode ??
            DEFAULT_ACCESS_MODE;
          // The Thread default's model and options were chosen for one account
          // and harness. On any other pair they mean nothing: the model may not
          // exist there. So they apply only when the session runs on that same
          // account and harness. Otherwise the model is the runner's default
          // for the chosen account and harness, as for an Agent with no model.
          // A default with no account (never saved, or dropped as dangling by
          // `readUserThreadDefaults`) is tied to no pair: its model, if any,
          // applies to the account the Thread ends up on.
          const threadDefaultsFit =
            threadDefaults !== undefined &&
            (threadDefaults.providerAccountId === undefined ||
              (providerAccountId === threadDefaults.providerAccountId &&
                (yield* isSameHarnessOnProviderAccount(
                  providerAccountId,
                  requestedHarnessId,
                  threadDefaults.harnessId,
                ))));
          const defaultModel = threadDefaultsFit ? threadDefaults?.model : undefined;
          // A model and its options are one selection: options belong to the
          // model that offers them. So the Agent's or the Thread default's
          // options apply only when the call names no model of its own. A call
          // that names its own model uses the options it sent with that model,
          // or none at all.
          const defaultOptions =
            decoded.model === undefined
              ? (agent?.model?.options ?? (threadDefaultsFit ? threadDefaults?.options : undefined))
              : undefined;
          const { harnessId, runnerId, accessMode, modelSelection, autoCompactTokenLimit } =
            yield* resolveStartSettings({
              providerAccountId,
              harnessId: requestedHarnessId,
              runnerId: pinnedTo ?? decoded.runnerId ?? caller?.runnerId,
              requestedAccessMode,
              model: decoded.model ?? agent?.model?.model ?? defaultModel,
              options: decoded.options ?? defaultOptions ?? {},
              outputSchema: decoded.outputSchema,
            }).pipe(
              Effect.mapError((error) =>
                caller !== undefined &&
                decoded.runnerId === undefined &&
                decoded.workspace?.kind !== "existing" &&
                error instanceof InvalidState
                  ? createInvalidStateError(`${error.error.message}; ${FOLLOWED_CALLER}`)
                  : error,
              ),
            );

          const profileId =
            decoded.permissionProfileId ??
            agent?.permissionProfileId ??
            threadDefaults?.permissionProfileId ??
            (yield* readThreadProfileId());

          const controller = yield* settings.all();
          const spec = {
            providerAccountId,
            workspaceId: null,
            modelSelection,
            accessMode,
            ...(agent === undefined ? {} : { systemPrompt: agent.systemPrompt }),
            ...buildAutoCompaction(controller, autoCompactTokenLimit),
            ...(agent === undefined || agent.disallowedTools.length === 0
              ? {}
              : { disallowedTools: agent.disallowedTools }),
            ...(decoded.outputSchema === undefined ? {} : { outputSchema: decoded.outputSchema }),
            timeouts: buildThreadAndAgentTimeouts(controller),
          } satisfies SessionSpec;

          // The Task is made last, after every refusal that writes nothing, and
          // before the session is stored: the session then joins it by the
          // ordinary rule for a named Task. A Task with a chosen title is
          // never one the generated title renames, because the join made no
          // Task (`madeTaskId` stays undefined).
          const madeTask =
            decoded.newTask === undefined || prepared === undefined
              ? undefined
              : yield* externalEntities.takeOnAsOneTask(prepared, {
                  title: decoded.newTask.title,
                  projectId: Option.isSome(project) ? projectId : undefined,
                  leadSessionId: sessionId,
                });

          // The entries are read after the take-on, so a thing that was read
          // at its source for the Task carries the fields it was stored with.
          const promptContext =
            context === undefined
              ? undefined
              : yield* externalEntities.buildPromptContext(context.entityIds, context.labelRef);
          const prompt =
            promptContext === undefined
              ? decoded.prompt
              : appendPromptContext(decoded.prompt, promptContext);
          if (prompt.length > MAX_PROMPT_LENGTH) {
            return yield* Effect.fail(
              createValidationError([
                {
                  path: ["context"],
                  message: `The words and the description of the context together are ${String(prompt.length)} characters, and a prompt holds at most ${String(MAX_PROMPT_LENGTH)}. Send fewer things or shorter words.`,
                },
              ]),
            );
          }

          return {
            permissionProfileId: profileId,
            agentId: agent?.id,
            conversationId: undefined,
            step: undefined,
            runnerId,
            harnessId,
            requestedAccessMode,
            parentSessionId: undefined,
            spec,
            prompt,
            ...(decoded.context === undefined ? {} : { context: decoded.context }),
            attachments: decoded.attachments ?? [],
            title: undefined,
            titleParts:
              promptContext === undefined
                ? undefined
                : {
                    words: decoded.prompt,
                    firstThingTitle: promptContext.things
                      .map((thing) => flattenToOneLine(thing.title ?? ""))
                      .find((title) => title.length > 0),
                  },
            role: decoded.role,
            mcpServerIds,
            kind: "session.spawned",
            projectId,
            taskSource: {
              _tag: "joining",
              requestedTaskId: madeTask?.taskId ?? decoded.taskId,
              callerTaskId: caller?.taskId ?? undefined,
            },
            workspace,
            fallbackGithubConnectionId: threadDefaults?.githubConnectionId,
            checkoutBranch: undefined,
            payload: {
              providerAccountId,
              harnessId,
              runnerId,
              requestedAccessMode,
              accessMode,
              ...(agent === undefined ? {} : { agentId: agent.id }),
              ...(projectId === undefined ? {} : { projectId }),
            },
          } satisfies Placing;
        });

        return yield* place("session.spawn", decoded.dedupKey, sessionId, prepareSpawn);
      }),

    /**
     * Opens a new session that continues from the harness-native session an
     * exited parent left behind. Returns the new session. Fails with
     * `InvalidState` when the parent is archived. It runs on the same
     * runner, account and harness as the parent, because that is where the native
     * state is. Resuming the parent itself is done by
     * `session.input`.
     *
     * Only the user, or a session that holds the `thread.start` grant, may
     * fork a Thread. The fork keeps the parent's lineage, so a fork of a
     * Thread is a new Thread. If any other actor could fork one, it could
     * open a Thread with a prompt of its own choosing, which `session.spawn`
     * refuses without the grant. Forking an Agent's session needs no
     * `thread.start`.
     *
     * Fails with `InvalidState` when the parent's harness declares
     * `fork: "unsupported"`. Resuming a session is not a fork and is not
     * affected (it is `session.input`).
     *
     * The fork takes the parent's profile rather than the user's thread
     * defaults. So a session may fork a session only from a parent on its own
     * profile. Any other parent would be an escalation: `session.read` is
     * unscoped, so a session can find every other session, and forking one on
     * a wider profile would give it that profile's grants with a prompt of
     * its own choosing.
     *
     * With a `dedupKey` the caller can retry safely, as in `placeSession`: a
     * repeat by the same actor returns the first fork, read as it is now, and
     * places nothing. The key is looked up after the grant check and the
     * decode, in the transaction that writes the fork, before the parent is
     * read.
     */
    continueSession: (input: ContinueInput): Effect.Effect<Session, ContinueError> =>
      Effect.gen(function* () {
        const actor = yield* requireGrant("session.continue");
        const { id, mode, prompt, attachments, dedupKey } = yield* Effect.mapError(
          decodeContinue(input),
          createDecodeValidationError,
        );
        const prepareFork = Effect.gen(function* () {
          const parent = yield* one(id);
          if (parent.conversationId !== null) {
            return yield* Effect.fail(createInvalidStateError(CONVERSATION_FORK_REFUSED));
          }
          if (parent.agentId === null) {
            if (actor._tag !== "user" && actor._tag !== "session") {
              return yield* Effect.fail(
                createForbiddenError("session.spawn", THREAD_NEEDS_A_PROFILE),
              );
            }
            if (!mayStartThread(actor)) {
              return yield* Effect.fail(
                createForbiddenError("thread.start", FORK_THREAD_NEEDS_GRANT),
              );
            }
          }
          if (actor._tag === "session" && parent.permissionProfileId !== actor.profileId) {
            return yield* Effect.fail(createForbiddenError("session.spawn", NOT_ITS_PROFILE));
          }
          // Asked before the resume check, which tells the user to stop a live
          // parent: nobody should stop a session for a fork that can never
          // happen. A harness this build does not carry passes here and is
          // refused by `resolveHarnessChoice` below.
          const parentHarness = (yield* host.harnesses()).find(
            (harness) => harness.id === parent.harnessId,
          );
          if (parentHarness?.declared.fork === "unsupported") {
            return yield* Effect.fail(
              createInvalidStateError(
                `${parentHarness.displayName} cannot fork a thread. Start a new thread and tell it what to build on.`,
              ),
            );
          }
          // The fork runs on the parent's runner, where the native state is.
          // A runner of an older build may not fork this harness and would
          // fail the start, so it is refused here, with what to do.
          const runner = yield* runners.read(parent.runnerId);
          if (
            parentHarness !== undefined &&
            Option.isSome(runner) &&
            !readForkHarnessIds(runner.value.negotiatedCapabilities ?? []).includes(
              parentHarness.id,
            )
          ) {
            return yield* Effect.fail(
              createInvalidStateError(
                `The runner ${runner.value.name} runs a Hercule too old to fork a ${parentHarness.displayName} thread. Upgrade Hercule on it, then fork again.`,
              ),
            );
          }
          // A fork a session makes copies that session's list, and a fork the
          // user makes copies its parent's. An Agent's lineage has no list yet.
          const listSource = actor._tag === "session" ? yield* one(actor.sessionId) : parent;
          const mcpServerIds =
            parent.agentId === null ? listSource.mcpServers.map((entry) => entry.mcpServerId) : [];
          const nativeSessionId = yield* resumableNativeSession(parent);
          // Called only for its failures: it fails when the account can no
          // longer run in the harness, or this build no longer carries it. It
          // comes after the resume check, which refuses a deleted account
          // with its own message.
          yield* resolveHarnessChoice(parent.providerAccountId, parent.harnessId);
          const models = findModels(
            yield* providerAccounts.listHarnessSnapshots(
              parent.providerAccountId,
              parent.harnessId,
            ),
            parent.runnerId,
          );

          return {
            permissionProfileId: parent.permissionProfileId,
            // The fork is the same piece of work under the same configuration,
            // so it carries the same lineage as its parent.
            agentId: parent.agentId ?? undefined,
            conversationId: undefined,
            step: undefined,
            runnerId: parent.runnerId,
            // The fork stays in its parent's harness, where the native state is.
            harnessId: parent.harnessId,
            requestedAccessMode: parent.requestedAccessMode,
            parentSessionId: parent.id,
            // A fork continues under the parent's spec, in the parent's
            // workspace and project. It is the same piece of work, branched.
            spec: buildContinuingSpec(
              yield* sessions.readSpec(parent.id),
              yield* settings.all(),
              {
                ...parent.modelSelection,
                model: resolveExactModel(models, parent.modelSelection.model),
              },
              // A continuation is a new session with no subagent records, so
              // it names no subagents, whatever its mode.
              { nativeSessionId, mode },
              // A fork never answers a conversation: `session.continue`
              // refuses a conversation's session above. Nor does it run a
              // step, even when its parent did: it is placed with no step.
              { conversationId: null, runId: null },
            ),
            prompt,
            attachments: attachments ?? [],
            title: undefined,
            // A fork takes no role from its parent: a fork of a Thread gets a
            // generated one, like any Thread.
            role: undefined,
            mcpServerIds,
            kind: "session.continued",
            projectId: parent.projectId ?? undefined,
            // A fork takes its parent's Task when that is live, and no fork
            // can name a Task of its own.
            taskSource: {
              _tag: "joining",
              requestedTaskId: undefined,
              callerTaskId: parent.taskId ?? undefined,
            },
            workspace: undefined,
            fallbackGithubConnectionId: parent.githubConnectionId ?? undefined,
            checkoutBranch: undefined,
            payload: { parentSessionId: parent.id, mode },
          } satisfies Placing;
        });

        return yield* place("session.continue", dedupKey, uuidToString(mintUuid()), prepareFork);
      }),
  };
});

export class Placement extends Context.Service<Placement, Effect.Success<typeof make>>()(
  "hercule/controller/daemon/Placement",
) {}

export const PlacementLayer: Layer.Layer<
  Placement,
  never,
  | SqlClient.SqlClient
  | SessionService
  | WorkspaceService
  | RunnerConnections
  | PermissionProfiles
  | Settings
  | SettingsOperations
  | PluginHost
  | Dispatch
  | PromotionState
  | TextGeneration
  | ProviderAccountRunners
  | ExternalEntityService
> = Layer.effect(Placement)(make);

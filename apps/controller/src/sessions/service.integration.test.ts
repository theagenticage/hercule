/**
 * Tests for the frames the sessions domain builds: the complete `sessionStart`
 * frames `claimStarts` returns, and the defect `inputFrame` fails with on a
 * step's prompt that has no step key. Also tests `endOnLostRunners`,
 * `setGeneratedTitleAndRole`, and the transcript search `queryPassages`.
 *
 * The tests check the frame's shape on the wire and where each field comes
 * from, not how the domain builds it:
 *
 * - the token, of which the row stores only a hash;
 * - the spec, decoded from the JSON the row stores.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Exit, Fiber, Layer, Logger, Option, Redacted } from "effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  HarnessNotInstalled,
  MAX_MESSAGE_LENGTH,
  buildMcpServersCapability,
  SessionSpec,
  SteerRefused,
  type AdapterError,
  type ModelDeclaration,
  type ModelSelection,
  type HarnessAccount,
  type HarnessEvent,
  type SessionInputResult,
  type SessionStart,
} from "@hercule/protocol";
import {
  createInvalidStateError,
  createNotFoundError,
  type AccessMode,
  type InvalidState,
  type Passage,
} from "@hercule/contract";
import { buildSessionStamp, CurrentActor, type Actor, type SessionActor } from "../actor";
import { buildHomePaths, HerculeHome } from "../config";
import { connectionRepository, ConnectionTypesLayer, GITHUB_CONNECTION_TYPE } from "../connections";
import { hashToken } from "../credentials";
import { EntityObservationsLayer, IngestExecutorLayer, OpenSignalsLayer } from "../daemon/ingest";
import {
  AfterCommit,
  mintUuid,
  uuidFromString,
  uuidToString,
  withTransaction,
  type Change,
} from "../db";
import { ServingPromotionStateLayer } from "../promotion/testing";
import { TestDatabase } from "../db/testing";
import { AuditLogLayer, PlatformEventsLayer } from "../events";
import { readEventsOfKind } from "../events/testing";
import { NotifierLayer } from "../notifications";
import { mcpServerRepository } from "../mcp-servers";
import { permissionRequestRepository, SessionTokens, SessionTokensLayer } from "../permissions";
import { PluginConfigsLayer, PluginHost, PluginHostLayer } from "../plugins";
import {
  buildHarnessDefinition,
  buildMcpServerPlugin,
  createPluginFixture,
  USER,
} from "../plugins/testing";
import { masterKeyLayer } from "../secrets/masterKey";
import { Secrets, secretsLayer, type SecretOwner } from "../secrets/repository";
import { RunWorkspaceStepActivityLayer } from "../runs";
import { SettingsLayer } from "../settings";
import { subscriptionRepository } from "../subscriptions";
import { TaskService, TaskServiceLayer } from "../tasks";
import { TaskServicePortsLayer } from "../daemon/tasks";
import { githubAccounts, WorkspaceService, WorkspaceServiceLayer } from "../workspaces";
import { inputRepository, type StoredInput } from "./inputs";
import { providerAccountRepository } from "../provider-accounts";
import { AccountUsage, AccountUsageLayer } from "../usage";
import { MAX_RANKED_PASSAGES, sessionRepository } from "./repository";
import { SessionEditObserver } from "./edit-observer";
import { recordCancelledReviewInputs } from "./testing";
import { SessionObserver } from "./observer";
import {
  SessionService,
  SessionServiceLayer,
  type CreateRequest,
  type PassageQueryInput,
  type QueryInput,
  type StartNeeds,
  type StartRequest,
} from "./service";

/** Temporary Hercule Homes for the master key, deleted after each test. */
let homes: Array<string> = [];

/**
 * Builds a real plugin host with no plugins. It is needed because a session
 * record lists what its harness does not enforce, and that list is read from
 * the harness definitions the host holds.
 */
const buildHostLayer = (secrets: Layer.Layer<Secrets, unknown, SqlClient.SqlClient>) =>
  PluginHostLayer.pipe(
    Layer.provide([IngestExecutorLayer, OpenSignalsLayer, EntityObservationsLayer]),
    Layer.provideMerge(ConnectionTypesLayer),
    Layer.provideMerge(PluginConfigsLayer),
    Layer.provideMerge(secrets),
    Layer.provideMerge(NotifierLayer),
    Layer.provideMerge(AuditLogLayer),
    // The ingest records Task facts, which are Platform Events.
    Layer.provideMerge(PlatformEventsLayer),
    Layer.provideMerge(ServingPromotionStateLayer),
  );

/**
 * Builds a layer that creates a temporary home when the layer is built, not
 * when this module loads. The cleanup after each test deletes the homes, so a
 * home created once at import would be gone by the second test.
 */
const buildHomeLayer = (): Layer.Layer<HerculeHome> =>
  Layer.effect(HerculeHome)(
    Effect.sync(() => {
      const home = mkdtempSync(join(tmpdir(), "hercule-sessions-"));
      homes.push(home);
      return HerculeHome.of(buildHomePaths(home, join(home, "data")));
    }),
  );

const buildRealSecretsLayer = () =>
  secretsLayer.pipe(Layer.provide(masterKeyLayer("file").pipe(Layer.provide(buildHomeLayer()))));

/** The session ids the edit observer was told about, in order. */
const observedEdits: Array<string> = [];

/** The reasons `SessionObserver.inputsDropped` was told about, in order. */
const droppedReasons: Array<string> = [];

/** The inputs carrying Review Comments that `SessionInputObserver` was told were cancelled, in order. */
const cancelledReviewInputs: Array<string> = [];

/**
 * Ignores everything it is told: these tests do not look at what another
 * domain does with it. Only the edit observer notes which sessions it was
 * told edited files.
 */
const ignoreSessions = Layer.mergeAll(
  Layer.succeed(
    SessionObserver,
    SessionObserver.of({
      sessionReported: () => Effect.void,
      sessionExited: () => Effect.void,
      inputsDropped: ({ refusal }) => Effect.sync(() => void droppedReasons.push(refusal)),
    }),
  ),
  Layer.succeed(
    SessionEditObserver,
    SessionEditObserver.of({
      filesEdited: (sessionId) => Effect.sync(() => void observedEdits.push(sessionId)),
      becameUnfinishedAgain: () => Effect.void,
    }),
  ),
  recordCancelledReviewInputs(cancelledReviewInputs),
);

/**
 * Builds the workspace service a session takes and releases its leases
 * through, with the runs domain answering whether a workspace step is running,
 * as in the real boot.
 */
const buildWorkspaceLayer = () =>
  WorkspaceServiceLayer.pipe(
    Layer.provideMerge(RunWorkspaceStepActivityLayer),
    Layer.provideMerge(SettingsLayer),
  );

const layer = SessionServiceLayer.pipe(
  Layer.provideMerge(buildWorkspaceLayer()),
  Layer.provideMerge(TaskServiceLayer.pipe(Layer.provide(TaskServicePortsLayer))),
  Layer.provideMerge(
    Layer.mergeAll(
      AuditLogLayer,
      PlatformEventsLayer,
      SessionTokensLayer,
      AccountUsageLayer,
      ignoreSessions,
      buildHostLayer(buildRealSecretsLayer()),
    ),
  ),
  Layer.provideMerge(TestDatabase),
);

const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof layer>>) =>
  Effect.runPromise(Effect.provide(effect, layer));

const at = "2026-09-07T10:00:00.000Z";

/** Returns a layer whose logger appends each logged message to `logged`, its parts joined by spaces. */
const captureLogs = (logged: Array<string>) =>
  Layer.succeed(
    Logger.CurrentLoggers,
    new Set<Logger.Logger<unknown, unknown>>([
      {
        log: (entry: { readonly message: ReadonlyArray<unknown> }): void => {
          logged.push(entry.message.map(String).join(" "));
        },
      } as unknown as Logger.Logger<unknown, unknown>,
    ]),
  );

/** Returns a new canonical v7 id, the only id format the database accepts. */
const mintId = () => uuidToString(mintUuid());

/** Encodes a spec the way `create` stores it on a queued row. */
const encodeSpec = Schema.encodeUnknownSync(SessionSpec);

const buildSpec = (providerAccountId: string, model: string): SessionSpec => ({
  providerAccountId,
  workspaceId: null,
  modelSelection: { model, options: {} },
  accessMode: "approval-required",
  timeouts: { inactivityMs: 60_000, absoluteMs: 3_600_000 },
});

/** Inserts one queued session on a runner, the way `create` stores one. */
const insertQueuedSession = (
  runnerId: string,
  options: {
    readonly providerAccountId: string;
    /** The harness the session runs in. Without it, `an-adapter`. */
    readonly harnessId?: string;
    readonly spec: SessionSpec;
    /** Stores this string as the spec, as is, instead of encoding `spec`. */
    readonly storedSpec?: string;
    readonly checkoutBranch?: string;
    readonly githubConnectionId?: string;
    /** An existing profile row, for a test whose session token has to resolve. */
    readonly permissionProfileId?: string;
    /** The Agent the session runs as. Without it the session is a Thread. */
    readonly agentId?: string;
    /** The Task the session belongs to. Without it the session has none. */
    readonly taskId?: string | undefined;
    /** The actor stamp of whoever created the session. Without it, the user. */
    readonly createdBy?: string;
    /** The title the session starts with. Without it, `a session`. */
    readonly title?: string;
    /** The role the spawn gave. Without it, none. */
    readonly role?: string;
    /**
     * Stores no input with the session, like a row queued before a start
     * carried its first input. `create` always stores the prompt.
     */
    readonly withoutInput?: boolean;
  },
): Effect.Effect<string, SqlError, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sessions = yield* sessionRepository;
    const inputs = yield* inputRepository;
    const id = mintId();
    yield* withTransaction(
      sql,
      Effect.gen(function* () {
        yield* sessions.insert({
          id,
          title: options.title ?? "a session",
          role: options.role,
          permissionProfileId: options.permissionProfileId ?? mintId(),
          agentId: options.agentId,
          conversationId: undefined,
          step: undefined,
          providerAccountId: options.providerAccountId,
          harnessId: options.harnessId ?? HARNESS_ID,
          runnerId,
          workspaceId: null,
          projectId: undefined,
          taskId: options.taskId,
          checkoutBranch: options.checkoutBranch,
          githubConnectionId: options.githubConnectionId,
          requestedAccessMode: "approval-required",
          accessMode: "approval-required",
          // The spec is stored as is: a start frame's spec is decoded from exactly
          // this string.
          spec: options.storedSpec ?? JSON.stringify(encodeSpec(options.spec)),
          modelSelection: options.spec.modelSelection,
          parentSessionId: undefined,
          createdBy: options.createdBy ?? "user",
          seenThroughAt: undefined,
          at,
        });
        if (options.withoutInput !== true) {
          yield* inputs.insert({
            sessionId: id,
            source: "user",
            actor: "user",
            text: "begin",
            at,
          });
        }
      }),
    );
    return id;
  });

afterEach(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  homes = [];
});

/**
 * Builds the service layer with a gated `Secrets.values`: it signals `entered`
 * and then waits on `hold`. So an interruption that arrives there has to pass
 * through the credential reader's error handling. The rest of the stack is
 * real, over the same database, with its own master key in a temporary home.
 */
const buildGatedCredentialStack = (
  entered: Deferred.Deferred<void>,
  hold: Deferred.Deferred<void>,
) => {
  const gatedSecrets = Layer.effect(
    Secrets,
    Effect.map(Effect.provide(Secrets, buildRealSecretsLayer()), (inner) => ({
      ...inner,
      values: (owner: SecretOwner) =>
        Effect.andThen(
          Deferred.succeed(entered, undefined),
          Effect.andThen(Deferred.await(hold), inner.values(owner)),
        ),
    })),
  );
  return SessionServiceLayer.pipe(
    Layer.provideMerge(buildWorkspaceLayer()),
    Layer.provideMerge(TaskServiceLayer.pipe(Layer.provide(TaskServicePortsLayer))),
    Layer.provideMerge(
      Layer.mergeAll(
        AuditLogLayer,
        PlatformEventsLayer,
        SessionTokensLayer,
        AccountUsageLayer,
        ignoreSessions,
        gatedSecrets,
        buildHostLayer(gatedSecrets),
      ),
    ),
    Layer.provideMerge(TestDatabase),
  );
};

/**
 * Inserts a real GitHub connection with an encrypted token. The credential
 * reader reads a secret only for such a connection.
 */
const aGithubConnection = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* Secrets;
  const connections = yield* connectionRepository;
  return yield* withTransaction(
    sql,
    Effect.gen(function* () {
      const connection = yield* connections.insert({
        pluginId: "github",
        type: GITHUB_CONNECTION_TYPE,
        label: "work",
        displayName: "octocat",
        accountId: "583231",
        labels: [],
        config: {},
        at,
      });
      yield* secrets.set(
        { kind: "connection", id: connection.id },
        "pat",
        Redacted.make("ghp_a-real-looking-token"),
      );
      return connection.id;
    }),
  );
});

/** The harness the sessions of these tests run in unless a test names another. */
const HARNESS_ID = "an-adapter";

/** The home, model argument and credential the start frame carries for an account. */
const buildHarnessAccountFor = (providerAccountId: string): HarnessAccount => ({
  providerAccountId,
  harnessHome: `providers/${providerAccountId}`,
  modelArgument: "{model}",
  credentialVariables: ["AN_API_KEY"],
  credential: { variable: "AN_API_KEY", value: "a-key" },
});

/** Prepares the account the way the controller daemon does, with no database read. */
const prepareAccount = (providerAccountId: string): Effect.Effect<HarnessAccount> =>
  Effect.succeed(buildHarnessAccountFor(providerAccountId));

/**
 * Calls `claimStarts` the way the controller daemon does: inside the caller's
 * transaction. The controller has no local runner, no connection has a GitHub
 * account, and every session gets `coordination` as its coordination
 * paragraph, or none when it is left out. No harness is told about the catalog,
 * unless `findModelDeclarations` says otherwise.
 */
const claimStarting = (
  runnerId: string,
  room: number,
  coordination?: string,
  findModelDeclarations: StartNeeds["findModelDeclarations"] = () => Effect.succeed(undefined),
  negotiatedCapabilities: ReadonlyArray<string> = [],
): Effect.Effect<ReadonlyArray<StartRequest>, SqlError, SessionService | SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sessions = yield* SessionService;
    return yield* withTransaction(
      sql,
      sessions.claimStarts(runnerId, room, {
        readGithubAccount: () => Effect.succeed(undefined),
        readGitIdentity: () => Effect.succeed(undefined),
        requireAccountRunnable: () => Effect.void,
        prepareHarnessAccount: prepareAccount,
        findModelDeclarations,
        buildCoordination: () => Effect.succeed(coordination),
        runner: { name: "a runner", negotiatedCapabilities },
        localRunnerId: undefined,
      }),
    );
  });

/** Reads a session's token hash directly from the row. */
const readTokenHash = (sessionId: string) =>
  Effect.map(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) =>
        sql<{ readonly token_hash: string | null }>`
          SELECT token_hash FROM sessions WHERE id = unhex(${sessionId.replaceAll("-", "")})
        `,
    ),
    (rows) => rows[0]!.token_hash,
  );

/** Reads a session's current status. */
const readStatus = (sessionId: string) =>
  Effect.flatMap(sessionRepository, (rows) =>
    Effect.map(rows.one(sessionId), (row) => Option.getOrThrow(row).status),
  );

/** Returns the frames a claim returned, keyed by session id. */
const mapFramesBySession = (claimed: ReadonlyArray<StartRequest>): Map<string, SessionStart> =>
  new Map(claimed.map((claim) => [claim.sessionId, claim.frame] as const));

describe("SessionService.claimStarts", () => {
  it("returns one complete sessionStart frame per session it moved to starting", async () => {
    const result = await run(
      Effect.gen(function* () {
        const rows = yield* sessionRepository;
        const providerAccountId = mintId();
        const runnerId = mintId();
        const specOnBranch = buildSpec(providerAccountId, "clever");
        const specPlain = buildSpec(providerAccountId, "fast");
        const onBranch = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec: specOnBranch,
          checkoutBranch: "feature-x",
        });
        const plain = yield* insertQueuedSession(runnerId, { providerAccountId, spec: specPlain });
        const claimed = yield* claimStarting(runnerId, 2);
        const inputs = yield* inputRepository;
        return {
          claimed,
          providerAccountId,
          onBranch,
          plain,
          specOnBranch,
          specPlain,
          onBranchAfter: yield* Effect.map(rows.one(onBranch), Option.getOrUndefined),
          plainAfter: yield* Effect.map(rows.one(plain), Option.getOrUndefined),
          onBranchInput: yield* Effect.map(
            inputs.read(claimed.find((claim) => claim.sessionId === onBranch)!.input.id),
            Option.getOrUndefined,
          ),
        };
      }),
    );

    expect(result.claimed).toHaveLength(2);
    const frames = mapFramesBySession(result.claimed);
    expect([...frames.keys()].sort()).toEqual([result.onBranch, result.plain].sort());

    const branch = frames.get(result.onBranch)!;
    expect(branch._tag).toBe("sessionStart");
    expect(branch.harnessId).toBe("an-adapter");
    expect(branch.harnessAccount).toEqual(buildHarnessAccountFor(result.providerAccountId));
    // Decoded from the spec the row stores, not built again from other fields.
    expect(branch.spec).toStrictEqual(result.specOnBranch);
    expect(branch.checkoutBranch).toBe("feature-x");
    expect(typeof branch.token).toBe("string");
    expect(branch.token.length).toBeGreaterThan(0);

    const plain = frames.get(result.plain)!;
    expect(plain.spec).toStrictEqual(result.specPlain);
    // When the row has no branch, the frame has no `checkoutBranch` key at all.
    expect("checkoutBranch" in plain).toBe(false);

    // Both claimed rows moved to `starting`.
    expect(result.onBranchAfter?.status).toBe("starting");
    expect(result.plainAfter?.status).toBe("starting");

    // The frame carries the session's waiting input, claimed in the same
    // transaction, with the model selection the session runs on.
    const input = result.onBranchInput;
    expect(input).toMatchObject({ status: "queued", text: "begin" });
    expect(input!.sentAt).not.toBeNull();
    expect(branch.requestId).toBe(input!.id);
    expect(branch.input).toStrictEqual({
      text: "begin",
      modelSelection: result.specOnBranch.modelSelection,
    });
    expect(result.claimed.find((claim) => claim.sessionId === result.onBranch)?.input).toEqual(
      input,
    );
  });

  it("puts the account's catalog on the frame, an empty one included, asking once for each account and harness", async () => {
    const catalog: ReadonlyArray<ModelDeclaration> = [
      { slug: "api-only", name: "API only", imageInput: null, contextWindow: 200_000 },
    ];
    const asked: Array<ReadonlyArray<string>> = [];
    const claimAll = (declarations: ReadonlyArray<ModelDeclaration>) =>
      run(
        Effect.gen(function* () {
          const providerAccountId = mintId();
          const runnerId = mintId();
          yield* insertQueuedSession(runnerId, {
            providerAccountId,
            spec: buildSpec(providerAccountId, "clever"),
          });
          yield* insertQueuedSession(runnerId, {
            providerAccountId,
            spec: buildSpec(providerAccountId, "other"),
          });
          const claimed = yield* claimStarting(runnerId, 2, undefined, (...args) => {
            asked.push(args);
            return Effect.succeed(declarations);
          });
          return { claimed, providerAccountId };
        }),
      );

    const full = await claimAll(catalog);
    expect(full.claimed.map((claim) => claim.frame.catalogModels)).toEqual([catalog, catalog]);
    expect(asked).toEqual([[full.providerAccountId, HARNESS_ID]]);

    const empty = await claimAll([]);
    expect(empty.claimed.map((claim) => claim.frame.catalogModels)).toEqual([[], []]);
  });

  it("leaves catalogModels off the frame when the harness is told nothing about the catalog", async () => {
    const claimed = await run(
      Effect.gen(function* () {
        const providerAccountId = mintId();
        const runnerId = mintId();
        yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
        });
        return yield* claimStarting(runnerId, 1);
      }),
    );

    expect(claimed).toHaveLength(1);
    expect("catalogModels" in claimed[0]!.frame).toBe(false);
  });

  it("ends a queued session, with the reason, when its account cannot be prepared", async () => {
    // A refusal never passes by itself: retrying it on every pass would only
    // log it again and keep the account from being deleted.
    const refusals = [
      createInvalidStateError("the key could not be decrypted"),
      createNotFoundError("no such provider account"),
    ];
    for (const refusal of refusals) {
      const result = await run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const sessions = yield* SessionService;
          const runnerId = mintId();
          const refusedAccountId = mintId();
          const fineAccountId = mintId();
          const refused = yield* insertQueuedSession(runnerId, {
            providerAccountId: refusedAccountId,
            spec: buildSpec(refusedAccountId, "clever"),
          });
          // Claimed in the same pass: a refusal ends one session, not the batch.
          const fine = yield* insertQueuedSession(runnerId, {
            providerAccountId: fineAccountId,
            spec: buildSpec(fineAccountId, "clever"),
          });
          const claimed = yield* withTransaction(
            sql,
            sessions.claimStarts(runnerId, 2, {
              readGithubAccount: () => Effect.succeed(undefined),
              readGitIdentity: () => Effect.succeed(undefined),
              requireAccountRunnable: () => Effect.void,
              prepareHarnessAccount: (id) =>
                id === refusedAccountId ? Effect.fail(refusal) : prepareAccount(id),
              findModelDeclarations: () => Effect.succeed(undefined),
              buildCoordination: () => Effect.succeed(undefined),
              runner: { name: "a runner", negotiatedCapabilities: [] },
              localRunnerId: undefined,
            }),
          );
          const again = yield* claimStarting(runnerId, 2);
          const exitRows = yield* sql<{ readonly event: string }>`
            SELECT event FROM session_stream WHERE session_id = ${uuidFromString(refused)}
          `;
          const inputRows = yield* sql<{ readonly status: string; readonly reason: string | null }>`
            SELECT status, reason FROM session_inputs WHERE session_id = ${uuidFromString(refused)}
          `;
          return {
            claimed: claimed.map((claim) => claim.sessionId),
            again,
            refused,
            fine,
            refusedStatus: yield* readStatus(refused),
            fineStatus: yield* readStatus(fine),
            exitRows,
            inputRows,
          };
        }),
      );

      expect(result.claimed).toEqual([result.fine]);
      expect(result.fineStatus).toBe("starting");
      expect(result.refusedStatus).toBe("exited");
      expect(result.again).toEqual([]);
      expect(JSON.stringify(result.exitRows)).toContain(refusal.error.message);
      expect(result.inputRows).toEqual([{ status: "cancelled", reason: refusal.error.message }]);
    }
  });

  it("ends a queued session, with the reason, when its account can no longer run on the runner", async () => {
    // Queued under the rule of that moment: a sign-in or a harness may have
    // gone before the runner has room. The check runs once per account and
    // harness, however many sessions are queued.
    const reason = "Anthropic · work is not signed in on that machine";
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const runnerId = mintId();
        const lostAccountId = mintId();
        const fineAccountId = mintId();
        const lost = yield* insertQueuedSession(runnerId, {
          providerAccountId: lostAccountId,
          spec: buildSpec(lostAccountId, "clever"),
        });
        const lostToo = yield* insertQueuedSession(runnerId, {
          providerAccountId: lostAccountId,
          spec: buildSpec(lostAccountId, "clever"),
        });
        const fine = yield* insertQueuedSession(runnerId, {
          providerAccountId: fineAccountId,
          spec: buildSpec(fineAccountId, "clever"),
        });
        const asked: Array<string> = [];
        const claimed = yield* withTransaction(
          sql,
          sessions.claimStarts(runnerId, 3, {
            readGithubAccount: () => Effect.succeed(undefined),
            readGitIdentity: () => Effect.succeed(undefined),
            requireAccountRunnable: (id) => {
              asked.push(id);
              return id === lostAccountId
                ? Effect.fail(createInvalidStateError(reason))
                : Effect.void;
            },
            prepareHarnessAccount: prepareAccount,
            findModelDeclarations: () => Effect.succeed(undefined),
            buildCoordination: () => Effect.succeed(undefined),
            runner: { name: "a runner", negotiatedCapabilities: [] },
            localRunnerId: undefined,
          }),
        );
        const inputRows = yield* sql<{ readonly status: string; readonly reason: string | null }>`
          SELECT status, reason FROM session_inputs WHERE session_id = ${uuidFromString(lost)}
        `;
        return {
          claimed: claimed.map((claim) => claim.sessionId),
          asked,
          fine,
          lostStatus: yield* readStatus(lost),
          lostTooStatus: yield* readStatus(lostToo),
          inputRows,
        };
      }),
    );

    expect(result.claimed).toEqual([result.fine]);
    expect(result.lostStatus).toBe("exited");
    expect(result.lostTooStatus).toBe("exited");
    expect(result.asked).toHaveLength(2);
    expect(result.inputRows).toEqual([{ status: "cancelled", reason }]);
  });

  it("adds the coordination paragraph to the spec the frame carries", async () => {
    const coordination = "Other agent sessions may work on the same repositories as you.";
    const result = await run(
      Effect.gen(function* () {
        const providerAccountId = mintId();
        const runnerId = mintId();
        const spec = buildSpec(providerAccountId, "clever");
        yield* insertQueuedSession(runnerId, { providerAccountId, spec });
        return { spec, claimed: yield* claimStarting(runnerId, 1, coordination) };
      }),
    );

    expect(result.claimed[0]?.frame.spec).toStrictEqual({ ...result.spec, coordination });
  });

  it("skips a queued session that never ran and has no waiting input, leaves it queued, and warns once", async () => {
    // A row queued before a start carried its first input. A start without
    // an input would open no turn, so the session is left for a person to
    // see, not started empty.
    const logged: Array<string> = [];
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const rows = yield* sessionRepository;
          const providerAccountId = mintId();
          const runnerId = mintId();
          const legacy = yield* insertQueuedSession(runnerId, {
            providerAccountId,
            spec: buildSpec(providerAccountId, "clever"),
            withoutInput: true,
          });
          const current = yield* insertQueuedSession(runnerId, {
            providerAccountId,
            spec: buildSpec(providerAccountId, "clever"),
          });
          const claimed = yield* claimStarting(runnerId, 2);
          // Every later dispatch pass reads the row again.
          yield* claimStarting(runnerId, 2);
          return {
            claimed: claimed.map((claim) => claim.sessionId),
            current,
            legacy,
            legacyAfter: yield* Effect.map(rows.one(legacy), Option.getOrUndefined),
          };
        }),
        layer.pipe(Layer.provideMerge(captureLogs(logged))),
      ),
    );

    expect(result.claimed).toEqual([result.current]);
    expect(result.legacyAfter?.status).toBe("queued");
    const warnings = logged.filter((line) => line.includes("never ran"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(result.legacy);
  });

  it("moves a resumed session with no waiting input back to the exit it was resumed from", async () => {
    // A resume queues a session for the input that woke it. If that input
    // is gone by the time dispatch reads the row, the resumed process would
    // have nothing to do, so the session goes back to being exited.
    const exitedAt = "2026-09-07T09:00:00.000Z";
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sessionRepository;
        const workspaces = yield* WorkspaceService;
        const providerAccountId = mintId();
        // A runner that is not retired, a ready workspace on it and a known
        // transcript: everything the session needs to read as resumable.
        const arranged = yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const runnerId = mintId();
            yield* sql`
          INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                               credential_hash, created_at, updated_at)
          VALUES (${uuidFromString(runnerId)}, ${runnerId}, 'online', 'active', 0, '[]',
                  'a hash', ${at}, ${at})
        `;
            const workspaceId = mintId();
            yield* sql`
          INSERT INTO workspaces (id, runner_id, kind, status, created_at)
          VALUES (${uuidFromString(workspaceId)}, ${uuidFromString(runnerId)}, 'ephemeral',
                  'ready', ${at})
        `;
            const spec = JSON.stringify(encodeSpec(buildSpec(providerAccountId, "clever")));
            const sessionId = yield* insertQueuedSession(runnerId, {
              providerAccountId,
              spec: buildSpec(providerAccountId, "clever"),
              withoutInput: true,
            });
            yield* sql`
          UPDATE sessions SET workspace_id = ${uuidFromString(workspaceId)}
          WHERE id = ${uuidFromString(sessionId)}
        `;
            yield* rows.bind(sessionId, runnerId, providerAccountId, "native-1");
            const holder = { kind: "session", id: sessionId } as const;
            yield* workspaces.acquire(holder, workspaceId, exitedAt);
            const { lastActivityAt: lastActiveBeforeExit } = Option.getOrThrow(
              yield* rows.one(sessionId),
            );
            yield* rows.moved(sessionId, "exited", exitedAt);
            yield* workspaces.release(holder, "idle", exitedAt);
            // What a resume writes: the row back on the queue, the lease taken
            // again, and the crash-loop guard armed.
            yield* rows.resume(sessionId, spec);
            yield* workspaces.acquire(holder, workspaceId, at);
            yield* rows.setCrashGuardArmed(sessionId, true);
            return { runnerId, sessionId, lastActiveBeforeExit };
          }),
        );
        const { runnerId, sessionId, lastActiveBeforeExit } = arranged;

        const claimed = yield* claimStarting(runnerId, 1);
        const stream = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM session_stream WHERE session_id = ${uuidFromString(sessionId)}
        `;
        const leases = yield* sql<{
          readonly released_at: string | null;
          readonly retention: string | null;
          readonly kept_until: string | null;
        }>`
          SELECT released_at, retention, kept_until FROM workspace_leases
          WHERE holder_id = ${uuidFromString(sessionId)}
        `;
        return {
          claimed,
          after: Option.getOrThrow(yield* rows.one(sessionId)),
          lastActiveBeforeExit,
          streamRows: stream[0]!.count,
          leases,
        };
      }),
    );

    expect(result.claimed).toEqual([]);
    expect(result.after).toMatchObject({
      status: "exited",
      exitedAt,
      resumable: true,
      // The resume armed the guard, and it goes back to disarmed. Neither the
      // exit nor the resume touched the last activity.
      crashGuardArmed: false,
      lastActivityAt: result.lastActiveBeforeExit,
    });
    expect(result.lastActiveBeforeExit).not.toBe(exitedAt);
    // Nothing exited again, so no exit was written to the stream.
    expect(result.streamRows).toBe(0);
    // The session can still be resumed, so the workspace is kept for the
    // idle window of thirty days, counted from the original exit.
    expect(result.leases).toEqual([
      {
        released_at: exitedAt,
        retention: "idle",
        kept_until: new Date(Date.parse(exitedAt) + 30 * 24 * 3_600_000).toISOString(),
      },
    ]);
  });

  it("creates a new token and stores only its hash on the row", async () => {
    const result = await run(
      Effect.gen(function* () {
        const providerAccountId = mintId();
        const runnerId = mintId();
        const first = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
        });
        const second = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
        });
        const claimed = yield* claimStarting(runnerId, 2);
        return {
          claimed,
          first,
          second,
          firstHash: yield* readTokenHash(first),
          secondHash: yield* readTokenHash(second),
        };
      }),
    );

    expect(result.claimed).toHaveLength(2);
    const frames = mapFramesBySession(result.claimed);
    const firstFrame = frames.get(result.first)!;
    const secondFrame = frames.get(result.second)!;
    // The row stores the hash of the token the frame carries, never the token.
    expect(hashToken(firstFrame.token)).toBe(result.firstHash);
    expect(firstFrame.token).not.toBe(result.firstHash);
    expect(hashToken(secondFrame.token)).toBe(result.secondHash);
    // Created per start: two sessions in one claim never share a token.
    expect(firstFrame.token).not.toBe(secondFrame.token);
  });

  it("leaves any number of undecodable rows queued and starts the row behind them, even with room for one", async () => {
    const result = await run(
      Effect.gen(function* () {
        const providerAccountId = mintId();
        const runnerId = mintId();
        // Valid JSON that the current `SessionSpec` schema fails to decode.
        // This is what a queued row looks like after the schema changed
        // under it.
        const poisoned: Array<string> = [];
        for (let i = 0; i < 6; i += 1) {
          poisoned.push(
            yield* insertQueuedSession(runnerId, {
              providerAccountId,
              spec: buildSpec(providerAccountId, "clever"),
              storedSpec: "{}",
            }),
          );
        }
        const good = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
        });
        const claimed = yield* claimStarting(runnerId, 1);
        return {
          claimed,
          good,
          goodAfter: yield* readStatus(good),
          poisonedAfter: yield* Effect.forEach(poisoned, readStatus),
        };
      }),
    );

    // Six undecodable rows first and room for one: the loop reaches the valid
    // row behind them and gives it the one place.
    expect(result.claimed.map((claim) => claim.sessionId)).toEqual([result.good]);
    expect(result.goodAfter).toBe("starting");
    // The bad rows are not claimed: they stay queued, where a user can see
    // and stop them.
    expect(result.poisonedAfter).toEqual(Array(6).fill("queued"));
  });

  it("passes an interruption on instead of logging it as an unreadable connection", async () => {
    const entered = Effect.runSync(Deferred.make<void>());
    const hold = Effect.runSync(Deferred.make<void>());
    const logged: Array<string> = [];
    const stack = buildGatedCredentialStack(entered, hold).pipe(
      Layer.provideMerge(captureLogs(logged)),
    );
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const accounts = yield* githubAccounts;
          const connectionId = yield* aGithubConnection;
          const reader = yield* Effect.forkChild(accounts.readGithubAccount(connectionId));
          yield* Deferred.await(entered);
          // The interruption arrives through the dependency itself, as a
          // catchable cause. The reader's error handling must not treat it as
          // an unreadable connection.
          yield* Deferred.interrupt(hold);
          const exit = yield* Fiber.await(reader);
          return Exit.isFailure(exit);
        }),
        stack,
      ),
    );

    // The interruption came back out of the reader and was not logged. A
    // handler that treated it as an unreadable connection would have
    // returned no account and logged that.
    expect(result).toBe(true);
    expect(logged.filter((line) => line.includes("could not be read"))).toEqual([]);
  });

  it("rolls the claim back when interrupted inside the credential reader", async () => {
    const entered = Effect.runSync(Deferred.make<void>());
    const hold = Effect.runSync(Deferred.make<void>());
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const rows = yield* sessionRepository;
          const sessions = yield* SessionService;
          const accounts = yield* githubAccounts;
          const providerAccountId = mintId();
          const runnerId = mintId();
          const connectionId = yield* aGithubConnection;
          const sessionId = yield* insertQueuedSession(runnerId, {
            providerAccountId,
            spec: buildSpec(providerAccountId, "clever"),
            githubConnectionId: connectionId,
          });
          const claim = withTransaction(
            sql,
            sessions.claimStarts(runnerId, 1, {
              readGithubAccount: accounts.readGithubAccount,
              readGitIdentity: accounts.readGitIdentity,
              requireAccountRunnable: () => Effect.void,
              prepareHarnessAccount: prepareAccount,
              findModelDeclarations: () => Effect.succeed(undefined),
              buildCoordination: () => Effect.succeed(undefined),
              runner: { name: "a runner", negotiatedCapabilities: [] },
              localRunnerId: undefined,
            }),
          );
          const fiber = yield* Effect.forkChild(claim);
          yield* Deferred.await(entered);
          // Like a shutdown: the dispatch fiber, waiting inside the credential
          // reader's dependency, is interrupted without waiting for it to
          // finish.
          yield* Fiber.interrupt(fiber);
          return {
            after: yield* Effect.map(rows.one(sessionId), Option.getOrUndefined),
            hash: yield* readTokenHash(sessionId),
          };
        }),
        buildGatedCredentialStack(entered, hold),
      ),
    );

    // The claim rolled back with the interruption: the row is still queued,
    // and no token hash was stored. Whatever the reader's error handling does
    // with an interruption, the transaction never commits an interrupted
    // claim.
    expect(result.after?.status).toBe("queued");
    expect(result.hash).toBeNull();
  });
});

/** The harness of the MCP tests that can be given the gateway's entry. */
const NATIVE_MCP_HARNESS_ID = "mcptest/native";

/**
 * A second harness that can be given the gateway's entry, for a runner that
 * negotiated the capability of the first harness only (Codex on a runner that
 * maps the entry for Claude Code and not yet for Codex).
 */
const OTHER_NATIVE_MCP_HARNESS_ID = "mcptest/other";

/** The harness of the MCP tests that cannot (`mcpPassthrough: "unsupported"`). */
const BARE_MCP_HARNESS_ID = "mcptest/bare";

/** The contribution of the plugin whose MCP servers the tests list. */
const DESK_SERVER_CONTRIBUTION_ID = "mcpdesk/desk";

/** The contribution of a second plugin, which a test can stop without stopping the first. */
const OTHER_DESK_SERVER_CONTRIBUTION_ID = "mcpother/desk";

/**
 * Registers the four harnesses of the MCP tests, which the claim reads
 * `mcpPassthrough` from, and the two plugins that offer the tests' MCP
 * servers.
 */
const bootMcpHarnesses = Effect.flatMap(PluginHost, (host) => {
  const native = buildHarnessDefinition("native");
  return host.boot([
    createPluginFixture({
      id: "mcptest",
      definitions: [
        native,
        buildHarnessDefinition("other"),
        {
          ...buildHarnessDefinition("bare"),
          declared: { ...native.declared, mcpPassthrough: "unsupported" },
        },
      ],
    }).plugin,
    // The harness a runner of the first MCP Gateway build gives the entry to.
    createPluginFixture({
      id: "claude-code",
      definitions: [buildHarnessDefinition("claude-code")],
    }).plugin,
    buildMcpServerPlugin("mcpdesk"),
    buildMcpServerPlugin("mcpother"),
  ]);
});

/** Inserts a permission profile with the grants given and returns its id. */
const aProfileWith = (grants: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = mintId();
    yield* withTransaction(
      sql,
      sql`
        INSERT INTO permission_profiles (id, name, grants, shipped, created_at, updated_at)
        VALUES (${uuidFromString(id)}, ${`profile ${id}`}, ${JSON.stringify(grants)}, 0, ${at}, ${at})
      `,
    );
    return id;
  });

/** What an MCP server is in these tests: its name and what the checks last wrote about it. */
interface TestMcpServer {
  readonly name: string;
  readonly status: "checking" | "ready" | "needs-sign-in" | "unreachable" | "error";
  readonly enabled?: boolean;
  /** The status of the server's Connection, `connected` unless given. */
  readonly connectionStatus?: "connected" | "needs-reauth" | "disabled";
  /** The contribution the server comes from, `DESK_SERVER_CONTRIBUTION_ID` unless given. */
  readonly contributionId?: string;
}

/** Inserts the MCP servers on a Connection of their own each, and returns their ids in order. */
const insertMcpServers = (servers: ReadonlyArray<TestMcpServer>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const connections = yield* connectionRepository;
    const mcpServers = yield* mcpServerRepository;
    return yield* withTransaction(
      sql,
      Effect.forEach(servers, (server) =>
        Effect.gen(function* () {
          const contributionId = server.contributionId ?? DESK_SERVER_CONTRIBUTION_ID;
          // The Connection is of the type the contribution needs, which is `<plugin id>/desk`.
          const pluginId = contributionId.slice(0, contributionId.indexOf("/"));
          const connection = yield* connections.insert({
            pluginId,
            type: `${pluginId}/desk`,
            label: server.name,
            displayName: server.name,
            accountId: `account-${server.name}`,
            labels: [],
            config: {},
            at,
          });
          const stored = yield* mcpServers.insertPlugin({
            name: server.name,
            contributionId,
            connectionId: connection.id,
            accountId: `account-${server.name}`,
            connectionGeneration: 0,
            at,
          });
          if (server.connectionStatus !== undefined) {
            yield* sql`
              UPDATE connections SET status = ${server.connectionStatus}
              WHERE id = ${uuidFromString(connection.id)}`;
          }
          yield* sql`
            UPDATE mcp_servers SET status = ${server.status},
              enabled = ${server.enabled === false ? 0 : 1}
            WHERE id = ${uuidFromString(stored.id)}`;
          return stored.id;
        }),
      ),
    );
  });

/** Queues a session on `harnessId` and profile `permissionProfileId`, with the servers as its list. */
const insertQueuedSessionWithServers = (
  runnerId: string,
  options: {
    readonly harnessId: string;
    readonly permissionProfileId: string;
    readonly servers: ReadonlyArray<{ readonly id: string; readonly name: string }>;
  },
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sessionRepository;
    const providerAccountId = mintId();
    const sessionId = yield* insertQueuedSession(runnerId, {
      providerAccountId,
      spec: buildSpec(providerAccountId, "clever"),
      harnessId: options.harnessId,
      permissionProfileId: options.permissionProfileId,
    });
    yield* withTransaction(
      sql,
      rows.replaceMcpServers(
        sessionId,
        options.servers.map((server) => server.id),
      ),
    );
    return sessionId;
  });

/** Returns the events of the session's stream that have the given tag, in order, as stored. */
const readStreamEvents = (sessionId: string, tag: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly event: string }>`
      SELECT event FROM session_stream
      WHERE session_id = ${uuidFromString(sessionId)}
        AND json_extract(event, '$._tag') = ${tag}
      ORDER BY position`;
    return rows.map(
      (row) =>
        JSON.parse(row.event) as {
          readonly message: string;
          readonly turnId?: string;
          readonly mcpServers?: unknown;
        },
    );
  });

/** Returns the `runtime.warning` events of the session's stream, in order. */
const readRuntimeWarnings = (sessionId: string) => readStreamEvents(sessionId, "runtime.warning");

/** Returns the reason of each entry of the session's list, in list order, by the server's name. */
const readLeftOut = (sessionId: string) =>
  Effect.gen(function* () {
    const rows = yield* sessionRepository;
    return (yield* rows.one(sessionId))
      .pipe(Option.getOrThrow)
      .mcpServers.map((entry) => [entry.name, entry.leftOut] as const);
  });

describe("the MCP servers of a session at a start", () => {
  /**
   * The capabilities of a runner that maps the gateway's entry for every
   * harness that can take it. No runner lists one for the bare harness, which
   * cannot.
   */
  const withMcp = [NATIVE_MCP_HARNESS_ID, OTHER_NATIVE_MCP_HARNESS_ID].map(
    buildMcpServersCapability,
  );

  it("records why each server cannot be called, and writes one warning that names them", async () => {
    const result = await run(
      Effect.gen(function* () {
        yield* bootMcpHarnesses;
        const runnerId = mintId();
        const ids = yield* insertMcpServers([
          { name: "sentry", status: "ready" },
          { name: "linear", status: "needs-sign-in" },
          { name: "github", status: "ready", enabled: false },
          { name: "fresh", status: "checking" },
        ]);
        const sessionId = yield* insertQueuedSessionWithServers(runnerId, {
          harnessId: NATIVE_MCP_HARNESS_ID,
          permissionProfileId: yield* aProfileWith(["mcp.use"]),
          servers: ["sentry", "linear", "github", "fresh"].map((name, index) => ({
            id: ids[index]!,
            name,
          })),
        });

        yield* claimStarting(runnerId, 1, undefined, undefined, withMcp);

        return {
          ids,
          leftOut: yield* readLeftOut(sessionId),
          warnings: yield* readRuntimeWarnings(sessionId),
        };
      }),
    );

    expect(result.leftOut).toEqual([
      ["sentry", null],
      ["linear", "needs-sign-in"],
      ["github", "switched-off"],
      ["fresh", "checking"],
    ]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatchObject({
      message:
        "MCP servers not available in this session: linear (needs sign-in), github (switched off), fresh (still being checked)",
      mcpServers: [
        { mcpServerId: result.ids[1], reason: "needs-sign-in" },
        { mcpServerId: result.ids[2], reason: "switched-off" },
        { mcpServerId: result.ids[3], reason: "checking" },
      ],
    });
  });

  it("judges the servers without reading their stored tool lists", async () => {
    // A tool list can be several MiB, and the claim holds the database writer. The
    // column is made invalid JSON on purpose, past its CHECK: a claim that decoded
    // it would fail.
    const leftOut = await run(
      Effect.gen(function* () {
        yield* bootMcpHarnesses;
        const sql = yield* SqlClient.SqlClient;
        const runnerId = mintId();
        const ids = yield* insertMcpServers([
          { name: "sentry", status: "ready" },
          { name: "linear", status: "needs-sign-in" },
        ]);
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* sql`PRAGMA ignore_check_constraints = ON`;
            yield* sql`UPDATE mcp_servers SET tools = 'not json'`;
            yield* sql`PRAGMA ignore_check_constraints = OFF`;
          }),
        );
        const sessionId = yield* insertQueuedSessionWithServers(runnerId, {
          harnessId: NATIVE_MCP_HARNESS_ID,
          permissionProfileId: yield* aProfileWith(["mcp.use"]),
          servers: [
            { id: ids[0]!, name: "sentry" },
            { id: ids[1]!, name: "linear" },
          ],
        });

        yield* claimStarting(runnerId, 1, undefined, undefined, withMcp);

        return yield* readLeftOut(sessionId);
      }),
    );

    expect(leftOut).toEqual([
      ["sentry", null],
      ["linear", "needs-sign-in"],
    ]);
  });

  it("leaves out every server for the harness, the runner and the profile, in that order, and writes no warning when nothing is left out", async () => {
    const result = await run(
      Effect.gen(function* () {
        yield* bootMcpHarnesses;
        const withUse = yield* aProfileWith(["mcp.use"]);
        const withoutUse = yield* aProfileWith(["session.read"]);
        const [ready] = yield* insertMcpServers([{ name: "sentry", status: "ready" }]);
        const list = [{ id: ready!, name: "sentry" }];
        const oldRunner = mintId();
        const tooOld = yield* insertQueuedSessionWithServers(oldRunner, {
          harnessId: NATIVE_MCP_HARNESS_ID,
          permissionProfileId: withoutUse,
          servers: list,
        });
        yield* claimStarting(oldRunner, 1);

        const runnerId = mintId();
        const bare = yield* insertQueuedSessionWithServers(runnerId, {
          harnessId: BARE_MCP_HARNESS_ID,
          permissionProfileId: withoutUse,
          servers: list,
        });
        const ungranted = yield* insertQueuedSessionWithServers(runnerId, {
          harnessId: NATIVE_MCP_HARNESS_ID,
          permissionProfileId: withoutUse,
          servers: list,
        });
        const fine = yield* insertQueuedSessionWithServers(runnerId, {
          harnessId: NATIVE_MCP_HARNESS_ID,
          permissionProfileId: withUse,
          servers: list,
        });
        yield* claimStarting(runnerId, 3, undefined, undefined, withMcp);

        return {
          tooOld: yield* readLeftOut(tooOld),
          bare: yield* readLeftOut(bare),
          ungranted: yield* readLeftOut(ungranted),
          fine: yield* readLeftOut(fine),
          fineWarnings: yield* readRuntimeWarnings(fine),
          tooOldWarnings: yield* readRuntimeWarnings(tooOld),
        };
      }),
    );

    expect(result.tooOld).toEqual([["sentry", "runner-too-old"]]);
    expect(result.bare).toEqual([["sentry", "harness-unsupported"]]);
    expect(result.ungranted).toEqual([["sentry", "missing-grant"]]);
    expect(result.fine).toEqual([["sentry", null]]);
    expect(result.fineWarnings).toEqual([]);
    expect(result.tooOldWarnings).toHaveLength(1);
  });

  it("decides from the Connection and the plugin as they are at the claim, before anything wrote the server's status, and keeps the order of the reasons", async () => {
    const result = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* bootMcpHarnesses;
        const runnerId = mintId();
        const servers: ReadonlyArray<TestMcpServer> = [
          { name: "healthy", status: "ready" },
          { name: "connection-off", status: "ready", connectionStatus: "disabled" },
          { name: "reauth", status: "ready", connectionStatus: "needs-reauth" },
          {
            name: "plugin-stopped",
            status: "ready",
            contributionId: OTHER_DESK_SERVER_CONTRIBUTION_ID,
          },
          { name: "switched-off", status: "ready", enabled: false, connectionStatus: "disabled" },
          { name: "first-list", status: "checking", connectionStatus: "disabled" },
        ];
        const ids = yield* insertMcpServers(servers);
        yield* host.stop("mcpother");
        const sessionId = yield* insertQueuedSessionWithServers(runnerId, {
          harnessId: NATIVE_MCP_HARNESS_ID,
          permissionProfileId: yield* aProfileWith(["mcp.use"]),
          servers: servers.map((server, index) => ({ id: ids[index]!, name: server.name })),
        });

        yield* claimStarting(runnerId, 1, undefined, undefined, withMcp);

        return yield* readLeftOut(sessionId);
      }),
    );

    expect(result).toEqual([
      ["healthy", null],
      ["connection-off", "error"],
      ["reauth", "needs-sign-in"],
      ["plugin-stopped", "error"],
      ["switched-off", "switched-off"],
      ["first-list", "checking"],
    ]);
  });

  it("records again at the next start, which is how a resume starts", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        yield* bootMcpHarnesses;
        const runnerId = mintId();
        const ids = yield* insertMcpServers([
          { name: "sentry", status: "unreachable" },
          { name: "linear", status: "needs-sign-in" },
        ]);
        const sessionId = yield* insertQueuedSessionWithServers(runnerId, {
          harnessId: NATIVE_MCP_HARNESS_ID,
          permissionProfileId: yield* aProfileWith(["mcp.use"]),
          servers: [
            { id: ids[0]!, name: "sentry" },
            { id: ids[1]!, name: "linear" },
          ],
        });
        const [first] = yield* claimStarting(runnerId, 1, undefined, undefined, withMcp);
        const afterFirst = yield* readLeftOut(sessionId);

        // The runner never got the frame, so the session goes back to the queue,
        // and the user signs in to linear before it starts again.
        yield* withTransaction(sql, sessions.requeue(first!));
        yield* withTransaction(
          sql,
          sql`UPDATE mcp_servers SET status = 'ready' WHERE id = ${uuidFromString(ids[1]!)}`,
        );
        yield* claimStarting(runnerId, 1, undefined, undefined, withMcp);

        return {
          afterFirst,
          afterSecond: yield* readLeftOut(sessionId),
          warnings: yield* readRuntimeWarnings(sessionId),
        };
      }),
    );

    expect(result.afterFirst).toEqual([
      ["sentry", "unreachable"],
      ["linear", "needs-sign-in"],
    ]);
    expect(result.afterSecond).toEqual([
      ["sentry", "unreachable"],
      ["linear", null],
    ]);
    expect(result.warnings.map((warning) => warning.message)).toEqual([
      "MCP servers not available in this session: sentry (unreachable), linear (needs sign-in)",
      "MCP servers not available in this session: sentry (unreachable)",
    ]);
  });

  it("does nothing for a session with an empty list", async () => {
    const warnings = await run(
      Effect.gen(function* () {
        yield* bootMcpHarnesses;
        const runnerId = mintId();
        const sessionId = yield* insertQueuedSessionWithServers(runnerId, {
          harnessId: NATIVE_MCP_HARNESS_ID,
          permissionProfileId: yield* aProfileWith([]),
          servers: [],
        });
        yield* claimStarting(runnerId, 1);
        return yield* readRuntimeWarnings(sessionId);
      }),
    );

    expect(warnings).toEqual([]);
  });

  /** The entry a start gives the harness for the MCP Gateway. */
  const GATEWAY_ENTRY = { name: "tools", type: "http", url: "/mcp", bearer: "session-token" };

  /** Reads the spec the session's row stores, as written. */
  const readStoredSpec = (sessionId: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly spec: string }>`
        SELECT spec FROM sessions WHERE id = ${uuidFromString(sessionId)}`;
      return JSON.parse(rows[0]!.spec) as Record<string, unknown>;
    });

  it("puts the gateway entry on the frame of a start and of the next one, only for a runner and a harness that can take it, and never stores it", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        yield* bootMcpHarnesses;
        const profile = yield* aProfileWith([]);
        const queue = (runnerId: string, harnessId: string) =>
          insertQueuedSessionWithServers(runnerId, {
            harnessId,
            permissionProfileId: profile,
            servers: [],
          });
        const capable = mintId();
        const oldRunner = mintId();
        const bareRunner = mintId();
        // The list is empty in each of them: the entry does not depend on it.
        const native = yield* queue(capable, NATIVE_MCP_HARNESS_ID);
        yield* queue(oldRunner, NATIVE_MCP_HARNESS_ID);
        yield* queue(bareRunner, BARE_MCP_HARNESS_ID);

        const [first] = yield* claimStarting(capable, 1, undefined, undefined, withMcp);
        const [tooOld] = yield* claimStarting(oldRunner, 1);
        const [bare] = yield* claimStarting(bareRunner, 1, undefined, undefined, withMcp);
        // A start sent again, which is how a resume reaches the claim.
        yield* withTransaction(sql, sessions.requeue(first!));
        const [again] = yield* claimStarting(capable, 1, undefined, undefined, withMcp);

        return {
          first: first!.frame.spec,
          tooOld: tooOld!.frame.spec,
          bare: bare!.frame.spec,
          again: again!.frame.spec,
          stored: yield* readStoredSpec(native),
        };
      }),
    );

    expect(result.first.mcpServers).toEqual([GATEWAY_ENTRY]);
    expect(result.again.mcpServers).toEqual([GATEWAY_ENTRY]);
    expect(result.tooOld.mcpServers).toBeUndefined();
    expect(result.bare.mcpServers).toBeUndefined();
    expect(result.stored).not.toHaveProperty("mcpServers");
  });

  it("gives the entry for a harness only to a runner that negotiated the capability of that harness, and leaves its servers out as runner-too-old otherwise", async () => {
    const result = await run(
      Effect.gen(function* () {
        yield* bootMcpHarnesses;
        const [sentry] = yield* insertMcpServers([{ name: "sentry", status: "ready" }]);
        const profile = yield* aProfileWith(["mcp.use"]);
        const start = (
          negotiated: ReadonlyArray<string>,
          harnessId = OTHER_NATIVE_MCP_HARNESS_ID,
        ) =>
          Effect.gen(function* () {
            const runnerId = mintId();
            const sessionId = yield* insertQueuedSessionWithServers(runnerId, {
              harnessId,
              permissionProfileId: profile,
              servers: [{ id: sentry!, name: "sentry" }],
            });
            const [claimed] = yield* claimStarting(runnerId, 1, undefined, undefined, negotiated);
            return {
              spec: claimed!.frame.spec,
              leftOut: yield* readLeftOut(sessionId),
              warnings: yield* readRuntimeWarnings(sessionId),
            };
          });
        return {
          // This runner maps the entry for the native harness only.
          otherHarnessOnly: yield* start([buildMcpServersCapability(NATIVE_MCP_HARNESS_ID)]),
          // A runner of the first MCP Gateway build lists only the plain capability,
          // which stands for Claude Code alone: too old for any other harness.
          plainOnly: yield* start(["mcpServers"]),
          plainOnlyForClaudeCode: yield* start(["mcpServers"], "claude-code/claude-code"),
          matching: yield* start([buildMcpServersCapability(OTHER_NATIVE_MCP_HARNESS_ID)]),
        };
      }),
    );

    for (const tooOld of [result.otherHarnessOnly, result.plainOnly]) {
      expect(tooOld.spec.mcpServers).toBeUndefined();
      expect(tooOld.leftOut).toEqual([["sentry", "runner-too-old"]]);
      expect(tooOld.warnings).toEqual([
        expect.objectContaining({
          message:
            "MCP servers not available in this session: sentry (its runner is too old to reach MCP servers)",
        }),
      ]);
    }
    expect(result.plainOnlyForClaudeCode.spec.mcpServers).toEqual([GATEWAY_ENTRY]);
    expect(result.plainOnlyForClaudeCode.leftOut).toEqual([["sentry", null]]);
    expect(result.matching.spec.mcpServers).toEqual([GATEWAY_ENTRY]);
    expect(result.matching.leftOut).toEqual([["sentry", null]]);
    expect(result.matching.warnings).toEqual([]);
  });
});

describe("MCP servers added to a running session", () => {
  /** Inserts a runner row, which the warning reads the capabilities of. */
  const insertRunnerWithCapabilities = (capabilities: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const runnerId = mintId();
      yield* withTransaction(
        sql,
        sql`
          INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                               credential_hash, negotiated_capabilities, created_at, updated_at)
          VALUES (${uuidFromString(runnerId)}, ${runnerId}, 'online', 'active', 0, '[]',
                  ${`hash-${runnerId}`}, ${JSON.stringify(capabilities)}, ${at}, ${at})`,
      );
      return runnerId;
    });

  /** Starts an idle session with an empty list, adds a server to it, and returns the warnings it wrote. */
  const addServerToRunningSession = (
    name: string,
    harnessId: string,
    capabilities: ReadonlyArray<string>,
    afterStart: (
      runnerId: string,
      sessionId: string,
    ) => Effect.Effect<unknown, unknown, SqlClient.SqlClient> = () => Effect.void,
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionService;
      const rows = yield* sessionRepository;
      const runnerId = yield* insertRunnerWithCapabilities(capabilities);
      const [sentry] = yield* insertMcpServers([{ name, status: "ready" }]);
      const sessionId = yield* insertQueuedSessionWithServers(runnerId, {
        harnessId,
        permissionProfileId: yield* aProfileWith(["mcp.use"]),
        servers: [],
      });
      yield* claimStarting(runnerId, 1, undefined, undefined, capabilities);
      yield* withTransaction(sql, rows.moved(sessionId, "idle", at));
      yield* withTransaction(sql, afterStart(runnerId, sessionId));
      yield* withTransaction(
        sql,
        Effect.provideService(sessions.setMcpServers(sessionId, [sentry!]), CurrentActor, USER),
      );
      return { sentry: sentry!, warnings: yield* readRuntimeWarnings(sessionId) };
    });

  it("warns once, naming the server and why, when the runner is too old or the harness cannot take MCP servers", async () => {
    const result = await run(
      Effect.gen(function* () {
        yield* bootMcpHarnesses;
        return {
          tooOld: yield* addServerToRunningSession("old", NATIVE_MCP_HARNESS_ID, []),
          // A runner that has every capability, and the harness cannot take the entry.
          bare: yield* addServerToRunningSession("bare", BARE_MCP_HARNESS_ID, [
            buildMcpServersCapability(NATIVE_MCP_HARNESS_ID),
            buildMcpServersCapability(OTHER_NATIVE_MCP_HARNESS_ID),
          ]),
          fine: yield* addServerToRunningSession("fine", NATIVE_MCP_HARNESS_ID, [
            buildMcpServersCapability(NATIVE_MCP_HARNESS_ID),
          ]),
          otherHarnessOnly: yield* addServerToRunningSession("other", OTHER_NATIVE_MCP_HARNESS_ID, [
            buildMcpServersCapability(NATIVE_MCP_HARNESS_ID),
          ]),
          otherHarness: yield* addServerToRunningSession("other-ok", OTHER_NATIVE_MCP_HARNESS_ID, [
            buildMcpServersCapability(OTHER_NATIVE_MCP_HARNESS_ID),
          ]),
        };
      }),
    );

    expect(result.tooOld.warnings).toEqual([
      expect.objectContaining({
        message:
          "MCP servers not available in this session: old (its runner is too old to reach MCP servers)",
        mcpServers: [{ mcpServerId: result.tooOld.sentry, reason: "runner-too-old" }],
      }),
    ]);
    expect(result.bare.warnings).toEqual([
      expect.objectContaining({
        message:
          "MCP servers not available in this session: bare (its harness cannot be given MCP servers)",
        mcpServers: [{ mcpServerId: result.bare.sentry, reason: "harness-unsupported" }],
      }),
    ]);
    expect(result.fine.warnings).toEqual([]);
    // The runner maps the entry for another harness only: it is too old for this one.
    expect(result.otherHarnessOnly.warnings).toEqual([
      expect.objectContaining({
        message:
          "MCP servers not available in this session: other (its runner is too old to reach MCP servers)",
        mcpServers: [{ mcpServerId: result.otherHarnessOnly.sentry, reason: "runner-too-old" }],
      }),
    ]);
    expect(result.otherHarness.warnings).toEqual([]);
  });

  it("follows what the start decided, not what the runner offers when the server is added", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* bootMcpHarnesses;
        // A controller upgrade makes a runner's negotiated capabilities differ
        // from the ones the start used. The runner row stands for that here.
        const setCapabilities = (capabilities: ReadonlyArray<string>) => (runnerId: string) =>
          sql`UPDATE runners SET negotiated_capabilities = ${JSON.stringify(capabilities)}
              WHERE id = ${uuidFromString(runnerId)}`;
        return {
          gainedLater: yield* addServerToRunningSession(
            "gained",
            NATIVE_MCP_HARNESS_ID,
            [],
            setCapabilities([buildMcpServersCapability(NATIVE_MCP_HARNESS_ID)]),
          ),
          lostLater: yield* addServerToRunningSession(
            "lost",
            NATIVE_MCP_HARNESS_ID,
            [buildMcpServersCapability(NATIVE_MCP_HARNESS_ID)],
            setCapabilities([]),
          ),
        };
      }),
    );

    expect(result.gainedLater.warnings).toEqual([
      expect.objectContaining({
        mcpServers: [{ mcpServerId: result.gainedLater.sentry, reason: "runner-too-old" }],
      }),
    ]);
    expect(result.lostLater.warnings).toEqual([]);
  });

  it("counts a session as having no gateway when its start was never recorded and its runner is gone", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* bootMcpHarnesses;
        return yield* addServerToRunningSession(
          "orphan",
          NATIVE_MCP_HARNESS_ID,
          [buildMcpServersCapability(NATIVE_MCP_HARNESS_ID)],
          (runnerId, sessionId) =>
            Effect.gen(function* () {
              yield* sql`UPDATE sessions SET mcp_gateway = NULL WHERE id = ${uuidFromString(sessionId)}`;
              yield* sql`DELETE FROM runners WHERE id = ${uuidFromString(runnerId)}`;
            }),
        );
      }),
    );

    expect(result.warnings).toEqual([
      expect.objectContaining({
        mcpServers: [{ mcpServerId: result.sentry, reason: "runner-too-old" }],
      }),
    ]);
  });
});

describe("SessionService.inputFrame", () => {
  it("fails with a defect on a step prompt whose session no step started", async () => {
    const row: StoredInput = {
      id: mintId(),
      sessionId: mintId(),
      source: "user",
      actor: "run:0199e0e7-0000-7000-8000-000000000001",
      text: "implement the change",
      context: null,
      renderedContext: null,
      attachments: [],
      status: "queued",
      delivery: null,
      createdAt: at,
      deliveredAt: null,
      sentAt: null,
      reason: null,
      stepIteration: 2,
    };
    const modelSelection: ModelSelection = { model: "fast", options: {} };

    // Sending the prompt without its step key would run a turn whose result
    // no runner reports, so the run would wait for it for ever.
    await expect(
      run(
        Effect.gen(function* () {
          const sessions = yield* SessionService;
          return sessions.inputFrame(
            { id: row.sessionId, runId: null, stepId: null, modelSelection },
            row,
          );
        }),
      ),
    ).rejects.toThrow("holds the prompt of an agent step, but no step started it");
  });
});

const HOUR_MS = 3_600_000;

/**
 * Inserts a session started on this runner with a new token, last heard from
 * `heardAgoMs` ago. Its absolute timeout is one hour (`buildSpec`). A session
 * past `starting` has had the input its start carried delivered, so no input
 * of it is on the wire.
 */
const insertRunningSession = (
  runnerId: string,
  status: "starting" | "idle" | "busy",
  heardAgoMs: number,
  taskId?: string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sessionRepository;
    const inputs = yield* inputRepository;
    return yield* withTransaction(
      sql,
      Effect.gen(function* () {
        const providerAccountId = mintId();
        const sessionId = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
          permissionProfileId: yield* aProfile,
          taskId,
        });
        const [claim] = yield* claimStarting(runnerId, 1);
        if (status !== "starting") {
          yield* rows.moved(sessionId, status, at);
          yield* inputs.markDelivered(claim!.input.id, claim!.input.sentAt, "opened", at);
        }
        const heardAt = new Date(Date.now() - heardAgoMs).toISOString();
        yield* sql`
      UPDATE sessions SET last_activity_at = ${heardAt} WHERE id = ${uuidFromString(sessionId)}
    `;
        return { sessionId, tokenHash: hashToken(claim!.frame.token), claim: claim! };
      }),
    );
  });

/** Inserts a profile row, which a session's token resolves through. */
const aProfile = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const id = mintId();
  yield* withTransaction(
    sql,
    sql`
      INSERT INTO permission_profiles (id, name, grants, shipped, created_at, updated_at)
      VALUES (${uuidFromString(id)}, ${`profile ${id}`}, '[]', 0, ${at}, ${at})
    `,
  );
  return id;
});

/** Calls `endOnLostRunners` the way the controller daemon does: inside the caller's transaction. */
const runEndOnLostRunners = (connected: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sessions = yield* SessionService;
    yield* withTransaction(sql, sessions.endOnLostRunners(connected));
  });

describe("SessionService.requeue", () => {
  it("ends a session instead of queueing it when its workspace failed while the start was in flight", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const runnerId = mintId();
        const workspaceId = mintId();
        const providerAccountId = mintId();
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* sql`
              INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                                   credential_hash, created_at, updated_at)
              VALUES (${uuidFromString(runnerId)}, ${runnerId}, 'online', 'active', 0, '[]',
                      'a hash', ${at}, ${at})`;
            yield* sql`
              INSERT INTO workspaces (id, runner_id, kind, status, created_at)
              VALUES (${uuidFromString(workspaceId)}, ${uuidFromString(runnerId)}, 'ephemeral',
                      'ready', ${at})`;
          }),
        );
        const sessionId = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
        });
        yield* withTransaction(
          sql,
          sql`UPDATE sessions SET workspace_id = ${uuidFromString(workspaceId)}
              WHERE id = ${uuidFromString(sessionId)}`,
        );
        const [start] = yield* claimStarting(runnerId, 1);
        // The runner's failed report commits after the claim and before the
        // start frame fails to send. It skips the session, which is `starting`.
        yield* withTransaction(
          sql,
          sql`UPDATE workspaces SET status = 'failed', message = 'The checkout is missing.'
              WHERE id = ${uuidFromString(workspaceId)}`,
        );
        yield* withTransaction(sql, sessions.endQueuedForWorkspace(workspaceId, "unused"));
        const whileStarting = yield* readStatus(sessionId);

        yield* sessions.requeue(start!);
        return { whileStarting, afterRequeue: yield* readStatus(sessionId) };
      }),
    );

    expect(result).toEqual({ whileStarting: "starting", afterRequeue: "exited" });
  });
});

describe("SessionService.endOnLostRunners", () => {
  it("ends timed-out sessions on lost runners, withdraws requests/subscriptions, honors connected/within-timeout/8h-default", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const tokens = yield* SessionTokens;
        const inputs = yield* inputRepository;
        const requests = yield* permissionRequestRepository;
        const subscriptions = yield* subscriptionRepository;

        const lostRunner = mintId();
        const busy = yield* insertRunningSession(lostRunner, "busy", 2 * HOUR_MS);
        const starting = yield* insertRunningSession(lostRunner, "starting", 2 * HOUR_MS);
        const idle = yield* insertRunningSession(lostRunner, "idle", 2 * HOUR_MS);
        const before = yield* tokens.resolve(busy.tokenHash);
        const waiting = yield* withTransaction(
          sql,
          inputs.insert({
            sessionId: busy.sessionId,
            source: "user",
            actor: "user",
            text: "for later",
            at,
          }),
        );

        // Open Permission Requests + live subscriptions on busy and idle sessions.
        const ask = (sessionId: string) =>
          withTransaction(
            sql,
            Effect.gen(function* () {
              const requestId = yield* requests.insert({
                sessionId,
                profileId: mintId(),
                grant: "task.delete",
                reason: "a reason",
                operation: undefined,
                at,
              });
              const subscriptionId = yield* subscriptions.insert({
                holder: { kind: "session", id: sessionId },
                target: { kind: "request", requestId } as const,
                condition: "true",
                at,
                actor: `session:${sessionId}`,
              });
              return { requestId, subscriptionId };
            }),
          );
        const reqBusy = yield* ask(busy.sessionId);
        const reqIdle = yield* ask(idle.sessionId);

        // Within-timeout on lost runner and past-timeout on connected runner stay running.
        const recent = yield* insertRunningSession(mintId(), "busy", HOUR_MS / 2);
        const connectedRunner = mintId();
        const connected = yield* insertRunningSession(connectedRunner, "busy", 2 * HOUR_MS);

        // Legacy specs without timeouts use the 8-hour default.
        const withinDefault = yield* insertRunningSession(mintId(), "busy", 2 * HOUR_MS);
        const pastDefault = yield* insertRunningSession(mintId(), "busy", 9 * HOUR_MS);
        yield* withTransaction(
          sql,
          sql`UPDATE sessions SET spec = json_remove(spec, '$.timeouts')
              WHERE id IN (${uuidFromString(withinDefault.sessionId)}, ${uuidFromString(pastDefault.sessionId)})`,
        );

        yield* runEndOnLostRunners([connectedRunner]);

        const ended = [busy.sessionId, starting.sessionId, idle.sessionId];
        const readRequestStatus = (id: string) =>
          Effect.map(requests.read(id), (found) => Option.getOrThrow(found).status);
        return {
          lostRunner,
          ended,
          before,
          after: yield* tokens.resolve(busy.tokenHash),
          statuses: yield* Effect.forEach(ended, readStatus),
          hashes: yield* Effect.forEach(ended, readTokenHash),
          input: Option.getOrThrow(yield* inputs.one(busy.sessionId, waiting.id)),
          audit: yield* readEventsOfKind("session.reconciled"),
          requests: [
            yield* readRequestStatus(reqBusy.requestId),
            yield* readRequestStatus(reqIdle.requestId),
          ],
          liveSubscriptions: [
            Option.isSome(yield* subscriptions.readLive(reqBusy.subscriptionId)),
            Option.isSome(yield* subscriptions.readLive(reqIdle.subscriptionId)),
          ],
          recent: yield* readStatus(recent.sessionId),
          recentToken: Option.isSome(yield* tokens.resolve(recent.tokenHash)),
          connected: yield* readStatus(connected.sessionId),
          connectedToken: Option.isSome(yield* tokens.resolve(connected.tokenHash)),
          withinDefault: yield* readStatus(withinDefault.sessionId),
          pastDefault: yield* readStatus(pastDefault.sessionId),
        };
      }),
    );

    expect(Option.isSome(result.before)).toBe(true);
    expect(result.statuses).toEqual(["exited", "exited", "exited"]);
    expect(result.hashes).toEqual([null, null, null]);
    expect(Option.isNone(result.after)).toBe(true);
    expect(result.input.status).toBe("cancelled");
    expect(result.input.reason).toMatch(/runner was not heard from/);
    expect(result.audit.map((row) => row.payload)).toEqual(
      expect.arrayContaining(
        result.ended.map((sessionId) => ({
          sessionId,
          runnerId: result.lostRunner,
          reason: "runner_lost",
        })),
      ),
    );
    expect(result.audit).toHaveLength(4);
    expect(result.requests).toEqual(["withdrawn", "withdrawn"]);
    expect(result.liveSubscriptions).toEqual([false, false]);
    expect(result.recent).toBe("busy");
    expect(result.recentToken).toBe(true);
    expect(result.connected).toBe("busy");
    expect(result.connectedToken).toBe(true);
    expect(result.withinDefault).toBe("busy");
    expect(result.pastDefault).toBe("exited");
  });
});

/**
 * Inserts an idle session on a runner with one input already claimed, the way
 * a send claims it just before the frame goes out. Returns the claimed row.
 */
const insertIdleSessionWithSentInput = (runnerId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const inputs = yield* inputRepository;
    const { sessionId } = yield* insertRunningSession(runnerId, "idle", 0);
    return yield* withTransaction(
      sql,
      Effect.gen(function* () {
        const input = yield* inputs.insert({
          sessionId,
          source: "user",
          actor: "user",
          text: "start a turn",
          at,
        });
        return Option.getOrThrow(yield* inputs.claim(input.id, at));
      }),
    );
  });

/** Builds the runner's answer that the input `requestId` opened a turn. */
const openedAnswer = (requestId: string): SessionInputResult => ({
  _tag: "sessionInputResult",
  requestId,
  ok: true,
  delivery: "opened",
});

/**
 * The runner's answer that an input opened a turn reaches the controller
 * twice: the send waiting for it records it (`recordInputAnswer`), and the session's
 * ordered traffic applies it (`applyInputResult`). Either can run first.
 */
describe("SessionService.resume", () => {
  /**
   * Exits a session that has a waiting input on a runner that is not retired,
   * and returns its ids. Whether its account exists is up to the caller.
   */
  const arrangeExitedSession = (providerAccountId: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sessionRepository;
      return yield* withTransaction(
        sql,
        Effect.gen(function* () {
          const runnerId = mintId();
          yield* sql`
            INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                                 credential_hash, created_at, updated_at)
            VALUES (${uuidFromString(runnerId)}, ${runnerId}, 'online', 'active', 0, '[]',
                    ${`hash-${runnerId}`}, ${at}, ${at})
          `;
          const sessionId = yield* insertQueuedSession(runnerId, {
            providerAccountId,
            spec: buildSpec(providerAccountId, "clever"),
          });
          yield* rows.bind(sessionId, runnerId, providerAccountId, "native-1");
          yield* rows.moved(sessionId, "exited", at);
          return sessionId;
        }),
      );
    });

  const resumeNow = (sessionId: string, providerAccountId: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionService;
      return yield* withTransaction(
        sql,
        sessions.resume(
          sessionId,
          () => Effect.succeed(JSON.stringify(encodeSpec(buildSpec(providerAccountId, "clever")))),
          at,
          false,
        ),
      ).pipe(Effect.exit);
    });

  it("queues a session whose account exists and refuses one whose account was deleted", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const accounts = yield* providerAccountRepository;

        const missingAccountId = mintId();
        const missingSessionId = yield* arrangeExitedSession(missingAccountId);
        const missingExit = yield* resumeNow(missingSessionId, missingAccountId);

        const account = yield* withTransaction(
          sql,
          accounts.insert({
            providerId: "a-provider",
            kind: "a-kind",
            label: null,
            defaultHarnessId: HARNESS_ID,
            at,
          }),
        );
        const okSessionId = yield* arrangeExitedSession(account.id);
        const okExit = yield* resumeNow(okSessionId, account.id);
        return {
          missingExit,
          missingStatus: yield* readStatus(missingSessionId),
          okExit,
          okStatus: yield* readStatus(okSessionId),
        };
      }),
    );

    expect(Exit.isFailure(result.missingExit)).toBe(true);
    expect(JSON.stringify(result.missingExit)).toContain(
      "The account this thread ran on was deleted.",
    );
    expect(result.missingStatus).toBe("exited");
    expect(Exit.isSuccess(result.okExit) && result.okExit.value).toBe(true);
    expect(result.okStatus).toBe("queued");
  });
});

describe("an archived session", () => {
  /** Arranges an idle session on a runner, marks it archived, and returns its id. */
  const arrangeArchivedIdleSession = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sessionRepository;
    const providerAccountId = mintId();
    return yield* withTransaction(
      sql,
      Effect.gen(function* () {
        const runnerId = mintId();
        yield* sql`
          INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                               credential_hash, created_at, updated_at)
          VALUES (${uuidFromString(runnerId)}, ${runnerId}, 'online', 'active', 0, '[]',
                  'a hash', ${at}, ${at})
        `;
        const sessionId = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
          withoutInput: true,
        });
        yield* rows.bind(sessionId, runnerId, providerAccountId, "native-1");
        yield* rows.moved(sessionId, "idle", at);
        yield* sql`UPDATE sessions SET archived_at = ${at}, archived_by = 'user'
                   WHERE id = ${uuidFromString(sessionId)}`;
        return sessionId;
      }),
    );
  });

  /** Counts the inputs stored for the session. */
  const countInputs = (sessionId: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [counted] = yield* sql<{ readonly total: number }>`
        SELECT count(*) AS total FROM session_inputs WHERE session_id = ${uuidFromString(sessionId)}
      `;
      return counted!.total;
    });

  it("takes no input from any path, and stores nothing", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const sessionId = yield* arrangeArchivedIdleSession;
        const taken = yield* withTransaction(
          sql,
          sessions.takeInput({
            sessionId,
            modelSelection: { model: "clever", options: {} },
            buildResumeSpec: undefined,
            text: "more",
            attachments: [],
            at,
            claimWhenIdle: true,
          }),
        ).pipe(Effect.exit);
        const discussed = yield* sessions.storeClaimedDiscussionInput(sessionId, "news", "idle");
        return { taken, discussed, inputs: yield* countInputs(sessionId) };
      }),
    );

    expect(Exit.isFailure(result.taken)).toBe(true);
    expect(JSON.stringify(result.taken)).toContain("This thread is archived");
    expect(Option.isNone(result.discussed)).toBe(true);
    expect(result.inputs).toBe(0);
  });
});

describe("SessionService.claimInput", () => {
  it("claims a waiting input in a transaction of its own, and refuses a second claim", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const inputs = yield* inputRepository;
        const input = yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const { sessionId } = yield* insertRunningSession(mintId(), "idle", 0);
            return yield* inputs.insert({
              sessionId,
              source: "user",
              actor: "user",
              text: "go",
              at,
            });
          }),
        );

        // Called outside any transaction, like the steer path of live delivery.
        const first = yield* sessions.claimInput(input.id);
        const second = yield* sessions.claimInput(input.id);
        return { first: Option.map(first, (claimed) => claimed.id), second };
      }),
    );

    expect(Option.isSome(result.first)).toBe(true);
    expect(Option.isNone(result.second)).toBe(true);
  });
});

describe("input answers, concurrent refusals, and wrong-runner answers", () => {
  const refusalOf = (requestId: string, error: AdapterError): SessionInputResult => ({
    _tag: "sessionInputResult",
    requestId,
    ok: false,
    error,
  });

  it("records opened turns without reverting ended turns, ignores wrong-runner answers, and settles concurrent refusals cleanly", async () => {
    droppedReasons.length = 0;
    const logged: Array<string> = [];
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const sessions = yield* SessionService;
          const rows = yield* sessionRepository;
          const inputs = yield* inputRepository;

          // 1. Waiting send moves session to busy immediately when it records opened.
          const r1 = mintId();
          const row1 = yield* insertIdleSessionWithSentInput(r1);
          yield* sessions.recordInputAnswer(
            row1,
            { _tag: "sent", answer: Option.some(openedAnswer(row1.id)) },
            r1,
          );
          const immediate = {
            status: yield* readStatus(row1.sessionId),
            onTheWire: yield* inputs.holdsInputOnTheWire(row1.sessionId),
          };

          // 2. Waiting send arriving after turn already ended leaves session idle.
          const r2 = mintId();
          const row2 = yield* insertIdleSessionWithSentInput(r2);
          yield* sessions.applyInputResult(r2, openedAnswer(row2.id));
          const applied = {
            status: yield* readStatus(row2.sessionId),
            input: Option.getOrThrow(yield* inputs.read(row2.id)),
          };
          yield* withTransaction(sql, rows.moved(row2.sessionId, "idle", at));
          yield* sessions.recordInputAnswer(
            row2,
            { _tag: "sent", answer: Option.some(openedAnswer(row2.id)) },
            r2,
          );
          const afterEnded = yield* readStatus(row2.sessionId);

          // 3. Refusal cancels claimed input and notifies observer.
          const r3 = mintId();
          const row3 = yield* insertIdleSessionWithSentInput(r3);
          yield* sessions.recordInputAnswer(
            row3,
            {
              _tag: "sent",
              answer: Option.some(
                refusalOf(row3.id, new HarnessNotInstalled({ message: "no harness" })),
              ),
            },
            r3,
          );
          const cancelled = Option.getOrThrow(yield* inputs.read(row3.id));
          const reasonsAfterCancel = [...droppedReasons];
          droppedReasons.length = 0;

          // 4. Refusal after ordered ingestion delivered does not notify observer.
          const r4 = mintId();
          const row4 = yield* insertIdleSessionWithSentInput(r4);
          yield* sessions.applyInputResult(r4, openedAnswer(row4.id));
          const recordedAfterDeliver = yield* sessions.recordInputAnswer(
            row4,
            {
              _tag: "sent",
              answer: Option.some(
                refusalOf(row4.id, new HarnessNotInstalled({ message: "no harness" })),
              ),
            },
            r4,
          );
          const deliveredAfterRefusal = Option.getOrThrow(yield* inputs.read(row4.id));
          const reasonsAfterDeliver = [...droppedReasons];

          // 5. SteerRefused after ordered ingestion delivered does not report queued.
          const r5 = mintId();
          const row5 = yield* insertIdleSessionWithSentInput(r5);
          yield* sessions.applyInputResult(r5, openedAnswer(row5.id));
          const recordedSteer = yield* sessions.recordInputAnswer(
            row5,
            {
              _tag: "sent",
              answer: Option.some(
                refusalOf(row5.id, new SteerRefused({ message: "no steering now" })),
              ),
            },
            r5,
          );
          const deliveredAfterSteer = Option.getOrThrow(yield* inputs.read(row5.id));

          // 6. Answer from a runner that does not hold the session is dropped and logged.
          const row6 = yield* insertIdleSessionWithSentInput(mintId());
          yield* sessions.applyInputResult(mintId(), openedAnswer(row6.id));
          const wrongRunner = {
            sentAt: row6.sentAt,
            status: yield* readStatus(row6.sessionId),
            input: Option.getOrThrow(yield* inputs.read(row6.id)),
          };

          return {
            immediate,
            applied,
            afterEnded,
            cancelled,
            reasonsAfterCancel,
            recordedAfterDeliver,
            deliveredAfterRefusal,
            reasonsAfterDeliver,
            recordedSteer,
            deliveredAfterSteer,
            wrongRunner,
          };
        }),
        layer.pipe(Layer.provideMerge(captureLogs(logged))),
      ),
    );

    expect(result.immediate).toEqual({ status: "busy", onTheWire: false });
    expect(result.applied.status).toBe("busy");
    expect(result.applied.input).toMatchObject({ status: "delivered", delivery: "opened" });
    expect(result.afterEnded).toBe("idle");
    expect(result.cancelled).toMatchObject({ status: "cancelled", reason: "no harness" });
    expect(result.reasonsAfterCancel).toEqual(["no harness"]);
    expect(result.deliveredAfterRefusal).toMatchObject({ status: "delivered", delivery: "opened" });
    expect(result.recordedAfterDeliver._tag).toBe("notDelivered");
    expect(result.reasonsAfterDeliver).toEqual([]);
    expect(result.deliveredAfterSteer.status).toBe("delivered");
    expect(result.recordedSteer._tag).toBe("notDelivered");
    expect(result.wrongRunner.status).toBe("idle");
    expect(result.wrongRunner.input).toMatchObject({
      status: "queued",
      sentAt: result.wrongRunner.sentAt,
    });
    expect(logged.filter((line) => line.includes("does not hold"))).toHaveLength(1);
  });
});

describe("files a runner reports as edited by commands", () => {
  const files = [{ resourceId: mintId(), path: "src/router.ts" }];

  it("notifies edit observer only when the reporting runner holds the session", async () => {
    observedEdits.length = 0;
    const runnerId = mintId();
    const sessionId = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const held = yield* insertRunningSession(runnerId, "busy", 0);
        const other = yield* insertRunningSession(mintId(), "busy", 0);

        yield* sessions.applyFilesEdited(runnerId, {
          _tag: "filesEdited",
          sessionId: held.sessionId,
          editedFiles: files,
        });
        yield* sessions.applyFilesEdited(mintId(), {
          _tag: "filesEdited",
          sessionId: other.sessionId,
          editedFiles: files,
        });
        yield* sessions.applyFilesEdited(mintId(), {
          _tag: "filesEdited",
          sessionId: mintId(),
          editedFiles: files,
        });
        return held.sessionId;
      }),
    );

    expect(observedEdits).toEqual([sessionId]);
  });
});

/** Builds a plugin with a provider whose one account kind reports its usage through sessions. */
const buildMeteredPlugin = () =>
  createPluginFixture({
    id: "metered",
    capabilities: ["harnesses", "providers"],
    definitions: [
      buildHarnessDefinition("metered", [
        {
          providerId: "metered/metered",
          kinds: [{ kind: "subscription", modelArgument: "{model}" }],
          models: "all",
        },
      ]),
    ],
    providers: [
      {
        id: "metered",
        displayName: "Metered",
        kinds: [
          {
            id: "subscription",
            title: "Subscription",
            description: "A plan signed in on each machine.",
            setup: [{ kind: "harness-login", method: "sign-in" }],
            usage: { readBy: "sessions" },
            harnesses: ["metered/metered"],
          },
        ],
        defaultHarnessId: "metered/metered",
        catalogSource: { kind: "harness-probe", harnessId: "metered/metered" },
        defaultSelection: "current-models",
      },
    ],
  }).plugin;

describe("the start of a session's process", () => {
  it("is stored when dispatch claims the session", async () => {
    const stored = await run(
      Effect.gen(function* () {
        const rows = yield* sessionRepository;
        const { sessionId } = yield* insertRunningSession(mintId(), "starting", 0);
        return yield* rows.one(sessionId);
      }),
    );

    expect(Option.getOrThrow(stored).processStartedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });
});

describe("usage a runner reports for a session", () => {
  const readings = [
    {
      kind: "window" as const,
      window: "five-hour" as const,
      usedPercent: 42,
      resetsAt: null,
      hit: false,
      takenAt: at,
    },
  ];

  /**
   * Boots a provider whose one kind reports usage through sessions, inserts a
   * running session on an account of it, held by `runnerId`, and returns the
   * ids of the session and the account.
   */
  const arrangeMeteredSession = (runnerId: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const host = yield* PluginHost;
      const accounts = yield* providerAccountRepository;
      yield* host.boot([buildMeteredPlugin()]);
      const account = yield* withTransaction(
        sql,
        accounts.insert({
          providerId: "metered/metered",
          kind: "subscription",
          label: null,
          defaultHarnessId: "metered/metered",
          at,
        }),
      );
      const { sessionId } = yield* insertRunningSession(runnerId, "busy", 0);
      yield* withTransaction(
        sql,
        sql`
          UPDATE sessions SET provider_account_id = ${uuidFromString(account.id)}
          WHERE id = ${uuidFromString(sessionId)}
        `,
      );
      return { sessionId, accountId: account.id };
    });

  const report = (sessionId: string) => ({
    _tag: "accountUsageReported" as const,
    sessionId,
    readings,
  });

  it("stores usage for a held live session after credential replacement, and drops stale, exited, wrong-runner, or unknown reports", async () => {
    const logged: Array<string> = [];
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const sessions = yield* SessionService;
          const rows = yield* sessionRepository;
          const usage = yield* AccountUsage;
          const runnerId = mintId();
          const { sessionId, accountId } = yield* arrangeMeteredSession(runnerId);

          // 1. Stored when runner holds the live session.
          yield* sessions.applyAccountUsageReported(runnerId, report(sessionId));
          const initial = yield* usage.read(accountId);

          // 2. Dropped when process started before credential was replaced (usage.clear).
          yield* usage.clear(accountId);
          yield* sessions.applyAccountUsageReported(runnerId, report(sessionId));
          const afterClear = yield* usage.read(accountId);

          // 3. Stored when process started after credential replacement.
          const resumedAt = new Date(Date.now() + 60_000).toISOString();
          yield* withTransaction(
            sql,
            sql`
              UPDATE sessions SET process_started_at = ${resumedAt}
              WHERE id = ${uuidFromString(sessionId)}
            `,
          );
          yield* sessions.applyAccountUsageReported(runnerId, report(sessionId));
          const afterResume = yield* usage.read(accountId);

          // 4. Dropped when another runner reports for the session, and logged.
          yield* usage.clear(accountId);
          yield* withTransaction(
            sql,
            sql`UPDATE sessions SET process_started_at = ${new Date(Date.now() + 120_000).toISOString()}
                WHERE id = ${uuidFromString(sessionId)}`,
          );
          yield* sessions.applyAccountUsageReported(mintId(), report(sessionId));
          const wrongRunner = yield* usage.read(accountId);

          // 5. Dropped when session has exited.
          yield* withTransaction(sql, rows.moved(sessionId, "exited", at));
          yield* sessions.applyAccountUsageReported(runnerId, report(sessionId));
          const exited = yield* usage.read(accountId);

          // 6. Dropped and logged for unknown session.
          yield* sessions.applyAccountUsageReported(mintId(), report(mintId()));

          return { initial, afterClear, afterResume, wrongRunner, exited };
        }),
        layer.pipe(Layer.provideMerge(captureLogs(logged))),
      ),
    );

    expect(result.initial).toMatchObject([
      { window: "five-hour", usedPercent: 42, source: "session" },
    ]);
    expect(result.afterClear).toEqual([]);
    expect(result.afterResume).toMatchObject([
      { window: "five-hour", usedPercent: 42, source: "session" },
    ]);
    expect(result.wrongRunner).toEqual([]);
    expect(result.exited).toEqual([]);
    expect(logged.filter((line) => line.includes("Dropped a runner's usage report"))).toHaveLength(
      2,
    );
  });
});

/** Reads the status of every approval notification in the database. */
const readApprovalNotificationStatuses = Effect.flatMap(
  SqlClient.SqlClient,
  (sql) =>
    sql<{ readonly status: string }>`SELECT status FROM notifications WHERE kind = 'core.approval'`,
);

describe("a report applied after its session ended", () => {
  it("stores no open request and raises no approval notification", async () => {
    // The report is folded outside any transaction. A retired runner ends the
    // session before the report's transaction opens.
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const rows = yield* sessionRepository;
        const runnerId = mintId();
        const { sessionId } = yield* insertRunningSession(runnerId, "busy", 0);
        const event = {
          _tag: "request.opened" as const,
          eventId: crypto.randomUUID(),
          sessionId,
          at,
          request: {
            requestId: "req-1",
            itemId: "i1",
            kind: "command_approval" as const,
            decisions: ["allow", "deny"] as const,
            detail: { command: "ls -la" },
          },
        };

        const folded = yield* sessions.foldReport(runnerId, 1, event);
        yield* withTransaction(sql, sessions.endOnRunner(runnerId));
        yield* withTransaction(sql, sessions.applyReport(runnerId, event, folded!));

        return {
          session: Option.getOrThrow(yield* rows.one(sessionId)),
          notifications: yield* readApprovalNotificationStatuses,
        };
      }),
    );

    expect(result.session.status).toBe("exited");
    expect(result.session.openRequests).toEqual([]);
    expect(result.notifications).toEqual([]);
  });
});

describe("a runner's runtime warning", () => {
  it("is stored without the MCP server entries, which only the controller writes", async () => {
    const warnings = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const runnerId = mintId();
        const { sessionId } = yield* insertRunningSession(runnerId, "busy", 0);
        const event = {
          _tag: "runtime.warning" as const,
          eventId: crypto.randomUUID(),
          sessionId,
          at,
          message: "the harness retried",
          mcpServers: [{ mcpServerId: mintId(), reason: "needs-sign-in" as const }],
        };

        const folded = yield* sessions.foldReport(runnerId, 1, event);
        yield* withTransaction(sql, sessions.applyReport(runnerId, event, folded!));

        return yield* readRuntimeWarnings(sessionId);
      }),
    );

    expect(warnings).toEqual([expect.objectContaining({ message: "the harness retried" })]);
    expect(warnings[0]).not.toHaveProperty("mcpServers");
  });
});

describe("a warning the controller writes while a turn runs", () => {
  /** Returns the stored rows of the session's stream, in position order, as tag, text and sequence. */
  const readRows = (sessionId: string) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const rows = yield* sql<{ readonly event: string; readonly runner_seq: number }>`
        SELECT event, runner_seq FROM session_stream
        WHERE session_id = ${uuidFromString(sessionId)} ORDER BY position`;
      return rows.map((row) => {
        const event = JSON.parse(row.event) as { _tag: string; delta?: string };
        return { tag: event._tag, delta: event.delta, seq: row.runner_seq };
      });
    });

  const buildEvent = (sessionId: string, event: object) =>
    ({ eventId: crypto.randomUUID(), sessionId, at, ...event }) as HarnessEvent;

  it("preserves buffered deltas, truncates safely at MAX_MESSAGE_LENGTH, and does not steal folded report seqs", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const runnerId = mintId();

        // 1. Keeps held delta text across controller warning.
        const s1 = (yield* insertRunningSession(runnerId, "busy", 0)).sessionId;
        const report = (sessionId: string, seq: number, event: object) =>
          Effect.gen(function* () {
            const harnessEvent = buildEvent(sessionId, event);
            const folded = yield* sessions.foldReport(runnerId, seq, harnessEvent);
            yield* withTransaction(sql, sessions.applyReport(runnerId, harnessEvent, folded!));
          });
        const delta = (text: string) => ({
          _tag: "content.delta",
          turnId: "t1",
          itemId: "i1",
          streamKind: "assistant_text",
          delta: text,
        });
        yield* report(s1, 1, delta("Hel"));
        yield* sessions.writeRuntimeWarning(s1, "a refused call");
        yield* report(s1, 2, delta("lo"));
        yield* report(s1, 3, {
          _tag: "item.completed",
          turnId: "t1",
          itemId: "i1",
          kind: "assistant_message",
          status: "completed",
        });

        // 2. Truncates at MAX_MESSAGE_LENGTH without splitting a surrogate pair.
        const s2 = (yield* insertRunningSession(runnerId, "busy", 0)).sessionId;
        yield* sessions.writeRuntimeWarning(s2, "😀".repeat(MAX_MESSAGE_LENGTH));
        yield* sessions.writeRuntimeWarning(s2, "short");

        // 3. Does not take the sequence number of a folded-but-unwritten report.
        const s3 = (yield* insertRunningSession(runnerId, "busy", 0)).sessionId;
        const started = buildEvent(s3, { _tag: "turn.started", turnId: "t1" });
        const folded = yield* sessions.foldReport(runnerId, 1, started);
        yield* sessions.writeRuntimeWarning(s3, "a refused call");
        yield* withTransaction(sql, sessions.applyReport(runnerId, started, folded!));

        return {
          s1Rows: yield* readRows(s1),
          s2Warnings: yield* readRuntimeWarnings(s2),
          s3Rows: yield* readRows(s3),
        };
      }),
    );

    expect(result.s1Rows.map((row) => row.tag)).toEqual([
      "runtime.warning",
      "content.delta",
      "item.completed",
    ]);
    expect(result.s1Rows[1]?.delta).toBe("Hello");
    const [cut, short] = result.s2Warnings.map((warning) => warning.message);
    expect(cut!.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
    expect(() => encodeURIComponent(cut!)).not.toThrow();
    expect(cut!.endsWith("…")).toBe(true);
    expect(short).toBe("short");
    expect(result.s3Rows.map((row) => row.tag).toSorted()).toEqual([
      "runtime.warning",
      "turn.started",
    ]);
  });
});

describe("the notice that a session runs in another access mode than it asked for", () => {
  const fallbackSentence = "Runs in Auto-accept edits, because this harness does not support Auto.";

  const readNotices = (sessionId: string) => readStreamEvents(sessionId, "runtime.notice");

  const buildCreateRequest = (
    requestedAccessMode: AccessMode,
    effectiveAccessMode: AccessMode,
  ): CreateRequest => ({
    id: mintId(),
    permissionProfileId: mintId(),
    agentId: undefined,
    conversationId: undefined,
    step: undefined,
    runnerId: mintId(),
    harnessId: HARNESS_ID,
    requestedAccessMode,
    parentSessionId: undefined,
    spec: { ...buildSpec(mintId(), "clever"), accessMode: effectiveAccessMode },
    prompt: "begin",
    attachments: [],
    title: undefined,
    role: undefined,
    kind: "session.spawned",
    payload: {},
    projectId: undefined,
    taskSource: { _tag: "fixed", taskId: undefined },
    checkoutBranch: undefined,
    githubConnectionId: undefined,
    at,
  });

  /** Creates a session with the two modes and returns the notices of its stream. */
  const createWithModes = (requested: AccessMode, effective: AccessMode) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionService;
      const request = buildCreateRequest(requested, effective);
      yield* withTransaction(
        sql,
        Effect.provideService(sessions.create(request), CurrentActor, USER),
      );
      return yield* readNotices(request.id);
    });

  it("writes the fallback notice on create and assistant resume only when a fallback mode is newly entered", async () => {
    const resumeWithModes = (
      stored: readonly [AccessMode, AccessMode],
      resumed: readonly [AccessMode, AccessMode],
    ) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sessionRepository;
        const sessions = yield* SessionService;
        const providerAccountId = mintId();
        const sessionId = yield* insertQueuedSession(mintId(), {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
        });
        const permissionProfileId = mintId();
        yield* withTransaction(
          sql,
          rows.setAccess(sessionId, {
            requestedAccessMode: stored[0],
            accessMode: stored[1],
            permissionProfileId,
          }),
        );
        const row = (yield* rows.one(sessionId)).pipe(Option.getOrThrow);
        yield* withTransaction(
          sql,
          sessions.setAccess(row, {
            requestedAccessMode: resumed[0],
            accessMode: resumed[1],
            permissionProfileId,
          }),
        );
        return yield* readNotices(sessionId);
      });

    const result = await run(
      Effect.gen(function* () {
        return {
          createdFallback: yield* createWithModes("auto", "auto-accept-edits"),
          createdExact: yield* createWithModes("auto", "auto"),
          resumeUnchanged: yield* resumeWithModes(
            ["auto", "auto-accept-edits"],
            ["auto", "auto-accept-edits"],
          ),
          resumeEnteredFallback: yield* resumeWithModes(
            ["auto-accept-edits", "auto-accept-edits"],
            ["auto", "auto-accept-edits"],
          ),
          resumeLeftFallback: yield* resumeWithModes(
            ["auto", "auto-accept-edits"],
            ["auto-accept-edits", "auto-accept-edits"],
          ),
        };
      }),
    );

    expect(result.createdFallback).toEqual([
      expect.objectContaining({ message: fallbackSentence }),
    ]);
    expect(result.createdFallback[0]).not.toHaveProperty("turnId");
    expect(result.createdExact).toEqual([]);
    expect(result.resumeUnchanged).toEqual([]);
    expect(result.resumeEnteredFallback).toEqual([
      expect.objectContaining({ message: fallbackSentence }),
    ]);
    expect(result.resumeLeftFallback).toEqual([]);
  });
});

describe("a report that starts a tool call", () => {
  it("counts the call and announces the session at the slow pace, with its last activity", async () => {
    const published: Array<Change> = [];
    const listener = Layer.succeed(AfterCommit, {
      publish: (changes: ReadonlyArray<Change>) =>
        Effect.sync(() => {
          published.push(...changes);
        }),
    });
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const rows = yield* sessionRepository;
        const runnerId = mintId();
        const { sessionId } = yield* insertRunningSession(runnerId, "busy", 0);
        const event = {
          _tag: "item.started" as const,
          eventId: crypto.randomUUID(),
          sessionId,
          at,
          turnId: "t1",
          itemId: "i1",
          kind: "command_execution" as const,
          detail: {},
        };

        const folded = yield* sessions.foldReport(runnerId, 1, event);
        yield* withTransaction(sql, sessions.applyReport(runnerId, event, folded!)).pipe(
          Effect.provide(listener),
        );

        return { sessionId, session: Option.getOrThrow(yield* rows.one(sessionId)) };
      }),
    );

    expect(result.session.toolCalls).toBe(1);
    expect(published).toContainEqual(
      expect.objectContaining({
        _tag: "record",
        topic: "session",
        id: result.sessionId,
        countsOnly: true,
        lastActivityAt: result.session.lastActivityAt,
      }),
    );
  });
});

describe("SessionService.setGeneratedTitleAndRole", () => {
  /**
   * Inserts a session titled `title`, with `existingRole` as the role spawn
   * gave it (none by default), and applies `generated` as the generated answer.
   */
  const generate = (
    title: string,
    generated: {
      readonly title: string;
      readonly needsRefinement?: boolean;
      readonly role?: string;
    },
    existingRole: string | null = null,
  ) => {
    const published: Array<Change> = [];
    const listener = Layer.succeed(AfterCommit, {
      publish: (changes: ReadonlyArray<Change>) =>
        Effect.sync(() => {
          published.push(...changes);
        }),
    });
    return run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const rows = yield* sessionRepository;
        const { sessionId } = yield* insertRunningSession(mintId(), "busy", 0);
        yield* withTransaction(
          sql,
          sql`UPDATE sessions SET title = ${title}, role = ${existingRole}
              WHERE id = ${uuidFromString(sessionId)}`,
        );

        yield* sessions
          .setGeneratedTitleAndRole(
            sessionId,
            {
              title: generated.title,
              needsRefinement: generated.needsRefinement ?? false,
              role: generated.role ?? "",
            },
            undefined,
          )
          .pipe(Effect.provide(listener));

        const [stored] = yield* sql<{ readonly needs_refinement: number | null }>`
          SELECT needs_refinement FROM sessions WHERE id = ${uuidFromString(sessionId)}`;
        const session = Option.getOrThrow(yield* rows.one(sessionId));
        return {
          sessionId,
          title: session.title,
          role: session.role,
          needsRefinement: stored!.needs_refinement,
          published,
        };
      }),
    );
  };

  it("cleans, truncates, stores refinement flag and role, preserves existing role, and announces changes", async () => {
    for (const [needsRefinement, stored] of [
      [true, 1],
      [false, 0],
    ] as const) {
      const res = await generate("fix the thing pls", {
        title: "Fix the login redirect",
        needsRefinement,
      });
      expect(res.title, String(needsRefinement)).toBe("Fix the login redirect");
      expect(res.needsRefinement, String(needsRefinement)).toBe(stored);
      expect(res.published).toContainEqual(
        expect.objectContaining({ _tag: "record", topic: "session", id: res.sessionId }),
      );
    }

    // Cleaning, word truncation, emoji-safe truncation, exact 80-char emoji, control chars, ZWJ/ZWNJ.
    expect((await generate("a", { title: `  Fix\nthe   build ${"word ".repeat(40)}` })).title).toBe(
      `Fix the build ${"word ".repeat(12)}word…`,
    );
    expect((await generate("a", { title: `${"word ".repeat(40)}` })).title).toBe(
      `${"word ".repeat(15)}word…`,
    );
    expect((await generate("a", { title: `${"x".repeat(78)}\u{1F680}\u{1F680} tail` })).title).toBe(
      `${"x".repeat(78)}…`,
    );
    const exact80 = `${"x".repeat(78)}\u{1F1F3}\u{1F1F1}`;
    expect((await generate("a", { title: exact80 })).title).toBe(exact80);
    expect(
      (await generate("a", { title: "Fix\u0000 the\u200B login \u202Ebug\u0007 \uFEFF now" }))
        .title,
    ).toBe("Fix the login bug now");
    const persian = "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u062F";
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    expect((await generate("a", { title: `${persian} \u200B${family}` })).title).toBe(
      `${persian} ${family}`,
    );

    // Empty title + empty role writes nothing and publishes nothing.
    const empty = await generate("the first line", { title: " \n ", needsRefinement: true });
    expect(empty.title).toBe("the first line");
    expect(empty.role).toBeNull();
    expect(empty.needsRefinement).toBeNull();
    expect(empty.published).toEqual([]);

    // Cleaned role on roleless session, preserved existing role, dropped invalid roles, role-only update.
    const cleanedRole = await generate("a", { title: "Fix it", role: "  API\n docs \u200B" });
    expect(cleanedRole.role).toBe("API docs");
    expect(cleanedRole.published).toContainEqual(
      expect.objectContaining({ _tag: "record", topic: "session", id: cleanedRole.sessionId }),
    );

    const preservedRole = await generate("a", { title: "Fix it", role: "migration" }, "review");
    expect(preservedRole.role).toBe("review");
    expect(preservedRole.title).toBe("Fix it");

    for (const [label, role] of [
      ["empty after cleaning", " \n\u200B "],
      ["over 24 characters", "x".repeat(25)],
    ] as const) {
      const dropped = await generate("a", { title: "Fix it", needsRefinement: true, role });
      expect(dropped.role, label).toBeNull();
      expect(dropped.title, label).toBe("Fix it");
      expect(dropped.needsRefinement, label).toBe(1);
    }

    const roleOnly = await generate("the first line", {
      title: " \n ",
      needsRefinement: true,
      role: "review",
    });
    expect(roleOnly.role).toBe("review");
    expect(roleOnly.title).toBe("the first line");
    expect(roleOnly.needsRefinement).toBeNull();
    expect(roleOnly.published).toContainEqual(
      expect.objectContaining({ _tag: "record", topic: "session", id: roleOnly.sessionId }),
    );
  });
});

describe("SessionService.query with text", () => {
  const USER: Actor = {
    _tag: "user",
    userId: "user",
    credential: { kind: "login", id: "credential", tokenHash: "hash" },
  };

  /** Titles that share the word `runner`, so one search has several hits. */
  const TITLES = {
    reconnect: "Fix the runner reconnect loop",
    checkout: "Review checkout copy",
    migrate: "Migrate runner database",
    cafe: "Caf\u00e9 menu planning",
  } as const;

  type Name = keyof typeof TITLES;

  /**
   * Writes one Thread per title. `checkout` has the role `billing` and is
   * Done, and `migrate` is archived (and so Done too).
   */
  const seed = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const providerAccountId = mintId();
    const spec = buildSpec(providerAccountId, "clever");
    const runnerId = mintId();
    const ids = {} as Record<Name, string>;
    for (const name of Object.keys(TITLES) as Array<Name>) {
      ids[name] = yield* insertQueuedSession(runnerId, {
        providerAccountId,
        spec,
        title: TITLES[name],
        ...(name === "checkout" ? { role: "billing" } : {}),
      });
    }
    yield* withTransaction(
      sql,
      Effect.gen(function* () {
        yield* sql`UPDATE sessions SET done_at = ${at}, done_by = 'user'
                   WHERE id IN (${uuidFromString(ids.checkout)}, ${uuidFromString(ids.migrate)})`;
        yield* sql`UPDATE sessions SET archived_at = ${at}, archived_by = 'user'
                   WHERE id = ${uuidFromString(ids.migrate)}`;
      }),
    );
    return ids;
  });

  /** Runs `session.query` as the user and returns the ids of the page, in order. */
  const search = (input: QueryInput) =>
    Effect.flatMap(SessionService, (service) =>
      Effect.provideService(
        Effect.map(service.query(input), (page) => page.items.map((item) => item.id)),
        CurrentActor,
        USER,
      ),
    );

  const runSeeded = <A, E>(
    test: (ids: Record<Name, string>) => Effect.Effect<A, E, Layer.Success<typeof layer>>,
  ) => run(Effect.flatMap(seed, test));

  const byId = (ids: ReadonlyArray<string>) => [...ids].sort();

  it("matches titles, roles, prefixes, case/diacritics, filters, done bounds, and updates on retitle/role", async () => {
    const results = await runSeeded((ids) =>
      Effect.gen(function* () {
        const providerAccountId = mintId();
        const agentSession = yield* insertQueuedSession(mintId(), {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
          title: "Runner watchdog",
          agentId: "0190b000-0000-7000-8000-00000000000c",
        });
        const justAfter = "2026-09-07T10:00:00.001Z";
        const initial = {
          allRunner: yield* search({ text: "runner", kind: "thread" }),
          notArchived: yield* search({ text: "runner", kind: "thread", archived: false }),
          doneCheckout: yield* search({ text: "checkout", done: true }),
          byRole: yield* search({ text: "billing" }),
          agentOnly: yield* search({ text: "runner", kind: "agent" }),
          lastWord: yield* search({ text: "runn", kind: "thread", archived: false }),
          lastWordAfterAnother: yield* search({ text: "fix the runn" }),
          earlierWordCut: yield* search({ text: "runn reconnect", archived: false }),
          everyWordCut: yield* search({ text: "run recon", archived: false }),
          noWordMatches: yield* search({ text: "run unrelated" }),
          doneBefore: yield* search({ kind: "thread", done: true, doneBefore: at }),
          doneSince: yield* search({ kind: "thread", done: true, doneSince: at }),
          doneBeforeLater: yield* search({ kind: "thread", done: true, doneBefore: justAfter }),
          doneSinceLater: yield* search({ kind: "thread", done: true, doneSince: justAfter }),
          notDoneBefore: yield* search({ kind: "thread", doneBefore: justAfter }),
          withTextBefore: yield* search({ text: "runner", doneBefore: justAfter }),
          plainCafe: yield* search({ text: "cafe" }),
          accentedCafe: yield* search({ text: "CAF\u00c9 men" }),
        };

        // Retitle and role updates reflect in FTS index.
        const sessions = yield* SessionService;
        yield* sessions.setGeneratedTitleAndRole(
          ids.reconnect,
          { title: "Fix the gateway timeout", needsRefinement: false, role: "" },
          undefined,
        );
        yield* sessions.setGeneratedTitleAndRole(
          ids.cafe,
          { title: "", needsRefinement: false, role: "menus" },
          undefined,
        );
        return {
          ids,
          agentSession,
          initial,
          oldWord: yield* search({ text: "reconnect" }),
          newWord: yield* search({ text: "gateway" }),
          newRole: yield* search({ text: "menus" }),
        };
      }),
    );

    const { ids, initial } = results;
    expect(byId(initial.allRunner)).toEqual(byId([ids.reconnect, ids.migrate]));
    expect(initial.notArchived).toEqual([ids.reconnect]);
    expect(initial.doneCheckout).toEqual([ids.checkout]);
    expect(initial.byRole).toEqual([ids.checkout]);
    expect(initial.agentOnly).toEqual([results.agentSession]);
    expect(initial.lastWord).toEqual([ids.reconnect]);
    expect(initial.lastWordAfterAnother).toEqual([ids.reconnect]);
    expect(initial.earlierWordCut).toEqual([ids.reconnect]);
    expect(initial.everyWordCut).toEqual([ids.reconnect]);
    expect(initial.noWordMatches).toEqual([]);
    const done = byId([ids.checkout, ids.migrate]);
    expect(initial.doneBefore).toEqual([]);
    expect(byId(initial.doneSince)).toEqual(done);
    expect(byId(initial.doneBeforeLater)).toEqual(done);
    expect(initial.doneSinceLater).toEqual([]);
    expect(byId(initial.notDoneBefore)).toEqual(done);
    expect(initial.withTextBefore).toEqual([ids.migrate]);
    expect(initial.plainCafe).toEqual([ids.cafe]);
    expect(initial.accentedCafe).toEqual([ids.cafe]);
    expect(results.oldWord).toEqual([]);
    expect(results.newWord).toEqual([ids.reconnect]);
    expect(results.newRole).toEqual([ids.cafe]);
  });

  it("ranks best match first, pages by offset, validates sort/cursor mismatches, and escapes FTS5 operators", async () => {
    const results = await run(
      Effect.gen(function* () {
        const providerAccountId = mintId();
        const spec = buildSpec(providerAccountId, "clever");
        const runnerId = mintId();
        const long = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec,
          title: "Restart the runner after the long and boring crash of the night",
        });
        const short = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec,
          title: "Runner runner",
        });
        const middle = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec,
          title: "Runner crash",
        });
        const sessions = yield* SessionService;
        const visited: Array<string> = [];
        let cursor: string | undefined;
        let firstCursor: string | undefined;
        do {
          const page = yield* Effect.provideService(
            sessions.query({
              text: "runner",
              limit: 1,
              ...(cursor === undefined ? {} : { cursor }),
            }),
            CurrentActor,
            USER,
          );
          if (firstCursor === undefined) firstCursor = page.nextCursor;
          visited.push(...page.items.map((item) => item.id));
          cursor = page.nextCursor;
        } while (cursor !== undefined);

        const cursorErrors = yield* Effect.all([
          Effect.flip(
            Effect.provideService(
              sessions.query({ text: "checkout", limit: 1, cursor: firstCursor! }),
              CurrentActor,
              USER,
            ),
          ),
          Effect.flip(
            Effect.provideService(
              sessions.query({ text: "runner", archived: false, limit: 1, cursor: firstCursor! }),
              CurrentActor,
              USER,
            ),
          ),
        ]);
        const sortError = yield* Effect.flip(
          search({ text: "runner", sort: [{ field: "createdAt" }] }),
        );
        const emptySort = yield* search({ text: "runner", sort: [] });
        const operators = yield* search({ text: 'AND OR "(' });
        const punctuation = yield* search({ text: '"()*' });

        return {
          short,
          middle,
          long,
          ranked: yield* search({ text: "runner" }),
          paged: visited,
          cursorErrors,
          sortError,
          emptySort,
          operators,
          punctuation,
        };
      }),
    );

    const expected = [results.short, results.middle, results.long];
    expect(results.ranked).toEqual(expected);
    expect(results.paged).toEqual(expected);
    for (const error of results.cursorErrors) {
      expect(error).toMatchObject({ error: { code: "validation" } });
    }
    expect(results.sortError).toMatchObject({ error: { code: "validation" } });
    const issues = (
      results.sortError as {
        error: { details: { issues: ReadonlyArray<{ path: ReadonlyArray<string> }> } };
      }
    ).error.details.issues;
    expect(issues.flatMap((issue) => issue.path).sort()).toEqual(["sort", "text"]);
    expect(results.emptySort).toHaveLength(3);
    expect(results.operators).toEqual([]);
    expect(results.punctuation).toEqual([]);
  });
});

describe("SessionService.queryPassages", () => {
  const agentA = "0190b000-0000-7000-8000-00000000000a";
  const agentB = "0190b000-0000-7000-8000-00000000000b";
  /** When each message was written, oldest first. */
  const t = [1, 2, 3, 4, 5, 6].map((minute) => `2026-10-11T10:0${minute}:00.000Z`);

  const USER: Actor = {
    _tag: "user",
    userId: "user",
    credential: { kind: "login", id: "credential", tokenHash: "hash" },
  };

  /** Returns a session actor that holds `session.read`, for the session given. */
  const buildSessionActor = (sessionId: string, agentId: string | null): SessionActor => ({
    _tag: "session",
    sessionId,
    profileId: "profile",
    grants: ["session.read"],
    profileGrants: ["session.read"],
    assistantId: null,
    agentId,
  });

  /**
   * Writes four sessions and their stream:
   *
   * - `agentRun`, of Agent A, created by the user: a user message, the same
   *   message completed, an assistant reply and some reasoning;
   * - `child`, of Agent A, created by `thread`: a reply from its subagent;
   * - `thread`, a Thread created by the user: a user message;
   * - `other`, of Agent B: an assistant reply.
   *
   * Every message mentions the rocket, so a search for it finds one passage
   * per message.
   */
  const seed = Effect.gen(function* () {
    const sessions = yield* sessionRepository;
    const providerAccountId = mintId();
    const spec = buildSpec(providerAccountId, "clever");
    const runnerId = mintId();
    const thread = yield* insertQueuedSession(runnerId, {
      providerAccountId,
      spec,
      title: "Where is the rocket",
    });
    const agentRun = yield* insertQueuedSession(runnerId, {
      providerAccountId,
      spec,
      agentId: agentA,
      title: "Launch plan",
    });
    const child = yield* insertQueuedSession(runnerId, {
      providerAccountId,
      spec,
      agentId: agentA,
      createdBy: buildSessionStamp(thread),
      title: "Fuel check",
    });
    const other = yield* insertQueuedSession(runnerId, {
      providerAccountId,
      spec,
      agentId: agentB,
      title: "Another launch",
    });
    const base = { eventId: "e", sessionId: "native", at: t[0]! };
    const userMessage = (text: string) =>
      ({
        ...base,
        turnId: "turn-1",
        itemId: "item-1",
        kind: "user_message",
        detail: { text },
      }) as const;
    const reply = (
      text: string,
      streamKind: "assistant_text" | "reasoning_text" = "assistant_text",
    ) =>
      ({
        _tag: "content.delta",
        ...base,
        turnId: "turn-1",
        itemId: "item-2",
        streamKind,
        delta: text,
      }) as const;
    const rows: ReadonlyArray<readonly [string, string, HarnessEvent]> = [
      [agentRun, t[0]!, { _tag: "item.started", ...userMessage("launch the rocket today") }],
      [
        agentRun,
        t[0]!,
        { _tag: "item.completed", ...userMessage("launch the rocket today"), status: "completed" },
      ],
      [agentRun, t[1]!, reply("the rocket launched")],
      [agentRun, t[2]!, reply("the rocket reasoning", "reasoning_text")],
      [child, t[3]!, { ...reply("the rocket is fuelled"), subagentId: "helper" }],
      [thread, t[4]!, { _tag: "item.started", ...userMessage("where is the rocket") }],
      [other, t[5]!, reply("another rocket")],
    ];
    yield* withTransaction(
      yield* SqlClient.SqlClient,
      Effect.forEach(
        rows.entries(),
        ([index, [sessionId, rowAt, event]]) =>
          sessions.append(sessionId, { seq: index + 1, at: rowAt, event }),
        { discard: true },
      ),
    );
    return { thread, agentRun, child, other };
  });

  type Seeded = Effect.Success<typeof seed>;

  /** Seeds the stream, then runs `test` with the seeded ids. */
  const runSeeded = <A, E>(
    test: (seeded: Seeded) => Effect.Effect<A, E, Layer.Success<typeof layer>>,
  ) => run(Effect.flatMap(seed, test));

  /** Runs `transcript.query` as `actor`, failing the test on any error. */
  const queryAs = (actor: Actor, input: PassageQueryInput) =>
    Effect.flatMap(SessionService, (service) =>
      Effect.provideService(service.queryPassages(input), CurrentActor, actor),
    );

  /** Returns where each passage is from: its session and when it was written. */
  const locate = (items: ReadonlyArray<Passage>) => items.map((item) => [item.sessionId, item.at]);

  /** The only sort a search has, newest first: what a search without a sort did before relevance. */
  const NEWEST_FIRST = [{ field: "at", direction: "desc" }] as const;

  it("finds passages once in time order, pages both directions, filters by session/agent/time/me, and handles wordless text", async () => {
    const result = await runSeeded((seeded) =>
      Effect.gen(function* () {
        const page = yield* queryAs(USER, { text: "rocket", sort: NEWEST_FIRST });
        const first = yield* queryAs(USER, { text: "rocket", limit: 2, sort: NEWEST_FIRST });
        const second = yield* queryAs(USER, {
          text: "rocket",
          limit: 2,
          sort: NEWEST_FIRST,
          cursor: first.nextCursor!,
        });
        const third = yield* queryAs(USER, {
          text: "rocket",
          limit: 2,
          sort: NEWEST_FIRST,
          cursor: second.nextCursor!,
        });
        const oldestFirst = yield* queryAs(USER, {
          text: "rocket",
          sort: [{ field: "at", direction: "asc" }],
        });
        return {
          seeded,
          page,
          first,
          second,
          third,
          oldestFirst,
          bySession: yield* queryAs(USER, {
            text: "rocket",
            sessionId: seeded.agentRun,
            sort: NEWEST_FIRST,
          }),
          byAgent: yield* queryAs(USER, { text: "rocket", agentId: agentA, sort: NEWEST_FIRST }),
          since: yield* queryAs(USER, { text: "rocket", since: t[3]!, sort: NEWEST_FIRST }),
          until: yield* queryAs(USER, { text: "rocket", until: t[3]!, sort: NEWEST_FIRST }),
          narrowed: yield* queryAs(USER, {
            text: "launched rocket",
            agentId: agentA,
            sort: NEWEST_FIRST,
          }),
          ownAgent: yield* queryAs(buildSessionActor(seeded.child, agentA), {
            text: "rocket",
            agentId: "me",
            sort: NEWEST_FIRST,
          }),
          created: yield* queryAs(buildSessionActor(seeded.thread, null), {
            text: "rocket",
            actor: "me",
          }),
          empty: yield* queryAs(USER, { text: "?!" }),
        };
      }),
    );

    const { seeded, page } = result;
    expect(locate(page.items)).toEqual([
      [seeded.other, t[5]],
      [seeded.thread, t[4]],
      [seeded.child, t[3]],
      [seeded.agentRun, t[1]],
      [seeded.agentRun, t[0]],
    ]);
    expect(page.items[4]).toEqual({
      sessionId: seeded.agentRun,
      sessionTitle: "Launch plan",
      position: 1,
      turnId: "turn-1",
      at: t[0],
      excerpt: "launch the rocket today",
    });
    expect(page.items[3]).toMatchObject({ position: 3, sessionTitle: "Launch plan" });
    expect(page.items[2]).toMatchObject({ position: 1, sessionTitle: "Fuel check" });
    expect(page.nextCursor).toBeUndefined();
    expect(page.items.map((item) => item.subagentId)).toEqual([
      undefined,
      undefined,
      "helper",
      undefined,
      undefined,
    ]);
    expect(page.items.filter((item) => "subagentId" in item)).toHaveLength(1);

    const all = [...result.first.items, ...result.second.items, ...result.third.items];
    expect(all.map((item) => item.at)).toEqual([t[5], t[4], t[3], t[1], t[0]]);
    expect(result.third.nextCursor).toBeUndefined();
    expect(result.oldestFirst.items.map((item) => item.at)).toEqual([t[0], t[1], t[3], t[4], t[5]]);

    expect(locate(result.bySession.items)).toEqual([
      [seeded.agentRun, t[1]],
      [seeded.agentRun, t[0]],
    ]);
    expect(locate(result.byAgent.items)).toEqual([
      [seeded.child, t[3]],
      [seeded.agentRun, t[1]],
      [seeded.agentRun, t[0]],
    ]);
    expect(result.since.items.map((item) => item.at)).toEqual([t[5], t[4], t[3]]);
    expect(result.until.items.map((item) => item.at)).toEqual([t[1], t[0]]);
    expect(locate(result.narrowed.items)).toEqual([[seeded.agentRun, t[1]]]);
    expect(locate(result.ownAgent.items)).toEqual([
      [seeded.child, t[3]],
      [seeded.agentRun, t[1]],
      [seeded.agentRun, t[0]],
    ]);
    expect(locate(result.created.items)).toEqual([[seeded.child, t[3]]]);
    expect(result.empty).toEqual({ items: [] });
  });

  describe("by relevance", () => {
    /**
     * Writes four sessions whose messages rank differently from how they
     * sort in time, because the best match is the oldest:
     *
     * - `busy`, a Thread: `deploy` four times over, the newest from its
     *   subagent, so the four rank alike and only the time tells them apart;
     * - `shelved`, an archived Thread: `deploy now`;
     * - `quiet`, a Thread: `please deploy it today`;
     * - `agent`, of Agent A: a long message with `deploy` once, the newest.
     *
     * A shorter message with the word once ranks above a longer one.
     */
    const seedRanking = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* sessionRepository;
      const providerAccountId = mintId();
      const spec = buildSpec(providerAccountId, "clever");
      const runnerId = mintId();
      const open = (title: string, agentId?: string) =>
        insertQueuedSession(runnerId, {
          providerAccountId,
          spec,
          title,
          ...(agentId === undefined ? {} : { agentId }),
        });
      const busy = yield* open("Deploy pipeline");
      const shelved = yield* open("Old deploy");
      const quiet = yield* open("Release notes");
      const agent = yield* open("Nightly report", agentA);
      const say = (text: string, subagentId?: string): HarnessEvent => ({
        _tag: "content.delta",
        eventId: "e",
        sessionId: "native",
        at: t[0]!,
        turnId: "turn-1",
        itemId: "item-1",
        streamKind: "assistant_text",
        delta: text,
        ...(subagentId === undefined ? {} : { subagentId }),
      });
      const rows: ReadonlyArray<readonly [string, string, HarnessEvent]> = [
        [busy, t[0]!, say("deploy")],
        [busy, t[1]!, say("deploy")],
        [busy, t[2]!, say("deploy")],
        [busy, t[3]!, say("deploy", "helper")],
        [shelved, t[1]!, say("deploy now")],
        [quiet, t[4]!, say("please deploy it today")],
        [
          agent,
          t[5]!,
          say(
            "the nightly report lists every failure that slipped past the deploy of the staging cluster",
          ),
        ],
      ];
      yield* withTransaction(
        sql,
        Effect.gen(function* () {
          for (const [index, [sessionId, rowAt, event]] of rows.entries()) {
            yield* sessions.append(sessionId, { seq: index + 1, at: rowAt, event });
          }
          yield* sql`UPDATE sessions SET archived_at = ${at}, archived_by = 'user'
                     WHERE id = ${uuidFromString(shelved)}`;
        }),
      );
      return { busy, shelved, quiet, agent };
    });

    const runRanking = <A, E>(
      test: (
        seeded: Effect.Success<typeof seedRanking>,
      ) => Effect.Effect<A, E, Layer.Success<typeof layer>>,
    ) => run(Effect.flatMap(seedRanking, test));

    /** Names each passage by its session and position, so an order reads as a list. */
    const nameOf = (seeded: Effect.Success<typeof seedRanking>) => {
      const names = new Map(Object.entries(seeded).map(([name, id]) => [id, name]));
      return (items: ReadonlyArray<Passage>) =>
        items.map((item) => `${names.get(item.sessionId)}:${item.position}`);
    };

    it("ranks by relevance, pages by offset, supports prefix/filters/bestPerSession, and validates cursors and sort", async () => {
      const result = await runRanking((seeded) =>
        Effect.gen(function* () {
          const name = nameOf(seeded);
          const names = (input: Omit<PassageQueryInput, "text">) =>
            Effect.map(queryAs(USER, { text: "deploy", ...input }), (page) => name(page.items));

          const ranked = yield* queryAs(USER, { text: "deploy" });
          const timed = yield* queryAs(USER, { text: "deploy", sort: NEWEST_FIRST });

          // Offset paging over relevance order.
          const pages: Array<ReadonlyArray<Passage>> = [];
          let cursor: string | undefined;
          do {
            const page = yield* queryAs(USER, {
              text: "deploy",
              limit: 3,
              ...(cursor === undefined ? {} : { cursor }),
            });
            pages.push(page.items);
            cursor = page.nextCursor;
          } while (cursor !== undefined);

          // Prefix matching, kind/archived filters, bestPerSession.
          const prefix = name((yield* queryAs(USER, { text: "pleas depl tod" })).items);
          const filters = {
            agentOnly: yield* names({ kind: "agent", limit: 1 }),
            threads: yield* names({ kind: ["thread"], archived: false }),
            archivedOnly: yield* names({ archived: true, limit: 1 }),
            notArchived: yield* names({ archived: false }),
            timeOrdered: yield* names({ kind: "thread", archived: false, sort: NEWEST_FIRST }),
          };
          const every = yield* queryAs(USER, { text: "deploy", limit: 2 });
          const best = yield* queryAs(USER, { text: "deploy", bestPerSession: true, limit: 2 });
          const rest = yield* queryAs(USER, {
            text: "deploy",
            bestPerSession: true,
            limit: 2,
            cursor: best.nextCursor!,
          });
          const bestFiltered = yield* queryAs(USER, {
            text: "deploy",
            bestPerSession: true,
            archived: false,
          });
          const bestWithSortError = yield* Effect.flip(
            queryAs(USER, { text: "deploy", bestPerSession: true, sort: NEWEST_FIRST }),
          );

          // Cursor mismatch refusals (relevance and time-order) + valid resume + wordless with cursor.
          const relFirst = yield* queryAs(USER, { text: "deploy", limit: 1 });
          const relCursor = relFirst.nextCursor!;
          const timeFirst = yield* queryAs(USER, { text: "deploy", limit: 1, sort: NEWEST_FIRST });
          const timeCursor = timeFirst.nextCursor!;
          const oldestFirst: PassageQueryInput["sort"] = [{ field: "at", direction: "asc" }];
          const checkRefusals = (inputs: ReadonlyArray<PassageQueryInput>) =>
            Effect.forEach(inputs, (input) =>
              Effect.map(Effect.flip(queryAs(USER, input)), (error) =>
                "error" in error ? error.error.code : error._tag,
              ),
            );
          const relRefusals = yield* checkRefusals([
            { text: "deplo", cursor: relCursor },
            { text: "deploy", archived: false, cursor: relCursor },
            { text: "deploy", kind: "thread", cursor: relCursor },
            { text: "deploy", bestPerSession: true, cursor: relCursor },
            { text: "deploy", sessionId: mintId(), cursor: relCursor },
            { text: "deploy", sort: NEWEST_FIRST, cursor: relCursor },
            { text: "deploy", cursor: timeCursor },
          ]);
          const timeRefusals = yield* checkRefusals([
            { text: "deplo", sort: NEWEST_FIRST, cursor: timeCursor },
            { text: "deploy", sort: NEWEST_FIRST, archived: false, cursor: timeCursor },
            { text: "deploy", sort: NEWEST_FIRST, kind: "thread", cursor: timeCursor },
            { text: "deploy", sort: NEWEST_FIRST, sessionId: mintId(), cursor: timeCursor },
            { text: "deploy", sort: oldestFirst, cursor: timeCursor },
            { text: "deploy", cursor: timeCursor },
            { text: "deploy", sort: NEWEST_FIRST, cursor: relCursor },
          ]);
          const timeResumed = yield* queryAs(USER, {
            text: "deploy",
            limit: 1,
            sort: NEWEST_FIRST,
            cursor: timeCursor,
          });
          const wordlessWithCursor = yield* queryAs(USER, { text: "?!", cursor: relCursor });

          return {
            seeded,
            ranked,
            timed,
            pages,
            prefix,
            filters,
            everyPage: name(every.items),
            bestPage: name(best.items),
            restPage: name(rest.items),
            restNext: rest.nextCursor,
            bestFiltered: name(bestFiltered.items),
            bestFirst: best.items[0],
            bestWithSortError,
            relRefusals,
            timeRefusals,
            timeResumed: timeResumed.items.length,
            wordlessWithCursor,
          };
        }),
      );

      const name = nameOf(result.seeded);
      expect(name(result.ranked.items)).toEqual([
        "busy:4",
        "busy:3",
        "busy:2",
        "busy:1",
        "shelved:1",
        "quiet:1",
        "agent:1",
      ]);
      expect(name(result.timed.items)).toEqual([
        "agent:1",
        "quiet:1",
        "busy:4",
        "busy:3",
        "shelved:1",
        "busy:2",
        "busy:1",
      ]);
      expect(result.ranked.items[0]).toMatchObject({
        sessionId: result.seeded.busy,
        sessionTitle: "Deploy pipeline",
        subagentId: "helper",
        position: 4,
        excerpt: "deploy",
      });
      expect(result.pages.map((items) => items.length)).toEqual([3, 3, 1]);
      expect(name(result.pages.flat())).toEqual(name(result.ranked.items));
      expect(result.prefix).toEqual(["quiet:1"]);
      expect(result.filters).toEqual({
        agentOnly: ["agent:1"],
        threads: ["busy:4", "busy:3", "busy:2", "busy:1", "quiet:1"],
        archivedOnly: ["shelved:1"],
        notArchived: ["busy:4", "busy:3", "busy:2", "busy:1", "quiet:1", "agent:1"],
        timeOrdered: ["quiet:1", "busy:4", "busy:3", "busy:2", "busy:1"],
      });
      expect(result.everyPage).toEqual(["busy:4", "busy:3"]);
      expect(result.bestPage).toEqual(["busy:4", "shelved:1"]);
      expect(result.restPage).toEqual(["quiet:1", "agent:1"]);
      expect(result.restNext).toBeUndefined();
      expect(result.bestFiltered).toEqual(["busy:4", "quiet:1", "agent:1"]);
      expect(result.bestFirst).toMatchObject({ subagentId: "helper", excerpt: "deploy" });
      expect(result.bestWithSortError).toMatchObject({ error: { code: "validation" } });
      const issues = (
        result.bestWithSortError as {
          error: { details: { issues: ReadonlyArray<{ path: ReadonlyArray<string> }> } };
        }
      ).error.details.issues;
      expect(issues.map((issue) => issue.path)).toEqual([["bestPerSession"]]);
      expect(result.relRefusals).toEqual(Array.from({ length: 7 }, () => "validation"));
      expect(result.timeRefusals).toEqual(Array.from({ length: 7 }, () => "validation"));
      expect(result.timeResumed).toBe(1);
      expect(result.wordlessWithCursor).toEqual({ items: [] });
    });

    it("ranks the newest stored matches only, after the filters, while a time order walks them all", async () => {
      const result = await run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const sessions = yield* sessionRepository;
          const providerAccountId = mintId();
          const spec = buildSpec(providerAccountId, "clever");
          const runnerId = mintId();
          const best = yield* insertQueuedSession(runnerId, { providerAccountId, spec });
          const flood = yield* insertQueuedSession(runnerId, { providerAccountId, spec });
          const say = (text: string, eventAt: string): HarnessEvent => ({
            _tag: "content.delta",
            eventId: "e",
            sessionId: "native",
            at: eventAt,
            turnId: "turn-1",
            itemId: "item-1",
            streamKind: "assistant_text",
            delta: text,
          });
          // The best match is the oldest message to be stored; the cap and
          // five more messages follow it, each a worse match for being
          // longer. The flood's first message is stored before the others
          // but was written at the newest instant, as when a runner's clock
          // is ahead: the cap follows the order the rows were stored in.
          yield* withTransaction(
            sql,
            Effect.gen(function* () {
              yield* sessions.append(best, { seq: 1, at: t[0]!, event: say("deploy", t[0]!) });
              for (let seq = 1; seq <= MAX_RANKED_PASSAGES + 5; seq++) {
                const writtenAt = seq === 1 ? t[5]! : t[1]!;
                yield* sessions.append(flood, {
                  seq,
                  at: writtenAt,
                  event: say(`deploy of the staging cluster, attempt ${seq}`, writtenAt),
                });
              }
            }),
          );
          const walk = (extra: Partial<PassageQueryInput>) =>
            Effect.gen(function* () {
              const found: Array<Passage> = [];
              let cursor: string | undefined;
              do {
                const page = yield* queryAs(USER, {
                  text: "deploy",
                  limit: 500,
                  ...extra,
                  ...(cursor === undefined ? {} : { cursor }),
                });
                found.push(...page.items);
                cursor = page.nextCursor;
              } while (cursor !== undefined);
              return found;
            });
          const ranked = yield* walk({});
          const timed = yield* walk({ sort: NEWEST_FIRST });
          yield* withTransaction(
            sql,
            sql`UPDATE sessions SET archived_at = ${at}, archived_by = 'user'
                WHERE id = ${uuidFromString(flood)}`,
          );
          const rankedWithoutFlood = yield* walk({ archived: false });
          return { best, flood, ranked, timed, rankedWithoutFlood };
        }),
      );

      const keyOf = (item: Passage) => `${item.sessionId}:${item.position}`;
      // The ranked messages are the newest 2,000 stored: the flood's
      // positions 6 to 2005, each once. The best match is the oldest stored
      // and so is not among them, and nor is the flood's position 1, though it
      // is the newest by its `at`.
      expect(result.ranked.map(keyOf).sort()).toEqual(
        Array.from(
          { length: MAX_RANKED_PASSAGES },
          (_, index) => `${result.flood}:${index + 6}`,
        ).sort(),
      );
      // A time order walks past the cap and reaches every match, the newest
      // by `at` first.
      expect(result.timed).toHaveLength(MAX_RANKED_PASSAGES + 6);
      expect(new Set(result.timed.map(keyOf)).size).toBe(MAX_RANKED_PASSAGES + 6);
      expect(keyOf(result.timed[0]!)).toBe(`${result.flood}:1`);
      expect(keyOf(result.timed.at(-1)!)).toBe(`${result.best}:1`);
      // The messages of the archived session do not use up the cap.
      expect(result.rankedWithoutFlood.map(keyOf)).toEqual([`${result.best}:1`]);
    });
  });
});

describe("the card of a Task", () => {
  const buildCardChange = (taskId: string): Change => ({
    _tag: "record",
    topic: "task",
    id: taskId,
    kind: "updated",
    derived: true,
  });

  /**
   * Creates a Task and a runner, lets `arrange` write what the case needs and
   * return the action to test, then runs the action and returns the Task and
   * the changes to `task` records that the action announced. Whatever
   * `arrange` wrote is not part of it.
   */
  const announcedByAction = (
    arrange: (
      runnerId: string,
      taskId: string,
    ) => Effect.Effect<
      Effect.Effect<unknown, SqlError | InvalidState, SessionService | SqlClient.SqlClient>,
      SqlError,
      SessionService | SqlClient.SqlClient
    >,
  ) =>
    run(
      Effect.gen(function* () {
        const taskId = (yield* Effect.provideService(
          (yield* TaskService).create({ title: "Add a refund button", description: "" }),
          CurrentActor,
          USER,
        )).id;
        const action = yield* arrange(mintId(), taskId);
        const published: Array<Change> = [];
        yield* action.pipe(
          Effect.provide(
            Layer.succeed(AfterCommit, {
              publish: (changes: ReadonlyArray<Change>) =>
                Effect.sync(() => {
                  published.push(...changes);
                }),
            }),
          ),
        );
        return {
          taskId,
          changes: published.filter(
            (change) => change._tag === "record" && change.topic === "task",
          ),
        };
      }),
    );

  /** Folds and applies one report from the runner in a transaction, as ingest does. */
  const report = (runnerId: string, sessionId: string, seq: number, event: object) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const sessions = yield* SessionService;
      const harnessEvent = {
        eventId: crypto.randomUUID(),
        sessionId,
        at,
        ...event,
      } as HarnessEvent;
      const folded = yield* sessions.foldReport(runnerId, seq, harnessEvent);
      yield* withTransaction(sql, sessions.applyReport(runnerId, harnessEvent, folded!));
    });

  const insertQueuedSessionForTask = (runnerId: string, taskId: string) => {
    const providerAccountId = mintId();
    return Effect.flatMap(aProfile, (permissionProfileId) =>
      insertQueuedSession(runnerId, {
        providerAccountId,
        spec: buildSpec(providerAccountId, "clever"),
        permissionProfileId,
        taskId,
      }),
    );
  };

  const questionRequest = {
    requestId: "q-1",
    itemId: "i1",
    kind: "question",
    detail: {
      questions: [{ question: "Which size?", header: "Size", options: [], multiSelect: false }],
    },
  };

  const approvalRequest = {
    requestId: "a-1",
    itemId: "i1",
    kind: "command_approval",
    decisions: ["allow", "deny"],
    detail: { command: "ls -la" },
  };

  it("is announced across session join, start, status change, retire, cancel, requeue, resume, question open/close, move, and omitted for no Task", async () => {
    const joined = await announcedByAction((runnerId, taskId) =>
      Effect.succeed(Effect.asVoid(insertQueuedSessionForTask(runnerId, taskId))),
    );
    expect(joined.changes, "join").toEqual([buildCardChange(joined.taskId)]);

    const started = await announcedByAction((runnerId, taskId) =>
      Effect.as(insertQueuedSessionForTask(runnerId, taskId), claimStarting(runnerId, 1)),
    );
    expect(started.changes, "start").toEqual([buildCardChange(started.taskId)]);

    const statusChanged = await announcedByAction((runnerId, taskId) =>
      Effect.map(insertRunningSession(runnerId, "idle", 0, taskId), ({ sessionId }) =>
        Effect.gen(function* () {
          yield* report(runnerId, sessionId, 1, { _tag: "turn.started", turnId: "t1" });
          yield* report(runnerId, sessionId, 2, {
            _tag: "content.delta",
            turnId: "t1",
            itemId: "i1",
            streamKind: "assistant_text",
            delta: "Hello",
          });
          yield* report(runnerId, sessionId, 3, {
            _tag: "item.started",
            turnId: "t1",
            itemId: "i1",
            kind: "command_execution",
            detail: {},
          });
        }),
      ),
    );
    expect(statusChanged.changes, "status change once").toEqual([
      buildCardChange(statusChanged.taskId),
    ]);

    const retired = await announcedByAction((runnerId, taskId) =>
      Effect.map(insertRunningSession(runnerId, "busy", 0, taskId), () =>
        Effect.flatMap(SessionService, (sessions) =>
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            withTransaction(sql, sessions.endOnRunner(runnerId)),
          ),
        ),
      ),
    );
    expect(retired.changes, "retire").toEqual([buildCardChange(retired.taskId)]);

    const cancelled = await announcedByAction((runnerId, taskId) =>
      Effect.map(insertQueuedSessionForTask(runnerId, taskId), (sessionId) =>
        Effect.flatMap(SessionService, (sessions) =>
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            withTransaction(sql, sessions.endQueued(sessionId, at)),
          ),
        ),
      ),
    );
    expect(cancelled.changes, "cancel").toEqual([buildCardChange(cancelled.taskId)]);

    const requeued = await announcedByAction((runnerId, taskId) =>
      Effect.map(insertRunningSession(runnerId, "starting", 0, taskId), ({ claim }) =>
        Effect.flatMap(SessionService, (sessions) => sessions.requeue(claim)),
      ),
    );
    expect(requeued.changes, "requeue").toEqual([buildCardChange(requeued.taskId)]);

    const resumed = await announcedByAction((runnerId, taskId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sessionRepository;
        const accounts = yield* providerAccountRepository;
        const { id: providerAccountId } = yield* withTransaction(
          sql,
          accounts.insert({
            providerId: "a-provider",
            kind: "a-kind",
            label: null,
            defaultHarnessId: HARNESS_ID,
            at,
          }),
        );
        yield* withTransaction(
          sql,
          sql`
            INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                                 credential_hash, created_at, updated_at)
            VALUES (${uuidFromString(runnerId)}, ${runnerId}, 'online', 'active', 0, '[]',
                    'a hash', ${at}, ${at})
          `,
        );
        const sessionId = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
          taskId,
        });
        yield* withTransaction(
          sql,
          Effect.andThen(
            rows.bind(sessionId, runnerId, providerAccountId, "native-1"),
            rows.moved(sessionId, "exited", at),
          ),
        );
        return Effect.flatMap(SessionService, (sessions) =>
          withTransaction(
            sql,
            sessions.resume(
              sessionId,
              () =>
                Effect.succeed(JSON.stringify(encodeSpec(buildSpec(providerAccountId, "clever")))),
              at,
              false,
            ),
          ),
        );
      }),
    );
    expect(resumed.changes, "resume").toEqual([buildCardChange(resumed.taskId)]);

    const question = await announcedByAction((runnerId, taskId) =>
      Effect.map(insertRunningSession(runnerId, "busy", 0, taskId), ({ sessionId }) =>
        Effect.gen(function* () {
          yield* report(runnerId, sessionId, 1, {
            _tag: "request.opened",
            request: approvalRequest,
          });
          yield* report(runnerId, sessionId, 2, {
            _tag: "request.resolved",
            requestId: "a-1",
            decision: "allow",
          });
          yield* report(runnerId, sessionId, 3, {
            _tag: "request.opened",
            request: questionRequest,
          });
          yield* report(runnerId, sessionId, 4, {
            _tag: "request.resolved",
            requestId: "q-1",
            answers: { Size: "Large" },
          });
        }),
      ),
    );
    expect(question.changes, "question open/close").toEqual([
      buildCardChange(question.taskId),
      buildCardChange(question.taskId),
      buildCardChange(question.taskId),
    ]);

    const otherTaskId = await run(
      Effect.provideService(
        Effect.map(
          Effect.flatMap(TaskService, (tasks) =>
            tasks.create({ title: "Fix the login redirect", description: "" }),
          ),
          (task) => task.id,
        ),
        CurrentActor,
        USER,
      ),
    );
    const moved = await announcedByAction((runnerId, taskId) =>
      Effect.map(insertQueuedSessionForTask(runnerId, taskId), (sessionId) =>
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          Effect.flatMap(sessionRepository, (rows) =>
            withTransaction(sql, rows.setTaskId(sessionId, otherTaskId)),
          ),
        ),
      ),
    );
    expect(moved.changes, "move between tasks").toEqual([
      buildCardChange(moved.taskId),
      buildCardChange(otherTaskId),
    ]);

    const noTask = await announcedByAction((runnerId) =>
      Effect.map(insertRunningSession(runnerId, "idle", 0), ({ sessionId }) =>
        report(runnerId, sessionId, 1, { _tag: "turn.started", turnId: "t1" }),
      ),
    );
    expect(noTask.changes, "no task").toEqual([]);
  });

  it("marks Task summary dirty on first question open, last question close, and subagent question, never on approvals", async () => {
    const revisionsAfter = (events: ReadonlyArray<object>) =>
      run(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const taskId = (yield* Effect.provideService(
            (yield* TaskService).create({ title: "Add a refund button", description: "" }),
            CurrentActor,
            USER,
          )).id;
          const runnerId = mintId();
          const { sessionId } = yield* insertRunningSession(runnerId, "busy", 0, taskId);
          const revisions: Array<number> = [];
          for (const [index, event] of events.entries()) {
            yield* report(runnerId, sessionId, index + 1, event);
            const rows = yield* sql<{ readonly dirty_revision: number }>`
              SELECT dirty_revision FROM task_summaries WHERE task_id = ${uuidFromString(taskId)}`;
            revisions.push(rows[0]?.dirty_revision ?? 0);
          }
          return revisions;
        }),
      );

    const secondQuestion = { ...questionRequest, requestId: "q-2" };
    expect(
      await revisionsAfter([
        { _tag: "request.opened", request: approvalRequest },
        { _tag: "request.resolved", requestId: "a-1", decision: "allow" },
        { _tag: "request.opened", request: questionRequest },
        { _tag: "request.opened", request: secondQuestion },
        { _tag: "request.resolved", requestId: "q-1", answers: { Size: "Large" } },
        { _tag: "request.resolved", requestId: "q-2", answers: { Size: "Large" } },
      ]),
      "main questions vs approvals",
    ).toEqual([0, 0, 1, 1, 1, 2]);

    expect(
      await revisionsAfter([
        { _tag: "subagent.started", subagentId: "helper" },
        { _tag: "request.opened", subagentId: "helper", request: questionRequest },
      ]),
      "subagent question",
    ).toEqual([0, 1]);
  });
});

describe("the subagent counts of a session", () => {
  const announcedPerEvent = (events: ReadonlyArray<object>) =>
    run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const runnerId = mintId();
        const { sessionId } = yield* insertRunningSession(runnerId, "busy", 0);
        const published: Array<Change> = [];
        const announced: Array<boolean> = [];
        for (const [index, event] of events.entries()) {
          published.length = 0;
          const harnessEvent = {
            eventId: crypto.randomUUID(),
            sessionId,
            at,
            ...event,
          } as HarnessEvent;
          const folded = yield* sessions.foldReport(runnerId, index + 1, harnessEvent);
          yield* withTransaction(sql, sessions.applyReport(runnerId, harnessEvent, folded!)).pipe(
            Effect.provide(
              Layer.succeed(AfterCommit, {
                publish: (changes: ReadonlyArray<Change>) =>
                  Effect.sync(() => {
                    published.push(...changes);
                  }),
              }),
            ),
          );
          announced.push(
            published.some(
              (change) =>
                change._tag === "record" &&
                change.topic === "session" &&
                change.id === sessionId &&
                change.countsOnly !== true,
            ),
          );
        }
        const stored = yield* (yield* sessionRepository).read(sessionId);
        return { announced, counts: Option.getOrThrow(stored).subagentCounts };
      }),
    );

  const ownTurn = { _tag: "turn.started", turnId: "t1" };
  const started = { _tag: "subagent.started", subagentId: "s1", agentType: "Explore" };
  const subagentTurn = (turnId: string) => ({ _tag: "turn.started", subagentId: "s1", turnId });
  const activity = (itemId: string) => ({
    _tag: "item.started",
    subagentId: "s1",
    turnId: "s1-t1",
    itemId,
    kind: "command_execution",
    detail: { command: "ls" },
  });
  const ended = {
    _tag: "turn.completed",
    subagentId: "s1",
    turnId: "s1-t1",
    state: "completed",
  };

  it("announces on subagent start, settle, resume, and session exit, never for activity", async () => {
    const lifecycle = await announcedPerEvent([
      ownTurn,
      started,
      subagentTurn("s1-t1"),
      activity("i1"),
      activity("i2"),
      ended,
    ]);
    expect(lifecycle.announced.slice(1)).toEqual([true, false, false, false, true]);
    expect(lifecycle.counts).toEqual({ total: 1, running: 0 });

    const resumed = await announcedPerEvent([
      ownTurn,
      started,
      subagentTurn("s1-t1"),
      ended,
      subagentTurn("s1-t2"),
    ]);
    expect(resumed.announced.at(-1)).toBe(true);
    expect(resumed.counts).toEqual({ total: 1, running: 1 });

    const exited = await announcedPerEvent([
      ownTurn,
      started,
      subagentTurn("s1-t1"),
      { _tag: "session.exited", reason: "stopped" },
    ]);
    expect(exited.announced.at(-1)).toBe(true);
    expect(exited.counts).toEqual({ total: 1, running: 0 });
  });
});

describe("SessionService.moveToTask", () => {
  /** A Thread on a Task, in an ephemeral workspace whose `task_workspaces` row names that Task. */
  const arrangeThread = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tasks = yield* TaskService;
    const oldTaskId = (yield* Effect.provideService(
      tasks.create({ title: "Northwind gift card refunds", description: "", stage: "building" }),
      CurrentActor,
      USER,
    )).id;
    const runnerId = mintId();
    const workspaceId = mintId();
    yield* withTransaction(
      sql,
      Effect.gen(function* () {
        yield* sql`
        INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                             credential_hash, created_at, updated_at)
        VALUES (${uuidFromString(runnerId)}, ${runnerId}, 'online', 'active', 0, '[]',
                'a hash', ${at}, ${at})`;
        yield* sql`
        INSERT INTO workspaces (id, runner_id, kind, status, created_at)
        VALUES (${uuidFromString(workspaceId)}, ${uuidFromString(runnerId)}, 'ephemeral',
                'ready', ${at})`;
        yield* sql`
        INSERT INTO task_workspaces (workspace_id, task_id, joined_at)
        VALUES (${uuidFromString(workspaceId)}, ${uuidFromString(oldTaskId)}, ${at})`;
      }),
    );
    const providerAccountId = mintId();
    const sessionId = yield* insertQueuedSession(runnerId, {
      providerAccountId,
      spec: buildSpec(providerAccountId, "clever"),
      taskId: oldTaskId,
    });
    yield* withTransaction(
      sql,
      sql`
        UPDATE sessions SET workspace_id = ${uuidFromString(workspaceId)}
        WHERE id = ${uuidFromString(sessionId)}`,
    );
    return { runnerId, workspaceId, sessionId, oldTaskId };
  });

  const createTaskAt = (stage: "building" | "done" | "dropped") =>
    Effect.map(
      Effect.flatMap(TaskService, (tasks) =>
        Effect.provideService(
          tasks.create({ title: "Fix the login redirect", description: "", stage }),
          CurrentActor,
          USER,
        ),
      ),
      (task) => task.id,
    );

  const moveAs = (actor: Actor, sessionId: string, taskId?: string) =>
    Effect.flatMap(SessionService, (sessions) =>
      Effect.provideService(
        sessions.moveToTask(sessionId, taskId === undefined ? {} : { taskId }),
        CurrentActor,
        actor,
      ),
    );

  /** Returns the revision of the Task's summary: how many times it was marked dirty. */
  const readDirtyRevision = (taskId: string) =>
    Effect.map(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) =>
          sql<{ readonly dirty_revision: number }>`
          SELECT dirty_revision FROM task_summaries WHERE task_id = ${uuidFromString(taskId)}`,
      ),
      (rows) => rows[0]?.dirty_revision ?? 0,
    );

  const readWorkspaceRows = Effect.map(
    Effect.flatMap(
      SqlClient.SqlClient,
      (sql) =>
        sql<{ readonly workspace_id: Uint8Array; readonly task_id: Uint8Array }>`
        SELECT workspace_id, task_id FROM task_workspaces`,
    ),
    (rows) =>
      rows.map((row) => [uuidToString(row.workspace_id), uuidToString(row.task_id)] as const),
  );

  it("moves a Thread to another Task, follows merged Tasks, splits to a new Task without touching task_workspaces, and no-ops on same Task", async () => {
    // 1. Move to same Task is a no-op with no audit or dirty bump.
    const same = await run(
      Effect.gen(function* () {
        const { sessionId, oldTaskId } = yield* arrangeThread;
        const dirtyBefore = yield* readDirtyRevision(oldTaskId);
        const moved = yield* moveAs(USER, sessionId, oldTaskId);
        return {
          moved,
          oldTaskId,
          dirtyBefore,
          dirtyAfter: yield* readDirtyRevision(oldTaskId),
          audit: yield* readEventsOfKind("session.movedToTask"),
        };
      }),
    );
    expect(same.moved.taskId).toBe(same.oldTaskId);
    expect(same.dirtyAfter).toBe(same.dirtyBefore);
    expect(same.audit).toEqual([]);

    // 2. Move to another Task marks both dirty, keeps task_workspaces, and audits.
    const moved = await run(
      Effect.gen(function* () {
        const { workspaceId, sessionId, oldTaskId } = yield* arrangeThread;
        const newTaskId = yield* createTaskAt("building");
        const before = [yield* readDirtyRevision(oldTaskId), yield* readDirtyRevision(newTaskId)];
        const out = yield* moveAs(USER, sessionId, newTaskId);
        return {
          out,
          newTaskId,
          workspaceId,
          oldTaskId,
          before,
          after: [yield* readDirtyRevision(oldTaskId), yield* readDirtyRevision(newTaskId)],
          workspaceRows: yield* readWorkspaceRows,
          audit: yield* readEventsOfKind("session.movedToTask"),
        };
      }),
    );
    expect(moved.out.taskId).toBe(moved.newTaskId);
    expect(moved.after).toEqual([moved.before[0]! + 1, moved.before[1]! + 1]);
    expect(moved.workspaceRows).toEqual([[moved.workspaceId, moved.oldTaskId]]);
    expect(moved.audit.map((entry) => [entry.actor, entry.payload])).toEqual([
      [
        "user",
        {
          sessionId: moved.out.id,
          fromTaskId: moved.oldTaskId,
          toTaskId: moved.newTaskId,
        },
      ],
    ]);

    // 3. Naming a merged-away Task moves onto its survivor.
    const merged = await run(
      Effect.gen(function* () {
        const { sessionId } = yield* arrangeThread;
        const tasks = yield* TaskService;
        const mergedAway = yield* createTaskAt("building");
        const survivor = yield* createTaskAt("building");
        yield* Effect.provideService(
          tasks.merge(mergedAway, { intoTaskId: survivor }),
          CurrentActor,
          USER,
        );
        const out = yield* moveAs(USER, sessionId, mergedAway);
        return { out, survivor, audit: yield* readEventsOfKind("session.movedToTask") };
      }),
    );
    expect(merged.out.taskId).toBe(merged.survivor);
    expect(merged.audit.map((entry) => entry.payload["toTaskId"])).toEqual([merged.survivor]);

    // 4. Moving to a new Task leaves task_workspaces on the old Task.
    const split = await run(
      Effect.gen(function* () {
        const { workspaceId, sessionId, oldTaskId } = yield* arrangeThread;
        const out = yield* moveAs(USER, sessionId);
        const tasks = yield* TaskService;
        const next = yield* tasks.joinSession({
          sessionId: Bun.randomUUIDv7(),
          requestedTaskId: undefined,
          callerTaskId: undefined,
          workspaceId,
          sessionKind: "thread",
          title: "Another thread",
          projectId: undefined,
        });
        return {
          out,
          oldTaskId,
          workspaceId,
          newTask: yield* Effect.provideService(tasks.read(out.taskId!), CurrentActor, USER),
          dirtyOfNew: yield* readDirtyRevision(out.taskId!),
          dirtyOfOld: yield* readDirtyRevision(oldTaskId),
          workspaceRows: yield* readWorkspaceRows,
          next,
        };
      }),
    );
    expect(split.out.taskId).not.toBe(split.oldTaskId);
    expect(split.newTask).toMatchObject({ title: "a session", stage: "exploring" });
    expect(split.workspaceRows).toEqual([[split.workspaceId, split.oldTaskId]]);
    expect(split.next).toEqual({ taskId: split.oldTaskId, created: false });
    expect(split.dirtyOfNew).toBeGreaterThan(0);
    expect(split.dirtyOfOld).toBeGreaterThan(0);
  });

  it("refuses non-Threads, missing/deleted/done/dropped Tasks, and session callers", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { runnerId, sessionId, oldTaskId } = yield* arrangeThread;
        const sessions = yield* sessionRepository;
        const providerAccountId = mintId();
        const agentSessionId = yield* insertQueuedSession(runnerId, {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
          agentId: mintId(),
        });
        const deletedTaskId = yield* createTaskAt("building");
        yield* Effect.provideService(
          Effect.flatMap(TaskService, (tasks) => tasks.delete(deletedTaskId)),
          CurrentActor,
          USER,
        );
        const doneTaskId = yield* createTaskAt("done");
        const droppedTaskId = yield* createTaskAt("dropped");
        const grants = ["session.steer"] as const;
        const asSession: Actor = {
          _tag: "session",
          sessionId,
          profileId: mintId(),
          grants,
          profileGrants: grants,
          assistantId: null,
          agentId: null,
        };
        const codeOf = (eff: Effect.Effect<unknown, unknown, Layer.Success<typeof layer>>) =>
          Effect.map(
            Effect.flip(eff),
            (err) => (err as { readonly error: { readonly code: string } }).error.code,
          );
        const codes = {
          notThread: yield* codeOf(moveAs(USER, agentSessionId)),
          missing: yield* codeOf(moveAs(USER, sessionId, mintId())),
          deleted: yield* codeOf(moveAs(USER, sessionId, deletedTaskId)),
          done: yield* codeOf(moveAs(USER, sessionId, doneTaskId)),
          dropped: yield* codeOf(moveAs(USER, sessionId, droppedTaskId)),
          sessionCaller: yield* codeOf(moveAs(asSession, sessionId)),
        };
        const stored = Option.getOrThrow(yield* sessions.one(sessionId));
        return { codes, stayed: stored.taskId === oldTaskId };
      }),
    );

    expect(result.codes).toEqual({
      notThread: "invalid_state",
      missing: "not_found",
      deleted: "not_found",
      done: "invalid_state",
      dropped: "invalid_state",
      sessionCaller: "forbidden",
    });
    expect(result.stayed).toBe(true);
  });
});

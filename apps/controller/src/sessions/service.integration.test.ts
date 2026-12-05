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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
  it("ends every session on a lost runner once it has not been heard from for its absolute timeout", async () => {
    const result = await run(
      Effect.gen(function* () {
        const tokens = yield* SessionTokens;
        const inputs = yield* inputRepository;
        const runnerId = mintId();
        const busy = yield* insertRunningSession(runnerId, "busy", 2 * HOUR_MS);
        // A controller restart leaves a session `starting` when the runner
        // never answered the start and never connects again.
        const starting = yield* insertRunningSession(runnerId, "starting", 2 * HOUR_MS);
        const idle = yield* insertRunningSession(runnerId, "idle", 2 * HOUR_MS);
        // Resolved while the session runs, so the resolver has it cached. The
        // sweep has to drop that cache too, not only change the row.
        const before = yield* tokens.resolve(busy.tokenHash);
        const waiting = yield* withTransaction(
          yield* SqlClient.SqlClient,
          inputs.insert({
            sessionId: busy.sessionId,
            source: "user",
            actor: "user",
            text: "for later",
            at,
          }),
        );

        yield* runEndOnLostRunners([]);

        const ended = [busy.sessionId, starting.sessionId, idle.sessionId];
        return {
          runnerId,
          ended,
          before,
          after: yield* tokens.resolve(busy.tokenHash),
          statuses: yield* Effect.forEach(ended, readStatus),
          hashes: yield* Effect.forEach(ended, readTokenHash),
          input: Option.getOrThrow(yield* inputs.one(busy.sessionId, waiting.id)),
          audit: yield* readEventsOfKind("session.reconciled"),
        };
      }),
    );

    expect(Option.isSome(result.before)).toBe(true);
    // A busy, a starting and an idle session all end alike.
    expect(result.statuses).toEqual(["exited", "exited", "exited"]);
    expect(result.hashes).toEqual([null, null, null]);
    expect(Option.isNone(result.after)).toBe(true);
    expect(result.input.status).toBe("cancelled");
    expect(result.input.reason).toMatch(/runner was not heard from/);
    expect(result.audit.map((row) => row.payload)).toEqual(
      expect.arrayContaining(
        result.ended.map((sessionId) => ({
          sessionId,
          runnerId: result.runnerId,
          reason: "runner_lost",
        })),
      ),
    );
    expect(result.audit).toHaveLength(3);
  });

  it("withdraws the open Permission Requests of every session it ends, and ends their subscriptions", async () => {
    const result = await run(
      Effect.gen(function* () {
        const requests = yield* permissionRequestRepository;
        const subscriptions = yield* subscriptionRepository;
        const runnerId = mintId();
        // Opens a request for the session and the subscription that waits on its decision.
        const ask = (sessionId: string) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            return yield* withTransaction(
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
                const target = { kind: "request", requestId } as const;
                const subscriptionId = yield* subscriptions.insert({
                  holder: { kind: "session", id: sessionId },
                  target,
                  condition: "true",
                  at,
                  actor: `session:${sessionId}`,
                });
                return { requestId, subscriptionId };
              }),
            );
          });
        const first = yield* ask(
          (yield* insertRunningSession(runnerId, "busy", 2 * HOUR_MS)).sessionId,
        );
        const second = yield* ask(
          (yield* insertRunningSession(runnerId, "idle", 2 * HOUR_MS)).sessionId,
        );
        yield* runEndOnLostRunners([]);
        const readRequestStatus = (id: string) =>
          Effect.map(requests.read(id), (found) => Option.getOrThrow(found).status);
        return {
          requests: [
            yield* readRequestStatus(first.requestId),
            yield* readRequestStatus(second.requestId),
          ],
          liveSubscriptions: [
            Option.isSome(yield* subscriptions.readLive(first.subscriptionId)),
            Option.isSome(yield* subscriptions.readLive(second.subscriptionId)),
          ],
        };
      }),
    );

    expect(result).toEqual({
      requests: ["withdrawn", "withdrawn"],
      liveSubscriptions: [false, false],
    });
  });

  it("leaves running a session within its timeout, and one on a connected runner", async () => {
    // Within the timeout, the session may still run on a runner that is only
    // unreachable. A connected runner reports its own exits.
    const result = await run(
      Effect.gen(function* () {
        const tokens = yield* SessionTokens;
        const recent = yield* insertRunningSession(mintId(), "busy", HOUR_MS / 2);
        const connectedRunner = mintId();
        const connected = yield* insertRunningSession(connectedRunner, "busy", 2 * HOUR_MS);
        yield* runEndOnLostRunners([connectedRunner]);
        return {
          recent: yield* readStatus(recent.sessionId),
          recentToken: Option.isSome(yield* tokens.resolve(recent.tokenHash)),
          connected: yield* readStatus(connected.sessionId),
          connectedToken: Option.isSome(yield* tokens.resolve(connected.tokenHash)),
        };
      }),
    );

    expect(result).toEqual({
      recent: "busy",
      recentToken: true,
      connected: "busy",
      connectedToken: true,
    });
  });

  it("uses the eight-hour default for a session whose stored spec has no timeouts", async () => {
    // A spec stored before the spec had timeouts.
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const withinDefault = yield* insertRunningSession(mintId(), "busy", 2 * HOUR_MS);
        const pastDefault = yield* insertRunningSession(mintId(), "busy", 9 * HOUR_MS);
        yield* withTransaction(
          sql,
          sql`UPDATE sessions SET spec = json_remove(spec, '$.timeouts')`,
        );
        yield* runEndOnLostRunners([]);
        return {
          withinDefault: yield* readStatus(withinDefault.sessionId),
          pastDefault: yield* readStatus(pastDefault.sessionId),
        };
      }),
    );

    expect(result).toEqual({ withinDefault: "busy", pastDefault: "exited" });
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
                    'a hash', ${at}, ${at})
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

  it("refuses to queue a session whose account was deleted, and leaves it exited", async () => {
    // The caller checked the account before the transaction. An account
    // deleted since then must not leave a queued session that dispatch can
    // never prepare.
    const result = await run(
      Effect.gen(function* () {
        const providerAccountId = mintId();
        const sessionId = yield* arrangeExitedSession(providerAccountId);
        const exit = yield* resumeNow(sessionId, providerAccountId);
        return { exit, status: yield* readStatus(sessionId) };
      }),
    );

    expect(Exit.isFailure(result.exit)).toBe(true);
    expect(JSON.stringify(result.exit)).toContain("The account this thread ran on was deleted.");
    expect(result.status).toBe("exited");
  });

  it("queues a session whose account exists", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const accounts = yield* providerAccountRepository;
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
        const sessionId = yield* arrangeExitedSession(account.id);
        const exit = yield* resumeNow(sessionId, account.id);
        return { exit, status: yield* readStatus(sessionId) };
      }),
    );

    expect(Exit.isSuccess(result.exit) && result.exit.value).toBe(true);
    expect(result.status).toBe("queued");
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

describe("an answer that an input opened a turn", () => {
  it("moves the session to busy as soon as the waiting send records it", async () => {
    // Otherwise the session reads idle with no input on the wire until
    // `applyInputResult` runs, and a delivery pass in between sends a second
    // input into the turn that just opened.
    const result = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const inputs = yield* inputRepository;
        const runnerId = mintId();
        const row = yield* insertIdleSessionWithSentInput(runnerId);

        yield* sessions.recordInputAnswer(
          row,
          { _tag: "sent", answer: Option.some(openedAnswer(row.id)) },
          runnerId,
        );

        return {
          status: yield* readStatus(row.sessionId),
          onTheWire: yield* inputs.holdsInputOnTheWire(row.sessionId),
        };
      }),
    );

    expect(result).toEqual({ status: "busy", onTheWire: false });
  });

  it("leaves the session idle when the waiting send records it after the turn already ended", async () => {
    const result = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const rows = yield* sessionRepository;
        const inputs = yield* inputRepository;
        const runnerId = mintId();
        const row = yield* insertIdleSessionWithSentInput(runnerId);

        yield* sessions.applyInputResult(runnerId, {
          _tag: "sessionInputResult",
          requestId: row.id,
          ok: true,
          delivery: "opened",
        });
        const applied = {
          status: yield* readStatus(row.sessionId),
          input: Option.getOrThrow(yield* inputs.read(row.id)),
        };
        // The turn the input opened ends before the waiting send runs.
        yield* withTransaction(yield* SqlClient.SqlClient, rows.moved(row.sessionId, "idle", at));
        yield* sessions.recordInputAnswer(
          row,
          { _tag: "sent", answer: Option.some(openedAnswer(row.id)) },
          runnerId,
        );

        return { applied, status: yield* readStatus(row.sessionId) };
      }),
    );

    expect(result.applied.status).toBe("busy");
    expect(result.applied.input).toMatchObject({ status: "delivered", delivery: "opened" });
    expect(result.status).toBe("idle");
  });
});

describe("a refusal for an input that a concurrent path already settled", () => {
  /** Builds the runner's refusal of the input `requestId` with `error`. */
  const refusalOf = (requestId: string, error: AdapterError): SessionInputResult => ({
    _tag: "sessionInputResult",
    requestId,
    ok: false,
    error,
  });

  it("tells the observer the input was dropped when the failure cancels the claimed input", async () => {
    droppedReasons.length = 0;
    const input = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const inputs = yield* inputRepository;
        const runnerId = mintId();
        const row = yield* insertIdleSessionWithSentInput(runnerId);
        const answer = refusalOf(row.id, new HarnessNotInstalled({ message: "no harness" }));
        yield* sessions.recordInputAnswer(
          row,
          { _tag: "sent", answer: Option.some(answer) },
          runnerId,
        );
        return Option.getOrThrow(yield* inputs.read(row.id));
      }),
    );

    expect(input).toMatchObject({ status: "cancelled", reason: "no harness" });
    expect(droppedReasons).toEqual(["no harness"]);
  });

  it("tells the observer nothing when ordered ingestion already marked the input delivered", async () => {
    droppedReasons.length = 0;
    const { recorded, input } = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const inputs = yield* inputRepository;
        const runnerId = mintId();
        const row = yield* insertIdleSessionWithSentInput(runnerId);
        yield* sessions.applyInputResult(runnerId, openedAnswer(row.id));
        const answer = refusalOf(row.id, new HarnessNotInstalled({ message: "no harness" }));
        const recorded = yield* sessions.recordInputAnswer(
          row,
          { _tag: "sent", answer: Option.some(answer) },
          runnerId,
        );
        return { recorded, input: Option.getOrThrow(yield* inputs.read(row.id)) };
      }),
    );

    expect(input).toMatchObject({ status: "delivered", delivery: "opened" });
    expect(recorded._tag).toBe("notDelivered");
    expect(droppedReasons).toEqual([]);
  });

  it("does not report a refused steer as queued when the input was already delivered", async () => {
    const { recorded, input } = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const inputs = yield* inputRepository;
        const runnerId = mintId();
        const row = yield* insertIdleSessionWithSentInput(runnerId);
        yield* sessions.applyInputResult(runnerId, openedAnswer(row.id));
        const answer = refusalOf(row.id, new SteerRefused({ message: "no steering now" }));
        const recorded = yield* sessions.recordInputAnswer(
          row,
          { _tag: "sent", answer: Option.some(answer) },
          runnerId,
        );
        return { recorded, input: Option.getOrThrow(yield* inputs.read(row.id)) };
      }),
    );

    expect(input.status).toBe("delivered");
    expect(recorded._tag).toBe("notDelivered");
  });
});

describe("an answer from a runner that does not hold the session", () => {
  it("records nothing, and logs that it was dropped", async () => {
    // Only the runner that holds a session can deliver its inputs. An answer
    // from any other runner must not mark the input delivered or open a turn.
    const logged: Array<string> = [];
    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sessions = yield* SessionService;
          const inputs = yield* inputRepository;
          const row = yield* insertIdleSessionWithSentInput(mintId());

          yield* sessions.applyInputResult(mintId(), openedAnswer(row.id));

          return {
            sentAt: row.sentAt,
            status: yield* readStatus(row.sessionId),
            input: Option.getOrThrow(yield* inputs.read(row.id)),
          };
        }),
        layer.pipe(Layer.provideMerge(captureLogs(logged))),
      ),
    );

    expect(result.status).toBe("idle");
    expect(result.input).toMatchObject({ status: "queued", sentAt: result.sentAt });
    expect(logged.filter((line) => line.includes("does not hold"))).toHaveLength(1);
  });
});

describe("files a runner reports as edited by commands", () => {
  const files = [{ resourceId: mintId(), path: "src/router.ts" }];

  beforeEach(() => {
    observedEdits.length = 0;
  });

  it("reach the edit observer when the runner holds the session", async () => {
    const runnerId = mintId();
    const sessionId = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const row = yield* insertRunningSession(runnerId, "busy", 0);
        yield* sessions.applyFilesEdited(runnerId, {
          _tag: "filesEdited",
          sessionId: row.sessionId,
          editedFiles: files,
        });
        return row.sessionId;
      }),
    );

    expect(observedEdits).toEqual([sessionId]);
  });

  it("are ignored when another runner holds the session", async () => {
    await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const row = yield* insertRunningSession(mintId(), "busy", 0);
        yield* sessions.applyFilesEdited(mintId(), {
          _tag: "filesEdited",
          sessionId: row.sessionId,
          editedFiles: files,
        });
      }),
    );

    expect(observedEdits).toEqual([]);
  });

  it("are ignored for a session the controller does not know", async () => {
    await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        yield* sessions.applyFilesEdited(mintId(), {
          _tag: "filesEdited",
          sessionId: mintId(),
          editedFiles: files,
        });
      }),
    );

    expect(observedEdits).toEqual([]);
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

  it("is stored for the session's account when the runner holds the session", async () => {
    const runnerId = mintId();
    const stored = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const usage = yield* AccountUsage;
        const { sessionId, accountId } = yield* arrangeMeteredSession(runnerId);
        yield* sessions.applyAccountUsageReported(runnerId, report(sessionId));
        return yield* usage.read(accountId);
      }),
    );

    expect(stored).toMatchObject([{ window: "five-hour", usedPercent: 42, source: "session" }]);
  });

  it("is dropped when the session's process started before the account's credential was replaced", async () => {
    const runnerId = mintId();
    const stored = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const usage = yield* AccountUsage;
        const { sessionId, accountId } = yield* arrangeMeteredSession(runnerId);
        yield* usage.clear(accountId);
        yield* sessions.applyAccountUsageReported(runnerId, report(sessionId));
        return yield* usage.read(accountId);
      }),
    );

    expect(stored).toEqual([]);
  });

  it("is stored when the session's process started after the account's credential was replaced", async () => {
    const runnerId = mintId();
    const stored = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const usage = yield* AccountUsage;
        const { sessionId, accountId } = yield* arrangeMeteredSession(runnerId);
        yield* usage.clear(accountId);
        // The session was resumed after the replacement: dispatch stamped a later process start.
        const resumedAt = new Date(Date.now() + 60_000).toISOString();
        yield* withTransaction(
          sql,
          sql`
            UPDATE sessions SET process_started_at = ${resumedAt}
            WHERE id = ${uuidFromString(sessionId)}
          `,
        );
        yield* sessions.applyAccountUsageReported(runnerId, report(sessionId));
        return yield* usage.read(accountId);
      }),
    );

    expect(stored).toMatchObject([{ window: "five-hour", usedPercent: 42, source: "session" }]);
  });

  it("is dropped when the session has exited", async () => {
    const runnerId = mintId();
    const stored = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const rows = yield* sessionRepository;
        const usage = yield* AccountUsage;
        const { sessionId, accountId } = yield* arrangeMeteredSession(runnerId);
        yield* withTransaction(sql, rows.moved(sessionId, "exited", at));
        yield* sessions.applyAccountUsageReported(runnerId, report(sessionId));
        return yield* usage.read(accountId);
      }),
    );

    expect(stored).toEqual([]);
  });

  it("is dropped, and logged, when another runner holds the session", async () => {
    const logged: Array<string> = [];
    const stored = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sessions = yield* SessionService;
          const usage = yield* AccountUsage;
          const { sessionId, accountId } = yield* arrangeMeteredSession(mintId());
          yield* sessions.applyAccountUsageReported(mintId(), report(sessionId));
          return yield* usage.read(accountId);
        }),
        layer.pipe(Layer.provideMerge(captureLogs(logged))),
      ),
    );

    expect(stored).toEqual([]);
    expect(logged.filter((line) => line.includes("Dropped a runner's usage report"))).toHaveLength(
      1,
    );
  });

  it("is dropped for a session the controller does not know", async () => {
    const logged: Array<string> = [];
    await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const sessions = yield* SessionService;
          yield* sessions.applyAccountUsageReported(mintId(), report(mintId()));
        }),
        layer.pipe(Layer.provideMerge(captureLogs(logged))),
      ),
    );

    expect(logged.filter((line) => line.includes("Dropped a runner's usage report"))).toHaveLength(
      1,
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

  it("keeps the text held for the open item of the runner", async () => {
    const rows = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const runnerId = mintId();
        const { sessionId } = yield* insertRunningSession(runnerId, "busy", 0);
        const report = (seq: number, event: object) =>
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

        yield* report(1, delta("Hel"));
        yield* sessions.writeRuntimeWarning(sessionId, "a refused call");
        yield* report(2, delta("lo"));
        yield* report(3, {
          _tag: "item.completed",
          turnId: "t1",
          itemId: "i1",
          kind: "assistant_message",
          status: "completed",
        });
        return yield* readRows(sessionId);
      }),
    );

    expect(rows.map((row) => row.tag)).toEqual([
      "runtime.warning",
      "content.delta",
      "item.completed",
    ]);
    expect(rows[1]?.delta).toBe("Hello");
  });

  it("cuts a warning to the protocol's message bound, never inside a character", async () => {
    const warnings = await run(
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const runnerId = mintId();
        const { sessionId } = yield* insertRunningSession(runnerId, "busy", 0);
        // An emoji is two UTF-16 units, so the cut falls inside one.
        yield* sessions.writeRuntimeWarning(sessionId, "😀".repeat(MAX_MESSAGE_LENGTH));
        yield* sessions.writeRuntimeWarning(sessionId, "short");
        return yield* readRuntimeWarnings(sessionId);
      }),
    );

    const [cut, short] = warnings.map((warning) => warning.message);
    expect(cut!.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH);
    // `encodeURIComponent` throws on a lone surrogate.
    expect(() => encodeURIComponent(cut!)).not.toThrow();
    expect(cut!.endsWith("…")).toBe(true);
    expect(short).toBe("short");
  });

  it("does not take the sequence number of a report that is folded but not yet written", async () => {
    const rows = await run(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const sessions = yield* SessionService;
        const runnerId = mintId();
        const { sessionId } = yield* insertRunningSession(runnerId, "busy", 0);
        const started = buildEvent(sessionId, {
          _tag: "turn.started",
          turnId: "t1",
        });

        const folded = yield* sessions.foldReport(runnerId, 1, started);
        // The report waits for the database's one writer while a refused call is written.
        yield* sessions.writeRuntimeWarning(sessionId, "a refused call");
        yield* withTransaction(sql, sessions.applyReport(runnerId, started, folded!));
        return yield* readRows(sessionId);
      }),
    );

    expect(rows.map((row) => row.tag).toSorted()).toEqual(["runtime.warning", "turn.started"]);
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

  it("is written once when a session is created with a fallback mode", async () => {
    const notices = await run(createWithModes("auto", "auto-accept-edits"));

    expect(notices).toEqual([expect.objectContaining({ message: fallbackSentence })]);
    expect(notices[0]).not.toHaveProperty("turnId");
  });

  it("is not written when a session gets the mode it asked for", async () => {
    expect(await run(createWithModes("auto", "auto"))).toEqual([]);
  });

  describe("when an assistant's session resumes", () => {
    /** Stores a session under the stored pair of modes, then resumes it under the new pair. */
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

    it("writes nothing when the pair of modes is the one already stored", async () => {
      const notices = await run(
        resumeWithModes(["auto", "auto-accept-edits"], ["auto", "auto-accept-edits"]),
      );

      expect(notices).toEqual([]);
    });

    it("writes a notice when the pair changes and the new mode is a fallback", async () => {
      const notices = await run(
        resumeWithModes(["auto-accept-edits", "auto-accept-edits"], ["auto", "auto-accept-edits"]),
      );

      expect(notices).toEqual([expect.objectContaining({ message: fallbackSentence })]);
    });

    it("writes nothing when the pair changes to modes that match", async () => {
      const notices = await run(
        resumeWithModes(["auto", "auto-accept-edits"], ["auto-accept-edits", "auto-accept-edits"]),
      );

      expect(notices).toEqual([]);
    });
  });
});

describe("a report that starts a tool call", () => {
  it("counts the call and announces the session at the slow pace", async () => {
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

  it.each([
    [true, 1],
    [false, 0],
  ])(
    "replaces the title, stores the refinement flag %s as %s and announces the session",
    async (needsRefinement, stored) => {
      const result = await generate("fix the thing pls", {
        title: "Fix the login redirect",
        needsRefinement,
      });

      expect(result.title).toBe("Fix the login redirect");
      expect(result.needsRefinement).toBe(stored);
      expect(result.published).toContainEqual(
        expect.objectContaining({ _tag: "record", topic: "session", id: result.sessionId }),
      );
    },
  );

  it("cleans the generated title like any other title", async () => {
    const result = await generate("a", { title: `  Fix\nthe   build ${"word ".repeat(40)}` });

    expect(result.title).toBe(`Fix the build ${"word ".repeat(12)}word…`);
  });

  it("cuts a long title at the end of a word and ends it with an ellipsis", async () => {
    const result = await generate("a", { title: `${"word ".repeat(40)}` });

    expect(result.title).toBe(`${"word ".repeat(15)}word…`);
  });

  it("cuts a title with one long word inside the word, so an emoji at the cut stays whole", async () => {
    const result = await generate("a", { title: `${"x".repeat(78)}\u{1F680}\u{1F680} tail` });

    expect(result.title).toBe(`${"x".repeat(78)}…`);
  });

  it("keeps a title of exactly 80 characters whole when emoji make it longer in UTF-16 units", async () => {
    const title = `${"x".repeat(78)}\u{1F1F3}\u{1F1F1}`;
    const result = await generate("a", { title });

    expect(result.title).toBe(title);
  });

  it("removes control and format characters", async () => {
    const result = await generate("a", {
      title: "Fix\u0000 the\u200B login \u202Ebug\u0007 \uFEFF now",
    });

    expect(result.title).toBe("Fix the login bug now");
  });

  it("keeps the zero-width joiner and non-joiner, which scripts and emoji sequences need", async () => {
    // Persian "mi-khahad" is spelled with a zero-width non-joiner, and the
    // family emoji is three people joined by zero-width joiners.
    const persian = "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u062F";
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";

    // A zero-width space between the two parts must still be stripped.
    const result = await generate("a", { title: `${persian} \u200B${family}` });

    expect(result.title).toBe(`${persian} ${family}`);
  });

  it("keeps the title it has when the generated title and role are both empty", async () => {
    const result = await generate("the first line", { title: " \n ", needsRefinement: true });

    expect(result.title).toBe("the first line");
    expect(result.role).toBeNull();
    expect(result.needsRefinement).toBeNull();
    expect(result.published).toEqual([]);
  });

  it("stores a generated role, cleaned, on a session that has none", async () => {
    const result = await generate("a", { title: "Fix it", role: "  API\n docs \u200B" });

    expect(result.role).toBe("API docs");
    expect(result.published).toContainEqual(
      expect.objectContaining({ _tag: "record", topic: "session", id: result.sessionId }),
    );
  });

  it("keeps the role the session already has", async () => {
    const result = await generate("a", { title: "Fix it", role: "migration" }, "review");

    expect(result.role).toBe("review");
    expect(result.title).toBe("Fix it");
  });

  it.each([
    ["is empty after cleaning", " \n\u200B "],
    ["is over 24 characters", "x".repeat(25)],
  ])(
    "drops a generated role that %s, and never cuts it, but keeps the title and flag",
    async (_why, role) => {
      const result = await generate("a", { title: "Fix it", needsRefinement: true, role });

      expect(result.role).toBeNull();
      expect(result.title).toBe("Fix it");
      expect(result.needsRefinement).toBe(1);
    },
  );

  it("stores a valid role when the title is empty after cleaning, leaving the title and flag alone", async () => {
    const result = await generate("the first line", {
      title: " \n ",
      needsRefinement: true,
      role: "review",
    });

    expect(result.role).toBe("review");
    expect(result.title).toBe("the first line");
    expect(result.needsRefinement).toBeNull();
    expect(result.published).toContainEqual(
      expect.objectContaining({ _tag: "record", topic: "session", id: result.sessionId }),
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

  it("finds a Thread by a word of its title, Done and archived ones included", async () => {
    const { ids, found } = await runSeeded((ids) =>
      Effect.map(search({ text: "runner" }), (found) => ({ ids, found })),
    );

    expect(byId(found)).toEqual(byId([ids.reconnect, ids.migrate]));
  });

  it("leaves out the archived Threads when archived is false", async () => {
    const { ids, found } = await runSeeded((ids) =>
      Effect.map(search({ text: "runner", archived: false }), (found) => ({ ids, found })),
    );

    expect(found).toEqual([ids.reconnect]);
  });

  it("finds a Thread that is Done", async () => {
    const { ids, found } = await runSeeded((ids) =>
      Effect.map(search({ text: "checkout", done: true }), (found) => ({ ids, found })),
    );

    expect(found).toEqual([ids.checkout]);
  });

  it("finds a Thread by its role", async () => {
    const { ids, found } = await runSeeded((ids) =>
      Effect.map(search({ text: "billing" }), (found) => ({ ids, found })),
    );

    expect(found).toEqual([ids.checkout]);
  });

  it("only narrows the other filters", async () => {
    const results = await runSeeded((ids) =>
      Effect.gen(function* () {
        const providerAccountId = mintId();
        const agentSession = yield* insertQueuedSession(mintId(), {
          providerAccountId,
          spec: buildSpec(providerAccountId, "clever"),
          title: "Runner watchdog",
          agentId: "0190b000-0000-7000-8000-00000000000c",
        });
        return {
          agentSession,
          agentOnly: yield* search({ text: "runner", kind: "agent" }),
          threadOnly: yield* search({ text: "runner", kind: "thread", archived: false }),
          ids,
        };
      }),
    );

    expect(results.agentOnly).toEqual([results.agentSession]);
    expect(results.threadOnly).toEqual([results.ids.reconnect]);
  });

  it("matches the start of every word, as a user types", async () => {
    const results = await runSeeded((ids) =>
      Effect.gen(function* () {
        return {
          ids,
          lastWord: yield* search({ text: "runn", archived: false }),
          lastWordAfterAnother: yield* search({ text: "fix the runn" }),
          earlierWordCut: yield* search({ text: "runn reconnect", archived: false }),
          everyWordCut: yield* search({ text: "run recon", archived: false }),
          noWordMatches: yield* search({ text: "run unrelated" }),
        };
      }),
    );

    expect(results.lastWord).toEqual([results.ids.reconnect]);
    expect(results.lastWordAfterAnother).toEqual([results.ids.reconnect]);
    // Typing a space after `run` must not drop what `run` showed.
    expect(results.earlierWordCut).toEqual([results.ids.reconnect]);
    expect(results.everyWordCut).toEqual([results.ids.reconnect]);
    expect(results.noWordMatches).toEqual([]);
  });

  it("splits the Done Threads at an instant between doneSince and doneBefore", async () => {
    const results = await runSeeded((ids) =>
      Effect.gen(function* () {
        const justAfter = "2026-09-07T10:00:00.001Z";
        return {
          ids,
          before: yield* search({ kind: "thread", done: true, doneBefore: at }),
          since: yield* search({ kind: "thread", done: true, doneSince: at }),
          beforeLater: yield* search({ kind: "thread", done: true, doneBefore: justAfter }),
          sinceLater: yield* search({ kind: "thread", done: true, doneSince: justAfter }),
          notDone: yield* search({ kind: "thread", doneBefore: justAfter }),
          withText: yield* search({ text: "runner", doneBefore: justAfter }),
        };
      }),
    );

    const done = byId([results.ids.checkout, results.ids.migrate]);
    // Strictly before: a Thread marked Done at the instant is on the other side.
    expect(results.before).toEqual([]);
    expect(byId(results.since)).toEqual(done);
    expect(byId(results.beforeLater)).toEqual(done);
    expect(results.sinceLater).toEqual([]);
    // Only Threads marked Done can be before an instant.
    expect(byId(results.notDone)).toEqual(done);
    expect(results.withText).toEqual([results.ids.migrate]);
  });

  it("ignores case and diacritics", async () => {
    const results = await runSeeded((ids) =>
      Effect.gen(function* () {
        return {
          ids,
          plain: yield* search({ text: "cafe" }),
          accented: yield* search({ text: "CAF\u00c9 men" }),
        };
      }),
    );

    expect(results.plain).toEqual([results.ids.cafe]);
    expect(results.accented).toEqual([results.ids.cafe]);
  });

  it("follows a retitled Thread: the old word stops matching and the new one starts", async () => {
    const results = await runSeeded((ids) =>
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        yield* sessions.setGeneratedTitleAndRole(
          ids.reconnect,
          { title: "Fix the gateway timeout", needsRefinement: false, role: "" },
          undefined,
        );
        return {
          ids,
          oldWord: yield* search({ text: "reconnect" }),
          newWord: yield* search({ text: "gateway" }),
        };
      }),
    );

    expect(results.oldWord).toEqual([]);
    expect(results.newWord).toEqual([results.ids.reconnect]);
  });

  it("follows a Thread that gets a role", async () => {
    const results = await runSeeded((ids) =>
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        yield* sessions.setGeneratedTitleAndRole(
          ids.cafe,
          { title: "", needsRefinement: false, role: "menus" },
          undefined,
        );
        return { ids, found: yield* search({ text: "menus" }) };
      }),
    );

    expect(results.found).toEqual([results.ids.cafe]);
  });

  it("lists the best match first, and pages by offset without repeating a hit", async () => {
    const results = await run(
      Effect.gen(function* () {
        const providerAccountId = mintId();
        const spec = buildSpec(providerAccountId, "clever");
        const runnerId = mintId();
        // The long title is written first, so an equal rank would list it
        // first. The short one wins on relevance alone.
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
        const walk = Effect.gen(function* () {
          const visited: Array<string> = [];
          let cursor: string | undefined;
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
            visited.push(...page.items.map((item) => item.id));
            cursor = page.nextCursor;
          } while (cursor !== undefined);
          return visited;
        });
        return {
          short,
          middle,
          long,
          ranked: yield* search({ text: "runner" }),
          paged: yield* walk,
        };
      }),
    );

    const expected = [results.short, results.middle, results.long];
    expect(results.ranked).toEqual(expected);
    expect(results.paged).toEqual(expected);
  });

  it("refuses a cursor from a search with another text", async () => {
    const error = await runSeeded(() =>
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const first = yield* Effect.provideService(
          sessions.query({ text: "runner", limit: 1 }),
          CurrentActor,
          USER,
        );
        return yield* Effect.flip(
          Effect.provideService(
            sessions.query({ text: "checkout", limit: 1, cursor: first.nextCursor! }),
            CurrentActor,
            USER,
          ),
        );
      }),
    );

    expect(error).toMatchObject({ error: { code: "validation" } });
  });

  it("refuses a cursor from a search under another filter", async () => {
    const error = await runSeeded(() =>
      Effect.gen(function* () {
        const sessions = yield* SessionService;
        const first = yield* Effect.provideService(
          sessions.query({ text: "runner", limit: 1 }),
          CurrentActor,
          USER,
        );
        return yield* Effect.flip(
          Effect.provideService(
            sessions.query({
              text: "runner",
              archived: false,
              limit: 1,
              cursor: first.nextCursor!,
            }),
            CurrentActor,
            USER,
          ),
        );
      }),
    );

    expect(error).toMatchObject({ error: { code: "validation" } });
  });

  it("fails with validation naming both fields when the search also has a sort", async () => {
    const error = await runSeeded(() =>
      Effect.flip(search({ text: "runner", sort: [{ field: "createdAt" }] })),
    );

    expect(error).toMatchObject({ error: { code: "validation" } });
    const issues = (
      error as { error: { details: { issues: ReadonlyArray<{ path: ReadonlyArray<string> }> } } }
    ).error.details.issues;
    expect(issues.flatMap((issue) => issue.path).sort()).toEqual(["sort", "text"]);
  });

  it("accepts a search with an empty sort list, which is no sort at all", async () => {
    const found = await runSeeded(() => search({ text: "runner", sort: [] }));

    expect(found).toHaveLength(2);
  });

  it("treats FTS5 operators and punctuation as plain text, and matches nothing for no word", async () => {
    const results = await runSeeded(() =>
      Effect.gen(function* () {
        return {
          operators: yield* search({ text: 'AND OR "(' }),
          punctuation: yield* search({ text: '"()*' }),
        };
      }),
    );

    expect(results).toEqual({ operators: [], punctuation: [] });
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

  it("finds every message once, in time order with a sort, with an excerpt of the text that matched", async () => {
    const { seeded, page } = await runSeeded((seeded) =>
      Effect.map(queryAs(USER, { text: "rocket", sort: NEWEST_FIRST }), (page) => ({
        seeded,
        page,
      })),
    );

    // The completed user message repeats its start, and reasoning is not a
    // message, so neither is a passage.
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
    // The reply is the third row of its session's stream, and the subagent's
    // message is the first of the other session's.
    expect(page.items[3]).toMatchObject({ position: 3, sessionTitle: "Launch plan" });
    expect(page.items[2]).toMatchObject({ position: 1, sessionTitle: "Fuel check" });
    expect(page.nextCursor).toBeUndefined();
    // Only the passage the subagent wrote carries a subagent id.
    expect(page.items.map((item) => item.subagentId)).toEqual([
      undefined,
      undefined,
      "helper",
      undefined,
      undefined,
    ]);
    expect(page.items.filter((item) => "subagentId" in item)).toHaveLength(1);
  });

  it("pages through every passage once in time order, in either direction", async () => {
    const { first, second, third, oldestFirst } = await runSeeded(() =>
      Effect.gen(function* () {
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
        return { first, second, third, oldestFirst };
      }),
    );

    const all = [...first.items, ...second.items, ...third.items];
    expect(all.map((item) => item.at)).toEqual([t[5], t[4], t[3], t[1], t[0]]);
    expect(third.nextCursor).toBeUndefined();
    expect(oldestFirst.items.map((item) => item.at)).toEqual([t[0], t[1], t[3], t[4], t[5]]);
  });

  it("narrows by session, by Agent, and by when the message was written", async () => {
    const result = await runSeeded((seeded) =>
      Effect.gen(function* () {
        return {
          seeded,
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
        };
      }),
    );

    const { seeded } = result;
    expect(locate(result.bySession.items)).toEqual([
      [seeded.agentRun, t[1]],
      [seeded.agentRun, t[0]],
    ]);
    expect(locate(result.byAgent.items)).toEqual([
      [seeded.child, t[3]],
      [seeded.agentRun, t[1]],
      [seeded.agentRun, t[0]],
    ]);
    // `since` keeps the instant itself, and `until` stops before it.
    expect(result.since.items.map((item) => item.at)).toEqual([t[5], t[4], t[3]]);
    expect(result.until.items.map((item) => item.at)).toEqual([t[1], t[0]]);
    // Every word must match.
    expect(locate(result.narrowed.items)).toEqual([[seeded.agentRun, t[1]]]);
  });

  it("resolves `me` from the calling session: its Agent, and the sessions it created", async () => {
    const result = await runSeeded((seeded) =>
      Effect.gen(function* () {
        return {
          seeded,
          ownAgent: yield* queryAs(buildSessionActor(seeded.child, agentA), {
            text: "rocket",
            agentId: "me",
            sort: NEWEST_FIRST,
          }),
          created: yield* queryAs(buildSessionActor(seeded.thread, null), {
            text: "rocket",
            actor: "me",
          }),
        };
      }),
    );

    const { seeded } = result;
    expect(locate(result.ownAgent.items)).toEqual([
      [seeded.child, t[3]],
      [seeded.agentRun, t[1]],
      [seeded.agentRun, t[0]],
    ]);
    expect(locate(result.created.items)).toEqual([[seeded.child, t[3]]]);
  });

  it("returns an empty page for text with no word in it", async () => {
    const page = await runSeeded(() => queryAs(USER, { text: "?!" }));

    expect(page).toEqual({ items: [] });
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

    it("lists the best match first, then the newest, and the time order only with a sort", async () => {
      const { seeded, ranked, timed } = await runRanking((seeded) =>
        Effect.gen(function* () {
          return {
            seeded,
            ranked: yield* queryAs(USER, { text: "deploy" }),
            timed: yield* queryAs(USER, { text: "deploy", sort: NEWEST_FIRST }),
          };
        }),
      );

      const name = nameOf(seeded);
      // The four equal messages come newest first, then the shorter message
      // before the longer, though both are newer than the best match.
      expect(name(ranked.items)).toEqual([
        "busy:4",
        "busy:3",
        "busy:2",
        "busy:1",
        "shelved:1",
        "quiet:1",
        "agent:1",
      ]);
      expect(name(timed.items)).toEqual([
        "agent:1",
        "quiet:1",
        "busy:4",
        "busy:3",
        "shelved:1",
        "busy:2",
        "busy:1",
      ]);
      expect(ranked.items[0]).toMatchObject({
        sessionId: seeded.busy,
        sessionTitle: "Deploy pipeline",
        subagentId: "helper",
        position: 4,
        excerpt: "deploy",
      });
    });

    it("pages a relevance order by offset, so the pages add up to the whole list", async () => {
      const { seeded, whole, pages } = await runRanking((seeded) =>
        Effect.gen(function* () {
          const whole = yield* queryAs(USER, { text: "deploy" });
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
          return { seeded, whole, pages };
        }),
      );

      expect(pages.map((items) => items.length)).toEqual([3, 3, 1]);
      expect(nameOf(seeded)(pages.flat())).toEqual(nameOf(seeded)(whole.items));
    });

    it("matches every word as the start of a word", async () => {
      const found = await runRanking((seeded) =>
        Effect.map(queryAs(USER, { text: "pleas depl tod" }), (page) => nameOf(seeded)(page.items)),
      );

      // `pleas` is cut as well as the last word, and only one message holds
      // all three.
      expect(found).toEqual(["quiet:1"]);
    });

    it("applies kind and archived before it ranks and cuts the page", async () => {
      const result = await runRanking((seeded) =>
        Effect.gen(function* () {
          const name = nameOf(seeded);
          const names = (input: Omit<PassageQueryInput, "text">) =>
            Effect.map(queryAs(USER, { text: "deploy", ...input }), (page) => name(page.items));
          return {
            // One passage a page: six better-ranked ones are not in the way.
            agentOnly: yield* names({ kind: "agent", limit: 1 }),
            threads: yield* names({ kind: ["thread"], archived: false }),
            archivedOnly: yield* names({ archived: true, limit: 1 }),
            notArchived: yield* names({ archived: false }),
            timeOrdered: yield* names({ kind: "thread", archived: false, sort: NEWEST_FIRST }),
          };
        }),
      );

      expect(result).toEqual({
        agentOnly: ["agent:1"],
        threads: ["busy:4", "busy:3", "busy:2", "busy:1", "quiet:1"],
        archivedOnly: ["shelved:1"],
        notArchived: ["busy:4", "busy:3", "busy:2", "busy:1", "quiet:1", "agent:1"],
        timeOrdered: ["quiet:1", "busy:4", "busy:3", "busy:2", "busy:1"],
      });
    });

    it("returns only the best passage of each session, picked before the page is cut", async () => {
      const result = await runRanking((seeded) =>
        Effect.gen(function* () {
          const name = nameOf(seeded);
          const every = yield* queryAs(USER, { text: "deploy", limit: 2 });
          const best = yield* queryAs(USER, { text: "deploy", bestPerSession: true, limit: 2 });
          const rest = yield* queryAs(USER, {
            text: "deploy",
            bestPerSession: true,
            limit: 2,
            cursor: best.nextCursor!,
          });
          const filtered = yield* queryAs(USER, {
            text: "deploy",
            bestPerSession: true,
            archived: false,
          });
          return {
            everyPage: name(every.items),
            bestPage: name(best.items),
            restPage: name(rest.items),
            restNext: rest.nextCursor,
            filtered: name(filtered.items),
            first: best.items[0],
          };
        }),
      );

      // Without the flag, the busy Thread fills the page; with it, it takes
      // one place and the page reaches the other sessions.
      expect(result.everyPage).toEqual(["busy:4", "busy:3"]);
      expect(result.bestPage).toEqual(["busy:4", "shelved:1"]);
      expect(result.restPage).toEqual(["quiet:1", "agent:1"]);
      expect(result.restNext).toBeUndefined();
      expect(result.filtered).toEqual(["busy:4", "quiet:1", "agent:1"]);
      // The winner is the newest of the equal matches, which is the
      // subagent's: a subagent's message competes in its session.
      expect(result.first).toMatchObject({ subagentId: "helper", excerpt: "deploy" });
    });

    it("refuses bestPerSession with a sort, naming both fields", async () => {
      const error = await runRanking(() =>
        Effect.flip(queryAs(USER, { text: "deploy", bestPerSession: true, sort: NEWEST_FIRST })),
      );

      expect(error).toMatchObject({ error: { code: "validation" } });
      const issues = (
        error as { error: { details: { issues: ReadonlyArray<{ path: ReadonlyArray<string> }> } } }
      ).error.details.issues;
      expect(issues.flatMap((issue) => issue.path).sort()).toEqual(["bestPerSession", "sort"]);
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

    it("refuses a cursor once the text, a filter or the order changes", async () => {
      const refused = await runRanking(() =>
        Effect.gen(function* () {
          const first = yield* queryAs(USER, { text: "deploy", limit: 1 });
          const cursor = first.nextCursor!;
          const timed = yield* queryAs(USER, { text: "deploy", limit: 1, sort: NEWEST_FIRST });
          const changed: ReadonlyArray<PassageQueryInput> = [
            { text: "deplo", cursor },
            { text: "deploy", archived: false, cursor },
            { text: "deploy", kind: "thread", cursor },
            { text: "deploy", bestPerSession: true, cursor },
            { text: "deploy", sessionId: mintId(), cursor },
            { text: "deploy", sort: NEWEST_FIRST, cursor },
            { text: "deploy", cursor: timed.nextCursor! },
          ];
          return yield* Effect.forEach(changed, (input) =>
            Effect.map(Effect.flip(queryAs(USER, input)), (error) =>
              "error" in error ? error.error.code : error._tag,
            ),
          );
        }),
      );

      expect(refused).toEqual(Array.from({ length: 7 }, () => "validation"));
    });

    it("refuses a time-order cursor once the text, a filter or the direction changes", async () => {
      const refused = await runRanking(() =>
        Effect.gen(function* () {
          const first = yield* queryAs(USER, { text: "deploy", limit: 1, sort: NEWEST_FIRST });
          const cursor = first.nextCursor!;
          const relevance = yield* queryAs(USER, { text: "deploy", limit: 1 });
          const oldestFirst: PassageQueryInput["sort"] = [{ field: "at", direction: "asc" }];
          const changed: ReadonlyArray<PassageQueryInput> = [
            { text: "deplo", sort: NEWEST_FIRST, cursor },
            { text: "deploy", sort: NEWEST_FIRST, archived: false, cursor },
            { text: "deploy", sort: NEWEST_FIRST, kind: "thread", cursor },
            { text: "deploy", sort: NEWEST_FIRST, sessionId: mintId(), cursor },
            { text: "deploy", sort: oldestFirst, cursor },
            { text: "deploy", cursor },
            { text: "deploy", sort: NEWEST_FIRST, cursor: relevance.nextCursor! },
          ];
          const refusals = yield* Effect.forEach(changed, (input) =>
            Effect.map(Effect.flip(queryAs(USER, input)), (error) =>
              "error" in error ? error.error.code : error._tag,
            ),
          );
          // The same search resumes from its own cursor.
          const resumed = yield* queryAs(USER, {
            text: "deploy",
            limit: 1,
            sort: NEWEST_FIRST,
            cursor,
          });
          return { refusals, resumed: resumed.items.length };
        }),
      );

      expect(refused.refusals).toEqual(Array.from({ length: 7 }, () => "validation"));
      expect(refused.resumed).toBe(1);
    });

    it("refuses a cursor for text with no word in it, and no cursor was ever issued for it", async () => {
      const error = await runRanking(() =>
        Effect.gen(function* () {
          const first = yield* queryAs(USER, { text: "deploy", limit: 1 });
          return yield* Effect.flip(queryAs(USER, { text: "?!", cursor: first.nextCursor! }));
        }),
      );

      expect(error).toMatchObject({ error: { code: "validation" } });
      const issues = (
        error as { error: { details: { issues: ReadonlyArray<{ path: ReadonlyArray<string> }> } } }
      ).error.details.issues;
      expect(issues.flatMap((issue) => issue.path)).toEqual(["cursor"]);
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

  it("is announced when a session joins the Task", async () => {
    const { taskId, changes } = await announcedByAction((runnerId, taskId) =>
      Effect.succeed(Effect.asVoid(insertQueuedSessionForTask(runnerId, taskId))),
    );

    expect(changes).toEqual([buildCardChange(taskId)]);
  });

  it("is announced when dispatch starts a session of the Task", async () => {
    const { taskId, changes } = await announcedByAction((runnerId, taskId) =>
      Effect.as(insertQueuedSessionForTask(runnerId, taskId), claimStarting(runnerId, 1)),
    );

    expect(changes).toEqual([buildCardChange(taskId)]);
  });

  it("is announced once when a report changes the status of a session of the Task, and not by the reports that follow", async () => {
    const { taskId, changes } = await announcedByAction((runnerId, taskId) =>
      Effect.map(insertRunningSession(runnerId, "idle", 0, taskId), ({ sessionId }) =>
        Effect.gen(function* () {
          yield* report(runnerId, sessionId, 1, { _tag: "turn.started", turnId: "t1" });
          // A token, a finished item and a tool call change no status.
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

    expect(changes).toEqual([buildCardChange(taskId)]);
  });

  it("is announced when the runner of a session of the Task is retired", async () => {
    const { taskId, changes } = await announcedByAction((runnerId, taskId) =>
      Effect.map(insertRunningSession(runnerId, "busy", 0, taskId), () =>
        Effect.flatMap(SessionService, (sessions) =>
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            withTransaction(sql, sessions.endOnRunner(runnerId)),
          ),
        ),
      ),
    );

    expect(changes).toEqual([buildCardChange(taskId)]);
  });

  it("is announced when a queued session of the Task is cancelled", async () => {
    const { taskId, changes } = await announcedByAction((runnerId, taskId) =>
      Effect.map(insertQueuedSessionForTask(runnerId, taskId), (sessionId) =>
        Effect.flatMap(SessionService, (sessions) =>
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            withTransaction(sql, sessions.endQueued(sessionId, at)),
          ),
        ),
      ),
    );

    expect(changes).toEqual([buildCardChange(taskId)]);
  });

  it("is announced when a start that could not be sent puts the session back on the queue", async () => {
    const { taskId, changes } = await announcedByAction((runnerId, taskId) =>
      Effect.map(insertRunningSession(runnerId, "starting", 0, taskId), ({ claim }) =>
        Effect.flatMap(SessionService, (sessions) => sessions.requeue(claim)),
      ),
    );

    expect(changes).toEqual([buildCardChange(taskId)]);
  });

  it("is announced when an exited session of the Task is resumed", async () => {
    const { taskId, changes } = await announcedByAction((runnerId, taskId) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sessionRepository;
        // Resuming checks that the session's account still exists.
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
        // Exited with its first input still waiting, as the resume tests above arrange it.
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

    expect(changes).toEqual([buildCardChange(taskId)]);
  });

  it("is announced when a question opens and when it closes, and for an approval neither time", async () => {
    const { taskId, changes } = await announcedByAction((runnerId, taskId) =>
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

    // One for the question opening and one for it closing. The coalescing
    // window merges them for the client.
    expect(changes).toEqual([buildCardChange(taskId), buildCardChange(taskId)]);
  });

  it("is announced for both Tasks when a session moves from one to the other, as a reopened Thread does", async () => {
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
    const { taskId, changes } = await announcedByAction((runnerId, taskId) =>
      Effect.map(insertQueuedSessionForTask(runnerId, taskId), (sessionId) =>
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          Effect.flatMap(sessionRepository, (rows) =>
            withTransaction(sql, rows.setTaskId(sessionId, otherTaskId)),
          ),
        ),
      ),
    );

    expect(changes).toEqual([buildCardChange(taskId), buildCardChange(otherTaskId)]);
  });

  it("is not announced for a session with no Task", async () => {
    const { changes } = await announcedByAction((runnerId) =>
      Effect.map(insertRunningSession(runnerId, "idle", 0), ({ sessionId }) =>
        report(runnerId, sessionId, 1, { _tag: "turn.started", turnId: "t1" }),
      ),
    );

    expect(changes).toEqual([]);
  });

  describe("and its summary", () => {
    /**
     * Opens a busy Thread of a new Task, applies `events` one by one, and
     * returns how many times the Task's summary was marked dirty after each.
     */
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

    it("is out of date when the Thread's first question opens and when its last one closes, and for an approval neither time", async () => {
      const revisions = await revisionsAfter([
        { _tag: "request.opened", request: approvalRequest },
        { _tag: "request.resolved", requestId: "a-1", decision: "allow" },
        { _tag: "request.opened", request: questionRequest },
        { _tag: "request.opened", request: secondQuestion },
        { _tag: "request.resolved", requestId: "q-1", answers: { Size: "Large" } },
        { _tag: "request.resolved", requestId: "q-2", answers: { Size: "Large" } },
      ]);

      // The approval changes nothing. The second question, and the first one
      // closing while another is open, change nothing either.
      expect(revisions).toEqual([0, 0, 1, 1, 1, 2]);
    });

    it("is out of date when a question that a subagent asked opens", async () => {
      const revisions = await revisionsAfter([
        { _tag: "subagent.started", subagentId: "helper" },
        { _tag: "request.opened", subagentId: "helper", request: questionRequest },
      ]);

      expect(revisions).toEqual([0, 1]);
    });
  });
});

describe("the subagent counts of a session", () => {
  /**
   * Reports each of `events` in a transaction of its own, as ingest does,
   * after a busy session is arranged, and returns, for each, whether its
   * commit announced the session at the full pace, and the session's counts
   * after the last. A tool call's `countsOnly` announcement, at the slow
   * pace, does not count: it is how the session's own `toolCalls` moves.
   */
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

  it("announces the session when a subagent starts and when it leaves running, and never for its activity", async () => {
    const { announced, counts } = await announcedPerEvent([
      ownTurn,
      started,
      subagentTurn("s1-t1"),
      activity("i1"),
      activity("i2"),
      ended,
    ]);

    expect(announced.slice(1)).toEqual([true, false, false, false, true]);
    expect(counts).toEqual({ total: 1, running: 0 });
  });

  it("announces the session when a settled subagent is given more work and runs again", async () => {
    const { announced, counts } = await announcedPerEvent([
      ownTurn,
      started,
      subagentTurn("s1-t1"),
      ended,
      subagentTurn("s1-t2"),
    ]);

    expect(announced.at(-1)).toBe(true);
    expect(counts).toEqual({ total: 1, running: 1 });
  });

  it("stops the running subagents when the session ends, and its counts show none running", async () => {
    const { announced, counts } = await announcedPerEvent([
      ownTurn,
      started,
      subagentTurn("s1-t1"),
      { _tag: "session.exited", reason: "stopped" },
    ]);

    expect(announced.at(-1)).toBe(true);
    expect(counts).toEqual({ total: 1, running: 0 });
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

  it("moves a Thread to another Task: the session changes, nothing else, and both Tasks are marked dirty", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { workspaceId, sessionId, oldTaskId } = yield* arrangeThread;
        const newTaskId = yield* createTaskAt("building");
        const before = [yield* readDirtyRevision(oldTaskId), yield* readDirtyRevision(newTaskId)];
        const moved = yield* moveAs(USER, sessionId, newTaskId);
        return {
          moved,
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

    expect(result.moved.taskId).toBe(result.newTaskId);
    expect(result.after).toEqual([result.before[0]! + 1, result.before[1]! + 1]);
    expect(result.workspaceRows).toEqual([[result.workspaceId, result.oldTaskId]]);
    expect(result.audit.map((entry) => [entry.actor, entry.payload])).toEqual([
      [
        "user",
        {
          sessionId: result.moved.id,
          fromTaskId: result.oldTaskId,
          toTaskId: result.newTaskId,
        },
      ],
    ]);
  });

  it("moves a Thread that names a Task merged away onto the Task it was merged into", async () => {
    const result = await run(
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
        const moved = yield* moveAs(USER, sessionId, mergedAway);
        return { moved, survivor, audit: yield* readEventsOfKind("session.movedToTask") };
      }),
    );

    expect(result.moved.taskId).toBe(result.survivor);
    expect(result.audit.map((entry) => entry.payload["toTaskId"])).toEqual([result.survivor]);
  });

  it("moves a Thread to a new Task made from it, without recording a workspace for it, so the next Thread in the folder still joins the old Task", async () => {
    const result = await run(
      Effect.gen(function* () {
        const { workspaceId, sessionId, oldTaskId } = yield* arrangeThread;
        const moved = yield* moveAs(USER, sessionId);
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
          moved,
          oldTaskId,
          workspaceId,
          newTask: yield* Effect.provideService(tasks.read(moved.taskId!), CurrentActor, USER),
          dirtyOfNew: yield* readDirtyRevision(moved.taskId!),
          dirtyOfOld: yield* readDirtyRevision(oldTaskId),
          workspaceRows: yield* readWorkspaceRows,
          next,
        };
      }),
    );

    expect(result.moved.taskId).not.toBe(result.oldTaskId);
    expect(result.newTask).toMatchObject({ title: "a session", stage: "exploring" });
    expect(result.workspaceRows).toEqual([[result.workspaceId, result.oldTaskId]]);
    expect(result.next).toEqual({ taskId: result.oldTaskId, created: false });
    expect(result.dirtyOfNew).toBeGreaterThan(0);
    expect(result.dirtyOfOld).toBeGreaterThan(0);
  });

  it("returns the Thread unchanged, and writes nothing, when it moves to the Task it is on", async () => {
    const result = await run(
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

    expect(result.moved.taskId).toBe(result.oldTaskId);
    expect(result.dirtyAfter).toBe(result.dirtyBefore);
    expect(result.audit).toEqual([]);
  });

  describe("refuses", () => {
    /** Runs `move` after the arrangement, and returns the error it fails with and the Thread's Task afterwards. */
    const refusedWith = (
      move: (
        arranged: { readonly sessionId: string; readonly runnerId: string },
        sessionTaskId: string,
      ) => Effect.Effect<unknown, unknown, Layer.Success<typeof layer>>,
    ) =>
      run(
        Effect.gen(function* () {
          const arranged = yield* arrangeThread;
          const error = yield* Effect.flip(move(arranged, arranged.oldTaskId));
          const sessions = yield* sessionRepository;
          const stored = Option.getOrThrow(yield* sessions.one(arranged.sessionId));
          return {
            error: error as { readonly error: { readonly code: string } },
            stayed: stored.taskId === arranged.oldTaskId,
          };
        }),
      );

    it("a session that is not a Thread", async () => {
      const { error, stayed } = await refusedWith(({ runnerId }) =>
        Effect.gen(function* () {
          const providerAccountId = mintId();
          const agentSessionId = yield* insertQueuedSession(runnerId, {
            providerAccountId,
            spec: buildSpec(providerAccountId, "clever"),
            agentId: mintId(),
          });
          return yield* moveAs(USER, agentSessionId);
        }),
      );

      expect(error.error.code).toBe("invalid_state");
      expect(stayed).toBe(true);
    });

    it("a Task that does not exist, and a Task that was deleted", async () => {
      const missing = await refusedWith(({ sessionId }) => moveAs(USER, sessionId, mintId()));
      const deleted = await refusedWith(({ sessionId }) =>
        Effect.gen(function* () {
          const taskId = yield* createTaskAt("building");
          yield* Effect.provideService(
            Effect.flatMap(TaskService, (tasks) => tasks.delete(taskId)),
            CurrentActor,
            USER,
          );
          return yield* moveAs(USER, sessionId, taskId);
        }),
      );

      expect([missing.error.error.code, deleted.error.error.code]).toEqual([
        "not_found",
        "not_found",
      ]);
      expect([missing.stayed, deleted.stayed]).toEqual([true, true]);
    });

    it("a Task that is done or dropped, and leaves the Thread where it was", async () => {
      const done = await refusedWith(({ sessionId }) =>
        Effect.flatMap(createTaskAt("done"), (taskId) => moveAs(USER, sessionId, taskId)),
      );
      const dropped = await refusedWith(({ sessionId }) =>
        Effect.flatMap(createTaskAt("dropped"), (taskId) => moveAs(USER, sessionId, taskId)),
      );

      expect([done.error.error.code, dropped.error.error.code]).toEqual([
        "invalid_state",
        "invalid_state",
      ]);
      expect([done.stayed, dropped.stayed]).toEqual([true, true]);
    });

    it("a caller that is a session, and makes no Task", async () => {
      const refused = await run(
        Effect.gen(function* () {
          const { sessionId, oldTaskId } = yield* arrangeThread;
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
          const error = (yield* Effect.flip(moveAs(asSession, sessionId))) as {
            readonly error: { readonly code: string };
          };
          const sql = yield* SqlClient.SqlClient;
          const count = yield* sql<{ readonly n: number }>`SELECT COUNT(*) AS n FROM tasks`;
          return { error, oldTaskId, taskCount: count[0]!.n };
        }),
      );

      expect(refused.error.error.code).toBe("forbidden");
      expect(refused.taskCount).toBe(1);
    });
  });
});

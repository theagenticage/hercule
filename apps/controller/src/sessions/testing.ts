/**
 * Test helpers for a fleet of one joined, connected, signed-in runner, for a
 * test that spawns a session and drives its transcript over the real runner
 * socket. This domain's integration suite and the live socket's suite share
 * these helpers because both need the same socket and the same session. A
 * second copy of the WebSocket handshake would be a second place for the two
 * to drift apart.
 *
 * Each caller passes its own plugins, facts and models, because what a fleet
 * spawns sessions against is the test's own fixture. The exception is
 * `withAgentFleet` at the bottom, for suites that only need a session that
 * runs and has a token.
 */
import { expect } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import {
  type AdapterError,
  AGENT_STEPS_CAPABILITY,
  ARCHIVED_SESSION_FILES_CAPABILITY,
  ATTACHMENTS_CAPABILITY,
  DISK_USAGE_CAPABILITY,
  FILE_DIFFS_CAPABILITY,
  WORKSPACE_LIFECYCLE_CAPABILITY,
  buildWorkspaceActionCapability,
  ControllerToRunner,
  PROTOCOL_VERSION,
  REPOSITORY_SKILLS_CAPABILITY,
  BRANCH_LIST_CAPABILITY,
  buildForkCapability,
  TEXT_GENERATION_CAPABILITY,
  SKILLS_CAPABILITY,
  type ControllerToRunner as ControllerMessage,
  type Delivery,
  type FrameCarryingInput,
  type JoinAnswer,
  type ModelDescriptor,
  type ProbeRequest,
  type RunnerFacts,
  type HarnessEvent,
  type RepositorySkillsInspect,
  type RepositorySkillsInspection,
  type BranchListReport,
  type BranchListRequest,
  type RepositorySkillsPreview,
  type SessionRespondToQuestion,
  type SessionRespondToQuestionResult,
  type SessionStart,
  type TextGenerationOutcome,
  type TextGenerationRequest,
  type TurnState,
} from "@hercule/protocol";
import type { Plugin, HarnessDefinition } from "@hercule/plugin-host";
import type {
  Grant,
  Input,
  Notification,
  Profile,
  ProviderAccount,
  Runner,
  Session,
  SessionSpawnInput,
} from "@hercule/contract";
import { nowIso, withTransaction } from "../db";
import { SessionInputObserver } from "./input-observer";
import { findCredentialSecretName, PluginHost, WORKSPACE_ACTION_IDS } from "../plugins";
import { providerAccountRepository } from "../provider-accounts";
import { buildHarnessDefinition, buildPluginWithProviderPerHarness } from "../plugins/testing";
import { buildProviderAccountOwner } from "../secrets";
import {
  completeSetup,
  get,
  post,
  send,
  TEST_HARNESS_ID,
  withServer,
  type ServerHarness,
  type ServerOptions,
} from "../http/testing";
import { awaitRunningWork } from "../promotion/testing";
import { buildRunnerSocketUrl, type RunnerWireFrame } from "../runners/testing";

/**
 * The capabilities a runner of this build lists at hello: every workspace
 * action the controller's catalog knows, agent steps, the workspace lifecycle,
 * images in inputs, text generation, library skills, repository skills,
 * deleting the harness files of archived sessions, measuring disk usage,
 * reading several files' diffs at once, and branch lists.
 */
export const CURRENT_CAPABILITIES: ReadonlyArray<string> = [
  ...[...WORKSPACE_ACTION_IDS].map(buildWorkspaceActionCapability),
  AGENT_STEPS_CAPABILITY,
  WORKSPACE_LIFECYCLE_CAPABILITY,
  ATTACHMENTS_CAPABILITY,
  TEXT_GENERATION_CAPABILITY,
  SKILLS_CAPABILITY,
  REPOSITORY_SKILLS_CAPABILITY,
  ARCHIVED_SESSION_FILES_CAPABILITY,
  DISK_USAGE_CAPABILITY,
  FILE_DIFFS_CAPABILITY,
  BRANCH_LIST_CAPABILITY,
];

/**
 * How long `waitUntil` waits for the controller. Suites set vitest's test
 * timeout from it, with extra time for the fleet each test sets up first. A
 * wait longer than the test timeout never gets to fail on its own: vitest
 * kills the test first, and the failure names the test instead of the thing
 * that never happened. The wait catches a hang. It is long because a busy
 * machine can make the controller several times slower than usual.
 */
export const WAIT_DEADLINE_MS = 30_000;

/**
 * Polls `look` until it returns a value, and returns that value. Fails after
 * `WAIT_DEADLINE_MS` with an error that includes `what`, the thing the
 * controller never did.
 */
export const waitUntil = async <A>(
  what: string,
  look: () => A | undefined | Promise<A | undefined>,
): Promise<A> => {
  const deadline = Date.now() + WAIT_DEADLINE_MS;
  do {
    const found = await look();
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 5));
  } while (Date.now() < deadline);
  throw new Error(`the controller never ${what}`);
};

/** A runner's answer to an input: a delivery, or a refusal with the typed failure to report. */
type Answer = Delivery | { readonly error: AdapterError };

type Answered = Answer | undefined;

/**
 * A runner's result for an attempt to answer a question, without the tag and
 * the answer id the fake adds. `Omit` is applied to each member of the union,
 * so the message stays tied to `ok: false`.
 */
type QuestionResult = SessionRespondToQuestionResult extends infer Result
  ? Result extends unknown
    ? Omit<Result, "_tag" | "answerId">
    : never
  : never;

/** Checks whether a frame sent to a runner carries an input the runner answers. */
export const carriesInput = (frame: ControllerMessage): frame is FrameCarryingInput =>
  frame._tag === "sessionInput" || frame._tag === "sessionStart";

/** A fake runner's end of the socket. It answers pings and probes by itself. */
export interface Wire {
  /**
   * Makes this runner answer every later probe signed in, for a runner whose
   * fleet started it signed out (`FleetOptions.signedOut`), like a login made
   * on the machine outside Hercule.
   */
  readonly signIn: () => void;
  readonly send: (message: RunnerWireFrame) => void;
  readonly frames: ReadonlyArray<ControllerMessage>;
  readonly close: () => void;
  /**
   * Sets how this runner answers the input an input frame or a start frame
   * carries: with a delivery, with an error message, or with `undefined` to
   * leave the frame unanswered, like a runner that has stopped responding.
   */
  readonly answering: (delivery: (frame: FrameCarryingInput) => Answered) => void;
  /**
   * Sets how this runner answers the answers to a question: with a result,
   * or with `undefined` to leave the frame unanswered, so a test can send the
   * result itself with `send`. Until it is set, every answer is accepted.
   */
  readonly answeringQuestions: (
    decide: (frame: SessionRespondToQuestion) => QuestionResult | undefined,
  ) => void;
  /**
   * Answers every input this runner has left unanswered so far, with a
   * delivery or with a refusal.
   */
  readonly release: (answer: Answer) => void;
  /**
   * Sets how this runner answers a text generation request: with the outcome
   * to report, or with `undefined` to leave it unanswered, like a harness that
   * hangs. Until it is set, every request is left unanswered.
   */
  readonly setTextGenerationAnswer: (
    decide: (request: TextGenerationRequest) => TextGenerationOutcome | undefined,
  ) => void;
  /**
   * Sets how this runner answers a request to list the repository skills of a
   * workspace: with the outcome to report, or with `undefined` to leave it
   * unanswered. Until it is set, every request is left unanswered.
   */
  readonly setRepositorySkillsAnswer: (
    decide: (request: RepositorySkillsInspect) => RepositorySkillsInspection["outcome"] | undefined,
  ) => void;
  /**
   * Sets how this runner answers a request to list the skills of a workspace
   * that does not exist yet, the same way as `setRepositorySkillsAnswer`.
   */
  readonly setRepositorySkillsPreviewAnswer: (
    decide: (request: RepositorySkillsPreview) => RepositorySkillsInspection["outcome"] | undefined,
  ) => void;
  /**
   * Sets how this runner answers a request to list the branches of a main
   * workspace: with the outcome to report, or with `undefined` to leave it
   * unanswered. Until it is set, every request is left unanswered.
   */
  readonly setBranchListAnswer: (
    decide: (request: BranchListRequest) => BranchListReport["outcome"] | undefined,
  ) => void;
}

export const listFrames = <T extends ControllerMessage>(
  wire: Wire,
  tag: T["_tag"],
): ReadonlyArray<T> => wire.frames.filter((frame): frame is T => frame._tag === tag);

/**
 * Waits until at least `count` frames with this tag have arrived, and returns
 * them. An HTTP request can return as soon as the controller has written a
 * frame to the socket, before the frame has arrived. So a test that reads
 * `wire.frames` right after a response would be testing a race.
 */
export const waitForFrames = <T extends ControllerMessage>(
  wire: Wire,
  tag: T["_tag"],
  count: number,
): Promise<ReadonlyArray<T>> =>
  waitUntil(`sent ${String(count)} ${tag} frames`, () => {
    const found = listFrames<T>(wire, tag);
    return found.length >= count ? found : undefined;
  });

/** Sends one normalized event from this runner, with the given sequence number. */
export const reportEvent = (wire: Wire, seq: number, event: HarnessEvent): void =>
  wire.send({ _tag: "sessionEvent", seq, event });

const decodeFrame = (raw: unknown): ControllerMessage =>
  Effect.runSync(Schema.decodeUnknownEffect(ControllerToRunner)(raw));

/**
 * Opens the socket with a runner credential, sends the hello with
 * `capabilities`, and answers every probe with a signed-in report, so the
 * controller can place sessions on this runner. With `signedOut`, probes are
 * answered signed out until `signIn` is called. Without `capabilities` it
 * lists those of a runner of this build: `CURRENT_CAPABILITIES`, and the fork
 * capability of each adapter in `facts`, as every adapter of this build forks.
 */
const dial = (
  base: string,
  credential: string,
  facts: RunnerFacts,
  models: ReadonlyArray<ModelDescriptor>,
  capabilities: ReadonlyArray<string> = [
    ...CURRENT_CAPABILITIES,
    ...facts.adapters.map(buildForkCapability),
  ],
  signedOut = false,
): Promise<Wire> =>
  new Promise((resolve, reject) => {
    let signedIn = !signedOut;
    const socket = new WebSocket(buildRunnerSocketUrl(base), {
      headers: { authorization: `Bearer ${credential}` },
    });
    const frames: Array<ControllerMessage> = [];
    let decideDelivery: (frame: FrameCarryingInput) => Answered = () => "opened";
    let decideQuestionResult: (
      frame: SessionRespondToQuestion,
    ) => QuestionResult | undefined = () => ({
      ok: true,
    });
    let decideTextGeneration: (
      request: TextGenerationRequest,
    ) => TextGenerationOutcome | undefined = () => undefined;
    let decideRepositorySkills: (
      request: RepositorySkillsInspect,
    ) => RepositorySkillsInspection["outcome"] | undefined = () => undefined;
    let decideBranchList: (
      request: BranchListRequest,
    ) => BranchListReport["outcome"] | undefined = () => undefined;
    let decideRepositorySkillsPreview: (
      request: RepositorySkillsPreview,
    ) => RepositorySkillsInspection["outcome"] | undefined = () => undefined;
    const withheld: Array<FrameCarryingInput> = [];
    const writeMessage = (message: RunnerWireFrame): void => socket.send(JSON.stringify(message));
    const writeAnswer = (frame: FrameCarryingInput, answer: Answer): void =>
      writeMessage(
        typeof answer === "string"
          ? { _tag: "sessionInputResult", requestId: frame.requestId, ok: true, delivery: answer }
          : {
              _tag: "sessionInputResult",
              requestId: frame.requestId,
              ok: false,
              error: answer.error,
            },
      );
    socket.onmessage = (event) => {
      const frame = decodeFrame(JSON.parse(String(event.data)) as unknown);
      frames.push(frame);
      if (frame._tag === "ping") writeMessage({ _tag: "pong" });
      if (carriesInput(frame)) {
        const answer = decideDelivery(frame);
        if (answer === undefined) withheld.push(frame);
        else writeAnswer(frame, answer);
      }
      if (frame._tag === "sessionRespondToQuestion") {
        const result = decideQuestionResult(frame);
        if (result !== undefined) {
          writeMessage({
            _tag: "sessionRespondToQuestionResult",
            answerId: frame.answerId,
            ...result,
          });
        }
      }
      if (frame._tag === "textGenerationRequest") {
        const outcome = decideTextGeneration(frame);
        if (outcome !== undefined) {
          writeMessage({ _tag: "textGenerationReport", requestId: frame.requestId, outcome });
        }
      }
      if (frame._tag === "repositorySkillsInspect") {
        const outcome = decideRepositorySkills(frame);
        if (outcome !== undefined) {
          writeMessage({
            _tag: "repositorySkillsInspection",
            requestId: frame.requestId,
            workspaceId: frame.workspaceId,
            outcome,
          });
        }
      }
      if (frame._tag === "branchListRequest") {
        const outcome = decideBranchList(frame);
        if (outcome !== undefined) {
          writeMessage({
            _tag: "branchListReport",
            requestId: frame.requestId,
            workspaceId: frame.workspaceId,
            outcome,
          });
        }
      }
      if (frame._tag === "repositorySkillsPreview") {
        const outcome = decideRepositorySkillsPreview(frame);
        if (outcome !== undefined) {
          writeMessage({
            _tag: "repositorySkillsInspection",
            requestId: frame.requestId,
            outcome,
          });
        }
      }
      if (frame._tag === "probeRequest") {
        const request = frame satisfies ProbeRequest;
        writeMessage({
          _tag: "probeReport",
          requestId: request.requestId,
          providerAccountId: request.harnessAccount.providerAccountId,
          // Newer than the floor of every shipped harness, because a runner
          // with an older harness is not placed on.
          result: signedIn
            ? { harnessVersion: "99.0.0", auth: { status: "ok" }, models, usage: null }
            : {
                harnessVersion: "99.0.0",
                auth: { status: "unauthenticated", message: "Not logged in · Please run /login" },
                models: [],
                usage: null,
              },
        });
      }
    };
    const upgradeTimer = setTimeout(
      () => reject(new Error("the controller never upgraded the connection")),
      3000,
    );
    socket.onopen = () => {
      clearTimeout(upgradeTimer);
      writeMessage({
        _tag: "runnerHello",
        protocolVersion: PROTOCOL_VERSION,
        capabilities,
        binaryVersion: "0.1.0",
        nonce: Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64"),
        facts,
      });
      resolve({
        signIn: () => {
          signedIn = true;
        },
        frames,
        send: writeMessage,
        close: () => socket.close(),
        answering: (next) => {
          decideDelivery = next;
        },
        answeringQuestions: (next) => {
          decideQuestionResult = next;
        },
        release: (answer) => {
          for (const held of withheld.splice(0)) writeAnswer(held, answer);
        },
        setTextGenerationAnswer: (decide) => {
          decideTextGeneration = decide;
        },
        setRepositorySkillsAnswer: (decide) => {
          decideRepositorySkills = decide;
        },
        setRepositorySkillsPreviewAnswer: (decide) => {
          decideRepositorySkillsPreview = decide;
        },
        setBranchListAnswer: (decide) => {
          decideBranchList = decide;
        },
      });
    };
    socket.onerror = () => {
      clearTimeout(upgradeTimer);
      reject(new Error("the controller rejected the WebSocket upgrade"));
    };
  });

/**
 * Waits until every Provider Account has been probed on this runner in its
 * default harness and, when the probe found it signed in, its Model Catalog
 * read has ended, and returns the accounts. A sweep probes every harness an account can run in, so an account
 * may hold more than one snapshot.
 *
 * The catalog read is a probe of its own that runs after the sweep and stores
 * a snapshot and the catalog together. Returning before it ends would let it
 * land in the middle of a test: it could restore a snapshot the test deleted,
 * or make an account offer a model the test expects it not to, so a test
 * would change what it saw between its arrange and its assert steps.
 */
const waitForEveryAccountProbed = async (
  base: string,
  token: string,
): Promise<ReadonlyArray<ProviderAccount>> =>
  waitUntil("probed every account", async () => {
    const response = await get(base, "/api/v1/provider-accounts", token);
    const accounts = (await response.json()) as ReadonlyArray<ProviderAccount>;
    return accounts.every((account) => {
      const probed = account.snapshots.find(
        (snapshot) => snapshot.harnessId === account.defaultHarnessId,
      );
      // A runner that connects reads no catalog of an account it is not signed in to.
      return (
        probed !== undefined &&
        (probed.auth.status !== "ok" ||
          account.catalogReadAt !== null ||
          account.catalogError !== null)
      );
    })
      ? accounts
      : undefined;
  });

/**
 * Gives every registered harness one Provider Account that runs in it (as its
 * default harness), unless one exists already. The test controller's own
 * account may be one of them.
 */
const arrangeAccountPerHarness = async (harness: ServerHarness): Promise<void> => {
  const exit = await harness.runWithLiveSessions(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const host = yield* PluginHost;
      const accounts = yield* providerAccountRepository;
      const existing = [...(yield* accounts.list())];
      const providers = yield* host.providers();
      for (const registered of yield* host.harnesses()) {
        if (existing.some((account) => account.defaultHarnessId === registered.id)) continue;
        // The provider that names this harness as its default, if the harness
        // runs more than one provider (pi runs Anthropic, OpenAI and Z.ai).
        const support =
          registered.runs.find(
            (run) =>
              providers.find((candidate) => candidate.id === run.providerId)?.defaultHarnessId ===
              registered.id,
          ) ?? registered.runs[0];
        const kind = support?.kinds[0]?.kind;
        const provider = providers.find((candidate) => candidate.id === support?.providerId);
        if (provider === undefined || kind === undefined) continue;
        // A provider allows one account without a label, so a second account
        // of the same provider is labelled with its harness.
        const taken = existing.some((account) => account.providerId === provider.id);
        const inserted = yield* withTransaction(
          sql,
          accounts.insert({
            providerId: provider.id,
            kind,
            label: taken ? registered.id : null,
            defaultHarnessId: registered.id,
            at: yield* nowIso,
          }),
        );
        existing.push(inserted);
        // A key account runs only with its key stored, so give it one.
        const secretName = findCredentialSecretName(
          provider.kinds.find((candidate) => candidate.id === kind)!,
        );
        if (secretName !== undefined) {
          yield* withTransaction(
            sql,
            harness.secrets.set(
              buildProviderAccountOwner(inserted.id),
              secretName,
              Redacted.make("a-fixture-key"),
            ),
          );
        }
      }
    }),
  );
  expect(exit._tag, "arranging an account per harness").toBe("Success");
};

export interface Arranged {
  readonly harness: ServerHarness;
  readonly token: string;
  readonly wire: Wire;
  /** One Provider Account per registered harness, with the harness as its default. */
  readonly accounts: ReadonlyArray<ProviderAccount>;
  readonly runnerId: string;
  /** The credential the runner got when it joined, which it presents on the socket and on HTTP. */
  readonly credential: string;
  /**
   * Connects the same runner again, like one that restarted or lost its
   * connection: a second socket with the credential from the join.
   */
  readonly reconnect: (options?: {
    readonly capabilities?: ReadonlyArray<string>;
  }) => Promise<Wire>;
  /**
   * Adds a second runner to the same controller: joined with its own token,
   * connected, and probed, so a session can be placed on it by name. It is for
   * tests that need two separate runners, because one runner's reports do not
   * cover another runner's sessions.
   *
   * It lists the capabilities of a runner of this build at hello, unless
   * `capabilities` replaces them, for example to play a runner on an older
   * build that lacks a workspace action.
   */
  readonly enlist: (options?: {
    readonly capabilities?: ReadonlyArray<string>;
  }) => Promise<Enlisted>;
}

/** A second runner, and the id a placement uses for it. */
export interface Enlisted {
  readonly runnerId: string;
  readonly wire: Wire;
}

/**
 * The controller's server options, plus what the fleet needs: the runner's
 * facts and models, and the plugins, which a fleet cannot do without.
 */
export type FleetOptions = Omit<ServerOptions, "plugins" | "readLocalRunnerId"> & {
  readonly plugins: ReadonlyArray<Plugin>;
  readonly facts: RunnerFacts;
  readonly models: ReadonlyArray<ModelDescriptor>;
  /**
   * Makes the fleet's first runner the controller's local runner. Without it
   * the controller has no local runner. A runner added with `enlist` is never
   * the local one.
   */
  readonly firstRunnerIsLocal?: true;
  /**
   * The capabilities the fleet's first runner lists at hello. Without it the
   * runner lists those of a runner of this build.
   */
  readonly capabilities?: ReadonlyArray<string>;
  /**
   * Starts the fleet's first runner signed out of every account, until its
   * `wire.signIn()` is called. Every account's first catalog read then fails,
   * as for an account added before it was signed in.
   */
  readonly signedOut?: true;
};

/**
 * Runs `body` against a controller with one joined, connected, signed-in
 * runner and one Provider Account per registered harness.
 *
 * The fleet's own options are taken out and the rest are passed to the
 * controller unchanged, so a caller can use a new server option without this
 * file changing.
 */
export const withFleet = (
  body: (arranged: Arranged) => Promise<void>,
  { facts, models, firstRunnerIsLocal, capabilities, signedOut, ...server }: FleetOptions,
): Promise<void> => {
  // The runner's id is known only once it joins, after the server is up.
  let localRunnerId: string | undefined;
  const options = { ...server, readLocalRunnerId: () => localRunnerId };
  return withServer(async (harness) => {
    const token = await completeSetup(harness.base);
    const joined = await send("POST", harness.base, "/api/v1/runners/join", {
      body: {},
      token: await harness.joinToken(),
    });
    expect(joined.status, await joined.clone().text()).toBe(201);
    const answer = (await joined.json()) as JoinAnswer;
    // Set before the runner connects, so every dispatch to it sees it as the
    // local runner.
    if (firstRunnerIsLocal === true) localRunnerId = answer.runnerId;
    // Before the runner connects, because a runner is probed for the accounts
    // that exist when it connects.
    await arrangeAccountPerHarness(harness);
    const wire = await dial(
      harness.base,
      answer.credential,
      facts,
      models,
      capabilities,
      signedOut === true,
    );
    // A real runner reports its sessions right after its hello (none, on a
    // fresh connection). Most tests want dispatch working from their first
    // line, so this sends that report for them. A test that needs the gap
    // between the hello and the report uses `reconnect`, which does not send
    // one.
    wire.send({ _tag: "sessionsReport", sessions: [] });
    const wires: Array<Wire> = [wire];
    const reconnect = async (
      options: { readonly capabilities?: ReadonlyArray<string> } = {},
    ): Promise<Wire> => {
      const again = await dial(
        harness.base,
        answer.credential,
        facts,
        models,
        options.capabilities,
      );
      wires.push(again);
      return again;
    };
    const accounts = await waitForEveryAccountProbed(harness.base, token);
    let machines = 1;
    const enlist = async (
      options: { readonly capabilities?: ReadonlyArray<string> } = {},
    ): Promise<Enlisted> => {
      const second = await send("POST", harness.base, "/api/v1/runners/join", {
        body: {},
        token: await harness.joinToken(),
      });
      expect(second.status, await second.clone().text()).toBe(201);
      const enlisted = (await second.json()) as JoinAnswer;
      const its = await dial(
        harness.base,
        enlisted.credential,
        facts,
        models,
        options.capabilities,
      );
      its.send({ _tag: "sessionsReport", sessions: [] });
      wires.push(its);
      machines += 1;
      // There is one snapshot per runner per account, so a session can be
      // placed on the new runner only once its own probes are in.
      await waitUntil("probed the machine it just enlisted", async () => {
        const response = await get(harness.base, "/api/v1/provider-accounts", token);
        const all = (await response.json()) as ReadonlyArray<ProviderAccount>;
        return all.every((account) => account.snapshots.length >= machines) ? all : undefined;
      });
      return { runnerId: enlisted.runnerId, wire: its };
    };
    try {
      await body({
        harness,
        token,
        wire,
        accounts,
        runnerId: answer.runnerId,
        credential: answer.credential,
        reconnect,
        enlist,
      });
    } finally {
      for (const one of wires) one.close();
    }
  }, options);
};

/** Returns the id of the Provider Account whose default harness is `harnessId` (qualified, such as `harnesses/full`). */
export const findProviderAccountId = (arranged: Arranged, harnessId: string): string => {
  const found = arranged.accounts.find((account) => account.defaultHarnessId === harnessId);
  expect(found, harnessId).toBeDefined();
  return found!.id;
};

/** Returns every session, as the API returns them. */
export const listSessions = async (arranged: Arranged): Promise<ReadonlyArray<Session>> => {
  const response = await get(arranged.harness.base, "/api/v1/sessions", arranged.token);
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: ReadonlyArray<Session> }).items;
};

/**
 * Returns the approval notifications about a session's requests, newest
 * first, as `notification.query` returns them. The query cannot filter by
 * subject, so the notifications about other sessions are dropped here.
 */
export const readApprovalNotifications = async (
  arranged: Arranged,
  sessionId: string,
): Promise<ReadonlyArray<Notification>> => {
  const response = await get(
    arranged.harness.base,
    "/api/v1/notifications?kind=core.approval",
    arranged.token,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const page = (await response.json()) as { readonly items: ReadonlyArray<Notification> };
  return page.items.filter((notification) =>
    (notification.subject ?? []).some(
      (subject) => subject.kind === "request" && subject.sessionId === sessionId,
    ),
  );
};

/**
 * Waits until the one approval notification about a session's request is
 * resolved, and returns it.
 */
export const waitForResolvedApprovalNotification = (
  arranged: Arranged,
  sessionId: string,
): Promise<Notification> =>
  waitUntil("resolved the approval notification", async () => {
    const [notification] = await readApprovalNotifications(arranged, sessionId);
    return notification?.status === "resolved" ? notification : undefined;
  });

/** Returns one session's inputs, oldest first, as the API returns them. */
export const listInputs = async (arranged: Arranged, id: string): Promise<ReadonlyArray<Input>> => {
  const response = await get(
    arranged.harness.base,
    `/api/v1/sessions/${id}/inputs`,
    arranged.token,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: ReadonlyArray<Input> }).items;
};

export const spawnSession = async (arranged: Arranged, body: unknown): Promise<Response> =>
  post(arranged.harness.base, "/api/v1/sessions", body, arranged.token);

export const spawnSessionOrFail = async (arranged: Arranged, body: unknown): Promise<Session> => {
  const response = await spawnSession(arranged, body);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Session;
};

/**
 * Below: the fleet for tests about what the agent inside a session may do.
 * Those tests do not care what the session runs, only that it runs and has a
 * token, so this module provides the fixture. Several suites use it, so the
 * runner, the profile lookup and the start frame are set up in one place.
 */

const AGENT_HARNESS = buildHarnessDefinition("full");

const AGENT_FACTS = {
  os: "darwin",
  arch: "arm64",
  totalMemoryBytes: 68719476736,
  docker: false,
  toolchains: [],
  harnesses: [{ name: "harness", present: true, path: "/usr/local/bin/harness" }],
  // The test controller also registers the `test` harness and an account that
  // runs in it, and an account is probed only on a runner with its harness.
  adapters: ["harnesses/full", TEST_HARNESS_ID],
  identityPort: 4939,
} as const;

const AGENT_MODELS = [
  { slug: "fast", name: "Fast", imageInput: { maxBytes: null }, isDefault: true, options: [] },
];

/**
 * Runs `body` against a fleet whose one runner can run a session on any
 * built-in profile. The controller loads the agent harness's plugin, and
 * `plugins` beside it. `steering` replaces how the agent harness declares it
 * steers a running turn, for a test about a harness that cannot.
 */
export const withAgentFleet = (
  body: (arranged: Arranged) => Promise<void>,
  {
    plugins = [],
    steering = AGENT_HARNESS.declared.steering,
    ...options
  }: Omit<FleetOptions, "plugins" | "facts" | "models"> & {
    readonly plugins?: ReadonlyArray<Plugin>;
    readonly steering?: HarnessDefinition["declared"]["steering"];
  } = {},
): Promise<void> =>
  withFleet(body, {
    plugins: [
      buildPluginWithProviderPerHarness("harnesses", [
        { ...AGENT_HARNESS, declared: { ...AGENT_HARNESS.declared, steering } },
      ]),
      ...plugins,
    ],
    facts: AGENT_FACTS,
    models: AGENT_MODELS,
    ...options,
  });

/** The timestamp on every event a test reports. */
export const at = "2026-09-07T10:00:00.000Z";

/** Reports that a turn started on the session, as turn `t<seq>`, at sequence number `seq`. */
export const reportTurnStarted = (arranged: Arranged, sessionId: string, seq: number): void =>
  reportEvent(arranged.wire, seq, {
    eventId: crypto.randomUUID(),
    sessionId,
    at,
    _tag: "turn.started",
    turnId: `t${String(seq)}`,
  });

/**
 * Reports that the session's turn ended as `state`, `completed` unless given,
 * at sequence number `seq`. The turn is `t<seq - 1>`: the one
 * `reportTurnStarted` opened at the sequence number before.
 */
export const reportTurnCompleted = (
  arranged: Arranged,
  sessionId: string,
  seq: number,
  state: TurnState = "completed",
): void =>
  reportEvent(arranged.wire, seq, {
    eventId: crypto.randomUUID(),
    sessionId,
    at,
    _tag: "turn.completed",
    turnId: `t${String(seq - 1)}`,
    state,
  });

/** A turn end a test reports: the session, and the sequence number of its `turn.completed`. */
export interface TurnEnd {
  readonly sessionId: string;
  readonly seq: number;
}

/**
 * Ends the turn of `ended`, then the turn of `witness`, and waits until the
 * work that `ended`'s turn end started has finished, such as telling the
 * session about its Discussions. The controller forks that work, so no
 * response shows when it ends. The helper relies on two things:
 *
 * - the controller applies session reports one at a time, and takes the
 *   next report only once the work a turn end started is counted at the
 *   promotion gate. So once `witness` reads idle, the work of `ended` is
 *   counted, and stays counted until it finishes;
 * - then it waits until the gate counts no running work.
 *
 * Both sessions must be busy. The work `witness`'s own turn end started may
 * still be running when this returns.
 */
export const endTurnAndSettle = async (
  arranged: Arranged,
  ended: TurnEnd,
  witness: TurnEnd,
): Promise<void> => {
  reportTurnCompleted(arranged, ended.sessionId, ended.seq);
  reportTurnCompleted(arranged, witness.sessionId, witness.seq);
  await waitForSession(arranged, witness.sessionId, (one) => one.status === "idle");
  await Effect.runPromise(awaitRunningWork(arranged.harness.promotion, 0));
};

/** Returns one of the controller's built-in profiles, by name. */
export const readProfileNamed = async (arranged: Arranged, name: string): Promise<Profile> => {
  const response = await get(arranged.harness.base, "/api/v1/profiles", arranged.token);
  expect(response.status, await response.clone().text()).toBe(200);
  const items = ((await response.json()) as { items: ReadonlyArray<Profile> }).items;
  const found = items.find((one) => one.name === name);
  expect(found, name).toBeDefined();
  return found!;
};

/** Creates a profile with the given grants, for a grant set no built-in profile has. */
export const createProfile = async (
  arranged: Arranged,
  name: string,
  grants: ReadonlyArray<Grant>,
): Promise<Profile> => {
  const response = await post(
    arranged.harness.base,
    "/api/v1/profiles",
    { name, grants },
    arranged.token,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Profile;
};

/** Waits until the controller has sent at least `count` start frames for a session, and returns them. */
export const waitForStartFrames = (
  arranged: Arranged,
  sessionId: string,
  count: number,
): Promise<ReadonlyArray<SessionStart>> =>
  waitUntil(`sent ${String(count)} start frames for the session`, () => {
    const found = listFrames<SessionStart>(arranged.wire, "sessionStart").filter(
      (frame) => frame.sessionId === sessionId,
    );
    return found.length >= count ? found : undefined;
  });

export const readSession = async (arranged: Arranged, id: string): Promise<Session> => {
  const response = await get(arranged.harness.base, `/api/v1/sessions/${id}`, arranged.token);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Session;
};

/** Waits until `ready` returns true for the session, and returns the session. */
export const waitForSession = (
  arranged: Arranged,
  id: string,
  ready: (session: Session) => boolean,
): Promise<Session> =>
  waitUntil("moved the session", async () => {
    const session = await readSession(arranged, id);
    return ready(session) ? session : undefined;
  });

/**
 * Waits until the controller has seen the runner's socket close, and returns
 * the runner. Once the runner no longer reads `online`, the controller has
 * dropped its connection, so a frame sent then fails for that reason and not
 * because of a race. A socket that closes without a goodbye leaves the runner
 * `unreachable`.
 */
export const waitForRunnerGone = (arranged: Arranged): Promise<Runner> =>
  waitUntil("saw the runner disconnect", async () => {
    const response = await get(
      arranged.harness.base,
      `/api/v1/runners/${arranged.runnerId}`,
      arranged.token,
    );
    const runner = (await response.json()) as Runner;
    return runner.connectivity === "online" ? undefined : runner;
  });

/**
 * Returns the plaintext session token from a start frame. The frame is the
 * only place the plaintext appears, and the runner reads it from there too.
 */
export const readSessionToken = (frame: SessionStart): string => {
  const token: unknown = frame.token;
  expect(
    typeof token === "string" && token !== "",
    "the sessionStart frame carries a non-empty session token",
  ).toBe(true);
  return frame.token;
};

/**
 * A Thread a test spawned: the session, which has no Agent behind it, and the
 * session token its runner received. A test calls the API with the token to
 * act as that session.
 */
export interface SpawnedThread {
  readonly session: Session;
  readonly token: string;
}

/**
 * Spawns and starts a Thread on a new profile with exactly these grants. The
 * profile is created for the test, because a session's grants are the only
 * way to limit what the agent inside it may do.
 */
export const spawnThreadWithGrants = async (
  arranged: Arranged,
  name: string,
  grants: ReadonlyArray<Grant>,
): Promise<SpawnedThread> =>
  spawnThreadUnder(arranged, await createProfile(arranged, name, grants));

/**
 * Spawns and starts a Thread on `profile`: a session with no Agent, so its
 * `agentId` is null. Waits until the runner has answered its prompt, and
 * returns the session, which is then `busy`, with its session token.
 *
 * A test that needs a session spawned from an Agent must create the Agent and
 * spawn from it; this helper never does. `fields` are extra spawn fields,
 * such as an access mode or a project.
 *
 * The start frame carries the prompt, and the fake runner answers it with
 * `opened` and reports no turn events, so the session stays `busy` with its
 * prompt's turn until the test reports that turn's end. The runner has
 * reported one event, `session.started` at sequence number 1, so the test's
 * next event is 2.
 */
export const spawnThreadUnder = async (
  arranged: Arranged,
  profile: Profile,
  fields: Partial<Omit<SessionSpawnInput, "prompt" | "permissionProfileId">> = {},
): Promise<SpawnedThread> => {
  const opened = await spawnSessionOrFail(arranged, {
    prompt: "hello",
    permissionProfileId: profile.id,
    ...fields,
  });
  const token = readSessionToken((await waitForStartFrames(arranged, opened.id, 1))[0]!);
  reportEvent(arranged.wire, 1, {
    eventId: crypto.randomUUID(),
    sessionId: opened.id,
    at,
    _tag: "session.started",
    harnessRefs: { nativeSessionId: "native-1" },
  });
  const session = await waitForSession(arranged, opened.id, (one) => one.status === "busy");
  return { session, token };
};

/**
 * Returns a `SessionInputObserver` that records the ids of every cancelled
 * input it is told carried Review Comments, in order, in `cancelled`. For
 * tests of the sessions domain, which cannot see what the review comments
 * domain does with them.
 */
export const recordCancelledReviewInputs = (cancelled: Array<string>) =>
  Layer.succeed(
    SessionInputObserver,
    SessionInputObserver.of({
      inputsCancelled: (inputIds) => Effect.sync(() => void cancelled.push(...inputIds)),
    }),
  );

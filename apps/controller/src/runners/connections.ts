/**
 * The controller's live connections to runners, and what they do to runner
 * rows. This is not an operation and not on `RunnerService`: it checks no
 * grant, and every audit entry is stamped `system`.
 *
 * The state kept here is which connection each runner is reachable through,
 * and the departures not yet written. A runner can connect again before its
 * old connection has finished closing. Without the map, the old connection's
 * final `unreachable` would overwrite the new connection's `online`. Both maps
 * are lost when the process stops, which `strandedByTheLastRun` corrects
 * before the server starts listening.
 *
 * Every database write here passes the promotion gate (spec 03 section 8.2).
 * A frozen controller must not write, because the copy the new machine
 * receives would miss the write, and a sealed controller never writes again.
 * Each write decides what to do while frozen:
 *
 * - The hello's write is admitted by the socket, together with the hello's
 *   answer, so that a seal is ordered after it.
 * - The write that moves a runner off `online` when its connection ends is
 *   held in memory while frozen, because it is still true after the thaw.
 *   The controller daemon calls `recordHeldDepartures` each time the
 *   controller serves again. Once sealed, it is never written.
 * - A folder problems report or a facts report is held in memory while
 *   frozen, like a departure, and the controller daemon calls
 *   `recordHeldFolderProblems` and `recordHeldFacts` when it serves again.
 *   Once sealed, neither is written.
 * - The other writes a frame causes while the connection is open (a pong, a
 *   metrics report) are skipped. They are handled one at a time
 *   with every other frame, so a write that waited would hold up the pongs,
 *   and the socket would close the connection as silent.
 * - The boot's correction of stranded rows is skipped on a sealed controller.
 * - The unreachable-runner notifications are admitted by the sweep that
 *   raises them.
 */
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  RUNNER_FACTS_WAIT,
  type RunnerConnectivity,
  type RunnerFacts,
  type RunnerMetrics,
} from "@hercule/contract";
import {
  GOING_AWAY_CLOSE_CODE,
  RETIRED_CLOSE_CODE,
  RETIRED_CLOSE_REASON,
  supportsWorkspaceLifecycle,
  requiresWorkspaceLifecycle,
  FILE_DIFFS_CAPABILITY,
  REPOSITORY_SKILLS_CAPABILITY,
  BRANCH_LIST_CAPABILITY,
  TEXT_GENERATION_CAPABILITY,
  WORKSPACE_LIFECYCLE_CAPABILITY,
  type TextGenerationReport,
  type TextGenerationRequest,
  type RepositorySkillsInspect,
  type RepositorySkillsPreview,
  type RepositorySkillsInspection,
  type BranchListReport,
  type BranchListRequest,
  type WorkspaceChangesReport,
  type WorkspaceChangesRequest,
  type WorkspaceFileDiffReport,
  type WorkspaceFileDiffRequest,
  type WorkspaceFileDiffsReport,
  type WorkspaceFileDiffsRequest,
  type WorkspaceInspect,
  type WorkspaceInspection,
  type InstallRequest,
  type InstallResult,
  type LoginCode,
  type LoginEnded,
  type LoginFailed,
  type LoginResult,
  type LoginStart,
  type LoginUrl,
  type ControllerToRunner,
  type ProbeReport,
  type ProbeRequest,
  type FrameCarryingInput,
  type AccountUsageReported,
  type FilesEdited,
  type SessionEvent,
  type SessionInputResult,
  type SessionRespondToQuestion,
  type SessionRespondToQuestionResult,
  type SessionsReport,
  type CredentialRequest,
  type GithubTokenRequest,
  type FolderProblem,
  type RunnerDiskUsageReport,
  type WorkspaceReport,
  type WorkspaceStepResult,
  type WorkspaceStepsReport,
} from "@hercule/protocol";
import { SYSTEM_ACTOR } from "../actor";
import { hashToken } from "../credentials";
import { announce, nowIso, withTransaction } from "../db";
import { AuditLog } from "../events";
import { Notifier } from "../notifications";
import { PromotionState } from "../promotion";
import { RunnerMetricsService } from "../runner-metrics";
import { announceProviderRunnerChange } from "./announce-provider-change";
import { runnerRepository, type RunnerHelloRecord } from "./repository";

export type Connection = symbol;

export const mintConnection = (): Connection => Symbol("runner connection");

export type Departure = "offline" | "unreachable";

export const DISPLACED_CLOSE_REASON = "this runner opened another connection";

/** How long `refreshedFacts` waits for a report. Tests pass a shorter deadline they can wait for. */
export const RunnerFactsDeadline = Context.Reference<Duration.Duration>(
  "hercule/controller/runners/RunnerFactsDeadline",
  { defaultValue: (): Duration.Duration => RUNNER_FACTS_WAIT },
);

/**
 * A frame the runner answers under its `requestId`, or under its `answerId`
 * for `SessionRespondToQuestion`, other than a frame that carries an input.
 * Those go through `sendFrameCarryingInput`, whose answer is always a
 * `SessionInputResult`.
 */
export type Request =
  | ProbeRequest
  | InstallRequest
  | LoginStart
  | LoginCode
  | WorkspaceInspect
  | RepositorySkillsInspect
  | RepositorySkillsPreview
  | BranchListRequest
  | WorkspaceChangesRequest
  | WorkspaceFileDiffRequest
  | WorkspaceFileDiffsRequest
  | TextGenerationRequest
  | SessionRespondToQuestion;

/**
 * What came of sending a frame the runner answers:
 *
 * - `notSent`: the runner has no connection, so nothing was sent.
 * - `sent`: the frame was sent. `answer` is the runner's answer, or `none`
 *   when the connection ended or no answer came in time.
 */
export type SendOutcome<A> =
  | { readonly _tag: "notSent" }
  | { readonly _tag: "sent"; readonly answer: Option.Option<A> };

const NOT_SENT: SendOutcome<never> = { _tag: "notSent" };

/**
 * Returns the capability a runner must have negotiated before it is sent the
 * request, or undefined when every runner can read it. A runner on an older
 * build closes the socket on a frame it cannot read, so such a request is not
 * sent to it at all, and the caller sees the runner as not answering.
 */
const readRequiredCapability = (request: Request): string | undefined => {
  switch (request._tag) {
    case "workspaceInspect":
      return WORKSPACE_LIFECYCLE_CAPABILITY;
    case "repositorySkillsInspect":
    case "repositorySkillsPreview":
      return REPOSITORY_SKILLS_CAPABILITY;
    case "branchListRequest":
      return BRANCH_LIST_CAPABILITY;
    case "textGenerationRequest":
      return TEXT_GENERATION_CAPABILITY;
    case "workspaceFileDiffsRequest":
      return FILE_DIFFS_CAPABILITY;
    default:
      return undefined;
  }
};

/**
 * A frame a runner sent about the sessions it hosts, and which runner sent it.
 * The connections do not interpret it: the sessions domain decides what a
 * session event means, and if this domain knew that, the runners domain would
 * sit above sessions instead of below. The connection is included so the
 * consumer can mark it as caught up, keyed by connection like every other
 * write here.
 *
 * A `sessionInputResult` is session traffic as well as an answer: whether an
 * input opened a turn changes the session's status, and a status must be
 * written in the order the runner reported things.
 *
 * A `filesEdited` or `accountUsageReported` frame has no sequence number, but
 * it joins the queue so it never runs at the same time as the session's own
 * events.
 */
export interface SessionTraffic {
  readonly runnerId: string;
  readonly connection: Connection;
  readonly frame:
    | SessionEvent
    | SessionsReport
    | SessionInputResult
    | FilesEdited
    | AccountUsageReported;
}

/**
 * Events the controller daemon acts on: a runner reporting something that is
 * not about a session, or this domain changing something that may free a
 * runner for work. This domain does not interpret them; the controller daemon
 * does. They share one queue, so a runner's reports are passed on in the order
 * they arrived, and changes made by this domain join the queue as they happen.
 */
export type FleetTraffic =
  | {
      readonly _tag: "workspaceReported";
      readonly runnerId: string;
      readonly report: WorkspaceReport;
    }
  | {
      readonly _tag: "credentialRequested";
      readonly runnerId: string;
      readonly request: CredentialRequest;
    }
  | {
      readonly _tag: "githubTokenRequested";
      readonly runnerId: string;
      readonly request: GithubTokenRequest;
    }
  | {
      readonly _tag: "workspaceStepReported";
      readonly runnerId: string;
      readonly result: WorkspaceStepResult;
    }
  | {
      readonly _tag: "workspaceStepsReported";
      readonly runnerId: string;
      readonly report: WorkspaceStepsReport;
    }
  | {
      readonly _tag: "loginEnded";
      readonly runnerId: string;
      readonly ended: LoginEnded;
    }
  | {
      readonly _tag: "diskUsageReported";
      readonly runnerId: string;
      readonly diskUsage: RunnerDiskUsageReport;
    }
  | { readonly _tag: "placementsChanged"; readonly runnerId: string }
  /**
   * A facts report changed which harnesses the runner has: a binary appeared,
   * disappeared or moved, or the runner build's adapter list changed. The
   * controller daemon probes the runner's accounts again.
   */
  | { readonly _tag: "harnessesChanged"; readonly runnerId: string };

/** A runner's answer to a `Request`, matched to it by the id `readAnswerKey` reads. */
export type Answer =
  | ProbeReport
  | InstallResult
  | LoginUrl
  | LoginFailed
  | LoginResult
  | SessionInputResult
  | WorkspaceInspection
  | RepositorySkillsInspection
  | BranchListReport
  | WorkspaceChangesReport
  | WorkspaceFileDiffReport
  | WorkspaceFileDiffsReport
  | TextGenerationReport
  | SessionRespondToQuestionResult;

/**
 * Returns the id a request and its answer are matched by. A question's answers
 * use their own `answerId`, new for every attempt, because the `requestId` of
 * the question is the same for a retry, and a late result for an earlier
 * attempt must wake nobody. Every other frame uses its `requestId`.
 */
const readAnswerKey = (frame: Request | Answer): string =>
  "answerId" in frame ? frame.answerId : frame.requestId;

/**
 * The key callers of `refreshedFacts` wait under. The facts report has no
 * request id, so it needs a key that no request id can be. The empty string
 * works, because a `RequestId` has at least one character. A word would not
 * work, because a runner could send an answer with that word as its id.
 */
const FACTS_KEY = "";

/**
 * Returns whether the two facts differ in the harnesses they list: any
 * harness binary's presence or path, or the adapter list. Facts that differ in
 * anything else (memory, toolchains) return false. A runner without earlier
 * facts counts as changed.
 */
const hasHarnessSetChanged = (before: RunnerFacts | null, after: RunnerFacts): boolean => {
  if (before === null) return true;
  const describeBinaries = (facts: RunnerFacts): string =>
    JSON.stringify(
      facts.harnesses
        .map((binary) => [binary.name, binary.present, binary.path ?? null])
        .toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
    );
  return (
    describeBinaries(before) !== describeBinaries(after) ||
    JSON.stringify(before.adapters.toSorted()) !== JSON.stringify(after.adapters.toSorted())
  );
};

/**
 * How many recent arrivals a late subscriber still receives. One is enough for
 * the boot window; a handful covers a fleet that connects all at once.
 */
const ARRIVALS_REPLAY = 16;

/**
 * How long one connection must last for the runner to count as recovered,
 * which ends its spell of lost connections. While a spell is open, the runner
 * raises one unreachable notification however often it drops and returns.
 */
export const STABLE_CONNECTION: Duration.Duration = Duration.minutes(30);

interface FactsReported {
  readonly _tag: "factsReported";
}

const FACTS_REPORTED: FactsReported = { _tag: "factsReported" };

type Reported = Answer | FactsReported;

/** The callbacks this service uses to reach a runner's open connection. */
export interface Connected {
  /**
   * Asks the connection to close with a code and a reason. Only the connection
   * can write to its own socket, and a runner has one current connection,
   * however many times it connects.
   */
  readonly close: (code: number, reason: string) => void;
  /** Sends the runner a request for its facts. Answered by `reportedFacts`. */
  readonly askForFacts: Effect.Effect<void>;
  /**
   * Writes one frame. The answer to a request arrives through
   * `reportedAnswer` with the same id; other frames get no answer.
   */
  readonly ask: (frame: ControllerToRunner) => Effect.Effect<void>;
}

interface Reachable extends Connected {
  readonly connection: Connection;
  readonly capabilities: ReadonlyArray<string>;
  /** When the hello of this connection was recorded, in epoch milliseconds. */
  readonly greetedAt: number;
  /**
   * The callers waiting for an answer, keyed by request id. It is kept per
   * connection, so closing the connection ends every wait on it, and an answer
   * with an id nobody sent wakes nobody. One key can have several callers,
   * because a runner sends one report however many callers asked for it.
   */
  readonly pending: Map<string, Set<Deferred.Deferred<Option.Option<Reported>>>>;
  /**
   * Whether this connection's `sessionsReport` has been applied yet. A new
   * connection starts with `false`: its sessions are unknown until it reports
   * them, and until then the controller cannot account for a session started
   * on it.
   */
  reported: boolean;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const runners = yield* runnerRepository;
  const audit = yield* AuditLog;
  const notifier = yield* Notifier;
  const promotion = yield* PromotionState;
  const runnerMetrics = yield* RunnerMetricsService;

  const reachable = new Map<string, Reachable>();
  // The departures whose write a promotion freeze is holding, by runner id.
  // Each keeps the connection that ended, so an entry that a later connection
  // replaced is never mistaken for the one that was written.
  const heldDepartures = new Map<
    string,
    { readonly connection: Connection; readonly departure: Departure }
  >();
  // The folder problems a promotion freeze is holding back, by runner id. Each
  // keeps the connection that reported them, like `heldDepartures`.
  const heldFolderProblems = new Map<
    string,
    { readonly connection: Connection; readonly problems: ReadonlyArray<FolderProblem> }
  >();
  // The latest facts report a promotion freeze is holding back, by runner id,
  // with the connection that sent it, like `heldFolderProblems`.
  const heldFacts = new Map<
    string,
    { readonly connection: Connection; readonly facts: RunnerFacts }
  >();
  // Orders a hello with the writing of a folder problems or facts report. A
  // hello commits before `reachable` points at its connection, so without this
  // a report from the replaced connection could pass its ownership check in
  // between, and write the old connection's report over what the hello
  // recorded.
  const membership = yield* Semaphore.make(1);
  // Unbounded, so a runner's hello never waits for a slow subscriber. It
  // replays recent arrivals, because the subscriber starts on a forked fiber
  // while the server is already starting to listen. Without the replay, a
  // runner that connected in that window would not be probed until the hourly
  // tick.
  const arrivals = yield* PubSub.unbounded<string>({ replay: ARRIVALS_REPLAY });
  // A queue rather than a pub/sub, because exactly one consumer reads it, and a
  // queue built with the layer keeps what arrives before that consumer starts.
  // Order is what matters: the sessions domain applies events in the order the
  // runner numbered them.
  const sessions = yield* Queue.unbounded<SessionTraffic>();
  // A second queue rather than a second tag on the first: session frames are
  // applied by one consumer in order, and a workspace report stuck behind a
  // transcript backlog would keep a session waiting for a workspace that is
  // already ready.
  const fleet = yield* Queue.unbounded<FleetTraffic>();

  /**
   * Ends every wait on a connection that will send nothing more, so the
   * callers get `none` now rather than at their own deadline.
   */
  const abandon = (held: Reachable | undefined): void => {
    for (const waiting of held?.pending.values() ?? []) {
      for (const one of waiting) Deferred.doneUnsafe(one, Exit.succeed(Option.none()));
    }
    held?.pending.clear();
  };

  /**
   * Wakes every caller waiting under this key. A report for a key nobody is
   * waiting on is dropped: an id the controller never sent, or a second report
   * for one it did.
   */
  const wakeWaiters = (held: Reachable, key: string, reported: Reported): void => {
    const waiting = held.pending.get(key);
    if (waiting === undefined) return;
    held.pending.delete(key);
    for (const one of waiting) Deferred.doneUnsafe(one, Exit.succeed(Option.some(reported)));
  };

  /**
   * Adds one item to the fleet queue, unless the connection it came from has
   * been replaced: a report from an old connection must not be acted on as if
   * it came from the current one.
   */
  const publish = (id: string, connection: Connection, item: FleetTraffic): Effect.Effect<void> =>
    Effect.suspend(() =>
      reachable.get(id)?.connection === connection
        ? Effect.asVoid(Queue.offer(fleet, item))
        : Effect.void,
    );

  /**
   * Sends a frame and waits for the report under `key`, up to `deadline`.
   * Returns `notSent`, sending nothing, when the runner has no connection.
   * Otherwise returns `sent`, with the report, or with `none` when the
   * connection ended or nothing came back in time.
   *
   * The wait is registered before the frame is sent, so a report that comes
   * back at once is not missed. A timeout ends only this caller's wait: the
   * frame may still be answered, and other callers waiting under the same key
   * still get that report.
   */
  const sendAndAwaitReport = (
    id: string,
    key: string,
    send: (held: Reachable) => Effect.Effect<void>,
    deadline: Duration.Duration,
    requiredCapability?: string,
  ): Effect.Effect<SendOutcome<Reported>> =>
    Effect.suspend(() => {
      const held = reachable.get(id);
      if (
        held === undefined ||
        (requiredCapability !== undefined && !held.capabilities.includes(requiredCapability))
      )
        return Effect.succeed(NOT_SENT);
      // Registered and removed as a resource: the removal runs however the
      // send or the wait ends, including an interruption between the two.
      // Nothing else removes a caller's entry, and a leftover entry would
      // grow the map for the life of the connection.
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          const mine = Deferred.makeUnsafe<Option.Option<Reported>>();
          const waiting = held.pending.get(key) ?? new Set();
          waiting.add(mine);
          held.pending.set(key, waiting);
          return { mine, waiting };
        }),
        ({ mine }) =>
          Effect.andThen(
            send(held),
            Effect.map(
              Effect.timeoutOption(Deferred.await(mine), deadline),
              (answer): SendOutcome<Reported> => ({ _tag: "sent", answer: Option.flatten(answer) }),
            ),
          ),
        ({ mine, waiting }) =>
          Effect.sync(() => {
            waiting.delete(mine);
            // Only if this set is still the one under the key. A report wakes
            // callers by removing the key first, so a caller that arrives
            // under the same key meanwhile has created a new set, and this
            // release must not delete it.
            if (waiting.size === 0 && held.pending.get(key) === waiting) held.pending.delete(key);
          }),
      );
    });

  /**
   * Sends a frame and waits for the report under `key`. Returns `none` when
   * the runner has no connection, the connection ended, or nothing came back
   * in time. Callers report all three the same way: the runner did not answer.
   */
  const askAndAwaitReport = (
    id: string,
    key: string,
    send: (held: Reachable) => Effect.Effect<void>,
    deadline: Duration.Duration,
    requiredCapability?: string,
  ): Effect.Effect<Option.Option<Reported>> =>
    Effect.map(sendAndAwaitReport(id, key, send, deadline, requiredCapability), (outcome) =>
      outcome._tag === "sent" ? outcome.answer : Option.none(),
    );

  /**
   * Sets the runner's connectivity, and records an audit entry when it
   * changed. Setting the current value writes nothing. Only connectivity is
   * written here: the lifecycle belongs to the user, and a drain outlasts a
   * dropped socket.
   */
  const changeConnectivity = (id: string, connectivity: RunnerConnectivity, at: string) =>
    Effect.gen(function* () {
      if (!(yield* runners.setConnectivity(id, connectivity, at))) return;
      yield* announceProviderRunnerChange(id);
      yield* audit.append({
        kind: "runner.stateChanged",
        actor: SYSTEM_ACTOR,
        record: { topic: "runner", id },
        payload: { runnerId: id, state: connectivity },
        at,
      });
    });

  /**
   * Writes every held departure: sets each runner `offline` or `unreachable`,
   * as its connection reported, in one transaction. Skipped while a promotion
   * freezes the controller, and once it is sealed, leaving the departures
   * held. Fails when the write fails, and the departures then stay held.
   *
   * The entries are read inside the transaction, because a hello removes its
   * runner's entry inside its own transaction, and transactions run one at a
   * time. A runner that connected again is therefore never moved off the
   * `online` its new hello wrote. After the commit, an entry is removed only
   * if it still holds the connection that was written: a connection that
   * ended in the meantime has its own departure, not yet written.
   */
  const recordHeldDepartures: Effect.Effect<void, SqlError> = promotion.runIfServing(
    Effect.gen(function* () {
      const written = yield* withTransaction(
        sql,
        Effect.gen(function* () {
          const held = [...heldDepartures];
          const at = yield* nowIso;
          for (const [id, { departure }] of held) yield* changeConnectivity(id, departure, at);
          return held;
        }),
      );
      for (const [id, { connection }] of written) {
        if (heldDepartures.get(id)?.connection === connection) heldDepartures.delete(id);
      }
    }),
  );

  /**
   * Writes the folder problems held in `heldFolderProblems`, in one
   * transaction, for each runner whose reporting connection is still its
   * current one, and announces the runners whose list changed. An entry of a
   * connection that is no longer current is dropped without a write. Skipped
   * while a promotion freezes the controller, and once it is sealed, leaving
   * the entries held. Fails when the write fails, and the entries then stay
   * held.
   *
   * After the commit, an entry is removed only if it is the very entry that was
   * handled, because a newer report, even from the same connection, may have
   * replaced it while the write ran, and that one is still to be written.
   */
  const recordHeldFolderProblems: Effect.Effect<void, SqlError> = promotion.runIfServing(
    membership.withPermit(
      Effect.gen(function* () {
        const handled = yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const held = [...heldFolderProblems];
            const at = yield* nowIso;
            for (const [id, { connection, problems }] of held) {
              if (reachable.get(id)?.connection !== connection) continue;
              if (yield* runners.recordFolderProblems(id, problems, at)) {
                yield* announce({ _tag: "record", topic: "runner", id, kind: "updated" });
              }
            }
            return held;
          }),
        );
        for (const [id, entry] of handled) {
          if (heldFolderProblems.get(id) === entry) heldFolderProblems.delete(id);
        }
      }),
    ),
  );

  /**
   * Writes the facts held in `heldFacts`, in one transaction, for each runner
   * whose reporting connection is still its current one, as
   * `recordHeldFolderProblems` does for folder problems. After the commit, it
   * wakes the callers of `refreshedFacts` waiting on each written connection
   * that is still current, so a woken caller reads the new facts, and
   * publishes `harnessesChanged` for each runner whose harnesses changed, so
   * the sweep it starts reads them too. Skipped while a promotion freezes the
   * controller, and once it is sealed, leaving the entries held and waking
   * nobody. Fails when the write fails, and the entries then stay held.
   */
  const recordHeldFacts: Effect.Effect<void, SqlError> = promotion.runIfServing(
    membership.withPermit(
      Effect.gen(function* () {
        const { handled, written } = yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const handled = [...heldFacts];
            const written: Array<{
              readonly id: string;
              readonly connection: Connection;
              readonly harnessesChanged: boolean;
            }> = [];
            const at = yield* nowIso;
            for (const [id, { connection, facts }] of handled) {
              if (reachable.get(id)?.connection !== connection) continue;
              const previous = yield* runners.recordFacts(id, facts, at);
              // No audit entry: what a runner has installed is not an event
              // anyone reads back, so clients watching the fleet are notified
              // instead.
              yield* announce({ _tag: "record", topic: "runner", id, kind: "updated" });
              yield* announceProviderRunnerChange(id);
              written.push({
                id,
                connection,
                harnessesChanged: hasHarnessSetChanged(previous, facts),
              });
            }
            return { handled, written };
          }),
        );
        for (const [id, entry] of handled) {
          if (heldFacts.get(id) === entry) heldFacts.delete(id);
        }
        for (const { id, connection, harnessesChanged } of written) {
          // The connection is checked again in case the runner reconnected
          // after the commit: callers on the new connection are waiting for
          // its own report, which has not arrived yet.
          const held = reachable.get(id);
          if (held?.connection === connection) wakeWaiters(held, FACTS_KEY, FACTS_REPORTED);
          // The sweep is the controller daemon's: this domain sends no probes.
          if (harnessesChanged) {
            yield* publish(id, connection, { _tag: "harnessesChanged", runnerId: id });
          }
        }
      }),
    ),
  );

  /**
   * Sends a request to the runner and waits for its answer, up to `deadline`.
   * Returns `notSent`, sending nothing, when the runner has no connection or
   * has not negotiated the capability the request needs. Otherwise returns
   * `sent`, with the answer, or with `none` when the connection ended or no
   * answer came in time. With `Duration.infinity` the wait ends only on the
   * answer or on the end of the connection, which ends every wait on it.
   */
  const sendRequest = (
    id: string,
    request: Request,
    deadline: Duration.Duration,
  ): Effect.Effect<SendOutcome<Answer>> =>
    Effect.map(
      sendAndAwaitReport(
        id,
        readAnswerKey(request),
        (held) => held.ask(request),
        deadline,
        readRequiredCapability(request),
      ),
      (outcome): SendOutcome<Answer> =>
        outcome._tag === "notSent"
          ? outcome
          : {
              _tag: "sent",
              // The facts report uses its own key, never a request id, so only
              // an answer can arrive under this key.
              answer: Option.filter(
                outcome.answer,
                (reported): reported is Answer => reported._tag !== "factsReported",
              ),
            },
    );

  return {
    /** Returns the id of the runner this credential belongs to. Only the hash is stored, and the lookup needs only that. */
    admits: (credential: string): Effect.Effect<Option.Option<string>, SqlError> =>
      runners.byCredential(hashToken(credential)),

    /** Checks whether a rejected credential belonged to a retired runner, so the error can say so. */
    wasRetired: (credential: string): Effect.Effect<boolean, SqlError> =>
      runners.wasRetired(hashToken(credential)),

    /**
     * Records a runner's hello, marks it online, and makes this connection the
     * runner's current one, closing any previous connection. The map is
     * updated after the transaction commits, because a `Map` does not roll
     * back: a failed write would otherwise leave the map pointing at a
     * connection that never came online.
     *
     * Does not pass the promotion gate itself. The socket admits the hello's
     * signature, this write and the hello's answer as one unit of work, so a
     * seal is ordered either after the connection is in the map, where the
     * seal's announcement reaches it, or before the hello is answered, which
     * is then answered with the new address instead.
     */
    greeted: (
      id: string,
      connection: Connection,
      connected: Connected,
      hello: RunnerHelloRecord,
    ): Effect.Effect<void, SqlError> =>
      membership.withPermit(
        Effect.gen(function* () {
          const greetedAt = yield* withTransaction(
            sql,
            Effect.gen(function* () {
              const at = yield* nowIso;
              yield* runners.recordHello(id, hello, at);
              yield* changeConnectivity(id, "online", at);
              // The hello rewrites the version, capabilities and facts whether or
              // not the connectivity changed, so the row can change without an
              // audit entry. Announce it either way.
              yield* announce({ _tag: "record", topic: "runner", id, kind: "updated" });
              yield* announceProviderRunnerChange(id);
              // A departure a freeze held for an earlier connection is no longer
              // true. It is dropped inside the transaction, so that it is ordered
              // with `recordHeldDepartures`, and after the writes, so that a
              // write that fails leaves it held.
              heldDepartures.delete(id);
              // Likewise a folder report held for an earlier connection: the hello
              // cleared the list, and the new connection reports its own.
              heldFolderProblems.delete(id);
              // And a facts report: the hello recorded the new connection's facts.
              heldFacts.delete(id);
              return Date.parse(at);
            }),
          );
          const previous = reachable.get(id);
          reachable.set(id, {
            connection,
            ...connected,
            capabilities: hello.negotiatedCapabilities,
            greetedAt,
            pending: new Map(),
            reported: false,
          });
          if (previous !== undefined) {
            // The replaced connection will send nothing more, and its map entry
            // is gone, so its waiting callers are released now.
            abandon(previous);
            previous.close(GOING_AWAY_CLOSE_CODE, DISPLACED_CLOSE_REASON);
          }
        }),
      ),

    /**
     * Announces that a runner has connected, after the controller's hello was
     * sent. The runner drops every frame that arrives before that hello, so an
     * earlier announcement could get its first request dropped.
     */
    arrived: (id: string): Effect.Effect<void> => PubSub.publish(arrivals, id).pipe(Effect.asVoid),

    /**
     * A stream of the ids of runners that have just connected. This service
     * does not decide what to do about an arrival; subscribers do.
     */
    arrivals: Stream.fromPubSub(arrivals),

    /**
     * Closes the runner's connection, if it has one, with the "retired" close
     * code. Retiring revokes the credential, so this closes the live socket as
     * soon as the retirement is committed.
     */
    hangUp: (id: string): Effect.Effect<void> =>
      Effect.sync(() => {
        reachable.get(id)?.close(RETIRED_CLOSE_CODE, RETIRED_CLOSE_REASON);
      }),

    /**
     * Asks the runner to report its facts now and waits for the report, which
     * arrives through `reportedFacts`. Returns `false` when the runner has no
     * connection, the connection ended first, or nothing came back in time.
     */
    refreshedFacts: (id: string): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        const deadline = yield* RunnerFactsDeadline;
        // Every call sends a request: another caller's wait does not prove a
        // request is still in flight, and skipping it could make the button
        // do nothing.
        const answer = yield* askAndAwaitReport(
          id,
          FACTS_KEY,
          (held) => held.askForFacts,
          deadline,
        );
        return Option.isSome(answer);
      }),

    /**
     * Sends a request to the runner and waits for its answer, up to
     * `deadline`. Returns `none` when the runner has no connection, the
     * connection ended, or no answer came in time. With
     * `Duration.infinity` the wait ends only on the answer or on the end of
     * the connection, which ends every wait on it. A caller that must tell a
     * request that was never sent from one that went unanswered uses
     * `sendRequest`.
     */
    asked: (
      id: string,
      request: Request,
      deadline: Duration.Duration,
    ): Effect.Effect<Option.Option<Answer>> =>
      Effect.map(sendRequest(id, request, deadline), (outcome) =>
        outcome._tag === "sent" ? outcome.answer : Option.none(),
      ),

    sendRequest,

    /**
     * Sends a frame that carries an input and waits for the runner's answer
     * to that input, up to `deadline`. Returns `notSent`, sending nothing,
     * when the runner has no connection, so the caller can undo the claim it
     * made for this send. Otherwise returns `sent`, with the answer, or with
     * `none` when the connection ended or no answer came in time. With
     * `Duration.infinity` the wait ends only on the answer or on the end of
     * the connection, which ends every wait on it.
     */
    sendFrameCarryingInput: (
      id: string,
      frame: FrameCarryingInput,
      deadline: Duration.Duration,
    ): Effect.Effect<SendOutcome<SessionInputResult>> =>
      Effect.map(
        sendAndAwaitReport(id, frame.requestId, (held) => held.ask(frame), deadline),
        (outcome) =>
          outcome._tag === "notSent"
            ? outcome
            : {
                _tag: "sent",
                // The request id is the input's id, and every send of the
                // input uses it. So whatever arrives under it answers this
                // input, though possibly an earlier send of it.
                answer: Option.filter(
                  outcome.answer,
                  (reported): reported is SessionInputResult =>
                    reported._tag === "sessionInputResult",
                ),
              },
      ),

    /**
     * Passes a runner's answer to the callers waiting for it. An answer with
     * an id nobody sent, or from a replaced connection, is dropped: either
     * would let a runner write something it was not asked for.
     */
    reportedAnswer: (id: string, connection: Connection, answer: Answer): Effect.Effect<void> =>
      Effect.sync(() => {
        const held = reachable.get(id);
        if (held?.connection !== connection) return;
        wakeWaiters(held, readAnswerKey(answer), answer);
      }),

    /**
     * Checks whether this runner has an open connection right now. For a
     * caller deciding whether to start work only a connected runner can
     * finish, or whether to commit a change that a frame will then carry to
     * the runner. A caller with nothing to commit first finds out by trying:
     * `tell` and `sendFrameCarryingInput` both report a missing connection.
     */
    holdsConnection: (id: string): Effect.Effect<boolean> => Effect.sync(() => reachable.has(id)),

    /**
     * Sends one frame to a runner, without waiting for an answer, and returns
     * whether it was sent. Returns `false`, sending nothing, when the runner
     * has no connection. A frame the runner answers goes through `asked` or
     * `sendFrameCarryingInput` instead, which also wait for the answer.
     */
    tell: (id: string, frame: ControllerToRunner): Effect.Effect<boolean> =>
      Effect.suspend(() => {
        const held = reachable.get(id);
        if (held === undefined) return Effect.succeed(false);
        if (
          ((frame._tag === "workspaceProvision" && requiresWorkspaceLifecycle(frame)) ||
            frame._tag === "workspaceDispose" ||
            frame._tag === "workspaceDetach") &&
          !supportsWorkspaceLifecycle(held.capabilities)
        )
          return Effect.as(
            publish(id, held.connection, {
              _tag: "workspaceReported",
              runnerId: id,
              report: {
                _tag: "workspaceReport",
                workspaceId: frame.workspaceId,
                ...(frame._tag === "workspaceProvision" || frame.requestId === undefined
                  ? {}
                  : { requestId: frame.requestId }),
                status: "failed",
                message:
                  "This runner does not support the requested workspace lifecycle operation. Upgrade and reconnect the runner before retrying.",
              },
            }),
            false,
          );
        return Effect.as(held.ask(frame), true);
      }),

    /**
     * Sends one frame to every runner that has an open connection. A runner
     * with no connection is skipped. Used to announce a new controller
     * address during promotion.
     */
    tellConnectedRunners: (frame: ControllerToRunner): Effect.Effect<void> =>
      Effect.forEach([...reachable.keys()], (id) =>
        Effect.suspend(() => {
          const held = reachable.get(id);
          return held === undefined ? Effect.void : held.ask(frame);
        }),
      ).pipe(Effect.asVoid),

    /**
     * Adds a runner's session frame to the session queue. A frame from a
     * replaced connection is dropped: an old connection must not overwrite the
     * session state the current one reports.
     */
    reportedSession: (
      id: string,
      connection: Connection,
      frame: SessionTraffic["frame"],
    ): Effect.Effect<void> =>
      Effect.suspend(() =>
        reachable.get(id)?.connection === connection
          ? Effect.asVoid(Queue.offer(sessions, { runnerId: id, connection, frame }))
          : Effect.void,
      ),

    /** A stream of every session frame runners sent, in arrival order. */
    sessionTraffic: Stream.fromQueue(sessions),

    /**
     * Publishes a runner's workspace report. The controller daemon decides
     * what it means for the workspace row and for the sessions waiting on it.
     */
    reportedWorkspace: (
      id: string,
      connection: Connection,
      report: WorkspaceReport,
    ): Effect.Effect<void> =>
      publish(id, connection, { _tag: "workspaceReported", runnerId: id, report }),

    /**
     * Publishes a runner's disk usage report. The controller daemon stores it,
     * because the entries belong to workspaces and the totals to the runner,
     * and this domain knows nothing of workspaces.
     */
    reportedDiskUsage: (
      id: string,
      connection: Connection,
      diskUsage: RunnerDiskUsageReport,
    ): Effect.Effect<void> =>
      publish(id, connection, { _tag: "diskUsageReported", runnerId: id, diskUsage }),

    /**
     * Publishes a runner's request for the credential git needs. The answer
     * is a frame back to the runner, which the controller daemon sends, so the
     * request is published rather than answered here.
     */
    requestedCredential: (
      id: string,
      connection: Connection,
      request: CredentialRequest,
    ): Effect.Effect<void> =>
      publish(id, connection, { _tag: "credentialRequested", runnerId: id, request }),

    /**
     * Publishes a runner's request for a session's GitHub token. Like a
     * credential request, the answer is a frame the controller daemon sends,
     * so the request is published rather than answered here.
     */
    requestedGithubToken: (
      id: string,
      connection: Connection,
      request: GithubTokenRequest,
    ): Effect.Effect<void> =>
      publish(id, connection, { _tag: "githubTokenRequested", runnerId: id, request }),

    /**
     * Publishes how one of a runner's workspace steps ended. The runs domain
     * records it, through the controller daemon.
     */
    reportedWorkspaceStep: (
      id: string,
      connection: Connection,
      result: WorkspaceStepResult,
    ): Effect.Effect<void> =>
      publish(id, connection, { _tag: "workspaceStepReported", runnerId: id, result }),

    /**
     * Publishes the workspace steps a runner says it is running, sent when it
     * connects. The controller daemon stops each one whose record has ended.
     */
    reportedWorkspaceSteps: (
      id: string,
      connection: Connection,
      report: WorkspaceStepsReport,
    ): Effect.Effect<void> =>
      publish(id, connection, { _tag: "workspaceStepsReported", runnerId: id, report }),

    /**
     * Publishes that a device login on a runner ended. The controller daemon
     * probes the Provider Account again, and the probe says whether the login worked.
     */
    reportedLoginEnded: (
      id: string,
      connection: Connection,
      ended: LoginEnded,
    ): Effect.Effect<void> => publish(id, connection, { _tag: "loginEnded", runnerId: id, ended }),

    /**
     * Publishes that this runner may now have room for work, for example
     * because its cap was raised, it was undrained, it is no longer reserved,
     * or its watermark was lowered below its free disk. This domain does not know whether any session or run is
     * waiting for that room.
     */
    placementsChanged: (id: string): Effect.Effect<void> =>
      Effect.asVoid(Queue.offer(fleet, { _tag: "placementsChanged", runnerId: id })),

    /** A stream of every fleet event another domain acts on. */
    fleetTraffic: Stream.fromQueue(fleet),

    /**
     * Checks whether this runner's current connection has had a sessions
     * report applied yet. Returns `false` for a runner with no connection.
     */
    hasReportedSessions: (id: string): Effect.Effect<boolean> =>
      Effect.sync(() => reachable.get(id)?.reported ?? false),

    /**
     * Marks this connection as caught up, once its sessions report has been
     * applied. Ignored for a replaced connection: a report from an old
     * connection says nothing about whether the current one has caught up.
     */
    markSessionsReported: (id: string, connection: Connection): Effect.Effect<void> =>
      Effect.sync(() => {
        const held = reachable.get(id);
        if (held?.connection === connection) held.reported = true;
      }),

    /**
     * Records a pong as the runner's last-seen time. A pong on a replaced
     * connection still counts, because it still shows the runner is up. Once
     * the current connection has lasted `STABLE_CONNECTION`, the pong also
     * ends the runner's spell of lost connections. A pong comes every few
     * seconds, so this needs no timer of its own.
     *
     * Skipped while a promotion freezes the controller, and once it is
     * sealed. The socket keeps its own silence clock in memory, so a skipped
     * write does not make the runner look silent, and the next pong after a
     * thaw records the time again.
     */
    answered: (id: string): Effect.Effect<void, SqlError> =>
      promotion.runIfServing(
        withTransaction(
          sql,
          Effect.flatMap(nowIso, (at) => {
            const current = reachable.get(id);
            const stable =
              current !== undefined &&
              Date.parse(at) - current.greetedAt >= Duration.toMillis(STABLE_CONNECTION);
            return runners.touch(id, at, stable);
          }),
        ),
      ),

    /**
     * Stores a runner's facts report and wakes the callers of
     * `refreshedFacts`. A report from a replaced connection is ignored, so an
     * old connection cannot overwrite the current one's facts. A report that
     * changes which harnesses the runner has also publishes `harnessesChanged`;
     * one that changes nothing about harnesses publishes nothing.
     *
     * While a promotion freezes the controller, the report is held in memory
     * and written by `recordHeldFacts` when the controller serves again,
     * because the runner sends its facts only with a hello, when they change,
     * and when asked, so a skipped report could leave the stored facts stale
     * for an hour. A caller of `refreshedFacts` is woken by that write, or
     * gets `false` at its deadline. Once sealed, it is never written: the
     * runner sends its facts with its hello to the new machine.
     */
    reportedFacts: (
      id: string,
      connection: Connection,
      facts: RunnerFacts,
    ): Effect.Effect<void, SqlError> =>
      Effect.suspend(() => {
        // A connection the runner has replaced is refused before it is held:
        // its entry would take the place of the current connection's.
        if (reachable.get(id)?.connection !== connection) return Effect.void;
        // Held before the phase is checked, so a thaw that lands in between
        // finds it.
        heldFacts.set(id, { connection, facts });
        return recordHeldFacts;
      }),

    recordHeldFacts,

    /**
     * Stores the folders a runner reports it could not remove, as the
     * runner's folder problems, and announces the runner only when the list
     * changed. A report from a replaced connection is ignored, so an old
     * connection cannot overwrite the current one's list.
     *
     * While a promotion freezes the controller, the report is held in memory
     * and written by `recordHeldFolderProblems` when the controller serves
     * again, because the runner sends its list only when it changes and after a
     * hello, so a skipped report would otherwise never be sent again. Once
     * sealed, it is never written.
     */
    reportedFolderProblems: (
      id: string,
      connection: Connection,
      problems: ReadonlyArray<FolderProblem>,
    ): Effect.Effect<void, SqlError> =>
      Effect.suspend(() => {
        // A connection the runner has replaced is refused before it is held:
        // its entry would take the place of the current connection's.
        if (reachable.get(id)?.connection !== connection) return Effect.void;
        // Held before the phase is checked, so a thaw that lands in between
        // finds it.
        heldFolderProblems.set(id, { connection, problems });
        return recordHeldFolderProblems;
      }),

    recordHeldFolderProblems,

    /**
     * Stores a runner's Runner Metrics as the runner's latest report, and
     * adds them to the runner's history of Runner Metrics. An audit entry is
     * written only when the runner starts or stops accepting placements,
     * because that is what placement acts on.
     *
     * Every routine report writes its history row, and announces the runner
     * on the `runnerMetrics` live topic once the write commits. It does not
     * publish on the `runner` topic: a routine report changes no Runner
     * record that a screen lists, and every client holding a runner read
     * would read it again once a minute per runner.
     *
     * Skipped while a promotion freezes the controller, and once it is
     * sealed, so a frozen controller writes no history and pushes nothing.
     * The runner reports its metrics every minute, and each report is
     * compared with the stored one, so the first report after a thaw
     * records any change the skipped ones carried. The history keeps a gap
     * for the minutes that were skipped.
     */
    reportedMetrics: (
      id: string,
      connection: Connection,
      metrics: RunnerMetrics,
    ): Effect.Effect<void, SqlError> =>
      promotion.runIfServing(
        Effect.gen(function* () {
          const freed = yield* withTransaction(
            sql,
            Effect.gen(function* () {
              if (reachable.get(id)?.connection !== connection) return false;
              const at = yield* nowIso;
              const result = yield* runners.recordMetrics(id, metrics, at);
              yield* runnerMetrics.record(id, metrics, at);
              if (!result.crossed) return false;
              yield* audit.append({
                kind: "runner.placementsChanged",
                actor: SYSTEM_ACTOR,
                record: { topic: "runner", id },
                payload: { runnerId: id, acceptingPlacements: result.accepting },
                at,
              });
              return result.accepting;
            }),
          );
          // Placement reads the disk space only to compare it with the
          // watermark. So only a report that brings the runner back above the
          // watermark gives it room for work. Publishing every routine report
          // would wake every run waiting for a runner once a minute per runner.
          // Published after the write, so whoever acts on it reads the new disk
          // space rather than the old value.
          if (freed) yield* publish(id, connection, { _tag: "placementsChanged", runnerId: id });
        }),
      ),

    /**
     * Records that a connection ended: removes it from the map, releases
     * everyone waiting on it, and sets the runner `offline` or `unreachable`.
     * The connection passes the departure, because only it knows whether a
     * `goodbye` arrived. A connection that was already replaced changes
     * nothing. Fails when the write fails.
     *
     * The map is updated at once, so nothing is sent to a closed connection.
     * The departure is then held, and written by `recordHeldDepartures`:
     *
     * - while serving, at once;
     * - while frozen, when the controller daemon calls `recordHeldDepartures`
     *   after the thaw. The socket's finalizer, which cannot be interrupted,
     *   never waits for the freeze;
     * - once sealed, never: the runner follows the forwarding pointer.
     */
    ended: (
      id: string,
      connection: Connection,
      departure: Departure,
    ): Effect.Effect<void, SqlError> =>
      Effect.suspend(() => {
        const held = reachable.get(id);
        if (held?.connection !== connection) return Effect.void;
        reachable.delete(id);
        // The connection has closed, whether or not the row can be moved off
        // online now, so everyone waiting on it is released now rather than
        // at their own deadline.
        abandon(held);
        // Held before the phase is checked, so a thaw that lands in between
        // finds it.
        heldDepartures.set(id, { connection, departure });
        return recordHeldDepartures;
      }),

    recordHeldDepartures,

    /**
     * Raises one `core.runner-unreachable` notification for each runner that
     * is unreachable and was last seen at or before `cutoff`, unless one was
     * already raised about it since its spell of lost connections began. A
     * runner that drops and comes back within the grace the caller's cutoff
     * allows raises nothing. One that stays away raises one notification
     * however long it stays away. One whose connection flaps raises one for
     * the whole spell, and one more only the next time it is lost after a
     * connection that lasted `STABLE_CONNECTION`.
     *
     * A runner with no spell recorded, unreachable since before the spell
     * was stored, counts from when it was last seen, as before.
     */
    reportUnreachableRunners: (cutoff: string): Effect.Effect<void, SqlError> =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          for (const runner of yield* runners.listUnreachableSeenBefore(cutoff)) {
            yield* notifier.createCoreNotification(
              {
                kind: "core.runner-unreachable",
                title: `Runner ${runner.name} is unreachable`,
                body: "Its connection dropped without a goodbye, and it has not reconnected. Work placed on it waits until it does.",
                subject: [{ kind: "runner", id: runner.id }],
              },
              { unlessRaised: { since: runner.unstableSince ?? runner.lastSeenAt } },
            );
          }
        }),
      ),

    /**
     * Marks every runner still `online` as `unreachable`, at boot. No
     * connection survives the process that held it, and only a connection
     * moves its runner off `online`. Without this, a controller that was
     * killed rather than shut down would show the fleet as online forever.
     */
    strandedByTheLastRun: promotion.runIfServing(
      // Skipped on a controller that boots sealed. It serves no runner, and
      // its rows are the copy the new machine took, which writes the same
      // correction on its own boot.
      withTransaction(
        sql,
        Effect.gen(function* () {
          const at = yield* nowIso;
          for (const id of yield* runners.connected())
            yield* changeConnectivity(id, "unreachable", at);
        }),
      ),
    ),
  };
});

export class RunnerConnections extends Context.Service<
  RunnerConnections,
  Effect.Success<typeof make>
>()("hercule/controller/runners/RunnerConnections") {}

export const RunnerConnectionsLayer: Layer.Layer<
  RunnerConnections,
  never,
  SqlClient.SqlClient | AuditLog | Notifier | PromotionState | RunnerMetricsService
> = Layer.effect(RunnerConnections)(make);

/**
 * The runner socket. A runner is its own HTTP client, so unlike a browser it
 * can send a credential with the handshake. The credential is checked before
 * the upgrade, and is accepted nowhere else in Hercule.
 *
 * The controller proves its identity too: `greet` signs the runner's nonce
 * together with the runner's id. `encodeChallengeBytes` in `@hercule/protocol`
 * explains why both are signed.
 *
 * Liveness uses a protocol frame, never a WebSocket control frame: Bun answers
 * a control ping inside the runtime, which would only prove the machine is up,
 * not the runner process.
 *
 * The receive loop is awaited inline in the handler. Forking it before
 * returning the response would end it with the request scope, and the server
 * would receive nothing.
 */
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import { createInternalError, createUnauthenticatedError } from "@hercule/contract";
import {
  AGENT_STEPS_CAPABILITY,
  ARCHIVED_SESSION_FILES_CAPABILITY,
  ATTACHMENTS_CAPABILITY,
  DISK_USAGE_CAPABILITY,
  FILE_DIFFS_CAPABILITY,
  FILES_EDITED_CAPABILITY,
  FOLDER_PROBLEMS_CAPABILITY,
  GITHUB_TOKEN_CAPABILITY,
  MCP_SERVERS_CAPABILITY,
  REPOSITORY_SKILLS_CAPABILITY,
  BRANCH_LIST_CAPABILITY,
  SKILLS_CAPABILITY,
  TEXT_GENERATION_CAPABILITY,
  WORKSPACE_LIFECYCLE_CAPABILITY,
  ControllerToRunner,
  GOING_AWAY_CLOSE_CODE,
  PeerVersion,
  PROTOCOL_VERSION,
  RunnerFactsRequest,
  RunnerToController,
  LOGIN_ENDED_CAPABILITY,
  buildForkCapability,
  buildMcpServersCapability,
  buildWorkspaceActionCapability,
  encodeChallengeBytes,
  type ControllerHello,
  type RunnerHello,
} from "@hercule/protocol";
import { readBearerToken } from "../http/bearer";
import { ListenerDrain } from "../http/drain";
import { buildErrorResponse } from "../http/envelope";
import { ControllerIdentity } from "../identity";
import { PluginHost, WORKSPACE_ACTION_IDS } from "../plugins";
import { buildForwardingPointer, PromotionState } from "../promotion";
import { mintConnection, RunnerConnections, type Connection, type Departure } from "./connections";

const RUNNER_SOCKET_PATH = "/api/v1/runners/socket";

export const RUNNER_PING_INTERVAL: Duration.Duration = Duration.seconds(15);

/** Four missed intervals: one lost pong is a hiccup, four in a row means the runner is gone. */
export const RUNNER_SILENCE_LIMIT: Duration.Duration = Duration.seconds(60);

/** The ping interval and silence limit. Tests pass shorter values they can wait for. */
export interface RunnerPings {
  readonly interval: Duration.Duration;
  readonly silence: Duration.Duration;
}

export const RunnerPingSchedule = Context.Reference<RunnerPings>(
  "hercule/controller/runners/RunnerPingSchedule",
  {
    defaultValue: (): RunnerPings => ({
      interval: RUNNER_PING_INTERVAL,
      silence: RUNNER_SILENCE_LIMIT,
    }),
  },
);

const NO_CREDENTIAL = "the runner socket needs a runner's credential";

/**
 * A retired runner is told so, because its operator can act on it by joining
 * the runner again. Every other rejected credential gets the same message,
 * because telling apart a credential never created and one from another
 * controller would help someone probing for valid credentials.
 */
const UNKNOWN_CREDENTIAL = "unknown credential";

const RETIRED = "this runner was retired; run `hercule runner join` to join the fleet again";

/**
 * The capabilities this controller offers at hello:
 *
 * - one for each workspace action in its catalog, derived from the catalog so
 *   the two never disagree. The negotiated list then holds the workspace
 *   actions the runner implements and this controller knows, which is what run
 *   pinning checks.
 * - `LOGIN_ENDED_CAPABILITY`: this controller reads the `loginEnded` frame.
 * - `AGENT_STEPS_CAPABILITY`: this controller sends a step key on a turn's
 *   input and asks for an agent step's result. Run pinning places a run with
 *   an agent step only on a runner that negotiated it.
 * - `WORKSPACE_LIFECYCLE_CAPABILITY`: this controller attaches workspaces to
 *   selected repositories and disposes of them safely, and only on a runner
 *   that negotiated it.
 * - `ATTACHMENTS_CAPABILITY`: this controller sends images on a turn's input,
 *   and refuses input with images for a runner that did not negotiate it.
 * - `TEXT_GENERATION_CAPABILITY`: this controller sends text generations, and
 *   only to a runner that negotiated it.
 * - `FILES_EDITED_CAPABILITY`: this controller reads the `filesEdited` frame.
 *   A runner sends it only to a controller that lists this.
 * - `GITHUB_TOKEN_CAPABILITY`: this controller answers `githubTokenRequest`
 *   with a fresh token for the session's GitHub Connection. A runner sends it
 *   only to a controller that lists this.
 * - `SKILLS_CAPABILITY`: this controller names a session's library skills on
 *   its start frame, and serves their archives to runners. A runner that did
 *   not negotiate it gets the start without them, and the session's transcript
 *   says why.
 * - `REPOSITORY_SKILLS_CAPABILITY`: this controller asks a runner to list the
 *   skills in a workspace's checkouts, and only a runner that negotiated it.
 * - `BRANCH_LIST_CAPABILITY`: this controller asks a runner to list the
 *   branches of a main workspace, and only a runner that negotiated it.
 * - `ARCHIVED_SESSION_FILES_CAPABILITY`: this controller lists the archived
 *   sessions of a workspace it asks a runner to remove, so the runner deletes
 *   their harness files too. A runner that did not negotiate it gets the
 *   removal without the list, and the workspace gets a warning saying so.
 * - `DISK_USAGE_CAPABILITY`: this controller reads the `diskUsageReport` frame.
 *   A runner sends it only to a controller that lists this.
 * - `FOLDER_PROBLEMS_CAPABILITY`: this controller reads the `folderProblemsReport`
 *   frame. A runner sends it only to a controller that lists this.
 * - `FILE_DIFFS_CAPABILITY`: this controller asks a runner for several files'
 *   diffs in one frame, and only a runner that negotiated it. A runner that
 *   did not gets one frame per file.
 * - one MCP Servers capability for each harness a plugin registered
 *   (`buildMcpServersCapability`): this controller adds the MCP Gateway entry
 *   to the start frame's `SessionSpec.mcpServers` of a session of that
 *   harness, and only for a runner that negotiated it. A runner that did not
 *   gets the start without the entry, and every MCP Server in the session's
 *   list is left out with the reason `runner-too-old`. These are built per
 *   connection, from the harnesses registered at that time.
 * - `MCP_SERVERS_CAPABILITY`, the retired plain form, which a runner of the
 *   first MCP Gateway build negotiates (see `readMcpServersHarnessIds`).
 * - one fork capability for each harness a plugin registered
 *   (`buildForkCapability`): this controller places a fork of a session of
 *   that harness only on a runner that negotiated it (see
 *   `readForkHarnessIds`), and refuses it with an upgrade message otherwise.
 *   Built per connection, like the MCP Servers capabilities.
 */
const FIXED_CAPABILITIES: ReadonlyArray<string> = [
  ...[...WORKSPACE_ACTION_IDS].map(buildWorkspaceActionCapability),
  LOGIN_ENDED_CAPABILITY,
  AGENT_STEPS_CAPABILITY,
  WORKSPACE_LIFECYCLE_CAPABILITY,
  ATTACHMENTS_CAPABILITY,
  TEXT_GENERATION_CAPABILITY,
  FILES_EDITED_CAPABILITY,
  GITHUB_TOKEN_CAPABILITY,
  SKILLS_CAPABILITY,
  REPOSITORY_SKILLS_CAPABILITY,
  BRANCH_LIST_CAPABILITY,
  ARCHIVED_SESSION_FILES_CAPABILITY,
  DISK_USAGE_CAPABILITY,
  FOLDER_PROBLEMS_CAPABILITY,
  FILE_DIFFS_CAPABILITY,
];

const UNREADABLE = "that is not a message this controller can read";
// A WebSocket close reason holds at most 123 bytes, so this one is kept short.
const WRONG_VERSION =
  `this controller uses runner protocol version ${String(PROTOCOL_VERSION)} and the runner does ` +
  `not; upgrade the runner to a build that uses version ${String(PROTOCOL_VERSION)}`;
const GREETED_ALREADY = "this connection has already said hello";

/** The RFC 6455 protocol error close code. The other close codes used here are defined in the protocol package. */
const PROTOCOL_ERROR = 1002;

const SILENT = "this runner stopped answering";

const decodeFrame = Schema.decodeUnknownEffect(RunnerToController);
const decodePeerVersion = Schema.decodeUnknownEffect(PeerVersion);
const encodeFrame = Schema.encodeUnknownSync(ControllerToRunner);

const encodeFrameText = (message: typeof ControllerToRunner.Type): string =>
  JSON.stringify(encodeFrame(message));

const FACTS_REQUEST = encodeFrameText({ _tag: "factsRequest" } satisfies RunnerFactsRequest);

/**
 * The close codes that mean the runner, or the network under it, ended the
 * connection: 1000 (normal), 1005 (closed with no status) and 1006 (dropped
 * with no close frame). The frames received before such a close are still
 * valid and are handled. Any other code is one the controller itself sent, or
 * a violation (1002, 1008, 1009), and the frames still queued are dropped.
 */
const RUNNER_ENDED_CLOSE_CODES: ReadonlySet<number> = new Set([1000, 1005, 1006]);

/**
 * How long the controller handles the frames still queued when a greeted
 * runner's connection closes, before it gives the rest up. The frames are
 * small writes and queue offers, and none waits for a promotion thaw, so a
 * drain takes milliseconds. Five seconds is far more than that, and short
 * enough that a stuck write does not keep a dead connection looking online.
 */
const QUEUED_FRAMES_DEADLINE = Duration.seconds(5);

/**
 * The close codes of a connection that ended on purpose, so it is not an
 * error: 1000 (normal), 1001 (going away) and 1005 (closed with no status
 * code). A runner that stops sends 1000. A client that closes without naming a
 * code, as a browser's `close()` does, arrives as 1005. 1001 is what an end
 * sends when it is leaving, and the controller itself sends it when it closes
 * a connection that a newer one displaced or that went silent. Every other code
 * is a fault: 1006 means the connection dropped with no close frame, and the
 * rest are refusals.
 */
const NORMAL_CLOSE_CODES: ReadonlySet<number> = new Set([1000, 1001, 1005]);

/**
 * Checks whether the connection ended with a close that is not an error. Takes
 * any error, because the receive loop can also fail with a database error.
 */
const endedNormally = (error: unknown): boolean =>
  Socket.isSocketError(error) &&
  error.reason._tag === "SocketCloseError" &&
  NORMAL_CLOSE_CODES.has(error.reason.code);

/** Checks whether the runner or the network ended the connection, as opposed to the controller. */
const endedByRunnerOrNetwork = (error: Socket.SocketError): boolean =>
  error.reason._tag === "SocketCloseError" && RUNNER_ENDED_CLOSE_CODES.has(error.reason.code);

/** Returns the capabilities both sides offer, which are the only ones either may use. */
const negotiateCapabilities = (
  mine: ReadonlyArray<string>,
  theirs: ReadonlyArray<string>,
): ReadonlyArray<string> => mine.filter((capability) => theirs.includes(capability));

/**
 * Serves one runner connection until it closes: answers the hello, handles
 * every frame, sends pings, and records the runner as gone at the end.
 *
 * `mine` identifies this connection, so what it writes as it closes is dropped
 * if the runner has already connected again. `departure` stays `unreachable`
 * unless a `goodbye` frame marks a planned shutdown.
 */
const holdConnection = (runnerId: string, socket: Socket.Socket) =>
  Effect.gen(function* () {
    const connections = yield* RunnerConnections;
    const identity = yield* ControllerIdentity;
    const promotion = yield* PromotionState;
    const pings = yield* RunnerPingSchedule;
    const host = yield* PluginHost;
    const { write } = yield* socket.writer;

    const mine: Connection = mintConnection();
    let greeted = false;
    let departure: Departure = "unreachable";
    let lastHeard = yield* Clock.currentTimeMillis;

    /** Resolves with the close event the service asked this connection to close with. */
    const asked = Deferred.makeUnsafe<Socket.CloseEvent>();

    const closeWithProtocolError = (reason: string) =>
      write(new Socket.CloseEvent(PROTOCOL_ERROR, reason));

    /**
     * Answers the runner's hello, as one unit of work the promotion gate
     * admits. Only the hello is counted, never the connection's lifetime,
     * so a freeze does not wait for a socket that stays open for days.
     *
     * - While serving, it signs the nonce, puts the connection in the map,
     *   marks the runner online and answers with the controller's hello. A
     *   seal waits until this has finished, so the seal's announcement then
     *   reaches the connection.
     * - While frozen, it waits for the freeze to end. The other frames wait
     *   behind it, but before the hello they are ignored anyway.
     * - Once sealed, it answers with the new address instead.
     *
     * Deciding the answer from the phase and then registering the connection
     * as two separate steps left a gap: a runner whose hello was being signed
     * when the controller sealed missed the announcement, then got a normal
     * hello and stayed connected to a controller that no longer serves.
     */
    const greet = (hello: RunnerHello) =>
      promotion.whenServingOr(
        Effect.gen(function* () {
          const controller = yield* identity.readOrDie;
          const capabilities = [
            ...FIXED_CAPABILITIES,
            MCP_SERVERS_CAPABILITY,
            ...(yield* host.harnesses()).flatMap((harness) => [
              buildMcpServersCapability(harness.id),
              buildForkCapability(harness.id),
            ]),
          ];
          const signature = yield* identity.sign(encodeChallengeBytes(runnerId, hello.nonce));
          const answer: ControllerHello = {
            _tag: "controllerHello",
            protocolVersion: PROTOCOL_VERSION,
            capabilities,
            identityId: controller.id,
            publicKey: Buffer.from(controller.publicKey).toString("base64"),
            nonce: hello.nonce,
            signature: Buffer.from(signature).toString("base64"),
          };
          // Before the hello is answered, so a runner that receives the answer
          // already reads as online in the fleet.
          yield* connections.greeted(
            runnerId,
            mine,
            {
              close: (code, reason) => {
                Deferred.doneUnsafe(asked, Exit.succeed(new Socket.CloseEvent(code, reason)));
              },
              // A failed write means the connection is closing. The operation
              // waiting for the answer then fails when its deadline passes.
              askForFacts: Effect.ignore(write(FACTS_REQUEST)),
              ask: (request) => Effect.ignore(write(encodeFrameText(request))),
            },
            {
              binaryVersion: hello.binaryVersion,
              protocolVersion: hello.protocolVersion,
              negotiatedCapabilities: negotiateCapabilities(capabilities, hello.capabilities),
              facts: hello.facts,
            },
          );
          yield* write(encodeFrameText(answer));
          // Set after the answer is written, so the ping loop never sends a
          // ping ahead of it. Frames are handled one at a time, so no other
          // frame reads this in between.
          greeted = true;
          // After the answer, because the runner drops every frame that arrives
          // before the controller's hello. A probe sweep announced earlier could
          // have its first probe dropped.
          yield* connections.arrived(runnerId);
        }),
        // A sealed controller does not prove itself as a live peer: it tells
        // the runner where the live controller is, and the runner verifies
        // that pointer against the identity it already trusts.
        (seal) => write(encodeFrameText(buildForwardingPointer(seal))),
      );

    const handleFrame = (raw: string) =>
      Effect.gen(function* () {
        const parsed = yield* Effect.option(
          Effect.try({ try: () => JSON.parse(raw) as unknown, catch: () => undefined }),
        );
        if (Option.isNone(parsed)) return yield* closeWithProtocolError(UNREADABLE);
        // The version is read before the frame is decoded, because a newer
        // runner's hello does not decode here. It would otherwise be reported
        // as unreadable rather than as a version mismatch.
        const version = yield* Effect.option(decodePeerVersion(parsed.value));
        if (Option.isSome(version) && version.value.protocolVersion !== PROTOCOL_VERSION) {
          return yield* closeWithProtocolError(WRONG_VERSION);
        }
        const frame = yield* Effect.option(decodeFrame(parsed.value));
        if (Option.isNone(frame)) return yield* closeWithProtocolError(UNREADABLE);
        const message = frame.value;
        switch (message._tag) {
          case "runnerHello":
            // Without this check, a runner could make the controller sign and
            // write a reply for every frame it sends.
            if (greeted) return yield* closeWithProtocolError(GREETED_ALREADY);
            return yield* greet(message);
          case "pong":
            // The only frame that counts as a sign of life, and only after the
            // hello. Otherwise anything holding a credential could keep the
            // runner's "last seen" time current.
            if (!greeted) return;
            lastHeard = yield* Clock.currentTimeMillis;
            return yield* connections.answered(runnerId);
          case "factsReport":
            // Until the hello arrives, this connection has only shown that
            // somebody holds a credential.
            if (!greeted) return;
            return yield* connections.reportedFacts(runnerId, mine, message.facts);
          case "metricsReport":
            if (!greeted) return;
            return yield* connections.reportedMetrics(runnerId, mine, message.metrics);
          case "diskUsageReport":
            if (!greeted) return;
            return yield* connections.reportedDiskUsage(runnerId, mine, message.diskUsage);
          case "folderProblemsReport":
            if (!greeted) return;
            return yield* connections.reportedFolderProblems(runnerId, mine, message.problems);
          case "workspaceInspection":
          case "repositorySkillsInspection":
          case "branchListReport":
          case "workspaceChangesReport":
          case "workspaceFileDiffReport":
          case "workspaceFileDiffsReport":
          case "probeReport":
          case "installResult":
          case "loginUrl":
          case "loginFailed":
          case "loginResult":
          case "textGenerationReport":
          case "sessionRespondToQuestionResult":
            if (!greeted) return;
            return yield* connections.reportedAnswer(runnerId, mine, message);
          case "sessionInputResult":
            // Both an answer to the caller that sent the input, and a report
            // about the session: an input that opened a turn makes the
            // session busy, in order with the session's events.
            if (!greeted) return;
            yield* connections.reportedSession(runnerId, mine, message);
            return yield* connections.reportedAnswer(runnerId, mine, message);
          case "workspaceReport":
            // Published rather than handled, like a session event: the
            // workspaces domain interprets the report, not the socket.
            if (!greeted) return;
            return yield* connections.reportedWorkspace(runnerId, mine, message);
          case "credentialRequest":
            if (!greeted) return;
            return yield* connections.requestedCredential(runnerId, mine, message);
          case "githubTokenRequest":
            if (!greeted) return;
            return yield* connections.requestedGithubToken(runnerId, mine, message);
          case "sessionEvent":
          case "sessionsReport":
          case "filesEdited":
          case "accountUsageReported":
            // Passed on rather than handled: the sessions domain interprets
            // what a runner reports about its sessions, and this file only
            // deals with the socket.
            if (!greeted) return;
            return yield* connections.reportedSession(runnerId, mine, message);
          case "workspaceStepResult":
            // Published rather than handled: the runs domain records how a
            // step ended, not the socket.
            if (!greeted) return;
            return yield* connections.reportedWorkspaceStep(runnerId, mine, message);
          case "workspaceStepsReport":
            if (!greeted) return;
            return yield* connections.reportedWorkspaceSteps(runnerId, mine, message);
          case "loginEnded":
            if (!greeted) return;
            return yield* connections.reportedLoginEnded(runnerId, mine, message);
          case "goodbye":
            departure = "offline";
            return;
        }
        // Every frame the protocol declares is handled above. The type check
        // makes a new frame type fail to compile instead of being dropped
        // silently.
        return message satisfies never;
      });

    // Frames are handled one at a time, in arrival order, so two frames
    // arriving together never update the same variables at once.
    //
    // Reading and handling are separate fibers. The socket reports a close
    // only to the next read, so a loop that reads again after each handler
    // would not notice a close while a handler is still waiting (for example
    // a hello held by a promotion's freeze), and the handler would go on to
    // greet a runner that is gone.
    //
    // What happens to the frames still queued when the read ends:
    //
    // - Before the hello is answered, the handler is interrupted at once. It
    //   may be the hello itself, waiting for a freeze to end.
    // - After it, and when the runner or the network ended the connection,
    //   the queued frames are handled in order before the connection is
    //   recorded as ended. A leaving runner sends its last session events
    //   and its goodbye, then closes, so they are often read together with
    //   the close. Dropping them would leave those sessions looking live and
    //   record a planned shutdown as `unreachable`. Every handler after the
    //   hello only writes to the database, offers to an unbounded queue, or
    //   skips its work during a freeze, so none waits for a thaw. The wait
    //   is still bounded by `QUEUED_FRAMES_DEADLINE`, because a write to a
    //   closed socket can wait without end.
    // - After a close the controller sent, or a violation, the handler is
    //   interrupted at once.
    //
    // The queue is unbounded on purpose: only an authenticated runner can
    // send frames, and Bun's server socket cannot pause a sender, so a bound
    // here would only move the backlog into the socket's own read buffer.
    const receiveFrames = Effect.gen(function* () {
      const pull = yield* Socket.readerString(socket);
      const frames = yield* Queue.unbounded<string, Cause.Done>();
      const readFrames = Effect.forever(
        Effect.flatMap(pull, (batch) => Queue.offerAll(frames, batch)),
      );
      const handleFramesInOrder = Effect.forever(
        Effect.flatMap(Queue.take(frames), handleFrame),
      ).pipe(Effect.catchIf(Cause.isDone, () => Effect.void));
      const handling = yield* Effect.forkChild(handleFramesInOrder);

      const ending = yield* Effect.raceFirst(
        Effect.flip(readFrames),
        Effect.andThen(Fiber.join(handling), Effect.never),
      );

      if (greeted && endedByRunnerOrNetwork(ending)) {
        yield* Queue.end(frames);
        const drained = yield* Effect.timeoutOption(Fiber.join(handling), QUEUED_FRAMES_DEADLINE);
        if (Option.isNone(drained)) {
          yield* Effect.logWarning(
            `Runner ${runnerId}: its connection closed, and the frames it had sent were not all handled within ${Duration.format(QUEUED_FRAMES_DEADLINE)}. The rest were dropped.`,
          );
        }
      }
      yield* Fiber.interrupt(handling);
      return yield* Effect.fail(ending);
    });

    /**
     * Sends a ping every interval, and closes the connection when the runner
     * has been silent past the limit. It is raced against the receive loop, so
     * neither outlives the other.
     */
    const ask = Effect.gen(function* () {
      while (true) {
        yield* Effect.sleep(pings.interval);
        if ((yield* Clock.currentTimeMillis) - lastHeard > Duration.toMillis(pings.silence)) {
          return yield* write(new Socket.CloseEvent(GOING_AWAY_CLOSE_CODE, SILENT));
        }
        // The runner drops every frame that arrives before the controller's
        // hello, so a ping is sent only once the hello is answered. The
        // silence limit applies from the start, so a connection that never
        // says hello is still closed.
        if (greeted) yield* write(encodeFrameText({ _tag: "ping" }));
      }
    });

    const closeWhenAsked = Effect.flatMap(Deferred.await(asked), write);

    /**
     * Records that the connection ended. It runs as a finalizer, because a
     * runner that hangs up aborts the request, and an aborted request
     * interrupts the fiber serving it. Without the finalizer, the most
     * important write, moving the runner off `online`, would never happen.
     */
    const leave = Effect.suspend(() => connections.ended(runnerId, mine, departure));

    yield* Effect.ensuring(
      Effect.race(
        receiveFrames.pipe(
          Effect.catchIf(endedNormally, () => Effect.void),
          Effect.tapCause((cause) =>
            Effect.logError("A runner's connection ended in an error", cause),
          ),
          Effect.ignore,
        ),
        Effect.race(ask, closeWhenAsked),
      ),
      Effect.tapCause(leave, (cause) =>
        Effect.logError("A runner's row could not be moved off online", cause),
      ).pipe(Effect.ignore),
    );
  });

/**
 * The route for the runner socket. The credential is checked before the
 * upgrade, so a rejected credential gets an ordinary `401` error response.
 */
export const RunnerSocketRouteLayer = HttpRouter.add("GET", RUNNER_SOCKET_PATH, (request) =>
  Effect.gen(function* () {
    const connections = yield* RunnerConnections;
    const drain = yield* ListenerDrain;
    const credential = readBearerToken(request);
    if (credential === undefined)
      return buildErrorResponse(createUnauthenticatedError(NO_CREDENTIAL));
    // A database error is not a rejected credential. A runner told
    // `unauthenticated` would stop using a credential that is still valid.
    const admitted = yield* Effect.catch(connections.admits(credential), (error) =>
      Effect.as(Effect.logError("A runner's credential could not be resolved", error), undefined),
    );
    if (admitted === undefined)
      return buildErrorResponse(createInternalError("something went wrong"));
    if (Option.isNone(admitted)) {
      const retired = yield* Effect.catch(connections.wasRetired(credential), (error) =>
        Effect.as(Effect.logError("A rejected credential could not be looked up", error), false),
      );
      return buildErrorResponse(createUnauthenticatedError(retired ? RETIRED : UNKNOWN_CREDENTIAL));
    }

    // A controller that is stopping refuses the upgrade with a 503, and the
    // runner connects again when the controller is back.
    return yield* drain.serveSocket(request, (socket) => holdConnection(admitted.value, socket));
  }).pipe(Effect.withSpan("runner.socket")),
);

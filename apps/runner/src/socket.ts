/**
 * The runner's end of one connection to the controller. `./reconnect.ts`
 * opens a new one when it ends.
 *
 * The credential is sent in a header on the WebSocket upgrade request. The
 * runner controls its own HTTP client, so it can set that header, which a
 * browser cannot.
 *
 * A controller is a logical identity, not an address. So the runner sends a
 * fresh nonce, and the controller's hello must match all three of:
 *
 * - the pinned identity id;
 * - the pinned public key;
 * - a valid signature over the nonce and this runner's id.
 *
 * A known id alone is not enough to trust whatever key comes with it.
 */
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Socket from "effect/socket/Socket";
import { VERSION } from "@hercule/home/version";
import {
  AGENT_STEPS_CAPABILITY,
  ATTACHMENTS_CAPABILITY,
  TEXT_GENERATION_CAPABILITY,
  TEXT_GENERATION_DEADLINE_MS,
  type TextGenerationOutcome,
  type TextGenerationRequest,
  WORKSPACE_LIFECYCLE_CAPABILITY,
  ControllerToRunner,
  PeerVersion,
  PROTOCOL_VERSION,
  RETIRED_CLOSE_CODE,
  RETIRED_CLOSE_REASON,
  RunnerToController,
  FILE_DIFFS_CAPABILITY,
  FILES_EDITED_CAPABILITY,
  SKILLS_CAPABILITY,
  REPOSITORY_SKILLS_CAPABILITY,
  BRANCH_LIST_CAPABILITY,
  ARCHIVED_SESSION_FILES_CAPABILITY,
  DISK_USAGE_CAPABILITY,
  FOLDER_PROBLEMS_CAPABILITY,
  LOGIN_ENDED_CAPABILITY,
  GITHUB_TOKEN_CAPABILITY,
  MCP_SERVERS_CAPABILITY,
  buildForkCapability,
  buildMcpServersCapability,
  buildWorkspaceActionCapability,
  encodeChallengeBytes,
  type ControllerHello,
  type ForwardingPointer,
  type HarnessAccount,
  MAX_FACT_LENGTH,
  type InstallRequest,
  type LoginStart,
  type ProbeRequest,
  type ProbeResult,
  type BranchListReport,
  type BranchListRequest,
  type RepositorySkillsInspection,
  type RunnerFacts,
  MAX_MESSAGE_LENGTH,
  MAX_WORKSPACE_STEPS,
  type WorkspaceReport,
} from "@hercule/protocol";
import type { AttachmentCache, AttachmentUploader } from "./attachments";
import type { CredentialRelay, GithubTokenCopies } from "./credentials";
import type { DiskMeasurements } from "./disk-usage";
import type { FileClock } from "./edit-marks";
import {
  fitRepositorySkillsInspection,
  fitWorkspaceChangesReport,
  fitWorkspaceFileDiffReport,
  fitWorkspaceFileDiffsReport,
} from "./frame-size";
import { refreshFacts } from "./probe";
import type { ControllerMove } from "./repoint";
import { describeCause } from "./report";
import {
  adapters,
  findAdapter,
  describeMissingAdapter,
  buildFailedProbe,
  limitProbeModels,
  type InstallOutcome,
  type HarnessAdapter,
  type HarnessRunnerContext,
} from "./harnesses";
import { createHarnessHome } from "./harnesses/account";
import type { LoginAnswer, Logins } from "./harnesses/login";
import { makeTextGenerator } from "./text-generation";
import type { SessionLanes, Supervising } from "./sessions";
import {
  inspectRepositorySkills,
  previewRepositorySkills,
  type SessionSkillsFolders,
} from "./skills";
import { reportMetrics, type DiskAndMemory } from "./metrics";
import type { FolderProblems } from "./folder-problems";
import type { RecordedFolders } from "./recorded-folders";
import { WORKSPACE_ACTION_IDS } from "./workspace-actions";
import type { WorkspaceSteps } from "./workspace-steps";
import {
  DIFF_READ_DEADLINE,
  MAX_DIFF_READS,
  MAX_FAILURE_BYTES,
  cutToBytes,
  describeReadFailure,
  type Workspaces,
} from "./workspaces";

const SOCKET_PATH = "/api/v1/runners/socket";

const NONCE_BYTES = 16;

/**
 * The capabilities this runner offers at hello:
 *
 * - one for each workspace action its build implements. The controller pins a
 *   run only to a runner that lists every workspace action in the run's plan.
 * - `LOGIN_ENDED_CAPABILITY`: this runner reports the end of a device login.
 * - `GITHUB_TOKEN_CAPABILITY`: this runner asks for a session's GitHub token
 *   when its copy has gone stale.
 * - `AGENT_STEPS_CAPABILITY`: this runner runs an agent step's turn, sends
 *   how it ended, and answers a start sent again for the step.
 * - `ATTACHMENTS_CAPABILITY`: this runner fetches the images an input refers
 *   to and gives them to the harness.
 * - `TEXT_GENERATION_CAPABILITY`: this runner answers a text generation.
 * - `SKILLS_CAPABILITY`: this runner fetches the skills a start names and
 *   gives them to the session.
 * - `REPOSITORY_SKILLS_CAPABILITY`: this runner lists the skills in the
 *   checkouts of a workspace.
 * - `BRANCH_LIST_CAPABILITY`: this runner lists the branches of a main
 *   workspace when the controller asks.
 * - `ARCHIVED_SESSION_FILES_CAPABILITY`: this runner deletes the harness
 *   files of the archived sessions a workspace dispose lists.
 * - `DISK_USAGE_CAPABILITY`: this runner measures the disk usage of its
 *   workspaces, repository caches and Harness Homes, and sends it in a
 *   `DiskUsageReport`.
 * - `FILE_DIFFS_CAPABILITY`: this runner reads several files' diffs in one
 *   `workspaceFileDiffsRequest`.
 * - `FOLDER_PROBLEMS_CAPABILITY`: this runner reports the folders it could
 *   not remove, in a `FolderProblemsReport`. The controller keeps the list it
 *   reports only from a runner that lists it.
 * - one for each harness whose adapter hands the MCP Gateway entry of a start
 *   frame (`SessionSpec.mcpServers`) to its harness.
 * - `MCP_SERVERS_CAPABILITY`, the retired plain form, so a controller of the
 *   first MCP Gateway build still gives Claude Code the entry.
 * - one for each harness it carries, saying it can fork that harness's
 *   sessions (`buildForkCapability`). Every adapter of this build forks a
 *   harness whose plugin declares fork, and the controller refuses a fork of
 *   any other before it asks a runner.
 */
const CAPABILITIES: ReadonlyArray<string> = [
  ...WORKSPACE_ACTION_IDS.map(buildWorkspaceActionCapability),
  LOGIN_ENDED_CAPABILITY,
  GITHUB_TOKEN_CAPABILITY,
  AGENT_STEPS_CAPABILITY,
  WORKSPACE_LIFECYCLE_CAPABILITY,
  ATTACHMENTS_CAPABILITY,
  TEXT_GENERATION_CAPABILITY,
  SKILLS_CAPABILITY,
  REPOSITORY_SKILLS_CAPABILITY,
  BRANCH_LIST_CAPABILITY,
  ARCHIVED_SESSION_FILES_CAPABILITY,
  DISK_USAGE_CAPABILITY,
  FOLDER_PROBLEMS_CAPABILITY,
  FILE_DIFFS_CAPABILITY,
  MCP_SERVERS_CAPABILITY,
  ...adapters
    .filter((adapter) => adapter.mapsMcpServers === true)
    .map((adapter) => buildMcpServersCapability(adapter.harnessId)),
  ...adapters.map((adapter) => buildForkCapability(adapter.harnessId)),
];

const ED25519 = { name: "Ed25519" } as const;

/** The RFC 6455 protocol-error close code. */
const PROTOCOL_ERROR = 1002;

/**
 * How long the controller has to prove its identity after the connection
 * opens. Until then the connection has passed no check, so there is no reason
 * to wait long.
 */
export const PROOF_DEADLINE: Duration.Duration = Duration.seconds(10);

/** The fields of `runner.json` that identify the controller this runner belongs to. */
export interface ControllerPin {
  /** This runner's id at that controller. The controller's hello signs it together with the nonce. */
  readonly runnerId: string;
  readonly controllerUrl: string;
  readonly credential: string;
  readonly controllerIdentityId: string;
  /** The raw SPKI bytes, in standard base64. */
  readonly controllerPublicKey: string;
}

export interface ConnectOptions {
  readonly pin: ControllerPin;
  readonly facts: RunnerFacts;
  readonly probe: Effect.Effect<RunnerFacts>;
  readonly readDiskAndMemory: Effect.Effect<DiskAndMemory, Cause.UnknownError>;
  /**
   * The runner's storage directory. A Harness Home is a path the controller
   * names, joined to this directory. Each account has its own home, so two
   * accounts of one harness never read each other's credentials, or the user's
   * own.
   */
  readonly storageDir: string;
  /**
   * The directory that holds the empty working directory of each session
   * without a workspace. Each one is removed when its session exits
   * (spec 06 section 9.1).
   */
  readonly scratchDir: string;
  /**
   * The directory that holds the cached images of each session, one
   * directory per session, removed when its session exits.
   */
  readonly attachmentsDir: string;
  /**
   * The directory that holds the files the edit watch times commands with:
   * one marks directory per session start, and the runner's file clock.
   */
  readonly editMarksDir: string;
  /** The runner's file clock, opened once for the life of the process. */
  readonly fileClock: FileClock;
  /** Fetches the images of an input from the controller. It outlives this connection. */
  readonly attachments: AttachmentCache;
  /** Uploads the images a session's tools return to the controller. It outlives this connection. */
  readonly attachmentUploader: AttachmentUploader;
  /** Fetches the skills each session start names into a folder of its own. */
  readonly sessionSkillsFolders: SessionSkillsFolders;
  /** The workspaces on this machine. Creates new ones when the controller asks. */
  readonly workspaces: Workspaces;
  /**
   * Signalled when a workspace removal ends, so the metrics report goes out
   * soon after it. It outlives this connection. Tests that remove no
   * workspaces leave it out.
   */
  readonly workspaceRemovals?: Queue.Dequeue<void>;
  /** The disk usage of those workspaces. It outlives this connection. */
  readonly diskMeasurements: Pick<DiskMeasurements, "reportTo">;
  /** The workspace steps on this machine. They outlive this connection. */
  readonly workspaceSteps: WorkspaceSteps;
  /** The socket this machine's credential helper asks for tokens on. */
  readonly socketPath: string;
  /** Forwards a credential helper's request to the controller, and the response back. */
  readonly credentials: CredentialRelay;
  /** The GitHub tokens this machine holds for its sessions. They outlive this connection. */
  readonly githubTokenCopies: GithubTokenCopies;
  /** The harness logins on this machine. They outlive this connection. */
  readonly harnessLogins: Logins;
  /**
   * The sessions on this machine. They outlive this connection, and the
   * caller has forked their `watch` already.
   */
  readonly sessions: Supervising;
  /** The lanes the sessions' frames run in. They outlive this connection. */
  readonly sessionLanes: SessionLanes;
  /** `<home>/runner/bin`, holding the `hercule` symlink every session gets on `PATH`. */
  readonly binDir: string;
  /** How sessions call Hercule as a tool, resolved once at runner start (spec 06 section 9.3). */
  readonly herculeTool: HarnessRunnerContext["herculeTool"];
  /** The record of the folders harness adapters make for their processes. */
  readonly recordedFolders: RecordedFolders;
  /** The folders this runner could not remove. It outlives this connection, and each connection reports its list. */
  readonly folderProblems: FolderProblems;
  /**
   * Follows a forwarding pointer from a controller that moved. Returns
   * `accepted` when the runner rewrote its controller URL, and this
   * connection closes so the next attempt dials the new address.
   */
  readonly followForwardingPointer: (pointer: ForwardingPointer) => Effect.Effect<ControllerMove>;
  /** Defaults to `PROOF_DEADLINE`. Tests set a shorter one. */
  readonly proofDeadline?: Duration.Duration;
}

/**
 * The peer did not prove it is the controller this runner joined. This is its
 * own error because retrying will not fix it: something is impersonating the
 * controller, the URL points at the wrong one, or `runner.json` is invalid.
 */
export class ControllerNotRecognised extends Schema.TaggedError<ControllerNotRecognised>()(
  "ControllerNotRecognised",
  { message: Schema.String },
) {}

/**
 * The controller has retired this runner and revoked its credential. This is
 * its own error because reconnecting is exactly the wrong response: the
 * reconnect loop stops, and the daemon tells the operator what to do.
 */
export class RunnerRetired extends Schema.TaggedError<RunnerRetired>()("RunnerRetired", {
  message: Schema.String,
}) {}

export const RETIRED_MESSAGE =
  "this runner was retired; run `hercule runner join` to join the fleet again";

/**
 * The controller uses another protocol version. This is its own error because
 * the operator can fix it by running the same Hercule version on both sides.
 */
export class ProtocolMismatch extends Schema.TaggedError<ProtocolMismatch>()("ProtocolMismatch", {
  message: Schema.String,
}) {}

const decodeFrame = Schema.decodeUnknownEffect(ControllerToRunner);
const decodePeerVersion = Schema.decodeUnknownEffect(PeerVersion);

const UNREADABLE = "the controller sent a message this version of the runner cannot parse";
const encodeFrame = Schema.encodeUnknownSync(RunnerToController);

const encodeFrameText = (message: typeof RunnerToController.Type): string =>
  JSON.stringify(encodeFrame(message));

/** Decodes base64 into the `Uint8Array<ArrayBuffer>` WebCrypto's types require. A Node `Buffer` does not fit that type. */
const decodeBase64 = (encoded: string): Uint8Array<ArrayBuffer> => {
  const decoded = Buffer.from(encoded, "base64");
  const bytes = new Uint8Array(decoded.byteLength);
  bytes.set(decoded);
  return bytes;
};

const encodeBase64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");

const isRetiredClose = (error: unknown): boolean =>
  error instanceof Socket.SocketError &&
  error.reason._tag === "SocketCloseError" &&
  error.reason.code === RETIRED_CLOSE_CODE &&
  error.reason.closeReason === RETIRED_CLOSE_REASON;

const buildSocketUrl = (controllerUrl: string): string => {
  const url = new URL(SOCKET_PATH, controllerUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.toString();
};

/**
 * Checks that a controller hello matches the pinned identity id and public key
 * and carries a valid signature over the nonce and this runner's id. The
 * signature is checked last, because the key is only trusted once the id and
 * the key match the pin.
 */
const isOurs = (
  hello: ControllerHello,
  pin: ControllerPin,
  nonce: string,
): Effect.Effect<boolean> =>
  hello.identityId !== pin.controllerIdentityId || hello.publicKey !== pin.controllerPublicKey
    ? Effect.succeed(false)
    : Effect.promise(async () => {
        const key = await crypto.subtle.importKey(
          "spki",
          decodeBase64(pin.controllerPublicKey),
          ED25519,
          false,
          ["verify"],
        );
        return crypto.subtle.verify(
          ED25519,
          key,
          decodeBase64(hello.signature),
          encodeChallengeBytes(pin.runnerId, nonce),
        );
      }).pipe(
        // A pinned key that cannot be imported cannot verify anything.
        Effect.catchCause(() => Effect.succeed(false)),
      );

/**
 * Opens one connection to the controller, checks its identity, and serves it
 * until it ends. Every ending is a failure, even a normal close, because a
 * disconnected runner must reconnect. Fails with:
 *
 * - `ControllerNotRecognised` when the peer does not prove it is this runner's controller;
 * - `ProtocolMismatch` when the controller uses another protocol version;
 * - `RunnerRetired` when the controller has retired this runner;
 * - `SocketError` for any other ending.
 */
export const connect = (
  options: ConnectOptions,
): Effect.Effect<
  void,
  ControllerNotRecognised | ProtocolMismatch | RunnerRetired | Socket.SocketError
> =>
  Effect.gen(function* () {
    const { pin } = options;
    const url = buildSocketUrl(pin.controllerUrl);
    const socket = yield* Socket.fromWebSocket(
      Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(url, {
              headers: { authorization: `Bearer ${pin.credential}` },
              // The controller compresses the frames of every socket that
              // offers it, at a compressor's memory on each end. Bun's client
              // sends its own frames uncompressed all the same, and the
              // controller sends a runner few, so a runner offers nothing.
              perMessageDeflate: false,
            } as unknown as string[]),
        ),
        // A socket still open when this scope closes means the runner is
        // leaving on purpose, not losing the connection. The goodbye frame lets
        // the controller tell a clean shutdown from a lost connection. It is
        // sent on the raw socket, because everything above it is already
        // shutting down.
        (ws) =>
          Effect.sync(() => {
            if (ws.readyState === WebSocket.OPEN) ws.send(encodeFrameText({ _tag: "goodbye" }));
            ws.close(1000);
          }),
      ),
    );
    const writer = yield* socket.writer;
    // Opened once the socket has stopped reading, which is when it closed.
    const socketClosed = Latch.makeUnsafe(false);
    // One instance per connection, so `parkOnClosedWrite` can tell it apart
    // from the socket's own close error, which carries the close code.
    const socketClosedError = new Socket.SocketError({
      reason: new Socket.SocketWriteError({ cause: "the socket closed before the write" }),
    });
    /**
     * Writes to the socket, and fails with `socketClosedError` once the socket
     * has closed. The socket's own writer would wait forever for a closed
     * socket to open again, holding up work that outlives this connection.
     */
    const write = (chunk: string | Socket.CloseEvent): Effect.Effect<void, Socket.SocketError> =>
      Effect.raceFirst(
        writer.write(chunk),
        Effect.flatMap(socketClosed.await, () => Effect.fail(socketClosedError)),
      );
    /**
     * Returns the loop, changed to wait forever where it would fail with
     * `socketClosedError`, so the socket's close error, which may say the
     * runner is retired, wins the race that ends the connection.
     */
    const parkOnClosedWrite = <A, E>(loop: Effect.Effect<A, E>) =>
      Effect.catchIf(
        loop,
        (error) => error === socketClosedError,
        () => Effect.never,
      );
    // A probe, an install or a facts report runs longer than the handling of
    // the frame that asked for it, so it is forked into the connection's
    // scope, and the next frame is handled at once. A session's work goes to
    // its lane instead (`queueSessionWork`).
    const connection = yield* Effect.scope;

    const nonce = encodeBase64(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
    let greeted = false;
    // The machine's facts as this connection last reported them. An install
    // changes the machine, and the probe after it must find the binary that
    // was just installed, not the one listed in the hello.
    let facts = options.facts;
    // Completed by the hello that proves the controller's identity, with the
    // part of its capabilities the session supervisor needs.
    const proven = Deferred.makeUnsafe<{
      readonly controllerReadsFilesEdited: boolean;
      readonly controllerReadsDiskUsage: boolean;
      readonly controllerReadsFolderProblems: boolean;
    }>();
    // The proof deadline starts when the socket opens. It limits how long the
    // peer takes to respond, not how long the network takes to connect.
    // Otherwise a slow connect could leave a valid controller no time to
    // prove its identity.
    const opened = Latch.makeUnsafe(false);
    let impostor: ControllerNotRecognised | undefined;

    const disown = (message: string) =>
      Effect.gen(function* () {
        impostor = new ControllerNotRecognised({ message });
        yield* write(new Socket.CloseEvent(PROTOCOL_ERROR, "unrecognised controller"));
      });

    // Facts are probed one at a time. A request, an install and the hourly
    // report can each ask for a probe, and two probes that ran side by side
    // could finish in either order, so the older result could overwrite the
    // newer one in `facts`.
    const probeLock = Semaphore.makeUnsafe(1);
    const reportFacts = probeLock.withPermits(1)(
      Effect.tap(options.probe, (probed) =>
        Effect.sync(() => {
          facts = probed;
        }),
      ),
    );

    const findBinaryPath = (binaryName: string): string | undefined =>
      facts.harnesses.find((harness) => harness.name === binaryName && harness.present)?.path;

    /**
     * Builds the context for a probe, login or text generation of one Provider
     * Account in one harness. Creates the account's Harness Home, the private
     * folder where the harness keeps its credentials.
     */
    const buildContext = (
      adapter: HarnessAdapter,
      harnessAccount: HarnessAccount,
    ): HarnessRunnerContext => {
      const home = createHarnessHome(options.storageDir, harnessAccount.harnessHome);
      // Probes, logins and installs have no working directory. Only sessions
      // have one, and the session supervisor builds its own context
      // (spec 06 section 4.2).
      return {
        cwd: null,
        home,
        binary: findBinaryPath(adapter.binaryName),
        env: process.env,
        modelArgument: harnessAccount.modelArgument,
        credentialVariables: harnessAccount.credentialVariables,
        ...(harnessAccount.credential === undefined
          ? {}
          : { credential: harnessAccount.credential }),
        // Required by the shared context type, although a probe, an install and
        // a login never load the skill.
        herculeTool: options.herculeTool,
        recordedFolders: options.recordedFolders,
        attachmentsDir: null,
        editMarks: null,
        attachmentUploader: options.attachmentUploader,
      };
    };

    // The connection gives the supervisor a way to send frames, the paths
    // this machine resolved and the workspace steps. The sessions themselves
    // belong to the process, not to this connection.
    const supervisor = options.sessions.forConnection({
      scope: connection,
      send: (frame) => write(encodeFrameText(frame)),
      runnerId: pin.runnerId,
      workspaceSteps: options.workspaceSteps,
      machine: {
        storageDir: options.storageDir,
        scratchDir: options.scratchDir,
        attachmentsDir: options.attachmentsDir,
        editMarksDir: options.editMarksDir,
        fileClock: options.fileClock,
        attachments: options.attachments,
        attachmentUploader: options.attachmentUploader,
        sessionSkillsFolders: options.sessionSkillsFolders,
        binDir: options.binDir,
        herculeTool: options.herculeTool,
        recordedFolders: options.recordedFolders,
        folderProblems: options.folderProblems,
        controllerUrl: pin.controllerUrl,
        baseEnv: process.env,
        findBinary: findBinaryPath,
        workspaces: options.workspaces,
        socketPath: options.socketPath,
      },
      githubTokenCopies: options.githubTokenCopies,
    });

    /**
     * Runs a workspace operation and sends its report. Provisioning takes as
     * long as a clone, so the caller forks this and the report is sent when
     * it is done. The controller waits for a report for every workspace frame
     * it sent, so even a crash sends a failed report.
     */
    const answerWorkspace = (
      workspaceId: string,
      making: Effect.Effect<WorkspaceReport>,
      requestId?: string,
    ): Effect.Effect<void> =>
      making.pipe(
        Effect.flatMap((report) => write(encodeFrameText(report))),
        Effect.catchCause((cause) =>
          Effect.ignore(
            write(
              encodeFrameText({
                _tag: "workspaceReport",
                workspaceId,
                status: "failed",
                ...(requestId === undefined ? {} : { requestId }),
                message: describeCause(cause, MAX_MESSAGE_LENGTH),
              }),
            ),
          ),
        ),
        Effect.ignore,
      );

    /**
     * Sends the outcome of a request for repository skills as the matching
     * `RepositorySkillsInspection`. A `workspaceId` is echoed when the request
     * named one. An answer over the frame limit, or one that cannot be
     * encoded, which only a bug causes, is replaced by a `failed` outcome with
     * the cause: a runner that stays silent looks offline to the controller,
     * which then waits out its deadline, and a frame over the limit would
     * close the socket and end every session on this runner.
     */
    const answerRepositorySkills = (
      requestId: string,
      workspaceId: string | undefined,
      outcome: Effect.Effect<RepositorySkillsInspection["outcome"]>,
    ): Effect.Effect<void> => {
      const buildFrame = (
        result: RepositorySkillsInspection["outcome"],
      ): RepositorySkillsInspection => ({
        _tag: "repositorySkillsInspection",
        requestId,
        ...(workspaceId === undefined ? {} : { workspaceId }),
        outcome: result,
      });
      const answer = (result: RepositorySkillsInspection["outcome"]) =>
        write(encodeFrameText(fitRepositorySkillsInspection(buildFrame(result))));
      return outcome.pipe(
        Effect.flatMap(answer),
        Effect.catchCause((cause) =>
          answer({ status: "failed", message: describeCause(cause, MAX_MESSAGE_LENGTH) }),
        ),
        // The socket closed or the failure frame cannot be encoded either: nothing is left to send.
        Effect.catchCause(() => Effect.void),
      );
    };

    /**
     * Lists the branches a request asks for and sends them as the matching
     * `BranchListReport`. A failure becomes a `failed` outcome, because a
     * runner that stays silent makes the controller wait out its deadline.
     */
    const answerBranchList = (request: BranchListRequest): Effect.Effect<void> => {
      const answer = (outcome: BranchListReport["outcome"]) =>
        write(
          encodeFrameText({
            _tag: "branchListReport",
            requestId: request.requestId,
            workspaceId: request.workspaceId,
            outcome,
          }),
        );
      return options.workspaces.listBranches(request).pipe(
        Effect.flatMap(answer),
        Effect.catchCause((cause) =>
          answer({ status: "failed", message: describeCause(cause, MAX_MESSAGE_LENGTH) }),
        ),
        // The socket closed or the failure frame cannot be encoded either: nothing is left to send.
        Effect.catchCause(() => Effect.void),
      );
    };

    // Diff reads run at most `MAX_DIFF_READS` at a time. Change Totals inside a
    // workspace report never take a turn, so open diff tabs cannot hold up a
    // turn's end.
    const diffReads = Semaphore.makeUnsafe(MAX_DIFF_READS);

    /**
     * Runs one diff read in a turn of `diffReads`, under `DIFF_READ_DEADLINE`,
     * which counts the wait for a turn. Returns the value read, or the reason
     * it failed in a message for the user, cut to `MAX_FAILURE_BYTES`. Past
     * the deadline the read is interrupted, which kills its git processes.
     */
    const runDiffRead = <A>(
      read: Effect.Effect<A, Error>,
    ): Effect.Effect<
      | { readonly _tag: "read"; readonly value: A }
      | { readonly _tag: "failed"; readonly message: string }
    > =>
      diffReads
        .withPermits(1)(read)
        .pipe(
          Effect.timeoutOrElse({
            duration: DIFF_READ_DEADLINE,
            orElse: () =>
              Effect.fail(
                new Error(
                  `Reading the changes took longer than ${String(Duration.toSeconds(DIFF_READ_DEADLINE))} seconds and was stopped.`,
                ),
              ),
          }),
          Effect.map((value) => ({ _tag: "read" as const, value })),
          Effect.catch((error) =>
            Effect.as(Effect.logWarning(`A diff read failed: ${describeReadFailure(error)}`), {
              _tag: "failed" as const,
              message: cutToBytes(error.message, MAX_FAILURE_BYTES),
            }),
          ),
          Effect.catchCause((cause) =>
            Effect.succeed({
              _tag: "failed" as const,
              message: cutToBytes(describeCause(cause, MAX_FAILURE_BYTES), MAX_FAILURE_BYTES),
            }),
          ),
        );

    /**
     * Writes a diff answer. An answer that cannot be encoded, which only a
     * bug causes, is replaced by a `failed` one: a runner that stays silent
     * makes the controller wait out its deadline.
     */
    const writeDiffAnswer = (
      frame: typeof RunnerToController.Type,
      failed: (message: string) => typeof RunnerToController.Type,
    ): Effect.Effect<void> =>
      Effect.suspend(() => write(encodeFrameText(frame))).pipe(
        Effect.catchCause((cause) =>
          Effect.suspend(() =>
            write(
              encodeFrameText(
                failed(cutToBytes(describeCause(cause, MAX_FAILURE_BYTES), MAX_FAILURE_BYTES)),
              ),
            ),
          ),
        ),
        // The socket closed: nothing is left to send.
        Effect.catchCause(() => Effect.void),
      );

    const answerProbe = (request: ProbeRequest) => {
      const sendProbeReport = (result: ProbeResult) =>
        write(
          encodeFrameText({
            _tag: "probeReport",
            requestId: request.requestId,
            providerAccountId: request.harnessAccount.providerAccountId,
            result,
          }),
        );
      return Effect.gen(function* () {
        const adapter = findAdapter(request.harnessId);
        return yield* sendProbeReport(
          adapter === undefined
            ? buildFailedProbe(null, describeMissingAdapter(request.harnessId))
            : yield* limitProbeModels(
                request.harnessId,
                yield* adapter.probe(buildContext(adapter, request.harnessAccount), {
                  readUsage: request.readUsage,
                }),
              ),
        );
      }).pipe(
        // The encoding happens inside the catch, so a result that cannot be
        // encoded reaches the controller as an error, not as silence. The
        // fallback message is truncated, so it always encodes.
        Effect.catchCause((cause) =>
          Effect.ignore(
            sendProbeReport(buildFailedProbe(null, describeCause(cause, MAX_FACT_LENGTH))),
          ),
        ),
        // If the write itself failed, the connection is closing and there is
        // nowhere left to report to.
        Effect.ignore,
      );
    };

    // One generator for the whole connection, because its limit on calls
    // running at once covers all of them.
    const generateText = makeTextGenerator({
      scratchDir: options.scratchDir,
      findAdapter,
      buildContext,
      deadline: Duration.millis(TEXT_GENERATION_DEADLINE_MS),
    });

    /** Makes one text generation and sends its outcome. */
    const answerTextGeneration = (request: TextGenerationRequest) => {
      const sendReport = (outcome: TextGenerationOutcome) =>
        write(
          encodeFrameText({ _tag: "textGenerationReport", requestId: request.requestId, outcome }),
        );
      return generateText(request).pipe(
        Effect.flatMap(sendReport),
        // The encoding happens inside the catch, so an outcome that cannot be
        // encoded reaches the controller as a failure, not as silence.
        Effect.catchCause((cause) =>
          Effect.ignore(
            sendReport({ outcome: "failed", message: describeCause(cause, MAX_MESSAGE_LENGTH) }),
          ),
        ),
        // If the write itself failed, the connection is closing and there is
        // nowhere left to report to.
        Effect.ignore,
      );
    };

    /**
     * Runs an install and sends its result. After a successful install, the
     * new facts are sent first, so a controller that reads the runner row
     * after the `ok` sees the machine with the harness installed.
     */
    const answerInstall = (request: InstallRequest) => {
      const sendInstallResult = (outcome: InstallOutcome) =>
        write(
          encodeFrameText({
            _tag: "installResult",
            requestId: request.requestId,
            ok: outcome.ok,
            ...(outcome.message === undefined ? {} : { message: outcome.message }),
          }),
        );
      return Effect.gen(function* () {
        const install = findAdapter(request.harnessId)?.install;
        if (install === undefined) {
          return yield* sendInstallResult({
            ok: false,
            message: describeMissingAdapter(request.harnessId),
          });
        }
        const outcome = yield* install(process.env);
        if (outcome.ok) {
          yield* write(encodeFrameText({ _tag: "factsReport", facts: yield* reportFacts }));
        }
        return yield* sendInstallResult(outcome);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.ignore(
            sendInstallResult({ ok: false, message: describeCause(cause, MAX_FACT_LENGTH) }),
          ),
        ),
        Effect.ignore,
      );
    };

    /**
     * Sends the response to one step of a login: the start or the code. The
     * login process belongs to the runner, not to this connection, so a
     * connection that drops between the two steps does not end it.
     */
    const answerLogin = (requestId: string, answering: Effect.Effect<LoginAnswer>) => {
      const sendLoginAnswer = (answer: LoginAnswer) =>
        write(encodeFrameText({ ...answer, requestId }));
      return Effect.flatMap(answering, sendLoginAnswer).pipe(
        Effect.catchCause((cause) =>
          Effect.ignore(
            sendLoginAnswer({
              _tag: "loginFailed",
              message: describeCause(cause, MAX_FACT_LENGTH),
            }),
          ),
        ),
        Effect.ignore,
      );
    };

    const startLogin = (request: LoginStart): Effect.Effect<LoginAnswer> =>
      Effect.suspend(() => {
        const adapter = findAdapter(request.harnessId);
        return adapter === undefined
          ? Effect.succeed<LoginAnswer>({
              _tag: "loginFailed",
              message: describeMissingAdapter(request.harnessId),
            })
          : options.harnessLogins.start(
              request.requestId,
              request.harnessAccount.providerAccountId,
              adapter,
              // A login is the harness writing its own credential on this
              // machine. The login command never reads the account's key.
              buildContext(adapter, request.harnessAccount),
              request.method,
              request.loginVariant,
            );
      });

    /**
     * The session work this connection queued that has not ended yet. The
     * end of the connection interrupts it without waiting for it: the part
     * that hands an input to a harness cannot be interrupted, and waiting for
     * it would hold up the reconnect of the whole runner (#905). That part
     * finishes in the runner's lanes, and its answer, meant for this
     * connection, is dropped.
     */
    const sessionWork = new Set<Fiber.Fiber<void>>();
    // Set before any of that work is interrupted. Interrupting one fiber can
    // let the next of its session's lane begin at once, and work queued on
    // this connection must not begin after the connection ended.
    let sessionWorkCancelled = false;
    /**
     * Runs when the connection ends, before its scope closes. Closing the
     * scope waits for the other work forked into it, and a session's work
     * must not begin meanwhile.
     */
    const cancelSessionWork = (): void => {
      sessionWorkCancelled = true;
      for (const fiber of sessionWork) fiber.interruptUnsafe();
    };

    /**
     * Queues the work of one session frame behind the earlier frames of the
     * same session, on this connection or an earlier one. Call it from the
     * frame loop, so frames join their lanes in the order they arrived.
     * Uninterruptible, so work queued in a lane is always in `sessionWork`
     * too, and the end of the connection reaches it.
     */
    const queueSessionWork = (sessionId: string, work: Effect.Effect<void>): Effect.Effect<void> =>
      Effect.uninterruptible(
        Effect.map(
          options.sessionLanes.queue(
            sessionId,
            Effect.suspend(() => (sessionWorkCancelled ? Effect.void : work)),
          ),
          (fiber) => {
            sessionWork.add(fiber);
            fiber.addObserver(() => sessionWork.delete(fiber));
          },
        ),
      );

    /**
     * Handles one frame in the frame loop. Fails with `ProtocolMismatch`
     * when the controller uses another protocol version.
     *
     * Everything done here is quick, because every later frame, pings
     * included, waits for it. Work that waits on a harness or on the network
     * is queued or forked instead.
     */
    const handleFrame = (raw: string) =>
      Effect.gen(function* () {
        if (impostor !== undefined) return;
        const parsed = yield* Effect.option(
          Effect.try({ try: () => JSON.parse(raw) as unknown, catch: () => undefined }),
        );
        if (Option.isNone(parsed)) return yield* disown(UNREADABLE);
        // Read the version before decoding the frame, because a newer
        // controller's hello may not decode here, and a version mismatch is
        // an error the operator can act on.
        const version = yield* Effect.option(decodePeerVersion(parsed.value));
        if (Option.isSome(version) && version.value.protocolVersion !== PROTOCOL_VERSION) {
          return yield* Effect.fail(
            new ProtocolMismatch({
              message: `the controller uses runner protocol version ${String(version.value.protocolVersion)}, but this runner uses version ${String(PROTOCOL_VERSION)}. Install the same Hercule version here as on the controller.`,
            }),
          );
        }
        const frame = yield* Effect.option(decodeFrame(parsed.value));
        if (Option.isNone(frame)) return yield* disown(UNREADABLE);
        const message = frame.value;
        if (message._tag === "forwardingPointer") {
          // Before the identity proof, because a sealed controller sends the
          // pointer in place of a hello. The pointer's own signature is
          // checked against the pinned key instead.
          const move = yield* options.followForwardingPointer(message);
          if (move === "accepted") {
            yield* write(new Socket.CloseEvent(1000, "controller moved"));
          }
          return;
        }
        if (message._tag === "controllerHello") {
          // Ignore a second hello: it could only undo the proof the first one gave.
          if (greeted) return;
          if (!(yield* isOurs(message, pin, nonce))) {
            return yield* disown(
              "the controller's identity does not match the controller this runner joined",
            );
          }
          greeted = true;
          // Step results go out on this connection from now on, before any
          // step frame is handled, so no answer is lost. Not earlier: a step
          // started on an earlier connection can finish at any moment, and a
          // peer that has not proved its identity must not learn of it.
          yield* options.workspaceSteps
            .attachConnection((frame) => write(encodeFrameText(frame)))
            .pipe(Scope.provide(connection));
          // An older controller closes the connection on a frame it cannot
          // read, so the end of a device login is reported only to a
          // controller that lists the frame.
          if (message.capabilities.includes(LOGIN_ENDED_CAPABILITY)) {
            yield* options.harnessLogins
              .attachConnection((frame) => write(encodeFrameText(frame)))
              .pipe(Scope.provide(connection));
          }
          // Credential requests go out on this connection while it is up,
          // and only once the controller has proved its identity. With no
          // connection there is no credential, which git treats as "try the
          // next helper", not as a failure. A controller that cannot read a
          // GitHub token request would close the connection, so the runner
          // asks for tokens only when the hello lists the capability.
          yield* options.credentials
            .attachConnection((frame) => write(encodeFrameText(frame)), {
              answersGithubTokens: message.capabilities.includes(GITHUB_TOKEN_CAPABILITY),
            })
            .pipe(Scope.provide(connection));
          Deferred.doneUnsafe(
            proven,
            Effect.succeed({
              controllerReadsFilesEdited: message.capabilities.includes(FILES_EDITED_CAPABILITY),
              controllerReadsDiskUsage: message.capabilities.includes(DISK_USAGE_CAPABILITY),
              controllerReadsFolderProblems: message.capabilities.includes(
                FOLDER_PROBLEMS_CAPABILITY,
              ),
            }),
          );
          return;
        }
        // Send nothing to a peer that has not proved its identity, not even a sign that this runner is alive.
        if (!greeted) return;
        switch (message._tag) {
          case "ping":
            return yield* write(encodeFrameText({ _tag: "pong" }));
          case "factsRequest":
            // Unlike the hourly report, this is sent even when nothing changed,
            // because someone is waiting for the response. Forked, like a
            // probe, because the probe takes seconds.
            return yield* Effect.asVoid(
              Effect.forkIn(
                Effect.ignore(
                  Effect.flatMap(reportFacts, (probed) =>
                    write(encodeFrameText({ _tag: "factsReport", facts: probed })),
                  ),
                ),
                connection,
              ),
            );
          case "probeRequest":
            // Forked, because a probe takes seconds, and the connection must keep
            // handling pings and other requests while it runs.
            return yield* Effect.asVoid(Effect.forkIn(answerProbe(message), connection));
          case "installRequest":
            return yield* Effect.asVoid(Effect.forkIn(answerInstall(message), connection));
          case "textGenerationRequest":
            // Forked, because a text generation takes seconds.
            return yield* Effect.asVoid(Effect.forkIn(answerTextGeneration(message), connection));
          case "loginStart":
            return yield* Effect.asVoid(
              Effect.forkIn(answerLogin(message.requestId, startLogin(message)), connection),
            );
          case "loginCode":
            return yield* Effect.asVoid(
              Effect.forkIn(
                answerLogin(
                  message.requestId,
                  options.harnessLogins.submit(message.providerAccountId, message.code),
                ),
                connection,
              ),
            );
          // A session's frames are queued in its own lane, so input for a
          // session cannot overtake the frame that started it, while other
          // sessions and every other frame go on.
          case "sessionStart":
            // `start` records the start now, before the next frame is
            // handled, so a stop that arrives after this frame always finds
            // it.
            return yield* queueSessionWork(message.sessionId, supervisor.start(message));
          case "sessionInput":
            return yield* queueSessionWork(message.sessionId, supervisor.input(message));
          case "sessionInterrupt":
            // Stop must reach input preparation while that input is still
            // waiting on the harness. The supervisor waits only for binding.
            // `interrupt` makes the session's later inputs wait for it, and
            // only its fiber's cleanup lets them go. So the call and the fork
            // cannot be separated by the end of the connection, and the fiber
            // starts at once, so it has its cleanup before it can be
            // interrupted.
            return yield* Effect.uninterruptible(
              Effect.suspend(() =>
                Effect.asVoid(
                  Effect.forkIn(supervisor.interrupt(message), connection, {
                    startImmediately: true,
                  }),
                ),
              ),
            );
          case "sessionRespondToApprovalRequest":
            return yield* queueSessionWork(
              message.sessionId,
              supervisor.respondToApprovalRequest(message),
            );
          case "sessionRespondToQuestion":
            return yield* queueSessionWork(
              message.sessionId,
              supervisor.respondToQuestion(message),
            );
          case "sessionStop":
            // A stop does not wait behind its session's frames, and nothing
            // waits behind it: it must reach a start that is still starting,
            // so the start refuses its input instead of handing it over
            // (spec 06 section 4.2). An input still waiting in the lane is
            // then refused too. `stop` records the stop now, and the effect
            // it returns asks the adapter to stop the harness.
            return yield* Effect.asVoid(Effect.forkIn(supervisor.stop(message), connection));
          case "ack":
            // Acks are for replayable events, which nothing sends yet.
            return;
          case "workspaceProvision": {
            // Start the fiber immediately so preparation is registered before
            // the next frame. A workspace step sent right after this frame must
            // wait for that preparation before looking for the working files.
            const provisioning = options.workspaces.provision(message);
            return yield* Effect.asVoid(
              Effect.forkIn(answerWorkspace(message.workspaceId, provisioning), connection, {
                startImmediately: true,
              }),
            );
          }
          case "workspaceInspect":
            return yield* Effect.asVoid(
              Effect.forkIn(
                options.workspaces.inspect(message.workspaceId).pipe(
                  Effect.flatMap((report) =>
                    write(
                      encodeFrameText({
                        _tag: "workspaceInspection",
                        requestId: message.requestId,
                        report,
                      }),
                    ),
                  ),
                  Effect.catchCause((cause) =>
                    write(
                      encodeFrameText({
                        _tag: "workspaceInspection",
                        requestId: message.requestId,
                        report: {
                          _tag: "workspaceReport",
                          workspaceId: message.workspaceId,
                          status: "failed",
                          observedAt: new Date().toISOString(),
                          message: describeCause(cause, MAX_MESSAGE_LENGTH),
                        },
                      }),
                    ).pipe(Effect.ignore),
                  ),
                ),
                connection,
              ),
            );
          case "workspaceChangesRequest":
            return yield* Effect.asVoid(
              Effect.forkIn(
                Effect.flatMap(runDiffRead(options.workspaces.readChanges(message)), (result) =>
                  writeDiffAnswer(
                    fitWorkspaceChangesReport({
                      _tag: "workspaceChangesReport",
                      requestId: message.requestId,
                      result:
                        result._tag === "read" ? { _tag: "read", changes: result.value } : result,
                    }),
                    (failure) => ({
                      _tag: "workspaceChangesReport",
                      requestId: message.requestId,
                      result: { _tag: "failed", message: failure },
                    }),
                  ),
                ),
                connection,
              ),
            );
          case "workspaceFileDiffRequest":
            return yield* Effect.asVoid(
              Effect.forkIn(
                Effect.flatMap(runDiffRead(options.workspaces.readFileDiff(message)), (result) =>
                  writeDiffAnswer(
                    fitWorkspaceFileDiffReport({
                      _tag: "workspaceFileDiffReport",
                      requestId: message.requestId,
                      result:
                        result._tag === "read" ? { _tag: "read", file: result.value } : result,
                    }),
                    (failure) => ({
                      _tag: "workspaceFileDiffReport",
                      requestId: message.requestId,
                      result: { _tag: "failed", message: failure },
                    }),
                  ),
                ),
                connection,
              ),
            );
          case "workspaceFileDiffsRequest":
            return yield* Effect.asVoid(
              Effect.forkIn(
                Effect.flatMap(runDiffRead(options.workspaces.readFileDiffs(message)), (result) =>
                  writeDiffAnswer(
                    fitWorkspaceFileDiffsReport({
                      _tag: "workspaceFileDiffsReport",
                      requestId: message.requestId,
                      result:
                        result._tag === "read"
                          ? { _tag: "read", results: [...result.value] }
                          : result,
                    }),
                    (failure) => ({
                      _tag: "workspaceFileDiffsReport",
                      requestId: message.requestId,
                      result: { _tag: "failed", message: failure },
                    }),
                  ),
                ),
                connection,
              ),
            );
          case "branchListRequest":
            return yield* Effect.asVoid(Effect.forkIn(answerBranchList(message), connection));
          case "repositorySkillsInspect":
            return yield* Effect.asVoid(
              Effect.forkIn(
                answerRepositorySkills(
                  message.requestId,
                  message.workspaceId,
                  inspectRepositorySkills(options.workspaces, message.workspaceId),
                ),
                connection,
              ),
            );
          case "repositorySkillsPreview":
            return yield* Effect.asVoid(
              Effect.forkIn(
                answerRepositorySkills(
                  message.requestId,
                  undefined,
                  previewRepositorySkills(options.workspaces, message.checkouts),
                ),
                connection,
              ),
            );
          case "workspaceDispose":
            return yield* Effect.asVoid(
              Effect.forkIn(
                answerWorkspace(
                  message.workspaceId,
                  options.workspaces.dispose(message),
                  message.requestId,
                ),
                connection,
              ),
            );
          case "workspaceDetach":
            return yield* Effect.asVoid(
              Effect.forkIn(
                answerWorkspace(
                  message.workspaceId,
                  options.workspaces.detach(message),
                  message.requestId,
                ),
                connection,
              ),
            );
          case "credentialAnswer":
          case "githubTokenAnswer":
            // A git process or a `gh` shim is waiting for this response.
            // Nothing is kept after it is delivered.
            return yield* Effect.sync(() => options.credentials.deliver(message));
          case "workspaceStepStart":
            // A request for an agent step's result waits in its session's
            // lane, behind the session start or input that carries the step's
            // prompt, so it is answered only once the harness has taken or
            // refused that prompt. It never overtakes the prompt.
            if (message.kind === "agent") {
              return yield* queueSessionWork(
                message.sessionId,
                options.workspaceSteps.start(message),
              );
            }
            // An action step runs in a fiber of its own, so this returns at
            // once.
            return yield* options.workspaceSteps.start(message);
          case "workspaceStepSettle":
            return yield* options.workspaceSteps.settle(message);
        }
        // Every frame the protocol defines is handled above. This fails to
        // compile when a new frame is added, so it cannot be dropped silently.
        return message satisfies never;
      });

    // The transport calls `receive` once per frame, in arrival order, and
    // `receive` only puts the frame in the inbox. One fiber, the frame loop,
    // takes the frames out and passes each through `handleFrame` before it
    // takes the next, so:
    //
    // - two frames arriving together cannot run the hello check at the same
    //   time over the same shared state;
    // - a frame that arrives while the hello is being checked waits for the
    //   check, instead of being dropped as if no hello had come;
    // - session frames join their lanes in arrival order.
    //
    // Nothing between the transport and the loop can reorder frames. A lock
    // taken by a fiber per frame could: a lock does not hand itself to its
    // waiters in the order they came.
    //
    // A session frame's work is forked into its lane, so a ping is never
    // answered late because a harness is slow to start.
    const inbox = yield* Queue.unbounded<string>();
    const receive = (raw: string): void => {
      Queue.offerUnsafe(inbox, raw);
    };
    const handleFrames = Effect.forever(Effect.flatMap(Queue.take(inbox), handleFrame));

    // Opens the connection, sends the hello as soon as it is open, then hands
    // every frame to `receive` until the connection ends. Every ending fails
    // with a `SocketError`, a clean close included.
    const receiveFrames = Effect.gen(function* () {
      const pull = yield* Socket.readerString(socket);
      yield* write(
        encodeFrameText({
          _tag: "runnerHello",
          protocolVersion: PROTOCOL_VERSION,
          capabilities: CAPABILITIES,
          binaryVersion: VERSION,
          nonce,
          facts: options.facts,
        }),
      ).pipe(Effect.ignore, Effect.andThen(Effect.sync(() => opened.openUnsafe())));
      yield* Effect.forever(
        Effect.map(pull, (batch) => {
          for (const raw of batch) receive(raw);
        }),
      );
    });

    /**
     * Waits for the proof, then attaches the session supervisor and starts the periodic
     * reports. The deadline applies only until the proof arrives. A deadline
     * that could fire on a proven connection would disconnect a healthy
     * runner every ten seconds.
     */
    const reporting = Effect.gen(function* () {
      yield* opened.await;
      const proved = yield* Effect.raceFirst(
        Deferred.await(proven),
        Effect.as(Effect.sleep(options.proofDeadline ?? PROOF_DEADLINE), undefined),
      );
      if (proved === undefined)
        return yield* disown("the controller did not prove its identity in time");
      // Logged only now, because before the proof the peer may not be this
      // runner's controller. Every lost connection is logged as a warning, so
      // this line shows in the log when the runner got its connection back.
      yield* Effect.logInfo("The runner connected to the controller").pipe(
        Effect.annotateLogs({ controllerUrl: pin.controllerUrl, runnerId: pin.runnerId }),
      );
      // Attach only now. A session that survived a reconnect can produce
      // events at once, and a peer that has not proved its identity must not
      // receive any of them. The supervisor watched every event while no
      // connection was attached, but the ones produced then are lost on the
      // way to the controller: the runner has no outbox yet that keeps events
      // for replay (spec 03 section 2.3).
      yield* supervisor
        .attach({ controllerReadsFilesEdited: proved.controllerReadsFilesEdited })
        .pipe(Scope.provide(connection));
      yield* supervisor.report;
      // Like the sessions report: the controller settles every listed step
      // whose record ended while this runner was away. One frame holds at
      // most `MAX_WORKSPACE_STEPS` steps, so a longer list is sent in parts.
      const inFlight = options.workspaceSteps.listInFlight();
      for (let at = 0; at < inFlight.length; at += MAX_WORKSPACE_STEPS) {
        yield* write(
          encodeFrameText({
            _tag: "workspaceStepsReport",
            steps: inFlight.slice(at, at + MAX_WORKSPACE_STEPS),
          }),
        );
      }
      yield* Effect.all(
        [
          reportMetrics({
            readDiskAndMemory: options.readDiskAndMemory,
            send: (metrics) => write(encodeFrameText({ _tag: "metricsReport", metrics })),
            ...(options.workspaceRemovals === undefined
              ? {}
              : { workspaceRemovals: options.workspaceRemovals }),
          }),
          // An older controller closes the connection on a frame it cannot
          // read, so the disk usage is reported only when the hello lists it.
          proved.controllerReadsDiskUsage
            ? options.diskMeasurements.reportTo((diskUsage) => write(encodeFrameText(diskUsage)))
            : Effect.never,
          // An older controller closes the connection on a frame it cannot
          // read, so the folder problems are reported only when the hello
          // lists the capability.
          proved.controllerReadsFolderProblems
            ? options.folderProblems.reportTo((problems) =>
                write(encodeFrameText({ _tag: "folderProblemsReport", problems })),
              )
            : Effect.never,
          refreshFacts({
            probe: reportFacts,
            reported: options.facts,
            send: (probed) => write(encodeFrameText({ _tag: "factsReport", facts: probed })),
          }),
        ],
        { concurrency: "unbounded" },
      );
    });

    // `raceFirst`, not `race`: the connection ending is a failure, and `race`
    // would ignore that failure and keep waiting for the other side. The
    // frame loop never ends on its own; it fails when the controller uses
    // another protocol version, and that ends the connection too.
    yield* Effect.raceFirst(
      Effect.raceFirst(
        receiveFrames.pipe(Effect.ensuring(Effect.sync(() => socketClosed.openUnsafe()))),
        parkOnClosedWrite(handleFrames),
      ),
      parkOnClosedWrite(reporting),
    ).pipe(
      Effect.ensuring(Effect.sync(cancelSessionWork)),
      // When the runner closed the connection on an impostor, report that
      // instead of the close error that followed.
      Effect.catch((error) => (impostor === undefined ? Effect.fail(error) : Effect.void)),
      // The only close reason the runner checks. It means the credential is
      // revoked, and reconnecting will not bring it back.
      Effect.catch((error) =>
        Effect.fail(
          isRetiredClose(error) ? new RunnerRetired({ message: RETIRED_MESSAGE }) : error,
        ),
      ),
    );

    if (impostor !== undefined) return yield* Effect.fail(impostor);
  }).pipe(Effect.scoped);

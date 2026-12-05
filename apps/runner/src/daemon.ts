/**
 * Runs the runner daemon, `hercule runner`. It prepares the machine, then keeps
 * the connection to the controller open. Sessions are hosted through that
 * connection.
 */
import { mkdirSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { locateCompiledBinary, locateRunnerDir, locateRunnerFile } from "@hercule/home";
import { IDENTITY_PORT, type ForwardingPointer } from "@hercule/protocol";
import {
  buildGitCredentialEnv,
  makeCredentialRelay,
  makeGithubTokenCopies,
  serveCredentialSocket,
  buildSocketPath,
} from "./credentials";
import { makeAttachmentCache, makeAttachmentUploader } from "./attachments";
import { makeDiskMeasurements, makeFolderMeasurer } from "./disk-usage";
import { buildSessionMarksRoot, openFileClock } from "./edit-marks";
import { makeFolderProblems, removeFolderChildren } from "./folder-problems";
import { makeRecordedFolders, sweepRecordedFolders } from "./recorded-folders";
import { serveIdentity } from "./identity";
import { buildThisMachine, probeFacts } from "./probe";
import { harnessLogins, removeStaleSetupTokenFolders } from "./harnesses";
import { deleteArchivedSessionFiles } from "./harnesses/archived-session-files";
import { makeSessionLanes, sessions } from "./sessions";
import { makeSessionSkillsFolders } from "./skills";
import { HERCULE_SKILL, SESSION_ORIENTATION } from "./sessions/skill";
import { prepareTooling, type Tooling } from "./sessions/tooling";
import { reconnect, streamReconnectSignals } from "./reconnect";
import { CONTROLLER_URL_SCHEMES, NotEnrolled, readRunnerFile } from "./runner-file";
import { acceptControllerMove } from "./repoint";
import { connect, type RunnerRetired } from "./socket";
import { readDiskAndMemory } from "./metrics";
import { makeWorkspaceSteps } from "./workspace-steps";
import { makeWorkspaces } from "./workspaces";
import { makeRegistry } from "./workspaces/registry";

/** Lists this machine's network addresses, sorted so two readings can be compared. */
const listNetworkAddresses = (): ReadonlyArray<string> =>
  Object.values(networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .map((entry) => entry.address)
    .sort();

/**
 * Checks that the stored controller URL is an http or https URL. Fails with
 * `NotEnrolled` when it is not.
 *
 * This is the only place the stored URL is checked. Every later step builds a
 * request URL from it, so an invalid hand-edited value is reported here with
 * the field name, instead of failing deep inside a connection attempt.
 */
const validateControllerUrl = (
  home: string,
  controllerUrl: string,
): Effect.Effect<void, NotEnrolled> => {
  const url = URL.parse(controllerUrl);
  const wrong =
    url === null
      ? "is not a URL"
      : CONTROLLER_URL_SCHEMES.includes(url.protocol)
        ? undefined
        : "is not http or https";
  if (wrong === undefined) return Effect.void;
  return Effect.fail(
    new NotEnrolled({
      message:
        // The URL is not echoed: a hand-edited one can hold a password or a token,
        // and this message reaches the log and the local runner's controller.
        `controllerUrl in ${locateRunnerFile(home)} ${wrong}. ` +
        "Run `hercule runner set-controller <controller-url>` to point this machine at a valid controller URL.",
    }),
  );
};

/**
 * The runner could not install the `hercule` link and the session skill. This
 * is its own error because reconnecting will not fix it: the user has to make
 * the directory writable, or remove whatever is in the way.
 */
export class ToolingUnavailable extends Schema.TaggedError<ToolingUnavailable>()(
  "ToolingUnavailable",
  { message: Schema.String },
) {}

/**
 * The runner could not open its file clock, the file whose ctime times every
 * command and edit it observes (spec 19 section 4.1). Reconnecting will not fix it.
 */
export class FileClockUnavailable extends Schema.TaggedError<FileClockUnavailable>()(
  "FileClockUnavailable",
  { message: Schema.String },
) {}

/**
 * Installs the `hercule` link and the session skill on this machine. Fails with
 * `ToolingUnavailable` when they cannot be written.
 *
 * The daemon does not start without them, because sessions on a runner
 * without them cannot call Hercule at all.
 */
const prepareRunnerTooling = (
  home: string,
  storageDir: string,
): Effect.Effect<Tooling, ToolingUnavailable> =>
  Effect.tap(
    Effect.try({
      try: () =>
        prepareTooling({
          home,
          storageDir,
          execPath: process.execPath,
          orientation: SESSION_ORIENTATION,
          skill: HERCULE_SKILL,
        }),
      catch: (error) =>
        new ToolingUnavailable({
          message:
            `could not install hercule and the session skill under ${locateRunnerDir(home)}: ` +
            `${error instanceof Error ? error.message : String(error)}. ` +
            "Without them, no session on this machine can call Hercule.",
        }),
    }),
    () =>
      // The link points at this process's executable. That is the `hercule`
      // CLI only in a compiled build; from a source checkout it is bun. Warn
      // once here, instead of leaving a session to find out when its first
      // call runs bun instead of hercule.
      locateCompiledBinary() !== undefined
        ? Effect.void
        : Effect.logWarning(
            `This runner is not the compiled binary, so ${joinPath(locateRunnerDir(home), "bin", "hercule")} ` +
              `points at ${process.execPath}: a session calling \`hercule\` gets bun.`,
          ),
  );

/**
 * Runs the runner daemon until the controller retires this runner. Fails with
 * `NotEnrolled` when `runner.json` is missing or invalid, or the credential
 * socket cannot be served, with `ToolingUnavailable` when the tooling
 * cannot be installed, and with `FileClockUnavailable` when the file clock
 * cannot be opened.
 *
 * The facts are probed again for each connection attempt, so a machine that
 * gained memory between two connections reports it in the second hello.
 */
export const runDaemon = (
  home: string,
): Effect.Effect<never, NotEnrolled | RunnerRetired | ToolingUnavailable | FileClockUnavailable> =>
  Effect.scoped(
    Effect.gen(function* () {
      const pin = yield* readRunnerFile(home);
      yield* validateControllerUrl(home, pin.controllerUrl);
      // Refreshed on a verified re-point so B's web app can read /identity
      // without restarting this daemon.
      let controllerUrl = pin.controllerUrl;
      const applyControllerMove = (message: ForwardingPointer) =>
        Effect.gen(function* () {
          const move = yield* acceptControllerMove({
            home,
            publicKey: pin.controllerPublicKey,
            newAddress: message.newAddress,
            signature: message.signature,
          });
          if (move === "accepted") controllerUrl = message.newAddress;
          return move;
        });
      // Start the listener before the first probe, so the facts report the
      // port a browser will actually find this runner on.
      const identityPort = yield* serveIdentity({
        runnerId: pin.runnerId,
        readControllerUrl: () => controllerUrl,
        port: IDENTITY_PORT,
      });
      // Everything this machine stores for its controller lives in this
      // directory. So when the machine joins again, every harness login,
      // workspace and cache stays behind with the old runner identity.
      const storageDir = joinPath(locateRunnerDir(home), pin.storageDirectory);
      // No other user on the machine may read a session's workspace or the
      // credential socket.
      mkdirSync(storageDir, { recursive: true, mode: 0o700 });
      // The disk the facts and the metrics describe is the one this directory
      // is on, because that is where the sessions' files grow.
      const probe = probeFacts(buildThisMachine(storageDir), identityPort);
      // The working directories of sessions without a workspace, one per
      // session. They can be deleted at any time.
      const scratchDir = joinPath(storageDir, "scratch");
      // The images attached to each session's input, one directory per
      // session, removed when the session exits.
      const attachmentsDir = joinPath(storageDir, "attachments");
      // The files the edit watch times commands with: one marks directory per
      // session start, and the runner's file clock.
      const editMarksDir = joinPath(storageDir, "edit-marks");
      // The skills of each session start, one folder per start, removed when
      // the session exits.
      const sessionSkillsDir = joinPath(storageDir, "session-skills");
      // The record of the private folders harness adapters make for their
      // processes (`makeRecordedFolders`). It sits beside the storage
      // directories, not in one, so a runner that joined again still removes
      // the folders its earlier identity left in the temp directory.
      const recordedFoldersDir = joinPath(locateRunnerDir(home), "recorded-folders");
      const socketPath = buildSocketPath(storageDir);
      // The folders this runner could not remove. Every place that removes
      // folders tells it the outcome, and each connection reports its list.
      const folderProblems = yield* makeFolderProblems();
      const recordedFolders = makeRecordedFolders(recordedFoldersDir, socketPath, folderProblems);
      // The runner's own git gets its credentials the same way a session's git
      // does: through this socket, with nothing written to disk.
      // Lives as long as the daemon, like the workspaces it measures. Its
      // worker measures every workspace nothing has measured yet, once.
      const diskMeasurements = yield* makeDiskMeasurements({
        storageDir,
        registry: makeRegistry(storageDir),
        measureFolder: makeFolderMeasurer(),
      });
      sessions.observeWorkspaceSessions(diskMeasurements.sessionChanges);
      // Lives as long as the daemon, like the workspaces that signal it.
      const workspaceRemovals = yield* Queue.sliding<void>(1);
      const workspaces = yield* makeWorkspaces({
        storageDir,
        gitEnv: buildGitCredentialEnv({ socketPath }),
        deleteArchivedSessionFiles: (sessions) => deleteArchivedSessionFiles(storageDir, sessions),
        observer: diskMeasurements,
        workspaceRemovals,
      });
      const workspaceSteps = makeWorkspaceSteps({
        storageDir,
        workspaces,
        socketPath,
        baseEnv: process.env,
      });
      const credentials = makeCredentialRelay();
      // Like the relay, it outlives any one connection: a session keeps its
      // token through a reconnect.
      const githubTokenCopies = makeGithubTokenCopies({ ask: credentials.askGithubToken });
      yield* Effect.acquireRelease(
        // A second daemon on the same Hercule Home could give this machine's
        // credential helpers another controller's credentials. So the daemon
        // fails to start instead of taking over the socket.
        Effect.tryPromise({
          try: () =>
            serveCredentialSocket({
              path: socketPath,
              ask: credentials.ask,
              readGithubToken: githubTokenCopies.read,
            }),
          catch: (error) =>
            new NotEnrolled({
              message: error instanceof Error ? error.message : String(error),
            }),
        }),
        (server) => Effect.promise(() => server.close()),
      );
      // No session outlives this process, so anything in these directories
      // was left behind by the last run. Delete them here, so they do not
      // grow with every crash.
      //
      // Each leftover is removed on its own, so every one that cannot be
      // deleted (for example one that holds files a container created as
      // root) is found, and each is reported with its path and the reason
      // (`removeFolderChildren`). None stops the start: leftovers are
      // cleanup, not a precondition.
      //
      // The runner makes folders inside `edit-marks/sessions` while it runs,
      // so that folder is wiped child by child on its own, inside the wipe of
      // `edit-marks`, which then leaves it alone. The other three hold one unrelated
      // folder per session, with nothing the runner makes things in.
      const sessionMarksRoot = buildSessionMarksRoot(editMarksDir);
      removeFolderChildren(folderProblems, scratchDir);
      removeFolderChildren(folderProblems, attachmentsDir);
      removeFolderChildren(folderProblems, editMarksDir, [sessionMarksRoot]);
      removeFolderChildren(folderProblems, sessionSkillsDir);
      // The folders harness processes had when the last run ended. They are in
      // the machine's temp directory and the Harness Homes, so they are found
      // through the record the adapters keep, never by name.
      yield* sweepRecordedFolders(recordedFoldersDir, socketPath, folderProblems);
      // A token login keeps its scratch folder in the machine's temp directory,
      // where a runner killed in the middle of one leaves it.
      removeStaleSetupTokenFolders(tmpdir(), Date.now());
      const sessionSkillsFolders = makeSessionSkillsFolders({
        sessionSkillsDir,
        credential: pin.credential,
        readControllerUrl: () => controllerUrl,
      });
      // On the filesystem of the mark files, which the gates stamp on the
      // same clock.
      const fileClockPath = joinPath(editMarksDir, "clock");
      const fileClock = yield* Effect.try({
        try: () => openFileClock(fileClockPath),
        catch: (error) =>
          new FileClockUnavailable({
            message: `could not open the file clock at ${fileClockPath}: ${error instanceof Error ? error.message : String(error)}`,
          }),
      });
      // The wipe above may have failed on the clock's file of the last run,
      // and opening it took the file into use again.
      folderProblems.reused(fileClockPath);
      // Install, once per start, the link and skill every session on this
      // machine uses to call Hercule. Doing it at every start means an upgraded
      // binary replaces the previous build's symlink and skill text
      // (spec 15 section 2, spec 06 section 9.3).
      const { binDir, herculeTool } = yield* prepareRunnerTooling(
        home,
        joinPath(locateRunnerDir(home), pin.storageDirectory),
      );
      // Watch the sessions' events for the life of the daemon, whether or not
      // a connection is up. Forked before the first connection, so no event of
      // a session is published before the watch listens.
      yield* Effect.forkScoped(sessions.watch);
      // The sessions' frames run in lanes that outlive each connection, so a
      // dropped connection does not wait for a harness call in flight.
      const lanesScope = yield* Scope.make();
      const sessionLanes = yield* Scope.provide(makeSessionLanes, lanesScope);
      return yield* reconnect({
        // Re-read runner.json on every attempt so a re-point that rewrote
        // controllerUrl is used on the next dial, including A's local runner.
        attempt: Effect.gen(function* () {
          const pin = yield* readRunnerFile(home);
          yield* validateControllerUrl(home, pin.controllerUrl);
          const facts = yield* probe;
          return yield* connect({
            pin,
            facts,
            probe,
            readDiskAndMemory: readDiskAndMemory(storageDir),
            storageDir,
            scratchDir,
            attachmentsDir,
            editMarksDir,
            fileClock,
            attachments: makeAttachmentCache({
              controllerUrl: pin.controllerUrl,
              credential: pin.credential,
            }),
            attachmentUploader: makeAttachmentUploader({
              controllerUrl: pin.controllerUrl,
              credential: pin.credential,
            }),
            sessionSkillsFolders,
            workspaces,
            workspaceRemovals,
            diskMeasurements,
            workspaceSteps,
            socketPath,
            credentials,
            githubTokenCopies,
            harnessLogins,
            sessions,
            sessionLanes,
            binDir,
            herculeTool,
            recordedFolders,
            folderProblems,
            followForwardingPointer: applyControllerMove,
          });
        }),
        signals: streamReconnectSignals({ now: () => Date.now(), addresses: listNetworkAddresses }),
      }).pipe(
        // The loop ends on its own only when the controller retires this
        // runner, and nothing has asked the sessions to stop. Each live
        // session would then keep this process running:
        //
        // - its harness is a child process the process waits for;
        // - its absolute deadline is a timer of hours, and a timer keeps the
        //   process running until it fires. The timer is cancelled only when
        //   the watch sees the session's exit, so a session that exits just as
        //   the controller retires the runner keeps it too.
        //
        // Closing the lanes first waits for the session work still in them.
        // A start that was handing its input over when the stop signal came
        // may have launched a harness after the stop signal's own shutdown,
        // and this shutdown stops it.
        Effect.ensuring(Scope.close(lanesScope, Exit.void)),
        // The watch above is still running here, which is what lets the
        // shutdown wait for each exit and cancel its timers.
        Effect.ensuring(sessions.shutdown("runner_restart")),
      );
    }),
  );

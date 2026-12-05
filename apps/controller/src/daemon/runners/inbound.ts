/**
 * The only consumer of what the fleet reports:
 *
 * - the sessions a runner holds, and what happens in them;
 * - the result of provisioning a workspace, and of each workspace step;
 * - the disk usage of a runner and of its workspaces;
 * - the git credentials and the GitHub tokens a runner asks for;
 * - the end of a device login, and a change in a runner's harnesses, which
 *   each call for a fresh probe;
 * - every change that may have given a runner room for more work.
 *
 * There are two queues, each read by its own fiber. Session traffic has its
 * own queue, so a session's events are applied in the order the runner
 * numbered them, and the rest of the fleet's reports do not wait behind them.
 * Work that waits on a runner, such as a flush or a dispatch, is forked and
 * never done inline. A failure in one item is logged and dropped, so one
 * report that fails to write does not stop the traffic of every other runner.
 */
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { withTransaction } from "../../db";
import { ConnectionTypes } from "../../connections";
import { AuditLog } from "../../events";
import { SessionTokens } from "../../permissions";
import { PromotionState } from "../../promotion";
import {
  JoinTokens,
  RunnerConnections,
  RunnerService,
  RunnerServiceLayer,
  type FleetTraffic,
  type SessionTraffic,
} from "../../runners";
import { RunService, WorkspaceSteps } from "../../runs";
import { Settings } from "../../settings";
import { Secrets } from "../../secrets";
import { SessionService } from "../../sessions";
import type { TaskService } from "../../tasks";
import { WorkspaceService } from "../../workspaces";
import { absorbFailures, forkAndAbsorbFailures } from "../../absorbing";
import { DiscussionInputs } from "../discussions";
import { ProviderAccountProbing } from "../provider-accounts";
import { Dispatch, Live, makeGatewayToolNaming, makeGithubTokenAnswers } from "../sessions";
import { BranchLinks, BranchLinksLayer } from "../tasks";
import { TextGenerationTargetChanges } from "../text-generation";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const connections = yield* RunnerConnections;
  const sessions = yield* SessionService;
  const workspaces = yield* WorkspaceService;
  const runners = yield* RunnerService;
  const runs = yield* RunService;
  const promotion = yield* PromotionState;
  const workspaceSteps = yield* WorkspaceSteps;
  const probing = yield* ProviderAccountProbing;
  const targetChanges = yield* TextGenerationTargetChanges;
  const { dispatch } = yield* Dispatch;
  const { sendClaimed, deliverQueuedInput } = yield* Live;
  const { tellSession } = yield* DiscussionInputs;
  const { answerGithubTokenRequest } = yield* makeGithubTokenAnswers;
  const branchLinks = yield* BranchLinks;
  const { restoreGatewayToolName } = yield* makeGatewayToolNaming;

  const applyFleetTraffic = (traffic: FleetTraffic): Effect.Effect<void, SqlError> => {
    switch (traffic._tag) {
      case "workspaceReported":
        return Effect.gen(function* () {
          // This is the only place the domains meet. The workspaces domain
          // records the runner's report, and the sessions and runs domains
          // decide what it means for the sessions and runs working in the
          // workspace. All the writes are one transaction, so a failed
          // workspace and the work it strands are updated together or not at
          // all.
          // Held while a promotion freezes the controller, like a run's
          // writes, and never applied once it is sealed. A report applied
          // after the copy would be missing on the new machine, which sends
          // the runner what it still waits on when the runner connects.
          const { settled, branchChanged } = yield* promotion.whenServing(
            withTransaction(
              sql,
              Effect.gen(function* () {
                const outcome = yield* workspaces.reported(traffic.runnerId, traffic.report);
                const { settled } = outcome;
                // A workspace that failed ends the queued sessions waiting on
                // it, with the runner's error message as the reason, and fails
                // the runs working in it.
                if (settled?.moved === "failed") {
                  const { message } = traffic.report;
                  yield* sessions.endQueuedForWorkspace(settled.workspaceId, message ?? null);
                  yield* runs.failRunsInWorkspace(
                    settled.workspaceId,
                    message ?? "The runner could not provision the workspace, and gave no reason.",
                  );
                }
                return outcome;
              }),
            ),
          );
          // A checkout on a new branch may now be the branch of a pull request
          // that Hercule already holds. The link is a database write of its
          // own, after the report is committed.
          if (branchChanged) {
            yield* absorbFailures(
              "Linking the pull requests on a Task's branch failed",
              promotion.whenServing(Effect.asVoid(branchLinks.linkEntitiesByBranch())),
            );
          }
          // A workspace that became ready lets its waiting sessions start. The
          // dispatch sends frames to the runner, so it runs after the commit,
          // on its own fiber.
          if (settled?.moved === "ready") {
            yield* forkAndAbsorbFailures(
              "Dispatching sessions to a ready workspace failed",
              dispatch(traffic.runnerId),
            );
          }
        });
      case "diskUsageReported":
        // One transaction for the workspaces' entries and the runner's totals,
        // so a screen never reads totals from one report beside entries from
        // another. Held while a promotion freezes the controller, and never
        // applied once it is sealed, like a workspace report. The runner sends
        // its disk usage again after it connects to the new machine.
        return promotion.whenServing(
          withTransaction(
            sql,
            Effect.asVoid(
              Effect.all([
                workspaces.recordDiskUsage(traffic.runnerId, traffic.diskUsage.workspaces),
                runners.recordDiskUsage(traffic.runnerId, traffic.diskUsage.runner),
              ]),
            ),
          ),
        );
      case "credentialRequested":
        // The credential is valid for this one request only, so it is sent
        // straight back on the connection that asked, and never stored.
        // Forked, because a token inside its refresh margin is refreshed by
        // calling GitHub, which can take a while, and the rest of the fleet's
        // traffic is read in this one queue.
        return forkAndAbsorbFailures(
          "Answering a runner's git credential request failed",
          Effect.flatMap(workspaces.credentialAnswer(traffic.runnerId, traffic.request), (answer) =>
            Effect.asVoid(connections.tell(traffic.runnerId, answer)),
          ),
        );
      case "githubTokenRequested":
        // Forked, because a stale token is refreshed by calling GitHub, which
        // can take a while, and the rest of the fleet's traffic is read in
        // this one queue.
        return forkAndAbsorbFailures(
          "Answering a runner's GitHub token request failed",
          answerGithubTokenRequest(traffic.runnerId, traffic.request),
        );
      case "workspaceStepReported":
        return Effect.gen(function* () {
          const { runnerId, result } = traffic;
          yield* runs.completeStep(runnerId, result);
          // The step's end is recorded now, or was already, or the result
          // was ignored because the runner has no business with the step.
          // Either way the controller never asks for this result again, so
          // the step is settled, and the runner deletes its result file. For a
          // step in a repo's main workspace, which is never deleted, nothing
          // else deletes it.
          const { runId, stepId, iteration } = result;
          workspaceSteps.settle([{ runnerId, runId, stepId, iteration }]);
        });
      case "workspaceStepsReported":
        // The runner holds steps whose records ended while it was away, for
        // example because their run was cancelled. Each one is settled.
        return Effect.map(
          runs.listEndedWorkspaceSteps(traffic.runnerId, traffic.report.steps),
          workspaceSteps.settle,
        );
      case "loginEnded":
        // A device login reads nothing back, so its end carries no outcome.
        // A fresh probe of the account in that harness on that runner tells
        // whether the user finished it, and announces the new snapshot to
        // everyone watching.
        // Forked, because the probe waits on the runner. The probe runs only
        // for a login this controller started.
        return forkAndAbsorbFailures(
          "Probing a provider account after its sign-in ended failed",
          probing.probeAfterLoginEnd(traffic.runnerId, traffic.ended.requestId),
        );
      case "harnessesChanged":
        // A harness appeared, went away or moved on this runner, so the pairs
        // the runner could be probed for are not the ones it was last probed
        // for. Forked, because the probes wait on the runner.
        return forkAndAbsorbFailures(
          "Probing a runner's provider accounts after its harnesses changed failed",
          probing.sweepRunner(traffic.runnerId),
        );
      case "placementsChanged":
        // Forked, like the dispatch for a ready workspace: filling a runner's
        // free room takes a transaction and a credential read per session, and
        // the rest of the fleet must not wait behind one runner. The runner
        // may also have become placeable without reconnecting, for example by
        // being undrained, so the runs and the text generations waiting for
        // a runner are woken too.
        return Effect.andThen(
          forkAndAbsorbFailures("Dispatching to a freed slot failed", dispatch(traffic.runnerId)),
          Effect.andThen(runs.wakeRunsWaitingForRunner(), targetChanges.announce()),
        );
    }
  };

  /**
   * Applies one frame of a runner's session traffic.
   *
   * Each write waits while a promotion freezes the controller, and is never
   * made once it is sealed, like a workspace report. The new machine's copy
   * of the data must be the last state this controller acted on. A session
   * that exited after the copy would otherwise free its slot here, and this
   * controller would start the next queued session or send the next queued
   * input, which the new machine then hands out again from its copy. The
   * frames held back by a seal are lost, which spec 03 section 8.2 accepts
   * for session events reported between the copy and the runner's reconnect
   * to the new machine. While a freeze lasts, the queue waits behind the
   * held frame, so the frames are still applied in order once it ends.
   *
   * The work each write leads to is forked after the gate, not inside it,
   * so it passes the gate on its own once the write is done.
   */
  const ingestSessionTraffic = (
    traffic: SessionTraffic,
  ): Effect.Effect<void, SqlError | Schema.SchemaError> =>
    Effect.gen(function* () {
      if (traffic.frame._tag === "sessionsReport") {
        const toStop = yield* promotion.whenServing(
          sessions.bound(traffic.runnerId, traffic.frame.sessions),
        );
        // Mark the runner only after the write is committed. The mark lives in
        // a `Map`, which does not roll back, so a report that failed to write
        // must not make the runner dispatchable.
        yield* connections.markSessionsReported(traffic.runnerId, traffic.connection);
        // A process for a session the controller has already ended keeps
        // running without a token, and it blocks a resume of that session on
        // the runner. Nothing else would stop it, so the runner is told to.
        // An archived session still running is stopped here too: the stop sent
        // when it was archived may have been lost.
        for (const id of toStop) {
          yield* connections.tell(traffic.runnerId, sessions.stopping(id));
        }
        yield* forkAndAbsorbFailures(
          "Dispatching after a runner's sessions report failed",
          dispatch(traffic.runnerId),
        );
        return;
      }
      if (traffic.frame._tag === "filesEdited") {
        return yield* promotion.whenServing(
          sessions.applyFilesEdited(traffic.runnerId, traffic.frame),
        );
      }
      if (traffic.frame._tag === "accountUsageReported") {
        return yield* promotion.whenServing(
          sessions.applyAccountUsageReported(traffic.runnerId, traffic.frame),
        );
      }
      if (traffic.frame._tag === "sessionInputResult") {
        return yield* promotion.whenServing(
          sessions.applyInputResult(traffic.runnerId, traffic.frame),
        );
      }
      const { seq } = traffic.frame;
      // A gateway tool the harness knows by a changed name is stored under
      // its own name, so no client has to map it back.
      const event = yield* restoreGatewayToolName(traffic.frame.event);
      // The fold reads and publishes but writes nothing, so it runs outside
      // the transaction. A browser watching the session gets the delta
      // whether or not the write succeeds.
      const report = yield* sessions.foldReport(traffic.runnerId, seq, event);
      if (report === undefined) return;
      // A turn that ended with no other input to send is when a session is
      // told about its Discussions. Every other waiting input goes first, and
      // the Discussion Input follows when that input's turn ends.
      //
      // The tell is forked, because it waits on the runner, but the report
      // keeps its admission at the promotion gate until the tell is counted
      // there too. A nested admission enters even while a freeze waits, so a
      // freeze always waits for the tell, and can never seal the database
      // with a turn's end that nobody told the session about.
      const applied = yield* promotion.whenServing(
        Effect.gen(function* () {
          const applied = yield* withTransaction(
            sql,
            sessions.applyReport(traffic.runnerId, event, report),
          );
          if (applied.turnEndedIdle === true) {
            const counted = yield* Deferred.make<void>();
            yield* forkAndAbsorbFailures(
              "Telling a session about its Discussions failed",
              promotion.whenServing(
                Effect.andThen(
                  Deferred.succeed(counted, undefined),
                  tellSession(event.sessionId, "turnEnd"),
                ),
              ),
            );
            yield* Deferred.await(counted);
          }
          return applied;
        }),
      );
      // The claimed input is sent after the commit, because the send waits on
      // the runner. A session that exited has freed a slot on its runner.
      if (applied.claimedInput !== undefined) {
        yield* forkAndAbsorbFailures(
          "Sending a session's queued input failed",
          sendClaimed(applied.claimedInput),
        );
      }
      if (applied.moved === "exited") {
        yield* forkAndAbsorbFailures(
          "Dispatching to a freed slot failed",
          dispatch(traffic.runnerId),
        );
      }
      // A session that exited while input waited for it is resumed in place,
      // so the input runs, unless the session service holds it back.
      if (applied.exitedHoldingInput === true) {
        yield* forkAndAbsorbFailures(
          "Resuming an exited session for its waiting input failed",
          deliverQueuedInput(event.sessionId),
        );
      }
    });

  return {
    driving: Stream.runForEach(connections.fleetTraffic, (traffic) =>
      absorbFailures("Applying a runner's report failed", applyFleetTraffic(traffic)),
    ),

    ingesting: Stream.runForEach(connections.sessionTraffic, (traffic) =>
      absorbFailures("Recording a session report failed", ingestSessionTraffic(traffic)),
    ),
  };
});

export class Inbound extends Context.Service<Inbound, Effect.Success<typeof make>>()(
  "hercule/controller/daemon/Inbound",
) {}

export const InboundLayer: Layer.Layer<
  Inbound,
  never,
  | SqlClient.SqlClient
  | RunnerConnections
  | SessionService
  | WorkspaceService
  | JoinTokens
  | Settings
  | AuditLog
  | RunService
  | WorkspaceSteps
  | ProviderAccountProbing
  | PromotionState
  | Dispatch
  | Live
  | SessionTokens
  | ConnectionTypes
  | Secrets
  | TextGenerationTargetChanges
  | DiscussionInputs
  | TaskService
> = Layer.effect(Inbound)(make).pipe(
  Layer.provide(BranchLinksLayer),
  // The runner service is built here from the same layer the HTTP routes use, so
  // the controller keeps one runner service and the boot offers it to nobody
  // else.
  Layer.provide(RunnerServiceLayer),
);

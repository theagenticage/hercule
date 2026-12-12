/**
 * Agent steps: the parts of the run engine (`engine.ts`) that only an agent
 * step has.
 *
 * An agent step is a workspace step, so the engine pins its run to a runner
 * as it does for a workspace action. What differs is how the step starts and
 * how it ends:
 *
 * - It starts by opening a session: the step's prompt, rendered for this
 *   iteration, becomes the first input of a new session of the step's
 *   Agent, or the next input of the session an earlier iteration ran in.
 *   The step record stores the session's id. The runner reports the turn
 *   that answers the prompt as the step's result.
 * - It ends with that result, whose output the runner has already checked
 *   against the step's `outputSchema`, or with a failure whose code names
 *   why: the turn's output did not match the schema, or the session ended
 *   before the turn did.
 */
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import { isSqlError } from "effect/sql/SqlError";
import { MAX_PROMPT_LENGTH, type StepError, type WorkflowDefinition } from "@hercule/contract";
import type { WorkspaceStepFailureCode } from "@hercule/protocol";
import { buildRunActor, CurrentActor } from "../actor";
import { agentRepository } from "../agents";
import { afterCommit, nowIso, withTransaction } from "../db";
import { renderInputTemplate } from "../expressions";
import { ProviderAccountRunners, providerAccountRepository } from "../provider-accounts";
import type { PlacementCandidate } from "../runners";
import type { StoredSession } from "../sessions";
import { RunExecutor } from "./executor";
import { runRepository, type ExecutionFailureReason, type StoredRun } from "./repository";
import { buildRunContext } from "./run-context";
import { ENDED, WAITS_FOR_RUNNER, type StepKind, type StepRecordKey } from "./step";
import { describeMissingAgentHost, type AgentHosts } from "./missing-agent-host";
import { isUnfinished } from "./step-records";
import { WorkspaceSteps, type AgentStep } from "./workspace-steps";

/**
 * Returns the agent step of a run's plan with this id, or `undefined` when
 * the step with this id is not an agent step.
 */
export const findAgentStep = (plan: WorkflowDefinition, stepId: string): AgentStep | undefined => {
  const step = plan.steps.find((candidate) => candidate.id === stepId);
  return step?.kind === "agent" ? step : undefined;
};

/**
 * Returns the session an agent step's next iteration continues: the session
 * of the step's latest record that has one. Returns `undefined` when the
 * step has `freshSession` set, or no earlier record has a session, so the
 * iteration starts a new session.
 */
const findPreviousStepSession = (run: StoredRun, step: AgentStep): string | undefined => {
  if (step.freshSession === true) return undefined;
  let latest: StoredRun["steps"][number] | undefined;
  for (const record of run.steps) {
    if (record.stepId !== step.id || record.sessionId === undefined) continue;
    if (latest === undefined || record.iteration > latest.iteration) latest = record;
  }
  return latest?.sessionId;
};

/**
 * Returns why a rendered prompt cannot be the input of a session, or
 * `undefined` when it can. A prompt needs text, and at most
 * `MAX_PROMPT_LENGTH` characters, the bounds of every prompt the API
 * accepts. A prompt outside them fails its step; it is never cut to fit.
 */
const checkRenderedPrompt = (
  prompt: string,
): { readonly error: StepError; readonly failureReason: ExecutionFailureReason } | undefined => {
  if (prompt.length === 0) {
    return {
      error: {
        code: "expression_error",
        message:
          "The prompt of this step rendered to empty text, and a session needs a prompt with text. Check the values its templates insert, such as an input left empty.",
      },
      failureReason: "expression-error",
    };
  }
  if (prompt.length > MAX_PROMPT_LENGTH) {
    return {
      error: {
        code: "input_too_large",
        message: `The prompt of this step renders to ${String(prompt.length)} characters, more than the ${String(MAX_PROMPT_LENGTH)} a prompt may hold. Shorten it, for example by passing only the part of a step's output the Agent needs.`,
      },
      failureReason: "step-failed",
    };
  }
  return undefined;
};

/**
 * Decides the reason a run fails with when one of its agent steps failed
 * with `code`, a code the runner reported:
 *
 * - `schema_failure`: the turn's output did not match the step's
 *   `outputSchema`, so the run fails with `schema-failure`;
 * - `session_failed`, or `interrupted` because the runner restarted while
 *   the turn ran: the session ended before the turn did, so the run fails
 *   with `session-failed`;
 * - `output_too_large`: the turn completed, but its output, such as its final
 *   message, was too large for the runner to send, so the run fails with
 *   `step-failed`;
 * - any other code fails the run with `step-failed`. Those codes belong to
 *   workspace actions, and a runner sends none of them for an agent step.
 */
export const decideAgentStepFailureReason = (
  code: WorkspaceStepFailureCode,
): ExecutionFailureReason => {
  switch (code) {
    case "schema_failure":
      return "schema-failure";
    case "session_failed":
    case "interrupted":
      return "session-failed";
    case "action_failed":
    case "timeout":
    case "unsupported_action":
    case "output_too_large":
      return "step-failed";
  }
};

/**
 * Where a workspace step of a run is to run, or why it does not start now:
 *
 * - `placed`: on this runner, in this workspace of the run, or in none for a
 *   run whose plan has no workspace, and on `checkoutBranch` when it is set:
 *   only the step whose start pinned the run, in a repo's main workspace
 *   whose workflow names a branch, switches the checkout to it;
 * - `ended`: the step and its run have failed;
 * - `waitsForRunner`: no runner can take the run now, and the step stays
 *   pending.
 *
 * The run engine decides it (`placeWorkspaceStep` in `engine.ts`), for an
 * action step and for an agent step alike.
 */
export type WorkspaceStepPlacement =
  | {
      readonly _tag: "placed";
      readonly runnerId: string;
      readonly workspaceId: string | null;
      readonly checkoutBranch: string | undefined;
    }
  | typeof ENDED
  | typeof WAITS_FOR_RUNNER;

/** The fields of a session that name the agent step it runs, if any. */
type SessionOfStep = Pick<StoredSession, "id" | "runId">;

/** What starting an agent step needs from the run engine. */
interface AgentStepNeeds {
  /** Fails a step record and its run, inside the caller's transaction. */
  readonly writeStepFailure: (
    runId: string,
    attempt: StepRecordKey,
    error: StepError,
    failureReason: ExecutionFailureReason,
    at: string,
  ) => Effect.Effect<void, SqlError>;
  /**
   * Pins the run to a runner, unless it is pinned already, and opens the
   * run's workspace there when its plan has one.
   */
  readonly placeOnRunner: (
    run: StoredRun,
    record: StepRecordKey,
    at: string,
  ) => Effect.Effect<WorkspaceStepPlacement, SqlError>;
}

/**
 * Builds the run engine's agent step operations:
 *
 * - `agentSteps`, the agent step `StepKind`, starts an agent step's pending
 *   record. A running agent step's record is on its runner, which reports
 *   it, so it is never resumed;
 * - `filterAgentHosts` narrows the runners a run can be pinned to;
 * - `failStepsOfEndedSessions` and `failStepWithDroppedPrompt` fail a
 *   running agent step whose turn no runner will report.
 */
export const makeAgentSteps = ({ writeStepFailure, placeOnRunner }: AgentStepNeeds) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runs = yield* runRepository;
    const executor = yield* RunExecutor;
    const agents = yield* agentRepository;
    const providerAccounts = yield* providerAccountRepository;
    const accountRunners = yield* ProviderAccountRunners;
    const workspaceSteps = yield* WorkspaceSteps;

    /**
     * Returns the Agent's name and where it can run: on the runners that can
     * run the Agent's provider account in the Agent's harness (the account's
     * default when the Agent names none), with the reason for each runner that
     * cannot. An Agent whose account is gone, and that names no harness, runs
     * nowhere. Returns `undefined` when the Agent no longer exists. Placing the
     * step's session refuses a deleted Agent, with a message that says so.
     */
    const listAgentHosts = (agentId: string): Effect.Effect<AgentHosts | undefined, SqlError> =>
      Effect.gen(function* () {
        const agent = yield* agents.read(agentId);
        if (Option.isNone(agent)) return undefined;
        const account = yield* providerAccounts.one(agent.value.providerAccountId);
        const harnessId = agent.value.harnessId ?? Option.getOrUndefined(account)?.defaultHarnessId;
        if (harnessId === undefined) {
          return {
            agentName: agent.value.name,
            available: {
              runnerIds: [],
              subject: agent.value.name,
              noRunnerMessage: `the provider account of ${agent.value.name} no longer exists`,
              refusals: new Map(),
            },
          };
        }
        return {
          agentName: agent.value.name,
          available: yield* accountRunners.list(agent.value.providerAccountId, harnessId),
        };
      });

    /**
     * Returns the running record of the agent step that runs in `session`,
     * with its run's id. Returns `undefined` when no agent step started the
     * session, when the step's run has ended, or when no record of the step
     * is running in the session.
     */
    const findRunningStepOfSession = (
      session: SessionOfStep,
    ): Effect.Effect<
      { readonly runId: string; readonly record: StepRecordKey } | undefined,
      SqlError
    > =>
      Effect.gen(function* () {
        if (session.runId === null) return undefined;
        const run = yield* runs.read(session.runId);
        if (Option.isNone(run) || !isUnfinished(run.value.status)) return undefined;
        const record = run.value.steps.find(
          (candidate) => candidate.status === "running" && candidate.sessionId === session.id,
        );
        return record === undefined ? undefined : { runId: run.value.id, record };
      });

    /**
     * Fails a running agent step record with `session_failed`, and its run
     * with `session-failed`, inside the caller's transaction. Once the
     * transaction has committed, the Run Executor stops the run's execution,
     * which may still carry out a parallel controller step.
     */
    const failStepOfSession = (
      { runId, record }: { readonly runId: string; readonly record: StepRecordKey },
      message: string,
      at: string,
    ): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        yield* writeStepFailure(
          runId,
          record,
          { code: "session_failed", message },
          "session-failed",
          at,
        );
        yield* afterCommit(() => executor.stop([runId]));
      });

    return {
      /**
       * Fails the running agent step of each session in `ended`, sessions
       * the controller has just ended itself, with `message` as the step's
       * error. No runner saw those sessions end, so no runner will report
       * their steps' turns. Joins the caller's transaction, which ended the
       * sessions. A session that runs no agent step, or whose step has no
       * record running in it, is skipped.
       */
      failStepsOfEndedSessions: (
        ended: ReadonlyArray<SessionOfStep>,
        message: string,
      ): Effect.Effect<void, SqlError> =>
        Effect.gen(function* () {
          const at = yield* nowIso;
          for (const session of ended) {
            const step = yield* findRunningStepOfSession(session);
            if (step !== undefined) yield* failStepOfSession(step, message, at);
          }
        }),

      /**
       * Fails the running agent step of `session` with `message` as the
       * step's error, when the iteration of its running record is among
       * `droppedIterations`: the step iterations whose prompts the sessions
       * domain cancelled before they left the controller. No runner saw
       * those prompts, so none will report their turns. Does nothing when
       * the list is empty, when the session runs no agent step, or when its
       * running record is for another iteration. Joins the caller's
       * transaction as a savepoint.
       */
      failStepWithDroppedPrompt: (
        session: SessionOfStep,
        droppedIterations: ReadonlyArray<number>,
        message: string,
      ): Effect.Effect<void, SqlError> =>
        withTransaction(
          sql,
          Effect.gen(function* () {
            if (droppedIterations.length === 0) return;
            const step = yield* findRunningStepOfSession(session);
            if (step === undefined || !droppedIterations.includes(step.record.iteration)) return;
            yield* failStepOfSession(step, message, yield* nowIso);
          }),
        ),

      /**
       * Returns the runners among `candidates` that can host every agent
       * step of `plan`: those signed in to the provider account of each
       * Agent the steps name, in the Agent's harness. A plan with no agent step keeps every
       * candidate. Returns `noHost`, with a message for the user, when
       * `candidates` is not empty and none of them can: the message says what
       * stops each Agent on each candidate (see `describeMissingAgentHost`).
       *
       * A runner signed in to an account stays a host while it is offline,
       * so a run whose host is offline waits for it rather than failing.
       */
      filterAgentHosts: (
        plan: WorkflowDefinition,
        candidates: ReadonlyArray<PlacementCandidate>,
      ): Effect.Effect<
        | { readonly _tag: "hosts"; readonly candidates: ReadonlyArray<PlacementCandidate> }
        | { readonly _tag: "noHost"; readonly message: string },
        SqlError
      > =>
        Effect.gen(function* () {
          const agentIds = [
            ...new Set(plan.steps.flatMap((step) => (step.kind === "agent" ? [step.agent] : []))),
          ];
          const hosts = (yield* Effect.forEach(agentIds, listAgentHosts)).filter(
            (agentHosts) => agentHosts !== undefined,
          );
          const hosting = candidates.filter((candidate) =>
            hosts.every(({ available }) => available.runnerIds.includes(candidate.id)),
          );
          if (candidates.length === 0 || hosting.length > 0) {
            return { _tag: "hosts", candidates: hosting } as const;
          }
          return {
            _tag: "noHost",
            message: describeMissingAgentHost(
              hosts,
              candidates.map(({ id }) => id),
            ),
          } as const;
        }),

      /**
       * The agent step `StepKind`. A running record is never resumed: it
       * runs on its runner, which reports it. `start` starts a pending
       * record of an agent step, inside the caller's transaction:
       *
       * 1. renders the step's prompt against the run's context, with the
       *    values it inserts escaped so they start no skill
       *    (`renderInputTemplate`);
       * 2. pins the run to a runner, if it is not pinned yet;
       * 3. opens the step's session on that runner (see
       *    `WorkspaceSteps.openSession`), as the run: a new session, or the
       *    next input of the session the step's latest iteration ran in;
       * 4. moves the record to `running` with the session's id.
       *
       * A prompt that cannot be rendered fails the step with
       * `expression_error`, and so does one that renders to empty text; one
       * longer than `MAX_PROMPT_LENGTH` fails it with `input_too_large`, so
       * neither pins the run nor opens a session. A session that cannot be
       * opened fails the step with `session_failed`. The run fails with
       * the step. Fails with
       * `StepRecordEnded` when the record is no longer pending.
       */
      agentSteps: {
        start: (run, record, at) =>
          Effect.gen(function* () {
            // The engine starts a record here only for a step of this plan
            // that is an agent step, and a run's plan never changes.
            const step = findAgentStep(run.plan, record.stepId);
            if (step === undefined) {
              return yield* Effect.die(
                `the plan of run ${run.id} has no agent step ${record.stepId}`,
              );
            }
            const rendered = yield* Effect.result(
              renderInputTemplate(step.prompt, buildRunContext(run)),
            );
            if (Result.isFailure(rendered)) {
              yield* writeStepFailure(
                run.id,
                record,
                {
                  code: "expression_error",
                  message: `The prompt of this step could not be rendered: ${rendered.failure.message}`,
                },
                "expression-error",
                at,
              );
              return ENDED;
            }
            const prompt = rendered.success;
            const refused = checkRenderedPrompt(prompt);
            if (refused !== undefined) {
              yield* writeStepFailure(run.id, record, refused.error, refused.failureReason, at);
              return ENDED;
            }
            const placed = yield* placeOnRunner(run, record, at);
            if (placed._tag !== "placed") return placed;
            const opened = yield* Effect.result(
              Effect.provideService(
                workspaceSteps.openSession({
                  step: { runId: run.id, stepId: record.stepId, iteration: record.iteration },
                  definition: step,
                  runnerId: placed.runnerId,
                  workspaceId: placed.workspaceId,
                  checkoutBranch: placed.checkoutBranch,
                  prompt,
                  title: `${run.plan.name} · ${record.stepId}`,
                  taskId: run.taskId,
                  previousSessionId: findPreviousStepSession(run, step),
                }),
                CurrentActor,
                buildRunActor(run, record.stepId),
              ),
            );
            if (Result.isFailure(opened)) {
              if (isSqlError(opened.failure)) return yield* Effect.fail(opened.failure);
              yield* writeStepFailure(
                run.id,
                record,
                { code: "session_failed", message: opened.failure.message },
                "session-failed",
                at,
              );
              return ENDED;
            }
            yield* runs.startStep(run.id, record, { sessionId: opened.success.sessionId }, at);
            // The session starts, or its prompt is delivered, once the
            // transaction commits.
            return { _tag: "started", execute: opened.success.send } as const;
          }),
        resume: () => undefined,
      } satisfies StepKind,
    };
  });

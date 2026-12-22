/**
 * Pure helpers for the values a session starts with:
 *
 * - validating the model options a caller picked,
 * - the timeouts a session runs under,
 * - the token limit a session compacts at,
 * - the spec for a session that continues another session's transcript.
 *
 * The caller reads the model catalog, the settings and the row and passes
 * them in, so these rules live in one place and have no dependencies.
 */
import * as Effect from "effect/Effect";
import type { ModelDescriptor, ModelSelection, SessionSpec } from "@hercule/protocol";
import { createValidationError, findModelById, type Validation } from "@hercule/contract";
import type { ScopeSettings } from "../settings";
import type { StoredSession } from "./repository";

/** The model options a caller picked, as the row and the wire store them. */
export type ModelOptions = ModelSelection["options"];

/**
 * Checks that the model offers every option in `given`, with a valid value.
 * Fails with a `Validation` error that lists every invalid option, not just
 * the first, so a caller fixing a form sees all the problems at once.
 *
 * A model with no descriptor in the catalog offers no options, so every option
 * sent with it is rejected. That is how an unknown model slug is caught here,
 * even though the runner is the one that rejects the slug itself.
 */
export const validateOptions = (
  models: ReadonlyArray<ModelDescriptor>,
  model: string,
  given: ModelOptions,
): Effect.Effect<void, Validation> => {
  const described = findModelById(models, model);
  const issues = Object.entries(given).flatMap(([id, value]) => {
    const at = { path: ["options", id] };
    if (described === undefined) {
      return [{ ...at, message: `the runner reported no descriptor for ${model}` }];
    }
    const option = described.options.find((one) => one.id === id);
    if (option === undefined) return [{ ...at, message: `${model} has no option named ${id}` }];
    if (option.kind === "boolean") {
      return typeof value === "boolean" ? [] : [{ ...at, message: `${id} must be true or false` }];
    }
    const choices = (option.choices ?? []).map((choice) => choice.value);
    return typeof value === "string" && choices.includes(value)
      ? []
      : [{ ...at, message: `${id} must be one of ${choices.join(", ")}` }];
  });
  return issues.length === 0 ? Effect.void : Effect.fail(createValidationError(issues));
};

/** Used when the settings key is unset. The controller applies it; the runner has no default of its own. */
const DEFAULT_INACTIVITY_TIMEOUT_MINUTES = 30;

const MINUTE_MS = 60_000;

/**
 * What every spec sends as `timeouts.absoluteMs`: the eight hours a runner
 * from before #621 always enforced, and still enforces. Only such a runner
 * reads it; a newer runner ignores it and never stops a session for its age.
 * So removing the age limit takes upgrading the runners, not only the
 * controller. The value is not raised for older runners: a runner cut off
 * from its controller would keep its sessions working long after the
 * controller ended them and their tokens.
 */
export const OLDER_RUNNER_AGE_LIMIT_MS = 8 * 60 * MINUTE_MS;

/** Returns the timeouts every session starts with, converted from minutes in the settings to milliseconds for the wire. */
export const buildTimeouts = (
  controller: ScopeSettings<"controller">,
): SessionSpec["timeouts"] => ({
  inactivityMs:
    (controller["session.inactivityTimeoutMinutes"] ?? DEFAULT_INACTIVITY_TIMEOUT_MINUTES) *
    MINUTE_MS,
  absoluteMs: OLDER_RUNNER_AGE_LIMIT_MS,
});

const DEFAULT_IDLE_UNLOAD_MINUTES = 15;

/** Returns `session.idleUnloadMinutes` in milliseconds, or the default when it is unset. */
const readIdleUnloadMs = (controller: ScopeSettings<"controller">): number =>
  (controller["session.idleUnloadMinutes"] ?? DEFAULT_IDLE_UNLOAD_MINUTES) * MINUTE_MS;

/**
 * Returns the timeouts a session that answers an assistant's conversation
 * starts with: those every session has, plus the idle unload. A
 * conversation session sits idle between the owner's messages for hours, and
 * unloading its process saves the runner's memory; the next message resumes
 * it.
 */
export const buildConversationTimeouts = (
  controller: ScopeSettings<"controller">,
): SessionSpec["timeouts"] => ({
  ...buildTimeouts(controller),
  idleMs: readIdleUnloadMs(controller),
});

/**
 * How long a Thread or an Agent's session may sit idle while its background
 * work holds off the idle unload. Past it, the session is unloaded anyway, so
 * a dev server nobody stopped cannot keep a process loaded for good.
 */
const IDLE_UNLOAD_HOLD_LIMIT_MS = 24 * 60 * MINUTE_MS;

/**
 * Returns the timeouts a Thread or an Agent's session starts with: those
 * every session has, plus the idle unload with a hold (#1661). The session is
 * unloaded after `session.idleUnloadMinutes` between turns, unless it has
 * background work that would end with its process, such as a shell moved to
 * the background; then it is unloaded once that work is over, or after
 * `IDLE_UNLOAD_HOLD_LIMIT_MS` between turns at the latest. An idle process
 * holds a slot of its runner and memory that builds on the same machine
 * need, and the next input resumes the session in place.
 */
export const buildThreadAndAgentTimeouts = (
  controller: ScopeSettings<"controller">,
): SessionSpec["timeouts"] => ({
  ...buildTimeouts(controller),
  idleUnload: { afterMs: readIdleUnloadMs(controller), holdLimitMs: IDLE_UNLOAD_HOLD_LIMIT_MS },
});

/**
 * How long a workflow run's step session may sit idle before its runner
 * unloads it. The runner counts it from the end of each turn, or from an
 * input it refused while no turn was open. A resume carries the step's
 * prompt as its first input, so a resumed session is never unloaded while
 * its prompt is on the way.
 */
const STEP_SESSION_IDLE_UNLOAD_MS = 5_000;

/**
 * Returns the timeouts a session that runs a workflow run's agent step starts
 * with: those every session has, plus an idle unload of five seconds.
 *
 * Once the step's turn ends, the run may not prompt the session again for
 * days, or ever: the next iteration may wait on a signal, or never come. An
 * idle session still counts against its runner's session cap, so without the
 * unload a later step of the same run could wait forever for the slot a
 * finished step holds, and the process would keep its memory all that time.
 * The next iteration's prompt resumes the unloaded session in place. Any
 * background process the agent left running ends with the unload.
 */
export const buildStepSessionTimeouts = (
  controller: ScopeSettings<"controller">,
): SessionSpec["timeouts"] => ({
  ...buildTimeouts(controller),
  idleMs: STEP_SESSION_IDLE_UNLOAD_MS,
});

/**
 * Returns the `autoCompaction` a new session starts with: the controller's
 * `session.autoCompactTokenLimit` as `{ tokenLimit }`, or nothing when the
 * setting is unset or the harness compacts at its own threshold whatever the
 * spec says. Leaving it out for such a harness keeps the stored spec true to
 * what the session runs with. An assistant's session never calls this: it
 * turns compaction off, because the controller rotates it instead.
 */
export const buildAutoCompaction = (
  controller: ScopeSettings<"controller">,
  harnessSupport: "native" | "unsupported",
): Pick<SessionSpec, "autoCompaction"> => {
  const tokenLimit = controller["session.autoCompactTokenLimit"];
  return tokenLimit === undefined || tokenLimit === null || harnessSupport === "unsupported"
    ? {}
    : { autoCompaction: { tokenLimit } };
};

/**
 * Builds the spec sent to a runner for a session that continues a
 * harness-native session, either resumed in place or forked. Returns the
 * parent's spec with three changes: the model selection the parent ended on,
 * `continuation`, which names the native session to continue from and, for a
 * resume, the subagents the controller has records of, and the timeouts from
 * the current settings. `session` holds the conversation the continuing session answers and the run
 * it runs a step of, each `null` when there is none. They decide the
 * timeouts:
 *
 * - a session that answers a conversation gets the conversation timeouts;
 * - a session that runs a step gets the step session timeouts;
 * - any other session, a Thread or an Agent's session, gets the Thread and
 *   Agent timeouts.
 *
 * It copies the parent's whole spec rather than picking named fields, so
 * everything an Agent gave the parent also reaches the continuation: the
 * prompt, the disallowed tools, and the output schema. The Agent is not read
 * again, because it may have been edited since the parent was spawned: a
 * session's own spec is the record of what shaped it (ADR 0030). A fork that
 * ran under a different prompt than its parent would be a different piece of
 * work. The same holds for `autoCompaction`: a continuation compacts at the
 * limit its parent was placed with, not at the current setting.
 */
export const buildContinuingSpec = (
  parent: SessionSpec,
  controller: ScopeSettings<"controller">,
  modelSelection: ModelSelection,
  continuation: NonNullable<SessionSpec["continue"]>,
  session: Pick<StoredSession, "conversationId" | "runId">,
): SessionSpec => ({
  ...parent,
  modelSelection,
  continue: continuation,
  timeouts:
    session.conversationId !== null
      ? buildConversationTimeouts(controller)
      : session.runId !== null
        ? buildStepSessionTimeouts(controller)
        : buildThreadAndAgentTimeouts(controller),
});

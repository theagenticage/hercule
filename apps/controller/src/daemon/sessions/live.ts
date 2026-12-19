/**
 * The session operations that reach the harness running a session on its
 * runner, and the delivery they all send through. `session.update` is here
 * too: it sends nothing itself, but the model selection it sets goes out with
 * the next frame, and the allowed values come from the runner's model catalog.
 *
 * A row is always stored or claimed first and sent afterwards, never the other
 * way round. Anything the runner is told about must be something a caller can
 * read back, edit or cancel, and the runner's reply is written where the
 * caller reads it. No transaction stays open while waiting for that reply.
 *
 * A method that takes only ids does not decode them again: the transport has
 * already decoded a request's ids against the contract, and a caller inside
 * the controller passes ids it read from stored rows.
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  ATTACHMENT_DOWNLOAD_TIMEOUT,
  SESSION_INPUT_DEADLINE,
  SessionSpec,
  type SubagentId,
  type ControllerToRunner,
  type ModelSelection,
  type SessionInputResult,
} from "@hercule/protocol";
import {
  createDecodeValidationError,
  createInvalidStateError,
  createValidationError,
  findNearestSupportedAccessMode,
  Id,
  InvalidState,
  NotFound,
  refuseEmptyInputPayload,
  refuseEmptyPrompt,
  SESSION_INPUT_FIELDS,
  SESSION_INPUT_PAYLOAD_FIELDS,
  SESSION_RESPOND_TO_APPROVAL_REQUEST_FIELDS,
  SESSION_RESPOND_TO_QUESTION_FIELDS,
  SESSION_UPDATE_FIELDS,
  SessionInterruptInput,
  type Forbidden,
  type ArtifactContextReference,
  type ContextReference,
  type Input,
  type ReviewCommentContextReference,
  type Session,
  type SessionIdsInput,
  type SessionInputOutcome,
  type SessionSelection,
  type Unauthenticated,
  type Validation,
} from "@hercule/contract";
import {
  CurrentActor,
  currentStamp,
  currentStampOrSystem,
  requireGrant,
  requireUserActor,
} from "../../actor";
import { agentRepository } from "../../agents";
import { afterCommit, nowIso, withTransaction } from "../../db";
import { AuditLog } from "../../events";
import { mcpServerListRule, requireMcpManage } from "../../mcp-servers";
import { PluginHost, type RegisteredHarness } from "../../plugins";
import { PromotionState } from "../../promotion";
import {
  findModels,
  ProviderAccountRunners,
  providerAccountRepository,
} from "../../provider-accounts";
import { ReviewCommentService } from "../../review-comments";
import { checkArtifactSend } from "../../artifacts";
import { RunnerConnections, type SendOutcome } from "../../runners";
import { absorbFailures } from "../../absorbing";
import {
  buildContinuingSpec,
  findAttachmentRefusal,
  inputRepository,
  isResumeHeld,
  readSessionOrFail,
  refuseArchived,
  carriesReviewComments,
  requireReviewContextGrants,
  sessionRecordComposer,
  SessionService,
  sessionRepository,
  validateOptions,
  dedupKeyRepository,
  validateAnswers,
  validateDecision,
  type InputUpdate,
  type StoredInput,
  type StoredSession,
} from "../../sessions";
import { Settings, type SettingError } from "../../settings";
import { sessionTaint } from "../../taint";
import type { WorkspaceService } from "../../workspaces";
import { makeForkAfterCommit } from "./after-commit";
import { Dispatch } from "./dispatch";
import { resumable } from "./resuming";

const InputInput = Schema.Struct({ id: Id, ...SESSION_INPUT_FIELDS }).check(refuseEmptyPrompt);

type InputInput = Schema.Schema.Type<typeof InputInput>;

/**
 * One call of `session.input` made in the controller: the input, whether to
 * steer it, and the key that makes a repeat of the call safe. It is decoded
 * before a dedup key is looked up, so a repeat is refused for the same
 * reasons the first call would be.
 */
const InputCall = Schema.Struct({ id: Id, ...SESSION_INPUT_PAYLOAD_FIELDS }).check(
  refuseEmptyInputPayload,
);

type InputCall = Schema.Schema.Type<typeof InputCall>;

const UpdateInput = Schema.Struct({ id: Id, ...SESSION_UPDATE_FIELDS });

type UpdateInput = Schema.Schema.Type<typeof UpdateInput>;

const RespondToApprovalRequestInput = Schema.Struct({
  id: Id,
  ...SESSION_RESPOND_TO_APPROVAL_REQUEST_FIELDS,
});

type RespondToApprovalRequestInput = Schema.Schema.Type<typeof RespondToApprovalRequestInput>;

const RespondToQuestionInput = Schema.Struct({ id: Id, ...SESSION_RESPOND_TO_QUESTION_FIELDS });

type RespondToQuestionInput = Schema.Schema.Type<typeof RespondToQuestionInput>;

const decodeInput = Schema.decodeUnknownEffect(InputInput);
const decodeInputCall = Schema.decodeUnknownEffect(InputCall);
const decodeUpdate = Schema.decodeUnknownEffect(UpdateInput);
const decodeRespondToApprovalRequest = Schema.decodeUnknownEffect(RespondToApprovalRequestInput);
const decodeRespondToQuestion = Schema.decodeUnknownEffect(RespondToQuestionInput);
const decodeInterrupt = Schema.decodeUnknownEffect(SessionInterruptInput);
const encodeSpec = Schema.encodeUnknownSync(SessionSpec);

/** The input deadline, `SESSION_INPUT_DEADLINE` by default. Tests override it with a shorter one. */
export const SessionInputDeadline = Context.Reference<Duration.Duration>(
  "hercule/controller/daemon/SessionInputDeadline",
  { defaultValue: (): Duration.Duration => SESSION_INPUT_DEADLINE },
);

const HAS_EXITED = "that session has exited";

/**
 * The refusal of `session.update` with a non-empty `mcpServerIds` on a
 * session that is not a Thread. Only a Thread has MCP servers until Agents can
 * have them.
 */
const THREAD_ONLY_MCP_SERVERS =
  "only a Thread can have MCP servers for now (#222); an agent's, a workflow step's and an assistant's session cannot, so send an empty mcpServerIds or leave it out";

/**
 * The refusal of `session.archive` for a session or a run, which holds the
 * grant yet may not use it, so the message says why holding it does not help.
 */
const ONLY_THE_USER_ARCHIVES =
  "a session cannot archive: archiving cannot be undone, and an agent that archived a thread could make the user's work unresumable without the user seeing it; the user archives from the app or the CLI";

const GONE = "that session's runner is no longer connected";

const NOT_WAITING =
  "that input is no longer waiting: it was sent, delivered or cancelled in the meantime";

const NOT_BUSY = "only a busy session can be steered";

const INPUT_PAUSED = "that queued input is paused while being edited";

/**
 * The refusal of `session.input` on a session that answers an assistant's
 * conversation. Every message the owner gives such a session must be stored
 * in the conversation, and only `conversation.send` stores it there.
 */
const USE_CONVERSATION_SEND =
  "this session belongs to an assistant's conversation; send the message with conversation.send";

/**
 * The refusal of `session.input` on a session whose assistant, and with it
 * the conversation the session answered, was deleted.
 */
const CONVERSATION_DELETED =
  "this session answered an assistant's conversation that was deleted; " +
  "it is kept as history and takes no input";

/**
 * The details of the refusals that mean the Request is not open, so a client
 * that sent an answer before can tell them from a runner that is away.
 */
const REQUEST_CLOSED = { reason: "request-closed" } as const;

const NO_OPEN_REQUEST = "that session is not waiting on a request";

/**
 * The harness has moved on: the answer is for a request that is not among the
 * ones it is waiting on now, so applying it would answer the wrong question.
 */
const STALE_REQUEST =
  "that request is not one this session is waiting on; " +
  "read the session again to see the requests it waits on now";

/**
 * The message `session.input`, `input.steer` and the flush fail with for an
 * agent step's prompt the runner never answered. The prompt is marked `sent`
 * and never sent again, because the runner may have run it, and the runner
 * is asked for the step's result instead.
 */
const STEP_PROMPT_NOT_CONFIRMED =
  "that session's runner did not confirm it took the step's prompt; the prompt is not sent again, " +
  "and the runner's report of the step's turn settles the step";

const ANSWER_ON_ITS_WAY =
  "an answer to this question is already on its way; wait until it is confirmed or fails, " +
  "then read the session again to see whether the question is still open";

/**
 * The runner did not confirm an answer in time, or its connection dropped
 * while the controller waited. Nothing says whether the agent got the answer.
 */
const ANSWER_NOT_CONFIRMED =
  "that session's runner did not confirm the answer in time, so it is not known whether the agent got it; " +
  "read the thread: the question closes when the answer arrives, stays open if the harness refused it, " +
  "or is closed with a note if its delivery could not be confirmed";

type ReadError = Unauthenticated | Forbidden | Validation | SqlError;

type InputError = ReadError | NotFound | InvalidState | SettingError | Schema.SchemaError;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const sessions = yield* SessionService;
  const readSession = readSessionOrFail(yield* sessionRepository);
  const recordComposer = yield* sessionRecordComposer;
  const inputs = yield* inputRepository;
  const taint = yield* sessionTaint;
  const dedupKeys = yield* dedupKeyRepository;
  const providerAccounts = yield* providerAccountRepository;
  const mcpServerLists = yield* mcpServerListRule;
  const host = yield* PluginHost;
  const resumableNativeSession = yield* resumable;
  const connections = yield* RunnerConnections;
  const settings = yield* Settings;
  const audit = yield* AuditLog;
  const reviewComments = yield* ReviewCommentService;
  const { dispatch } = yield* Dispatch;
  const agents = yield* agentRepository;
  const forkAfterCommit = yield* makeForkAfterCommit;
  const promotion = yield* PromotionState;
  // Each input sent to a runner waits for the runner's answer on a fiber of
  // its own, owned by this layer and not by the caller, so the answer is
  // recorded however long it takes and whether or not the caller still
  // waits. The fibers end with the controller.
  const runInBackground = yield* FiberSet.makeRuntime();
  // The answers to a question that are waiting for the runner's result, as
  // `<session id>/<request id>`. It describes a wait in progress on this
  // controller, not domain state, so it is not stored: a restart ends the
  // wait with it.
  const answersOnTheirWay = new Set<string>();

  /**
   * Returns the definition of the harness a session runs in. Fails with a
   * validation error when this build carries no such harness.
   */
  const readHarness = (harnessId: string): Effect.Effect<RegisteredHarness, Validation> =>
    Effect.flatMap(host.harnesses(), (registered) => {
      const found = registered.find((candidate) => candidate.id === harnessId);
      return found === undefined
        ? Effect.fail(
            createValidationError([
              { path: ["harnessId"], message: `this build carries no ${harnessId} harness` },
            ]),
          )
        : Effect.succeed(found);
    });

  /**
   * Returns the model selection to use: the given model, or the session's
   * current one, with the given options merged over the current options.
   * Current options are kept only when the model does not change. Fails with
   * a validation error if the runner's catalog does not offer an option.
   *
   * The model list is the session's runner's, else the newest any runner
   * reported (`findModels`). It is read only when options are given. Without
   * options there is nothing to validate, and a plain turn should not wait on
   * a lookup. The read is a few snapshot rows, so it can stay inside the
   * caller's transaction.
   */
  const resolveModelSelection = (
    session: StoredSession,
    given: SessionSelection,
  ): Effect.Effect<ModelSelection, Validation | SqlError | Schema.SchemaError> =>
    Effect.gen(function* () {
      const model = given.model ?? session.modelSelection.model;
      const picks = given.options ?? {};
      if (Object.keys(picks).length > 0) {
        const snapshots = yield* providerAccounts.listHarnessSnapshots(
          session.providerAccountId,
          session.harnessId,
        );
        yield* validateOptions(findModels(snapshots, session.runnerId), model, picks);
      }
      const carried = model === session.modelSelection.model ? session.modelSelection.options : {};
      return { model, options: { ...carried, ...picks } };
    });

  /**
   * Sends a row that is already claimed (its `sent_at` is set), waits for the
   * runner's result outside any transaction, and records it with
   * `SessionService.recordInputAnswer`.
   *
   * The send and the wait run on a fiber of this layer's own, and the wait
   * has no deadline: it ends at the runner's answer, or when the runner's
   * connection ends. The caller waits only up to `SessionInputDeadline`, and
   * records an answer that came by then. An answer that comes later is
   * recorded by another fiber of this layer's own. A harness can take longer
   * than the deadline to take an input (Codex waits 30 seconds for each
   * request), and an input put back to waiting instead would be sent again
   * and run twice (#904). Nothing but the wait can be interrupted, so
   * however the caller ends, the claimed row is sent and its answer is
   * recorded.
   *
   * - If the runner reports a delivery, it is recorded and returned.
   * - If the runner could not fold the input into the running turn
   *   (`SteerRefused`), the input is waiting again for the turn's end, and
   *   the result is `queued`: the refusal is not a failure.
   * - If the runner refused the input, its runner was not connected, or the
   *   connection ended before an ordinary input was answered, this fails
   *   with an invalid state error with the reason. The input goes back to
   *   waiting, unless the runner's failure is one that sending the input
   *   again would not mend: then the input is cancelled with the reason
   *   (`SessionService.recordInputAnswer`).
   * - If the connection ended before an agent step's prompt was answered,
   *   the prompt is marked `sent` and never sent again, the runner is asked
   *   for the step's result, and this fails with an invalid state error. The
   *   runner's answer to that request settles the step. When the runner is
   *   not connected, the request is not sent, and the runner is asked again
   *   when it connects.
   * - If nothing was recorded by the deadline, the result is `queued`. The
   *   input stays on the wire, and the answer is recorded when it comes, as
   *   above.
   *
   * The idle path, a steer and the flush all send inputs through this
   * function. The only other input that reaches a runner is the one a start
   * carries, which dispatch sends and records the same way.
   *
   * The session, and so its model selection, is read here after the claim,
   * not earlier by the caller. Otherwise a `session.update` that lands
   * between the caller's read and the claim would be missing from the frame.
   *
   * A request that claims the row itself uses `claimAndDeliver` instead, so
   * a client that hangs up as the claim commits still gets the row sent.
   */
  const deliverClaimed = (
    row: StoredInput,
  ): Effect.Effect<SessionInputOutcome, InvalidState | NotFound | SqlError> =>
    Effect.uninterruptibleMask((restore) => deliverClaimedWithin(row, restore));

  /**
   * The body of `deliverClaimed`, for a caller that is uninterruptible
   * already. Only the wait for the runner's answer runs in `restore`, the
   * caller's own interruptibility.
   */
  const deliverClaimedWithin = (
    row: StoredInput,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ): Effect.Effect<SessionInputOutcome, InvalidState | NotFound | SqlError> =>
    Effect.gen(function* () {
      const session = yield* readSession(row.sessionId);
      // Checked again here, because the runner or its models may have
      // changed since the input was stored.
      const refusal = yield* findAttachmentRefusal({
        runnerId: session.runnerId,
        providerAccountId: session.providerAccountId,
        harnessId: session.harnessId,
        model: session.modelSelection.model,
        attachments: row.attachments,
      }).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
        Effect.provideService(PluginHost, host),
      );
      if (refusal !== undefined) {
        yield* sessions.refuseClaimedInput(row, refusal);
        return yield* Effect.fail(createInvalidStateError(refusal));
      }
      const runnerId = session.runnerId;
      // The wait runs on a fiber of this layer's own, so it outlives the
      // caller's wait and the caller's fiber.
      const answerFiber = runInBackground(
        connections.sendFrameCarryingInput(
          runnerId,
          sessions.inputFrame(session, row),
          Duration.infinity,
        ),
      );
      const recordAnswer = (sent: SendOutcome<SessionInputResult>) =>
        Effect.tap(sessions.recordInputAnswer(row, sent, runnerId), (recorded) =>
          recorded._tag === "unconfirmed"
            ? connections.tell(runnerId, recorded.resultRequest)
            : Effect.void,
        );
      // Records the answer once it comes, for a caller that stopped waiting.
      // It passes the promotion gate on its own, as a start's answer does:
      // it waits while a promotion freezes the controller, and writes
      // nothing once it is sealed, where the new machine's boot ends the
      // input as stranded.
      const recordLater = Effect.sync(() =>
        runInBackground(
          absorbFailures(
            "Recording a runner's late answer to an input failed",
            Effect.flatMap(Fiber.join(answerFiber), (sent) =>
              promotion.whenServingOr(Effect.asVoid(recordAnswer(sent)), () => Effect.void),
            ),
          ),
        ),
      );
      // The runner answers only after it has downloaded the input's images,
      // so an input with images is given that download time on top.
      const deadline = yield* SessionInputDeadline;
      const callerDeadline =
        row.attachments.length === 0
          ? deadline
          : Duration.sum(deadline, ATTACHMENT_DOWNLOAD_TIMEOUT);
      // An answer in time is recorded here, under the caller's own admission
      // at the promotion gate.
      const recordedInTime = yield* restore(
        Effect.timeoutOption(Fiber.join(answerFiber), callerDeadline),
      ).pipe(
        Effect.onInterrupt(() => recordLater),
        Effect.flatMap((sent) =>
          Option.isNone(sent)
            ? Effect.as(recordLater, Option.none())
            : Effect.map(recordAnswer(sent.value), Option.some),
        ),
      );
      // Still on its way: answered as `queued`, as a repeat with a dedup
      // key answers it, so no caller sends the input a second time.
      if (Option.isNone(recordedInTime)) return { inputId: row.id, result: "queued" };
      const recorded = recordedInTime.value;
      switch (recorded._tag) {
        case "delivered":
          return { inputId: row.id, result: recorded.delivery };
        case "notDelivered":
          return yield* Effect.fail(createInvalidStateError(recorded.reason));
        case "steerDeferred":
          return { inputId: row.id, result: "queued" };
        case "unconfirmed":
          return yield* Effect.fail(createInvalidStateError(STEP_PROMPT_NOT_CONFIRMED));
      }
    });

  /**
   * Builds the `continue` part of a resume spec: the native session to
   * resume, and the subagents the controller has records of, each with the
   * subagent that started it, so the adapter puts a subagent the harness
   * continues back on its record and knows the tree a stop cascades down.
   * `subagents` is left out when there are none.
   */
  const buildResumeContinuation = (
    sessionId: string,
    nativeSessionId: string,
  ): Effect.Effect<NonNullable<SessionSpec["continue"]>, SqlError> =>
    Effect.map(sessions.listSubagentsToContinue(sessionId), (subagents) => ({
      nativeSessionId,
      mode: "resume" as const,
      ...(subagents.length === 0 ? {} : { subagents }),
    }));

  /**
   * Builds the spec a session is queued with when it resumes its own
   * transcript, and returns it as JSON. The spec is built from the stored spec
   * rather than from scratch, so the resumed session runs under exactly what
   * it ran under before its harness exited.
   */
  const buildResumeSpec = (
    session: StoredSession,
    modelSelection: ModelSelection,
    nativeSessionId: string,
  ): Effect.Effect<string, NotFound | SqlError | SettingError | Schema.SchemaError> =>
    Effect.gen(function* () {
      const spec = buildContinuingSpec(
        yield* sessions.readSpec(session.id),
        yield* settings.all(),
        modelSelection,
        yield* buildResumeContinuation(session.id, nativeSessionId),
        session,
      );
      return JSON.stringify(encodeSpec(spec));
    });

  /**
   * Builds the spec an assistant's session resumes with, and returns it as
   * JSON. It is the stored spec, like any resume, except for what the
   * assistant may do: the access mode and the permission profile are read
   * from the assistant as it is now, and written to the session row in the
   * caller's transaction.
   *
   * An assistant keeps one session for a long time, resuming it after every
   * idle unload, so a change to the assistant would otherwise never reach it.
   * A running harness cannot change its access mode, which is why the change
   * waits for the resume.
   *
   * Fails with `InvalidState` when the harness supports no access mode at or
   * below the assistant's, as a new session would.
   */
  const buildConversationResumeSpec = (
    session: StoredSession,
    nativeSessionId: string,
  ): Effect.Effect<
    string,
    InvalidState | Validation | NotFound | SqlError | SettingError | Schema.SchemaError
  > =>
    Effect.gen(function* () {
      const found = session.agentId === null ? Option.none() : yield* agents.read(session.agentId);
      // A conversation's session is spawned from its assistant, and the
      // assistant's conversations go when it is deleted. The resume check
      // (`resumable`) refuses a session whose conversation is gone, so
      // nothing resumes a session whose assistant is gone.
      if (Option.isNone(found))
        return yield* Effect.die("a conversation's session has no assistant");
      const assistant = found.value;
      const definition = yield* readHarness(session.harnessId);
      const accessMode = findNearestSupportedAccessMode(
        assistant.accessMode,
        definition.declared.accessModes,
      );
      if (accessMode === undefined) {
        return yield* Effect.fail(
          createInvalidStateError(
            `${definition.displayName} supports no access mode at or below ${assistant.accessMode}`,
          ),
        );
      }
      yield* sessions.setAccess(session, {
        requestedAccessMode: assistant.accessMode,
        accessMode,
        permissionProfileId: assistant.permissionProfileId,
      });
      const spec = buildContinuingSpec(
        yield* sessions.readSpec(session.id),
        yield* settings.all(),
        session.modelSelection,
        yield* buildResumeContinuation(session.id, nativeSessionId),
        session,
      );
      return JSON.stringify(encodeSpec({ ...spec, accessMode }));
    });

  /**
   * Sends a queued input that the caller already claimed, and records the
   * result, for a caller with nobody to tell about a failure. Fails only
   * with a database error.
   *
   * If the runner rejects the input, or its connection ends before it
   * replies, `deliverClaimed` puts the row back to waiting, and the next
   * change to idle or delivery pass sends it. Two kinds of input are the
   * exception: an agent step's prompt the runner did not reply to is never
   * sent again, and an input the runner failed for a reason that sending it
   * again would not mend is cancelled (see `deliverClaimed`). A reply that
   * comes after the deadline is still recorded.
   *
   * Waits while a promotion freezes the controller, and never sends once it
   * is sealed. The new machine's copy of the data holds the row as claimed
   * and unanswered, and sends it again to the session's next process. Sent
   * from here after the copy as well, the input would run twice. The send is
   * counted, so a freeze waits for the runner's answer up to the deadline,
   * as it does for a request that sends an input.
   */
  const sendClaimed = (row: StoredInput): Effect.Effect<void, SqlError> =>
    promotion.whenServing(
      Effect.catchIf(
        deliverClaimed(row),
        (error): error is InvalidState | NotFound =>
          error instanceof InvalidState || error instanceof NotFound,
        () => Effect.void,
      ),
    );

  /**
   * Runs `claim`, which may claim an input, in a transaction, and delivers
   * the row `claimedRow` picks from its result as `deliverClaimed` does.
   * Returns the claim's result, and the delivery's outcome when a row was
   * claimed.
   *
   * A request that claims a row and then calls `deliverClaimed` can be
   * interrupted between the two, such as by a client that hangs up as the
   * claim commits. The row then stays claimed and is never sent, and the
   * session takes no other input until a restart cancels it (#917). Here
   * nothing can interrupt the caller from the claim's commit until the wait
   * for the runner's answer, and that wait's interrupt is handled as
   * `deliverClaimed` handles it.
   *
   * An interrupt that arrives while the claim commits takes effect as the
   * transaction returns, before the delivery starts. The row is then handed
   * to `sendClaimed` on a fiber of this layer's own, as the flush at a
   * turn's end hands it. That fiber passes the promotion gate on its own,
   * and nobody waits for it. An interrupt before the commit rolls the claim
   * back, and nothing is sent.
   */
  const claimAndDeliver = <A, E, R>(
    claim: Effect.Effect<A, E, R>,
    claimedRow: (result: A) => StoredInput | undefined,
  ): Effect.Effect<
    readonly [A, SessionInputOutcome | undefined],
    E | InvalidState | NotFound | SqlError,
    R
  > =>
    Effect.suspend(() => {
      // Set only once the claim has committed.
      let committed: StoredInput | undefined;
      return Effect.uninterruptibleMask((restore) =>
        restore(
          withTransaction(
            sql,
            Effect.tap(claim, (result) => {
              const row = claimedRow(result);
              return row === undefined
                ? Effect.void
                : afterCommit(() => {
                    committed = row;
                  });
            }),
          ),
        ).pipe(
          Effect.onInterrupt(() => {
            const row = committed;
            return row === undefined
              ? Effect.void
              : Effect.sync(() =>
                  runInBackground(
                    absorbFailures("Could not deliver a session's input", sendClaimed(row)),
                  ),
                );
          }),
          Effect.flatMap(
            (
              result,
            ): Effect.Effect<
              readonly [A, SessionInputOutcome | undefined],
              InvalidState | NotFound | SqlError
            > => {
              const row = claimedRow(result);
              return row === undefined
                ? Effect.succeed([result, undefined] as const)
                : Effect.map(
                    deliverClaimedWithin(row, restore),
                    (outcome) => [result, outcome] as const,
                  );
            },
          ),
        ),
      );
    });

  /**
   * Delivers the queued inputs of a session, after some other caller stored
   * them.
   *
   * The rows are already committed when this runs, so nothing is sent for a
   * write that could roll back. What happens depends on the session's
   * status, exactly as for an input a person types:
   *
   * - an idle session is sent its oldest queued input;
   * - an exited session whose transcript can still be resumed goes back on
   *   the queue with a resume spec. The start frame carries its oldest
   *   input, and the rest are sent one per turn after that. The session
   *   service decides whether it may be resumed now; the crash-loop guard can
   *   hold it back;
   * - an exited session that cannot be resumed is handed to the session
   *   service's `dropUnresumableInputs`, which decides what happens to its
   *   input;
   * - a session with any other status, such as busy, is left alone, because
   *   its inputs are sent when it next becomes idle.
   *
   * A session whose runner is not connected gets nothing. The row stays
   * queued, where a reader can see it was not delivered, and the next caller
   * tries again. When such a session has ended for good, the session routing
   * table's sweep ends the subscription that wrote the input.
   *
   * Inputs from a subscription match are not the only ones that get here. An
   * input a person typed that the runner rejected, or whose session went
   * idle or exited without the controller seeing it, is retried on every
   * tick for as long as the session can take it. The check for an input
   * already sent and unanswered keeps those retries to one row at a time.
   *
   * Waits while a promotion freezes the controller, and never claims,
   * resumes or sends anything once it is sealed: the new machine delivers
   * these inputs from its own copy of the data, and an input this
   * controller delivered after the copy would run twice.
   */
  const deliverQueuedInput = (
    sessionId: string,
  ): Effect.Effect<void, NotFound | Validation | SqlError | SettingError | Schema.SchemaError> =>
    promotion.whenServing(
      Effect.gen(function* () {
        const session = yield* readSession(sessionId);
        if (session.status === "idle") {
          // A runner that is not connected cannot be sent anything. Claiming a
          // row only to put it straight back would rewrite the row, and notify
          // every client watching the session, on every pass while the runner
          // is away. With a connection, the session's oldest queued row is
          // sent, whoever wrote it. So a typed input whose delivery failed is
          // retried first, and a matched input waits behind it, as in any
          // queue.
          if (!(yield* connections.holdsConnection(session.runnerId))) return;
          const claimed = yield* sessions.claimOldestUnlessOneIsOnTheWire(sessionId);
          if (Option.isSome(claimed)) yield* sendClaimed(claimed.value);
          return;
        }
        if (session.status !== "exited") return;
        const check = yield* resumableNativeSession(session).pipe(
          Effect.map((nativeSessionId) => ({ nativeSessionId })),
          Effect.catchIf(
            (error): error is InvalidState => error instanceof InvalidState,
            (refused) => Effect.succeed({ refusal: refused.error.message }),
          ),
        );
        if ("refusal" in check) {
          return yield* sessions.dropUnresumableInputs(sessionId, check.refusal);
        }
        // Checked again, with the rest of the rule, inside the resume's
        // transaction. Checked here too, so a held session, which every tick
        // reaches, costs no spec build. The owner was told at the exit that
        // put the hold on, with a "can't be reached" notice.
        if (isResumeHeld(session)) return;
        const { nativeSessionId } = check;
        const resumed = yield* withTransaction(
          sql,
          Effect.flatMap(nowIso, (at) =>
            sessions.resume(
              sessionId,
              (now) =>
                now.conversationId === null
                  ? buildResumeSpec(now, now.modelSelection, nativeSessionId)
                  : buildConversationResumeSpec(now, nativeSessionId),
              at,
              true,
            ),
          ),
        ).pipe(
          Effect.catchIf(
            (error): error is InvalidState => error instanceof InvalidState,
            // The assistant's access mode has no match in the harness any
            // more, so the session cannot be resumed as the assistant now is.
            (refused) =>
              Effect.as(sessions.dropUnresumableInputs(sessionId, refused.error.message), false),
          ),
        );
        if (!resumed) return;
        // After the commit: dispatch sends a frame to the runner, and a
        // transaction never waits on anything outside the database.
        yield* dispatch(session.runnerId);
      }),
    );

  /**
   * Returns what `session.input` answers for a repeat of a keyed call: the id
   * of the input the first call stored, and what has happened to it since.
   *
   * - A delivered input answers how the runner took it, `opened` or `steered`.
   * - An input that waits or is on its way to the runner answers `queued`.
   * - A cancelled input fails with `InvalidState`: it will never be sent, and
   *   the caller sends the message again under a new key.
   *
   * The input is read by its id alone. A dedup key belongs to the actor, not to
   * a session, so the stored input may belong to another session than the one
   * the repeat names. Dies if the input does not exist, which would mean its
   * dedup key outlived it; no input is ever deleted.
   */
  const readInputOutcome = (
    inputId: string,
  ): Effect.Effect<SessionInputOutcome, InvalidState | SqlError> =>
    Effect.gen(function* () {
      const found = yield* inputs.read(inputId);
      if (Option.isNone(found)) {
        return yield* Effect.die(`a dedup key points at an input that does not exist: ${inputId}`);
      }
      const row = found.value;
      switch (row.status) {
        case "queued":
        case "sent":
          return { inputId, result: "queued" as const };
        case "delivered":
          if (row.delivery === null) {
            return yield* Effect.die(`input ${inputId} is delivered and records no delivery`);
          }
          return { inputId, result: row.delivery };
        case "cancelled":
          return yield* Effect.fail(
            createInvalidStateError(
              `input ${inputId} was stored under this dedup key and then cancelled` +
                (row.reason ? `: ${row.reason}` : "") +
                "; send the message again with a new key",
            ),
          );
      }
    });

  /**
   * Stores a decoded input as the next input of its session, in the caller's
   * transaction or in one of its own. Returns the session as it was read and
   * the stored row. Sends nothing: the caller delivers the row once the write
   * has committed. The caller has checked the `session.input` grant and
   * decoded the input. Fails with `InvalidState`, and writes nothing, when
   * the session is archived.
   *
   * - An idle session will not change to idle again, so no flush would send
   *   its input. The row is stored already claimed, so a cancel or a flush
   *   never sees it as waiting, and the caller sends it.
   * - An idle session that still has an input on the wire is treated like a
   *   busy one: the input is stored waiting, and the flush at the end of the
   *   turn that input opens sends it.
   * - A session with any other status gets the input queued.
   * - An exited session whose transcript can be resumed goes back on the
   *   queue, with a spec that holds its harness-native session id, and the
   *   row is stored as waiting. The caller dispatches the session.
   *
   * Reading the session, validating the options and both writes share one
   * transaction. So two inputs sent at the same time run one after the other
   * instead of merging their options over the same stale row, and an option
   * the model does not offer rolls everything back, leaving neither a changed
   * selection nor an input row.
   */
  const storeInput = (
    input: InputInput,
    carried?: {
      readonly context: ReadonlyArray<ContextReference>;
      readonly renderedContext: string;
    },
  ): Effect.Effect<{ readonly session: StoredSession; readonly row: StoredInput }, InputError> =>
    Effect.gen(function* () {
      const { id, text, attachments, ...picks } = input;
      return yield* withTransaction(
        sql,
        Effect.gen(function* () {
          const session = yield* readSession(id);
          if (session.conversationDeleted) {
            return yield* Effect.fail(createInvalidStateError(CONVERSATION_DELETED));
          }
          if (session.conversationId !== null) {
            return yield* Effect.fail(createInvalidStateError(USE_CONVERSATION_SEND));
          }
          yield* refuseArchived(session);
          const nativeSessionId =
            session.status === "exited" ? yield* resumableNativeSession(session) : undefined;
          const modelSelection = yield* resolveModelSelection(session, picks);
          const at = yield* nowIso;
          const row = yield* sessions.takeInput({
            sessionId: id,
            modelSelection,
            buildResumeSpec:
              nativeSessionId === undefined
                ? undefined
                : (now: StoredSession) => buildResumeSpec(now, modelSelection, nativeSessionId),
            text,
            ...carried,
            attachments: attachments ?? [],
            at,
            claimWhenIdle: true,
          });
          return { session, row };
        }),
      );
    });

  /**
   * Reads the session `id` and finds `requestId` among the Requests it waits
   * on. Fails with `InvalidState` when the session is archived, has exited,
   * waits on no Request, or does not wait on this one, and with `NotFound`
   * when there is no such session. The three refusals that mean the Request
   * is not open carry `{ reason: "request-closed" }`, so a client can tell
   * them from other `InvalidState` refusals.
   */
  const readOpenRequest = (id: Id, requestId: string) =>
    Effect.gen(function* () {
      const session = yield* readSession(id);
      yield* refuseArchived(session);
      if (session.status === "exited")
        return yield* Effect.fail(createInvalidStateError(HAS_EXITED, REQUEST_CLOSED));
      if (session.openRequests.length === 0)
        return yield* Effect.fail(createInvalidStateError(NO_OPEN_REQUEST, REQUEST_CLOSED));
      const open = session.openRequests.find((request) => request.requestId === requestId);
      if (open === undefined)
        return yield* Effect.fail(createInvalidStateError(STALE_REQUEST, REQUEST_CLOSED));
      return { session, open };
    });

  /**
   * Runs `writes` in a transaction, and sends `frame` to a runner once that
   * transaction commits. Fails with `InvalidState`, and writes nothing, when
   * the runner is not connected.
   *
   * The transaction may be the caller's: `notification.act` runs an answer
   * and resolves its decision in one transaction. The frame then waits for
   * the caller's commit, and is never sent if the caller rolls back. So the
   * runner is never told about a change the database does not hold.
   *
   * The runner can still drop off between the check and the send. The frame
   * is then lost, as it would be if the socket closed just after the send;
   * the failure is logged. Nothing sends the frame again:
   *
   * - a lost interrupt or stop can simply be asked for again;
   * - a lost decision on an approval leaves the harness waiting on its
   *   request, and a second decision is refused because the approval
   *   notification is already decided. The user interrupts or stops the
   *   session to end the wait.
   *
   * The runner's report of what the frame did is applied in a later
   * transaction, after this one commits, so that report always finds these
   * writes. For example, the `request.resolved` that follows an answer finds
   * the approval notification already resolved, and does not withdraw it.
   */
  const writeThenTellRunner = <E>(
    runnerId: string,
    frame: ControllerToRunner,
    writes: Effect.Effect<void, E>,
  ): Effect.Effect<void, E | InvalidState | SqlError> =>
    withTransaction(
      sql,
      Effect.gen(function* () {
        if (!(yield* connections.holdsConnection(runnerId))) {
          return yield* Effect.fail(createInvalidStateError(GONE));
        }
        yield* writes;
        yield* forkAfterCommit(
          "Could not send a frame to a session's runner",
          Effect.flatMap(connections.tell(runnerId, frame), (told) =>
            told ? Effect.void : Effect.logWarning(`${GONE}; the frame was not sent`),
          ),
        );
      }),
    );

  /**
   * Tells the session's runner to end the running turn, as the actor behind
   * the current request, or, with `subagentId`, to stop that subagent and
   * every subagent below it. Writes the `session.interrupted` audit entry and
   * withdraws the approval notifications about the Requests the interrupt
   * ends. The runner is told once those writes commit.
   * Fails with `InvalidState` when the runner is not connected.
   */
  const interruptTurn = (
    session: StoredSession,
    subagentId?: SubagentId,
  ): Effect.Effect<void, InvalidState | SqlError> =>
    Effect.gen(function* () {
      // Steering a Discussion Input into a harness that cannot steer natively
      // interrupts the turn on the system's own account, with no actor behind
      // the request, so that interrupt is stamped `system`.
      const actor = yield* currentStampOrSystem;
      yield* writeThenTellRunner(
        session.runnerId,
        sessions.interrupting(session.id, subagentId),
        Effect.gen(function* () {
          yield* audit.append({
            kind: "session.interrupted",
            actor,
            payload: {
              sessionId: session.id,
              runnerId: session.runnerId,
              ...(subagentId === undefined ? {} : { subagentId }),
            },
            at: yield* nowIso,
          });
          yield* sessions.withdrawApprovalNotifications(session.id, "interrupted", subagentId);
        }),
      );
    });

  /**
   * Gets a waiting input into the turn a busy session is running. Steering is
   * a guarantee every session gives, whatever its harness:
   *
   * - a harness that steers natively is sent the input now, and the result
   *   comes from the runner;
   * - any other harness has its running turn interrupted, and the input
   *   stays waiting. The flush that follows the turn's end sends it as the
   *   next turn, and the result is `queued`.
   *
   * Returns `none` when another caller sent the input first, such as the
   * flush at the end of the turn, so each caller decides what that means for
   * it. When the runner cannot fold the input into the running turn, the
   * input waits for the turn's end and the result is `queued`, as for a
   * harness that does not steer natively. Fails with `InvalidState` when the
   * runner failed the input in any other way or is not connected.
   *
   * A native steer cannot race the flush: the claim is one conditional write,
   * so only one of them sends the input. The interrupt can: it is sent only
   * while a fresh read still finds the input waiting, but `SessionInterrupt`
   * names no turn. A turn that ends between that read and the interrupt can
   * have its flush send this input as the next turn, and the interrupt then
   * stops the input's own turn. The read makes that window short; it cannot
   * close it.
   */
  const steerInto = (
    session: StoredSession,
    row: StoredInput,
  ): Effect.Effect<
    Option.Option<SessionInputOutcome>,
    InvalidState | NotFound | Validation | SqlError | Schema.SchemaError
  > =>
    Effect.gen(function* () {
      const definition = yield* readHarness(session.harnessId);
      if (definition.declared.steering !== "native") {
        const stillWaiting = yield* sessions.queuedInput(session.id, row.id).pipe(
          Effect.as(true),
          Effect.catchIf(
            (error): error is InvalidState | NotFound =>
              error instanceof InvalidState || error instanceof NotFound,
            () => Effect.succeed(false),
          ),
        );
        if (!stillWaiting) return Option.none();
        yield* interruptTurn(session);
        return Option.some({ inputId: row.id, result: "queued" as const });
      }
      // The claim stops a second steer, or the flush, from sending the same
      // row: only one caller's conditional update still finds it waiting,
      // whatever the caller read before. The claimed row, not that earlier
      // read, is what gets sent, in case the input was edited in between.
      const [, delivered] = yield* claimAndDeliver(sessions.claimInput(row.id), (claimed) =>
        Option.getOrUndefined(claimed),
      );
      return Option.fromUndefinedOr(delivered);
    });

  /**
   * Delivers the owner's input that `queueConversationInput` stored, once it
   * is committed, by the session's status at that moment:
   *
   * - a busy session has it steered into the running turn;
   * - a session put back on the queue, by this input's resume or earlier, is
   *   dispatched;
   * - an idle or exited session gets `deliverQueuedInput`;
   * - a starting session is left alone: its start carried its oldest
   *   input, and this one is sent when that input's turn ends.
   *
   * A steer that fails leaves the input waiting, for the flush that follows
   * the turn's end, so its failure is logged, not returned. So is an input
   * the flush has already sent by the time the steer looks for it.
   *
   * Runs after the caller's request has ended, so it passes the promotion
   * gate on its own: it waits while a promotion freezes the controller, and
   * never delivers once it is sealed, as `deliverQueuedInput` explains.
   */
  const deliverConversationInput = (
    sessionId: string,
    inputId: string,
  ): Effect.Effect<void, NotFound | Validation | SqlError | SettingError | Schema.SchemaError> =>
    promotion.whenServing(
      Effect.gen(function* () {
        const session = yield* readSession(sessionId);
        switch (session.status) {
          case "busy":
            return yield* sessions.queuedInput(sessionId, inputId).pipe(
              Effect.flatMap((row) => steerInto(session, row)),
              Effect.flatMap((outcome) =>
                Option.isSome(outcome)
                  ? Effect.void
                  : Effect.logInfo(
                      "An owner's message was not steered; the flush already sent it",
                      {
                        sessionId,
                      },
                    ),
              ),
              // The reason tells which case it was: the input is already sent
              // or gone, or the steer failed and the input waits for the turn's
              // end.
              Effect.catchIf(
                (error): error is InvalidState | NotFound =>
                  error instanceof InvalidState || error instanceof NotFound,
                (error) =>
                  Effect.logInfo("An owner's message was not steered", {
                    sessionId,
                    reason: error.error.message,
                  }),
              ),
            );
          case "queued":
            return yield* dispatch(session.runnerId);
          case "starting":
            // The start already carried the session's oldest input. This one
            // waits, and the flush at the end of that input's turn sends it.
            return;
          case "idle":
          case "exited":
            return yield* deliverQueuedInput(sessionId);
        }
      }),
    );

  /**
   * Delivers the prompt of an agent step that `queueStepInput` stored, once
   * it is committed, by the session's status at that moment:
   *
   * - a session put back on the queue, by this prompt's resume or earlier,
   *   is dispatched;
   * - an idle or exited session gets `deliverQueuedInput`;
   * - a starting or busy session is left alone: the prompt is sent when the
   *   running turn ends. A starting session's start carried its oldest
   *   input, and that input's turn runs first.
   *
   * A step's prompt is never steered into a running turn. The runner takes
   * the next turn that completes after the prompt as the step's turn, so a
   * prompt folded into someone else's turn would end the step with that
   * turn's answer.
   */
  const deliverStepInput = (
    sessionId: string,
  ): Effect.Effect<void, NotFound | Validation | SqlError | SettingError | Schema.SchemaError> =>
    Effect.gen(function* () {
      const session = yield* readSession(sessionId);
      switch (session.status) {
        case "queued":
          return yield* dispatch(session.runnerId);
        case "starting":
        case "busy":
          return;
        case "idle":
        case "exited":
          return yield* deliverQueuedInput(sessionId);
      }
    });

  /**
   * Writes the `session.stopped` audit entry and withdraws the approval
   * notifications about the session's open Requests, then tells the session's
   * runner to stop its harness once the surrounding transaction commits.
   * Returns `told`, or `unreachable` when the runner is not connected, in
   * which case nothing was written or sent. Joins the caller's transaction.
   */
  const tellRunnerToStop = (
    session: StoredSession,
  ): Effect.Effect<"told" | "unreachable", SqlError> =>
    Effect.gen(function* () {
      const actor = yield* currentStamp;
      return yield* writeThenTellRunner(
        session.runnerId,
        sessions.stopping(session.id),
        Effect.gen(function* () {
          yield* audit.append({
            kind: "session.stopped",
            actor,
            payload: { sessionId: session.id, runnerId: session.runnerId },
            at: yield* nowIso,
          });
          yield* sessions.withdrawApprovalNotifications(session.id, "stopped", undefined);
        }),
      ).pipe(
        Effect.as("told" as const),
        Effect.catchIf(
          (error): error is InvalidState => error instanceof InvalidState,
          () => Effect.succeed("unreachable" as const),
        ),
      );
    });

  /**
   * Stops a session that has not exited, as the actor behind the current
   * request, and writes the `session.stopped` audit entry. Also withdraws the
   * approval notifications about every Request the session waits on.
   * Returns what happened:
   *
   * - `ended`: the session was queued, so no runner held it, and it has
   *   exited now;
   * - `told`: the stop is written, the runner is told once the transaction
   *   commits, and the session exits when the runner reports the exit;
   * - `exited`: the session was read as queued, but something else ended it
   *   before this stop could, so nothing was sent and nothing was written;
   * - `unreachable`: the runner is not connected, so nothing was sent and
   *   nothing was written.
   *
   * A session read as queued may have been sent to its runner since. Only a
   * session still queued is ended directly; any other is stopped through its
   * runner.
   *
   * Passes the promotion gate, because the database refuses writes while a
   * promotion freezes the controller. A request to stop is already admitted,
   * but a run's ending and an assistant's stop call this after their own
   * request or transaction is over. The stop then waits while frozen, and
   * never happens once the controller is sealed. A stop still waiting at the
   * seal is lost, like a runner's report that arrives after the copy; the
   * session then ends by its own idle timeout.
   */
  const stopSession = (
    session: StoredSession,
  ): Effect.Effect<"ended" | "told" | "exited" | "unreachable", NotFound | SqlError> =>
    promotion.whenServing(
      Effect.gen(function* () {
        const actor = yield* currentStamp;
        const payload = { sessionId: session.id, runnerId: session.runnerId };
        if (session.status === "queued") {
          const ended = yield* withTransaction(
            sql,
            Effect.gen(function* () {
              const at = yield* nowIso;
              if (yield* sessions.endQueued(session.id, at)) {
                yield* audit.append({ kind: "session.stopped", actor, payload, at });
                return "ended" as const;
              }
              // The session left `queued` after it was read. If it has exited,
              // this stop changes nothing and records nothing. Otherwise
              // dispatch sent it to its runner, which is told to stop it below.
              return (yield* readSession(session.id)).status === "exited"
                ? ("exited" as const)
                : undefined;
            }),
          );
          if (ended !== undefined) return ended;
        }
        return yield* tellRunnerToStop(session);
      }),
    );

  return {
    sendClaimed,

    deliverClaimed,

    deliverQueuedInput,

    interruptTurn,

    /**
     * Queues `text` as the owner's input to a session that answers an
     * assistant's conversation, inside the caller's transaction. Returns the
     * delivery, which the caller runs after its commit
     * (`deliverConversationInput`):
     *
     * - a session that has exited but can be resumed goes back on the queue
     *   in place, with a resume spec, in the same transaction, whatever made
     *   it exit. It resumes under the assistant's current access mode and
     *   permission profile, and fails with `InvalidState` when the harness
     *   supports no access mode at or below the assistant's;
     * - a busy session has the input steered into its running turn;
     * - any other session gets the input when it is next idle.
     *
     * Returns `none`, and stores nothing, when the session has exited and
     * cannot be resumed. The check and the write share the caller's
     * transaction, so nothing can change the answer in between. It checks no
     * grant: the caller is an operation that has checked its own.
     */
    queueConversationInput: (
      sessionId: string,
      text: string,
    ): Effect.Effect<
      Option.Option<
        Effect.Effect<void, NotFound | Validation | SqlError | SettingError | Schema.SchemaError>
      >,
      InvalidState | Validation | NotFound | SqlError | SettingError | Schema.SchemaError
    > =>
      Effect.gen(function* () {
        const session = yield* readSession(sessionId);
        // `undefined` for a session that has not exited, and `null` for an
        // exited session that cannot be resumed.
        const nativeSessionId =
          session.status === "exited"
            ? yield* resumableNativeSession(session).pipe(
                Effect.catchIf(
                  (error): error is InvalidState => error instanceof InvalidState,
                  () => Effect.succeed(null),
                ),
              )
            : undefined;
        if (nativeSessionId === null) return Option.none();
        const stored = yield* sessions.takeInput({
          sessionId,
          modelSelection: session.modelSelection,
          buildResumeSpec:
            nativeSessionId === undefined
              ? undefined
              : (now: StoredSession) => buildConversationResumeSpec(now, nativeSessionId),
          text,
          attachments: [],
          at: yield* nowIso,
          claimWhenIdle: false,
        });
        return Option.some(deliverConversationInput(sessionId, stored.id));
      }),

    /**
     * Queues `text` as the prompt of one iteration of an agent step, on the
     * session an earlier iteration of the step ran in, inside the caller's
     * transaction. Returns the delivery, which the caller runs after its
     * commit (`deliverStepInput`). The input is stamped with the current
     * actor, which is the step's run.
     *
     * - A session that has exited but can be resumed goes back on the queue
     *   in place, with a resume spec, in the same transaction.
     * - Any other session gets the prompt when its running turn ends, or right
     *   away when it is idle.
     *
     * Fails with `InvalidState`, and stores nothing, when the session has
     * exited and cannot be resumed. It checks no grant: the caller is the
     * run's execution, which the workflow already allows.
     */
    queueStepInput: (
      sessionId: string,
      text: string,
      iteration: number,
    ): Effect.Effect<
      Effect.Effect<void, NotFound | Validation | SqlError | SettingError | Schema.SchemaError>,
      InvalidState | Validation | NotFound | SqlError | SettingError | Schema.SchemaError
    > =>
      Effect.gen(function* () {
        const session = yield* readSession(sessionId);
        const nativeSessionId =
          session.status === "exited" ? yield* resumableNativeSession(session) : undefined;
        yield* sessions.takeInput({
          sessionId,
          modelSelection: session.modelSelection,
          buildResumeSpec:
            nativeSessionId === undefined
              ? undefined
              : (now: StoredSession) => buildResumeSpec(now, now.modelSelection, nativeSessionId),
          text,
          attachments: [],
          at: yield* nowIso,
          claimWhenIdle: false,
          stepIteration: iteration,
        });
        return deliverStepInput(sessionId);
      }),

    /**
     * Changes the model selection the session uses from its next turn on,
     * and replaces its list of MCP Servers when the call gives `mcpServerIds`.
     * Returns the updated session. Fails if the session is archived, or if a
     * call that changes the model finds the session exited or an option not
     * offered.
     *
     * The stored `spec` does not change: it is what the runner was started
     * with, and a resume or a fork reads the session's `modelSelection`
     * instead.
     *
     * A call with `mcpServerIds` also needs `mcp.manage`, and works on an
     * exited Thread, because the list is read again at the next start. It
     * leaves the model selection alone unless it gives `model` or `options`.
     * The list is checked like a spawn's, and a non-empty one is refused with
     * `Validation` on a session that is not a Thread. Entries that stay keep
     * what the last start recorded, and the session is announced, which is
     * what tells the gateway that the list changed.
     */
    update: (input: UpdateInput): Effect.Effect<Session, InputError> =>
      Effect.gen(function* () {
        yield* requireGrant("session.update");
        const { id, ...given } = yield* Effect.mapError(
          decodeUpdate(input),
          createDecodeValidationError,
        );
        if (given.mcpServerIds !== undefined) yield* requireMcpManage;
        // A call that gives only a list leaves the model selection alone.
        const touchesModel =
          given.mcpServerIds === undefined ||
          given.model !== undefined ||
          given.options !== undefined;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const session = yield* readSession(id);
            yield* refuseArchived(session);
            if (touchesModel && session.status === "exited")
              return yield* Effect.fail(createInvalidStateError(HAS_EXITED));
            if (given.mcpServerIds !== undefined) {
              if (session.agentId !== null && given.mcpServerIds.length > 0) {
                return yield* Effect.fail(
                  createValidationError([
                    { path: ["mcpServerIds"], message: THREAD_ONLY_MCP_SERVERS },
                  ]),
                );
              }
              yield* mcpServerLists.checkList(given.mcpServerIds, ["mcpServerIds"]);
              yield* sessions.setMcpServers(id, given.mcpServerIds);
            }
            if (touchesModel) {
              yield* sessions.setSelection(id, yield* resolveModelSelection(session, given));
            }
            return (yield* recordComposer)(yield* readSession(id));
          }),
        );
      }),

    /**
     * Sends one turn's input to a session. The input is stored first
     * (`storeInput`), so the result holds an input id the caller can edit or
     * cancel. Then, after the commit:
     *
     * - an idle session with no input on the wire is sent the input here;
     * - a busy session, when the input is steered, gets it in its running
     *   turn (`steerInto`), as `input.steer` would do for a queued input. The
     *   result is `queued` when the harness does not steer natively, when
     *   the flush at the turn's end sent the input first, or when the steer
     *   did not go through (see below);
     * - a session with any other status, or an idle one whose earlier input
     *   is still on the wire, keeps the input queued, whatever `steer` says;
     *   this holds for the default as well;
     * - an exited session that this input resumed is dispatched, which places
     *   it like a spawn. The start frame carries the session's oldest
     *   waiting input, like a spawn's prompt.
     *
     * When `steer` is left out, the input is steered if another session sends
     * it, and queued for any other caller. A session that sends a message to
     * a peer wants it read while it still matters, and a queue of messages
     * the peer reads minutes late is worse than an interruption. A session
     * that sends to itself queues: on a harness that cannot steer natively,
     * steering interrupts the running turn, which would cut off the command
     * that sent the message. An explicit `steer` always wins.
     *
     * When the input is steered, the caller also needs the grant
     * `input.steer` needs, checked before anything is stored, so a caller
     * refused the steer is refused the input as well. Today that is
     * `session.steer`, the same grant `session.input` itself needs.
     *
     * A steer that fails for any reason (the runner refused it, or is not
     * connected) is logged, and the result is `queued` as long as the input
     * still waits: the flush at the turn's end sends it. Failing the call
     * would make the sender send it again, and the agent would get the
     * message twice. When the input no longer waits (it was cancelled
     * because the session exited), the steer's error is returned.
     *
     * A delivered result always comes from the runner, never from the status
     * the controller read: only the adapter knows whether the input started a
     * turn or was folded into a turn already running.
     *
     * With a `dedupKey`, a repeat of the call by the same actor returns the
     * first input's id and what has happened to it since, and does nothing
     * else. The key is looked up in the transaction that stores the input,
     * after the grant checks and the decode. A repeat of an input that was
     * cancelled fails with `InvalidState`.
     *
     * With `context`, the input carries Review Comments of the session. A
     * session caller also needs `review.read` and `session.read`, checked
     * with the other grants. After the dedup key, the same transaction checks
     * the comments and writes the review block beside the words
     * (`ReviewCommentService.renderForInput`), stores the input, and marks
     * the comments `sent` with it (`ReviewCommentService.markSent`). The
     * agent gets the words and the block together (`buildTurnInput`).
     *
     * `context` may instead be one `artifact` reference: the message an
     * artifact's page sent. The same transaction checks that the artifact
     * is the session's own and the revision takes input, and stores the
     * reference with the revision's title and the artifact line as the
     * rendered context (`checkArtifactSend`).
     */
    input: (call: InputCall): Effect.Effect<SessionInputOutcome, InputError> =>
      Effect.gen(function* () {
        // Both grants are checked, and the whole call is decoded, before a
        // dedup key is looked up: a repeat of a keyed call is refused for the
        // same reasons the first call was.
        yield* requireGrant("session.input");
        const { steer, dedupKey, context, ...input } = yield* Effect.mapError(
          decodeInputCall(call),
          createDecodeValidationError,
        );
        const artifact = context?.find(
          (reference): reference is ArtifactContextReference => reference.kind === "artifact",
        );
        // The schema lets an artifact reference stand only alone.
        const comments =
          context === undefined || artifact !== undefined
            ? undefined
            : (context as ReadonlyArray<ReviewCommentContextReference>);
        if (comments !== undefined) yield* requireReviewContextGrants;
        const actor = yield* CurrentActor;
        const steered = steer ?? (actor._tag === "session" && actor.sessionId !== input.id);
        if (steered) yield* requireGrant("input.steer");
        // The key is looked up, the input stored and the key recorded in one
        // transaction. The controller has one writer, so two overlapping calls
        // with one key run one after the other, and the second finds the key.
        const storing = withTransaction(
          sql,
          Effect.gen(function* () {
            if (dedupKey !== undefined) {
              const inputId = yield* dedupKeys.findResultId("session.input", dedupKey);
              if (inputId !== undefined) {
                // A repeat is refused like any input once the session is
                // archived, even though the first call was accepted.
                yield* refuseArchived(yield* readSession(input.id));
                return { _tag: "existing" as const, inputId };
              }
            }
            // After the key: a retry answers with the first input, although
            // its comments are `sent` by then. The session is read first, so
            // an unknown one is `not_found` rather than a refusal of its
            // comments.
            if (context !== undefined) yield* readSession(input.id);
            const carried =
              artifact !== undefined
                ? yield* Effect.map(
                    Effect.provideService(
                      checkArtifactSend(input.id, artifact, input.text),
                      SqlClient.SqlClient,
                      sql,
                    ),
                    ({ reference, renderedContext }) => ({
                      context: [reference],
                      renderedContext,
                    }),
                  )
                : comments === undefined
                  ? undefined
                  : {
                      context: comments,
                      renderedContext: yield* reviewComments.renderForInput(
                        input.id,
                        comments,
                        input.text,
                      ),
                    };
            const { session, row } = yield* storeInput(input, carried);
            if (comments !== undefined) yield* reviewComments.markSent(input.id, comments, row.id);
            if (dedupKey !== undefined) {
              yield* dedupKeys.recordDedupKey("session.input", dedupKey, row.id);
            }
            return { _tag: "created" as const, session, row };
          }),
        );
        // An idle session's input is stored already claimed, and sent at once.
        const [stored, delivered] = yield* claimAndDeliver(storing, (result) =>
          result._tag === "created" && result.row.sentAt !== null ? result.row : undefined,
        );
        if (delivered !== undefined) return delivered;
        if (stored._tag === "existing") return yield* readInputOutcome(stored.inputId);
        const { session, row } = stored;
        // Outside the transaction: dispatch may send a frame to the runner,
        // and a transaction never waits on anything outside the database.
        if (session.status === "exited") yield* dispatch(session.runnerId);
        // Only a busy session has a running turn to steer the input into; on
        // any other status the input is handled as if it were not steered.
        // `steerInto` claims the input before it sends it, so the flush at
        // the turn's end can never send it a second time.
        if (steered && session.status === "busy") {
          const outcome = yield* steerInto(session, row).pipe(
            Effect.catch((error) =>
              sessions.queuedInput(session.id, row.id).pipe(
                Effect.matchEffect({
                  onSuccess: () =>
                    Effect.as(
                      Effect.logInfo("A message was not steered; it waits for the turn's end", {
                        sessionId: session.id,
                        reason: "error" in error ? error.error.message : error.message,
                      }),
                      Option.none(),
                    ),
                  // `queued` would claim the input still waits, which is no
                  // longer true, so the steer's own error is the answer.
                  onFailure: () => Effect.fail(error),
                }),
              ),
            ),
          );
          if (Option.isSome(outcome)) return outcome.value;
        }
        return { inputId: row.id, result: "queued" as const };
      }),

    /**
     * Stores one turn's input to a session, like `input`, and returns the
     * stored input without waiting for the runner. Checks the `session.input`
     * grant, like `input`. Runs in the caller's transaction, or in its own
     * when there is none, and sends nothing to the runner unless that
     * transaction commits.
     *
     * After the commit, a fiber of its own delivers the input as `input`
     * would:
     *
     * - an idle session with no input on the wire is sent the input, which
     *   was stored already claimed;
     * - an exited session that this input resumed is dispatched, and its
     *   start carries the session's oldest waiting input;
     * - any other session keeps the input queued until its turn ends.
     *
     * A failed delivery is logged, not returned, because the caller has
     * already returned. The input stays queued for the next flush.
     */
    queueInput: (input: InputInput): Effect.Effect<StoredInput, InputError> =>
      withTransaction(
        sql,
        Effect.gen(function* () {
          yield* requireGrant("session.input");
          const decoded = yield* Effect.mapError(decodeInput(input), createDecodeValidationError);
          const { session, row } = yield* storeInput(decoded);
          if (session.status === "exited") {
            yield* forkAfterCommit(
              "Could not dispatch a session resumed for its input",
              dispatch(session.runnerId),
            );
          } else if (row.sentAt !== null) {
            yield* forkAfterCommit("Could not deliver a session's input", sendClaimed(row));
          }
          return row;
        }),
      ),

    /**
     * Gets a queued input into the turn a busy session is running
     * (`steerInto`): sent now to a harness that steers natively, or, for any
     * other harness, the running turn is interrupted and the input is sent
     * as the next turn. Fails before anything is sent when:
     *
     * - the session is archived;
     * - the input belongs to another session, or is no longer queued;
     * - the session is not busy.
     */
    steer: (sessionId: Id, inputId: Id): Effect.Effect<SessionInputOutcome, InputError> =>
      Effect.gen(function* () {
        yield* requireGrant("input.steer");
        const session = yield* readSession(sessionId);
        yield* refuseArchived(session);
        // Look the row up before checking the session's status, so an input id
        // from another session fails with not_found, whatever this session's
        // status is.
        const row = yield* sessions.queuedInput(sessionId, inputId);
        if (carriesReviewComments(row)) yield* requireReviewContextGrants;
        if (row.paused) return yield* Effect.fail(createInvalidStateError(INPUT_PAUSED));
        if (session.status !== "busy") return yield* Effect.fail(createInvalidStateError(NOT_BUSY));
        const outcome = yield* steerInto(session, row);
        if (Option.isNone(outcome)) return yield* Effect.fail(createInvalidStateError(NOT_WAITING));
        return outcome.value;
      }),

    /**
     * Rewrites a queued input, or pauses or resumes its delivery, through
     * `SessionService.updateInput`. When the input is not paused afterwards,
     * wakes delivery for an idle, queued or exited session once the write has
     * committed, so saving or cancelling an edit delivers straight away
     * instead of waiting for the next sweep tick.
     */
    updateInput: (input: InputUpdate): Effect.Effect<Input, InputError> =>
      Effect.gen(function* () {
        const updated = yield* sessions.updateInput(input);
        if (!updated.paused) {
          yield* forkAfterCommit(
            "Delivering updated input failed",
            Effect.gen(function* () {
              const session = yield* readSession(updated.sessionId);
              if (session.status === "queued") yield* dispatch(session.runnerId);
              else if (session.status === "idle" || session.status === "exited") {
                yield* deliverQueuedInput(updated.sessionId);
              }
            }),
          );
        }
        return updated;
      }),

    /**
     * Cancels a waiting input through `SessionService.cancelInput`. Wakes
     * delivery for an idle, queued or exited session once the cancel has
     * committed, so cancelling a paused head delivers the next waiting input
     * straight away.
     */
    cancelInput: (
      sessionId: Id,
      inputId: Id,
    ): Effect.Effect<Input, Exclude<InputError, Validation>> =>
      Effect.gen(function* () {
        const cancelled = yield* sessions.cancelInput(sessionId, inputId);
        yield* forkAfterCommit(
          "Delivering next queued input after cancel failed",
          Effect.gen(function* () {
            const session = yield* readSession(sessionId);
            if (session.status === "queued") yield* dispatch(session.runnerId);
            else if (session.status === "idle" || session.status === "exited") {
              yield* deliverQueuedInput(sessionId);
            }
          }),
        );
        return cancelled;
      }),

    /**
     * Ends the turn the session is running, which stops all of its work, its
     * subagents' too. With `subagentId` it stops only that subagent and every
     * subagent below it, and the session's own agent keeps working. Returns
     * the session. Fails if the session has exited, has no record of the
     * subagent, or its runner is not connected.
     *
     * An idle session, or a subagent whose record no longer says `running`,
     * is not rejected. The controller's status lags behind the runner's
     * stream, so "nothing is running" would be a guess about a moment that
     * has already passed. The adapter knows, and its interrupt does nothing
     * when there is nothing to end.
     */
    interrupt: ({
      id,
      ...payload
    }: { readonly id: Id } & SessionInterruptInput): Effect.Effect<Session, InputError> =>
      Effect.gen(function* () {
        yield* requireGrant("session.interrupt");
        // The id comes from the path and is decoded there, so only the
        // payload is decoded here.
        const { subagentId } = yield* Effect.mapError(
          decodeInterrupt(payload),
          createDecodeValidationError,
        );
        const session = yield* readSession(id);
        if (session.status === "exited")
          return yield* Effect.fail(createInvalidStateError(HAS_EXITED));
        if (subagentId !== undefined) yield* sessions.requireSubagent(id, subagentId);
        yield* interruptTurn(session, subagentId);
        return (yield* recordComposer)(session);
      }),

    /**
     * Decides the approval the session's harness is waiting on. Returns the
     * session.
     *
     * Every check runs before anything is sent to the runner, because a
     * decision applied to the wrong request is the one mistake this operation
     * must never make. It fails when:
     *
     * - the session is archived or has exited;
     * - the session waits on no Request, or not on this one;
     * - the request is a question, or does not offer the decision (see
     *   `validateDecision`);
     * - the approval was already decided, or its wait already ended.
     *
     * The decision also resolves the approval notification about the request
     * as `decided`, in the same transaction, stamped with the caller. So the
     * notification shows the request as answered, whether the user answered
     * it here or from the notification.
     *
     * The runner is told the decision once the transaction commits, so a
     * decision the database does not hold never reaches the harness.
     */
    respondToApprovalRequest: (
      input: RespondToApprovalRequestInput,
    ): Effect.Effect<Session, InputError> =>
      Effect.gen(function* () {
        yield* requireGrant("session.respondToApprovalRequest");
        const { id, requestId, decision } = yield* Effect.mapError(
          decodeRespondToApprovalRequest(input),
          createDecodeValidationError,
        );
        const { session, open } = yield* readOpenRequest(id, requestId);
        yield* validateDecision(open, decision);
        const actor = yield* currentStamp;
        yield* writeThenTellRunner(
          session.runnerId,
          sessions.respondingToApprovalRequest(id, requestId, decision),
          Effect.gen(function* () {
            // The session may have been archived since it was read above.
            yield* refuseArchived(yield* readSession(id));
            yield* audit.append({
              kind: "session.responded",
              actor,
              payload: { sessionId: id, runnerId: session.runnerId, requestId, decision },
              at: yield* nowIso,
            });
            // Resolving the notification in this transaction also refuses a
            // second decision on the same request, wherever the first one
            // came from.
            yield* sessions.resolveApprovalNotification(id, requestId, decision);
          }),
        );
        return (yield* recordComposer)(session);
      }),

    /**
     * Answers a question one of the session's agents has asked. Returns the
     * session once the runner confirms the agent's harness accepted the
     * answer. The question closes when the runner then reports
     * `request.resolved`, not here.
     *
     * Every check runs before anything is sent to the runner. It fails when:
     *
     * - the session is archived or has exited;
     * - the session waits on no Request, or not on this one;
     * - the request is an approval, or the answers do not fit its questions
     *   (see `validateAnswers`);
     * - an earlier answer to the same question is still waiting for the
     *   runner's result, so two answers never race;
     * - the runner is not connected.
     *
     * After the send it fails with `InvalidState` when the runner reports the
     * answer did not reach the agent (the runner's message says whether the
     * question is still open), or when no result came before the deadline or
     * the runner's connection dropped (it is then not known whether the agent
     * got the answer). The deadline is the one inputs get: it is the time a
     * harness has to accept a message.
     *
     * A question takes no decision. To turn it down, the user stops the turn
     * with `interrupt`, and the adapter resolves the question as cancelled.
     *
     * The audit entry (`session.answered`) records the attempt. It is written
     * in a transaction of its own that commits before the send, so it exists
     * before the outcome is known, and the wait for the runner never holds a
     * transaction open.
     */
    respondToQuestion: (input: RespondToQuestionInput): Effect.Effect<Session, InputError> =>
      Effect.gen(function* () {
        yield* requireGrant("session.respondToQuestion");
        const { id, requestId, answers } = yield* Effect.mapError(
          decodeRespondToQuestion(input),
          createDecodeValidationError,
        );
        const { session, open } = yield* readOpenRequest(id, requestId);
        yield* validateAnswers(open, answers);
        const actor = yield* currentStamp;
        const deadline = yield* SessionInputDeadline;
        const key = `${id}/${requestId}`;
        yield* Effect.acquireUseRelease(
          Effect.suspend(() => {
            if (answersOnTheirWay.has(key))
              return Effect.fail(createInvalidStateError(ANSWER_ON_ITS_WAY));
            answersOnTheirWay.add(key);
            return Effect.void;
          }),
          () =>
            Effect.gen(function* () {
              yield* withTransaction(
                sql,
                Effect.gen(function* () {
                  // The session may have been archived since it was read above.
                  yield* refuseArchived(yield* readSession(id));
                  if (!(yield* connections.holdsConnection(session.runnerId))) {
                    return yield* Effect.fail(createInvalidStateError(GONE));
                  }
                  yield* audit.append({
                    kind: "session.answered",
                    actor,
                    // The answers stay out of the audit log: `event.read` reaches it
                    // without `session.read`, and an answer can be one the agent
                    // asked to keep secret. The transcript holds them.
                    payload: { sessionId: id, runnerId: session.runnerId, requestId },
                    at: yield* nowIso,
                  });
                  // An answer from a tainted session taints its reader. The
                  // flag commits here, before the answer frame is sent, so the
                  // recipient is never clean while it holds the text.
                  yield* taint.passOn(id);
                }),
              );
              const sent = yield* connections.sendRequest(
                session.runnerId,
                sessions.respondingToQuestion(id, requestId, answers, session.modelSelection),
                deadline,
              );
              if (sent._tag === "notSent") return yield* Effect.fail(createInvalidStateError(GONE));
              // An answer of another type under this id is no confirmation.
              const result = Option.filter(
                sent.answer,
                (answer) => answer._tag === "sessionRespondToQuestionResult",
              );
              if (Option.isNone(result)) {
                return yield* Effect.fail(createInvalidStateError(ANSWER_NOT_CONFIRMED));
              }
              if (!result.value.ok) {
                return yield* Effect.fail(createInvalidStateError(result.value.message));
              }
            }),
          () => Effect.sync(() => answersOnTheirWay.delete(key)),
        );
        return (yield* recordComposer)(yield* readSession(id));
      }),

    /**
     * Stops the session's harness. Returns the session as it is after the
     * stop. The session moves to `exited` when the runner reports the exit,
     * not here: there is no way yet to end a session whose exit the runner
     * never confirms.
     *
     * A queued session has no harness yet, and its runner was never told
     * about it, so it is ended directly without sending anything, and the
     * returned session has exited.
     */
    stop: (id: Id): Effect.Effect<Session, Exclude<InputError, Validation>> =>
      Effect.gen(function* () {
        yield* requireGrant("session.stop");
        const session = yield* readSession(id);
        if (session.status === "exited")
          return yield* Effect.fail(createInvalidStateError(HAS_EXITED));
        const stopped = yield* stopSession(session);
        if (stopped === "unreachable") return yield* Effect.fail(createInvalidStateError(GONE));
        return (yield* recordComposer)(yield* readSession(id));
      }),

    /**
     * Archives Threads for good: the domain move of `archiveThreads`, then a
     * stop for each archived session that is `idle`, as `stop` would. Returns
     * the Threads after the move, in the order given.
     *
     * Only the user may call it. A session or a run is refused with
     * `Forbidden` whatever its profile holds, because an agent that archived a
     * Thread could make the user's work unresumable without the user seeing
     * it.
     *
     * The move and the stops are one transaction, and each runner is told
     * once it commits. A runner that is not connected does not fail the
     * archive: the session stays live on it until it reports in again, and
     * the controller stops it then.
     */
    archive: (
      input: SessionIdsInput,
    ): Effect.Effect<
      ReadonlyArray<Session>,
      Exclude<ReadError | NotFound | InvalidState, Validation>
    > =>
      Effect.gen(function* () {
        yield* requireUserActor("session.archive", ONLY_THE_USER_ARCHIVES);
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const { threads, sessionsToStop } = yield* sessions.archiveThreads(input);
            for (const session of sessionsToStop) yield* tellRunnerToStop(session);
            return threads;
          }),
        );
      }),

    stopSession,
  };
});

/**
 * The live session operations. The service has two kinds of method, and using
 * one where the other belongs is a mistake nothing else would catch:
 *
 * - `update`, `input`, `steer`, `interrupt`, `respondToApprovalRequest`,
 *   `respondToQuestion`, `stop` and `archive` are operations. Each checks its own grant and decodes its own input, and a
 *   route handler calls it directly. `queueInput` checks its grant and
 *   decodes its input too, but it stores the input in the caller's
 *   transaction, so it is for a caller inside the controller, not a route.
 * - `sendClaimed`, `deliverClaimed`, `deliverQueuedInput`, `interruptTurn`,
 *   `queueConversationInput`, `queueStepInput` and `stopSession` check no
 *   grant. The first three send a row that is already stored: `sendClaimed`
 *   the row claimed when a session goes idle, `deliverClaimed` a row its
 *   caller claimed and wants the outcome of, `deliverQueuedInput` when
 *   something else has just stored a row. The grant was checked when the row
 *   was stored, or the controller wrote the row itself, as it writes a
 *   Discussion Input. `interruptTurn` is the controller's own interrupt when
 *   it tells a session about Discussions. `queueStepInput` is called by a
 *   workflow run, which the workflow already allows. The other two are the
 *   shared work of an operation that checks its own grant.
 *   Putting any of them on a route would let anyone who can reach the API
 *   call it.
 */
export class Live extends Context.Service<Live, Effect.Success<typeof make>>()(
  "hercule/controller/daemon/Live",
) {}

export const LiveLayer: Layer.Layer<
  Live,
  never,
  | SqlClient.SqlClient
  | SessionService
  | RunnerConnections
  | WorkspaceService
  | PluginHost
  | Settings
  | AuditLog
  | Dispatch
  | PromotionState
  | ProviderAccountRunners
  | ReviewCommentService
> = Layer.effect(Live)(make);

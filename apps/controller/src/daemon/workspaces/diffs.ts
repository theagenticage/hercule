/**
 * A checkout's changes, read from its runner when a client asks
 * (`workspace.readChanges`, `workspace.readFileDiff`, spec 11 "Changes of a
 * workspace, read on demand"). Each read sends one frame to the workspace's
 * runner and waits at most 10 seconds for the answer.
 *
 * Nothing is stored: the runner reads its git each time, and the controller
 * passes the answer on. The wait happens outside any transaction, because a
 * transaction never waits on a runner. These are controller daemon use cases
 * because they send a frame to a runner.
 */
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { SqlError } from "effect/sql/SqlError";
import {
  createInvalidStateError,
  createNotFoundError,
  createValidationError,
  type DiffScope,
  type FileDiff,
  type Forbidden,
  type Id,
  type InvalidState,
  type NotFound,
  type OperationId,
  type Unauthenticated,
  type Validation,
  type WorkspaceChanges,
  type WorkspaceChangesQuery,
  type WorkspaceFileDiffQuery,
} from "@hercule/contract";
import type { WorkspaceChangesRequest, WorkspaceFileDiffRequest } from "@hercule/protocol";
import { requireGrant } from "../../actor";
import { mintUuid, uuidToString } from "../../db";
import { RunnerConnections, type Answer } from "../../runners";
import { WorkspaceService } from "../../workspaces";

/**
 * How long the controller waits for the runner's answer. The runner bounds
 * its own read at 9 seconds, so its `failed` message arrives before this.
 */
const ANSWER_DEADLINE = Duration.seconds(10);

/**
 * The message when a runner answers about another checkout or file than the
 * one asked for, which only a bug in the runner causes. The answer is not
 * passed on, so a client never shows one file's diff under another's name.
 */
const MISMATCHED_ANSWER =
  "The workspace's runner answered about another checkout or file than the one asked for. Read the changes again, and update the runner if this repeats.";

type ReadError = Unauthenticated | Forbidden | Validation | NotFound | InvalidState | SqlError;

/** What both reads send: the runner, the checkout and the Diff Scope, or null for the default. */
interface ReadTarget {
  readonly runnerId: string;
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly scope: DiffScope | null;
}

/**
 * Returns the Diff Scope a query asks for, or null for the checkout's
 * default. Fails with `Validation` when `commit` is given without
 * `scope=commit`, or `scope=commit` comes without `commit`.
 */
const buildScope = (query: WorkspaceChangesQuery): Effect.Effect<DiffScope | null, Validation> => {
  if (query.scope === "commit") {
    return query.commit === undefined
      ? Effect.fail(
          createValidationError([
            { path: ["commit"], message: "scope=commit needs the commit to read" },
          ]),
        )
      : Effect.succeed({ kind: "commit", sha: query.commit });
  }
  if (query.commit !== undefined) {
    return Effect.fail(
      createValidationError([
        {
          path: ["commit"],
          message: "commit is read only with scope=commit; add scope=commit or leave commit out",
        },
      ]),
    );
  }
  return Effect.succeed(query.scope === undefined ? null : { kind: query.scope });
};

const make = Effect.gen(function* () {
  const workspaces = yield* WorkspaceService;
  const connections = yield* RunnerConnections;

  /**
   * Checks the caller's grant and the query, and finds the runner and the
   * checkout to read. Fails with:
   *
   * - `Forbidden` when the caller lacks the operation's grant;
   * - `Validation` for a `commit` without `scope=commit`, or a missing
   *   `checkoutId` in a workspace that has more or fewer than one checkout;
   * - `NotFound` for an unknown workspace, or a checkout not in it;
   * - `InvalidState` when the workspace is not ready or its runner is offline.
   */
  const findReadTarget = (
    operation: OperationId,
    input: WorkspaceChangesQuery & { readonly id: Id },
  ): Effect.Effect<ReadTarget, ReadError> =>
    Effect.gen(function* () {
      yield* requireGrant(operation);
      const scope = yield* buildScope(input);
      const workspace = yield* workspaces.read(input.id);
      const checkoutIds = workspace.checkouts.map((checkout) => checkout.checkoutId);
      let checkoutId = input.checkoutId;
      if (checkoutId === undefined) {
        if (checkoutIds.length !== 1)
          return yield* Effect.fail(
            createValidationError([
              {
                path: ["checkoutId"],
                message: `the workspace has ${String(checkoutIds.length)} checkouts; name one with checkoutId`,
              },
            ]),
          );
        checkoutId = checkoutIds[0]!;
      } else if (!checkoutIds.includes(checkoutId)) {
        return yield* Effect.fail(
          createNotFoundError(`The workspace has no checkout ${checkoutId}.`),
        );
      }
      if (workspace.status !== "ready")
        return yield* Effect.fail(
          createInvalidStateError(
            `The workspace is ${workspace.status}, so its changes cannot be read. Only a ready workspace has a checkout to read.`,
          ),
        );
      if (!(yield* connections.holdsConnection(workspace.runnerId)))
        return yield* Effect.fail(
          createInvalidStateError(
            "The workspace's runner is offline. Reconnect it, then read the changes again.",
          ),
        );
      return { runnerId: workspace.runnerId, workspaceId: workspace.id, checkoutId, scope };
    });

  /**
   * Sends `frame` to the runner and returns its answer of the expected kind.
   * Fails with `InvalidState` when no answer came within 10 seconds, because
   * the runner went offline or took too long.
   */
  const askRunner = <A extends Answer>(
    runnerId: string,
    frame: WorkspaceChangesRequest | WorkspaceFileDiffRequest,
    isExpected: (answer: Answer) => answer is A,
  ): Effect.Effect<A, InvalidState> =>
    Effect.flatMap(connections.asked(runnerId, frame, ANSWER_DEADLINE), (answer) =>
      Option.isSome(answer) && isExpected(answer.value)
        ? Effect.succeed(answer.value)
        : Effect.fail(
            createInvalidStateError(
              "The workspace's runner did not answer within 10 seconds. Check that it is online, then read the changes again.",
            ),
          ),
    );

  return {
    /**
     * Reads one checkout's Changed Files under a Diff Scope from the
     * workspace's runner. Fails as `findReadTarget` says, and with
     * `InvalidState` carrying the runner's message when the runner could not
     * read them (for example, the `branch` scope has no base).
     */
    readChanges: (
      input: WorkspaceChangesQuery & { readonly id: Id },
    ): Effect.Effect<WorkspaceChanges, ReadError> =>
      Effect.gen(function* () {
        const target = yield* findReadTarget("workspace.readChanges", input);
        const answer = yield* askRunner(
          target.runnerId,
          {
            _tag: "workspaceChangesRequest",
            requestId: uuidToString(mintUuid()),
            workspaceId: target.workspaceId,
            checkoutId: target.checkoutId,
            scope: target.scope,
          },
          (frame) => frame._tag === "workspaceChangesReport",
        );
        if (answer.result._tag === "failed")
          return yield* Effect.fail(createInvalidStateError(answer.result.message));
        if (answer.result.changes.checkoutId !== target.checkoutId)
          return yield* Effect.fail(createInvalidStateError(MISMATCHED_ANSWER));
        return answer.result.changes;
      }),

    /**
     * Reads one file's File Diff under a Diff Scope from the workspace's
     * runner. Fails as `readChanges` does.
     */
    readFileDiff: (
      input: WorkspaceFileDiffQuery & { readonly id: Id },
    ): Effect.Effect<FileDiff, ReadError> =>
      Effect.gen(function* () {
        const target = yield* findReadTarget("workspace.readFileDiff", input);
        const answer = yield* askRunner(
          target.runnerId,
          {
            _tag: "workspaceFileDiffRequest",
            requestId: uuidToString(mintUuid()),
            workspaceId: target.workspaceId,
            checkoutId: target.checkoutId,
            scope: target.scope,
            path: input.path,
          },
          (frame) => frame._tag === "workspaceFileDiffReport",
        );
        if (answer.result._tag === "failed")
          return yield* Effect.fail(createInvalidStateError(answer.result.message));
        if (answer.result.file.path !== input.path)
          return yield* Effect.fail(createInvalidStateError(MISMATCHED_ANSWER));
        return answer.result.file;
      }),
  };
});

export class WorkspaceDiffs extends Context.Service<WorkspaceDiffs, Effect.Success<typeof make>>()(
  "hercule/controller/daemon/WorkspaceDiffs",
) {}

export const WorkspaceDiffsLayer: Layer.Layer<
  WorkspaceDiffs,
  never,
  WorkspaceService | RunnerConnections
> = Layer.effect(WorkspaceDiffs)(make);

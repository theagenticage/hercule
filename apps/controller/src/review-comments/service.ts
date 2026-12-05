/**
 * The Review Comment operations of the API (`reviewComment.create`, `query`,
 * `read`, `update`, `publish` and `delete`), and the two steps `session.input` takes
 * with the comments a message carries (spec 11, `reviewComment` and
 * "Review Comments in a message"; spec 02, Review Comment).
 *
 * Each operation checks its `review` grant, and a session caller also needs
 * `session.read`, because the comments are part of the session they are
 * for. Beyond the grants:
 *
 * - only the user includes a comment in the next message, and only the user
 *   creates a comment that quotes an outside review thread (`origin`);
 * - only a comment's author edits its body, and only the user or the author
 *   dismisses, opens again or deletes it;
 * - a `sent` comment belongs to the message that carried it, and is never
 *   changed or deleted;
 * - only the user posts a comment at its entity's source (`publish`), and a
 *   posted comment's body is edited there, not here. While a comment is being
 *   posted, nothing else changes it.
 *
 * Every committed change announces the comment's session on the
 * `reviewComment` topic. A create, an update and a delete each write an
 * audit entry; a comment going `sent`, or coming back when its input is
 * cancelled, writes none: the input's record says which comments it carried.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";
import {
  composePrompt,
  createConflictError,
  createDecodeValidationError,
  createForbiddenError,
  createInvalidStateError,
  createNotFoundError,
  createValidationError,
  DEFAULT_PAGE_LIMIT,
  formatReviewContext,
  isReviewThreadUrl,
  MAX_PROMPT_LENGTH,
  ReviewCommentCreateInput,
  ReviewCommentQuery,
  ReviewCommentUpdateInput,
  type Conflict,
  type Forbidden,
  type Id,
  type InvalidState,
  type NotFound,
  type ReviewComment,
  type ReviewCommentAnchor,
  type ReviewCommentContextReference,
  type ReviewCommentState,
  type Unauthenticated,
  type Validation,
} from "@hercule/contract";
import {
  buildActorStamp,
  checkActorHoldsGrant,
  currentStamp,
  CurrentActor,
  requireActor,
} from "../actor";
import { announce, mintUuid, nowIso, refuseCursor, uuidToString, withTransaction } from "../db";
import { AuditLog } from "../events";
import { ExternalEntityService } from "../external-entities";
import { SessionInputObserver } from "../sessions";
import { reviewCommentRepository } from "./repository";

const decodeCreate = Schema.decodeUnknownEffect(ReviewCommentCreateInput);
const decodeQuery = Schema.decodeUnknownEffect(ReviewCommentQuery);
const decodeUpdate = Schema.decodeUnknownEffect(ReviewCommentUpdateInput);

/** One page of Review Comments, in the contract's shape. */
export interface ReviewCommentPage {
  readonly items: ReadonlyArray<ReviewComment>;
  readonly nextCursor?: string;
}

type OperationError = Unauthenticated | Forbidden | Validation | NotFound | SqlError;

/** The anchor of a comment on an External Entity's diff. */
type EntityDiffAnchor = Extract<ReviewCommentAnchor, { readonly kind: "entityDiff" }>;

const NO_SUCH_SESSION = "no such session";
const NO_SUCH_COMMENT = "no such Review Comment";
const NEEDS_SESSION_READ =
  "Review Comments are part of the session they are for, so a session also needs session.read; ask with `hercule permission request session.read`.";
const ONLY_THE_USER_QUOTES =
  "Only the user creates a Review Comment that quotes an outside review thread, so no session can pass its words off as an outside reviewer's. Leave origin out.";
const ONLY_THE_USER_INCLUDES =
  "Only the user adds a Review Comment to the next message, so a session can never put one in the user's composer.";
const ONLY_THE_AUTHOR_EDITS = "Only the comment's author edits its body.";
const ONLY_THE_USER_OR_AUTHOR =
  "Only the user or the comment's author dismisses, opens again or deletes a Review Comment.";
const SENT_IS_FINAL =
  "This Review Comment was sent: it belongs to the message that carried it and cannot be changed or deleted.";
const CHECKOUT_OUTSIDE =
  "The checkout is not one of the session's workspace, so its diff is not the session's to comment on. Name a checkout of that workspace.";
const NO_WORKSPACE =
  "The session has no workspace, so it has no checkout diff to comment on. Comment on an External Entity's diff instead.";
const WRONG_ENTITY_REF =
  "origin.entityRef is not the External Ref of the entity origin.entityId names.";
const TOO_LONG =
  "The words and the Review Comments together pass the characters a prompt may hold. Send fewer or shorter comments, or shorter words.";
const ONLY_THE_USER_POSTS =
  "Only the user posts a Review Comment to GitHub, as their own account. A session never posts as the user.";
const BEING_POSTED =
  "This Review Comment is being posted to GitHub right now. Wait for that to end, then try again.";
const EDIT_ON_GITHUB = "This Review Comment is on GitHub now. Edit it there.";
const NOT_YOUR_OWN =
  "Only a comment you wrote yourself is posted to GitHub, not a session's finding. Write it again as your own comment.";
const QUOTES_A_THREAD =
  "This comment quotes a thread from GitHub, so it is already there. Reply on GitHub instead.";
const ALREADY_POSTED = "This Review Comment is already on GitHub.";
const NOT_ON_AN_ENTITY_DIFF =
  "Only a comment on a pull request's diff is posted to GitHub. Write it again on the pull request's diff.";
const NO_COMMIT =
  "This comment was written without the commit GitHub numbers its lines against. Write it again on the pull request's diff.";
const GONE_AFTER_POSTING =
  "The comment was posted on GitHub, but it was deleted here meanwhile. It is on GitHub at";
const BAD_ADDRESS =
  "GitHub took the comment but answered an address Hercule cannot keep, so no receipt was written:";
const ACTIVE_TWIN =
  "Another open or included Review Comment of this session quotes the same outside review thread. Dismiss that one first.";

/**
 * The state changes `reviewComment.update` makes, and who may make each:
 * `user` for the user only, `userOrAuthor` for the user or the comment's
 * author. Any other change is `invalid_state`.
 */
const ALLOWED_MOVES: Readonly<Record<string, "user" | "userOrAuthor">> = {
  "open>included": "user",
  "included>open": "user",
  "open>dismissed": "userOrAuthor",
  "dismissed>open": "userOrAuthor",
};

/**
 * Checks that a session caller holds `session.read`, which every Review
 * Comment operation needs besides its `review` grant. The user and a run
 * hold every grant.
 */
const requireSessionReach: Effect.Effect<void, Forbidden> = Effect.flatMap(
  CurrentActor,
  (actor) => {
    const refused = checkActorHoldsGrant("session.read", actor, NEEDS_SESSION_READ);
    return refused === undefined ? Effect.void : Effect.fail(refused);
  },
);

/** Returns the author written into the review block: the outside reviewer, or the Actor. */
const readBlockAuthor = (comment: ReviewComment): string =>
  comment.origin?.author.name ?? comment.createdBy;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const audit = yield* AuditLog;
  const comments = yield* reviewCommentRepository;
  const entities = yield* ExternalEntityService;
  /** The ids of the comments being posted now, so nothing else changes one meanwhile. */
  const inFlight = new Set<string>();

  /** Fails with `Conflict` when the comment `id` is being posted. */
  const refuseWhilePosting = (id: string): Effect.Effect<void, Conflict> =>
    inFlight.has(id) ? Effect.fail(createConflictError(BEING_POSTED)) : Effect.void;

  /**
   * Marks the comment `id` as being posted, in the same synchronous step that
   * checks it is not, so two fibers can never both pass. Fails with `Conflict`
   * when it is.
   */
  const claimForPosting = (id: string): Effect.Effect<void, Conflict> =>
    Effect.suspend(() => {
      if (inFlight.has(id)) {
        return Effect.fail(createConflictError(BEING_POSTED));
      }
      inFlight.add(id);
      return Effect.void;
    });

  /**
   * Claims the comment `id` for posting and reads it, in one transaction, so
   * a mutation that began first has committed and is seen, and one that
   * begins after sees the claim. Fails with `Conflict` when it is claimed.
   * The claim is held after this returns; the caller releases it.
   */
  const claimAndRead = (id: string): Effect.Effect<ReviewComment, NotFound | Conflict | SqlError> =>
    Effect.suspend(() => {
      let claimed = false;
      return withTransaction(
        sql,
        Effect.gen(function* () {
          const comment = yield* readOrFail(id);
          yield* claimForPosting(id);
          claimed = true;
          return comment;
        }),
      ).pipe(
        // A failed commit leaves no comment claimed.
        Effect.tapError(() => Effect.sync(() => claimed && inFlight.delete(id))),
      );
    });

  /**
   * Checks that a comment can be posted and returns the entity's diff anchor
   * with the commit it was written at. Fails with `InvalidState`, saying what
   * to do.
   */
  const requirePostable = (
    comment: ReviewComment,
  ): Effect.Effect<{ readonly anchor: EntityDiffAnchor; readonly commit: string }, InvalidState> =>
    Effect.gen(function* () {
      const refuse = (message: string) => Effect.fail(createInvalidStateError(message));
      const { anchor } = comment;
      if (comment.createdBy !== "user") return yield* refuse(NOT_YOUR_OWN);
      if (comment.origin !== undefined) return yield* refuse(QUOTES_A_THREAD);
      if (comment.publication !== undefined) return yield* refuse(ALREADY_POSTED);
      if (comment.state !== "open" && comment.state !== "included") {
        return yield* refuse(
          `This Review Comment is ${comment.state}, so it is not posted. Open it again first.`,
        );
      }
      if (anchor.kind !== "entityDiff") return yield* refuse(NOT_ON_AN_ENTITY_DIFF);
      if (anchor.commit === undefined) return yield* refuse(NO_COMMIT);
      return { anchor, commit: anchor.commit };
    });

  const readOrFail = (id: string): Effect.Effect<ReviewComment, NotFound | SqlError> =>
    Effect.flatMap(
      comments.read(id),
      Option.match({
        onNone: () => Effect.fail(createNotFoundError(NO_SUCH_COMMENT)),
        onSome: Effect.succeed,
      }),
    );

  /** Returns the workspace of a session that exists, or fails with `NotFound`. */
  const readSessionWorkspace = (
    sessionId: string,
  ): Effect.Effect<string | null, NotFound | SqlError> =>
    Effect.flatMap(
      comments.readSessionWorkspace(sessionId),
      Option.match({
        onNone: () => Effect.fail(createNotFoundError(NO_SUCH_SESSION)),
        onSome: Effect.succeed,
      }),
    );

  /** Announces that a session's comments changed, once the transaction commits. */
  const announceSession = (sessionId: string) =>
    announce({ _tag: "record", topic: "reviewComment", id: sessionId, kind: "updated" });

  /**
   * Checks what a new comment points at and quotes: the checkout is one of
   * the session's workspace, the entity exists, and the origin's ref is
   * that entity's.
   */
  const checkPlacement = (
    create: ReviewCommentCreateInput,
    workspaceId: string | null,
  ): Effect.Effect<void, NotFound | Validation | SqlError> =>
    Effect.gen(function* () {
      const { anchor, origin } = create;
      if (anchor.kind === "workspaceDiff") {
        const inWorkspace =
          workspaceId !== null && (yield* comments.isCheckoutOf(anchor.checkoutId, workspaceId));
        if (!inWorkspace) {
          return yield* Effect.fail(
            createValidationError([
              {
                path: ["anchor", "checkoutId"],
                message: workspaceId === null ? NO_WORKSPACE : CHECKOUT_OUTSIDE,
              },
            ]),
          );
        }
        return;
      }
      const ref = yield* comments.readEntityRef(anchor.entityId);
      if (Option.isNone(ref)) {
        return yield* Effect.fail(createNotFoundError(`no External Entity ${anchor.entityId}`));
      }
      // The contract makes the origin's entity the anchor's, so `ref` is its ref.
      if (origin !== undefined && origin.entityRef !== ref.value) {
        return yield* Effect.fail(
          createValidationError([{ path: ["origin", "entityRef"], message: WRONG_ENTITY_REF }]),
        );
      }
    });

  return {
    /**
     * Creates a Review Comment for the session `sessionId` and returns it. It
     * starts `open`, the user's too: it is kept, and only the user includes it
     * in a message. A create that quotes an outside review thread
     * the session already has an active comment for returns that comment
     * unchanged. Fails with:
     *
     * - `Forbidden` for a session without `session.read`, and for a session
     *   that sends `origin`;
     * - `NotFound` for an unknown session, or an unknown entity;
     * - `Validation` for a checkout that is not one of the session's
     *   workspace, at `["anchor", "checkoutId"]`, and an origin whose ref is
     *   not its entity's, at `["origin", "entityRef"]`.
     */
    create: (
      sessionId: Id,
      input: ReviewCommentCreateInput,
    ): Effect.Effect<ReviewComment, OperationError> =>
      Effect.gen(function* () {
        const actor = yield* requireActor("reviewComment.create");
        const create = yield* Effect.mapError(decodeCreate(input), createDecodeValidationError);
        yield* requireSessionReach;
        if (create.origin !== undefined && actor._tag !== "user") {
          return yield* Effect.fail(createForbiddenError("review.write", ONLY_THE_USER_QUOTES));
        }
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const workspaceId = yield* readSessionWorkspace(sessionId);
            yield* checkPlacement(create, workspaceId);
            const threadId = create.origin?.externalThreadId;
            if (create.origin !== undefined && threadId !== undefined) {
              const twin = yield* comments.readActiveForThread(
                sessionId,
                create.origin.entityId,
                threadId,
              );
              if (Option.isSome(twin)) return twin.value;
            }
            const at = yield* nowIso;
            const comment: ReviewComment = {
              id: uuidToString(mintUuid()),
              sessionId,
              anchor: create.anchor,
              body: create.body,
              ...(create.origin === undefined ? {} : { origin: create.origin }),
              state: "open",
              createdAt: at,
              createdBy: buildActorStamp(actor),
              updatedAt: at,
            };
            yield* comments.insert(comment);
            yield* audit.append({
              kind: "reviewComment.created",
              actor: comment.createdBy,
              record: { topic: "reviewComment", id: comment.sessionId },
              payload: { commentId: comment.id, sessionId: comment.sessionId },
              at,
            });
            return comment;
          }),
        );
      }),

    /**
     * Returns one page of the session `sessionId`'s comments, oldest first.
     * Fails with `NotFound` for an unknown session.
     */
    query: (
      sessionId: Id,
      input: ReviewCommentQuery,
    ): Effect.Effect<ReviewCommentPage, OperationError> =>
      Effect.gen(function* () {
        yield* requireActor("reviewComment.query");
        const { state, limit, cursor } = yield* Effect.mapError(
          decodeQuery(input),
          createDecodeValidationError,
        );
        yield* requireSessionReach;
        yield* readSessionWorkspace(sessionId);
        const page = yield* refuseCursor(
          comments.list({
            sessionId,
            states: state === undefined ? [] : typeof state === "string" ? [state] : state,
            limit: limit ?? DEFAULT_PAGE_LIMIT,
            cursor,
          }),
        );
        return {
          items: page.items,
          ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
        };
      }),

    /** Returns one comment. Fails with `NotFound` when there is none. */
    read: (id: Id): Effect.Effect<ReviewComment, OperationError> =>
      Effect.gen(function* () {
        yield* requireActor("reviewComment.read");
        yield* requireSessionReach;
        return yield* readOrFail(id);
      }),

    /**
     * Changes a comment's body, its state, or both, and returns it. A change
     * that leaves both as they are writes nothing. Fails with:
     *
     * - `InvalidState` for a `sent` comment, for a move between states
     *   that `ALLOWED_MOVES` does not list, and for a new body on a comment
     *   that was posted to GitHub;
     * - `Forbidden` for a body edit by anyone but the author, an inclusion by
     *   anyone but the user, and any other move by a session that is not the
     *   author;
     * - `Conflict` for a dismissed comment opened again while another active
     *   comment of its session quotes the same outside review thread, and
     *   while the comment is being posted.
     */
    update: (
      id: Id,
      input: ReviewCommentUpdateInput,
    ): Effect.Effect<ReviewComment, OperationError | InvalidState | Conflict> =>
      Effect.gen(function* () {
        const actor = yield* requireActor("reviewComment.update");
        const update = yield* Effect.mapError(decodeUpdate(input), createDecodeValidationError);
        yield* requireSessionReach;
        return yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* refuseWhilePosting(id);
            const comment = yield* readOrFail(id);
            if (comment.state === "sent") {
              return yield* Effect.fail(createInvalidStateError(SENT_IS_FINAL));
            }
            const stamp = buildActorStamp(actor);
            const isAuthor = stamp === comment.createdBy;
            const body = update.body ?? comment.body;
            const state = update.state ?? comment.state;
            if (body !== comment.body && comment.publication !== undefined) {
              return yield* Effect.fail(createInvalidStateError(EDIT_ON_GITHUB));
            }
            if (body !== comment.body && !isAuthor) {
              return yield* Effect.fail(
                createForbiddenError("review.write", ONLY_THE_AUTHOR_EDITS),
              );
            }
            if (state !== comment.state) {
              const who = ALLOWED_MOVES[`${comment.state}>${state}`];
              if (who === undefined) {
                return yield* Effect.fail(
                  createInvalidStateError(
                    `A Review Comment cannot move from ${comment.state} to ${state}.`,
                  ),
                );
              }
              if (actor._tag !== "user" && (who === "user" || !isAuthor)) {
                return yield* Effect.fail(
                  createForbiddenError(
                    "review.write",
                    who === "user" ? ONLY_THE_USER_INCLUDES : ONLY_THE_USER_OR_AUTHOR,
                  ),
                );
              }
              const threadId = comment.origin?.externalThreadId;
              if (state === "open" && comment.state === "dismissed" && threadId !== undefined) {
                const twin = yield* comments.readActiveForThread(
                  comment.sessionId,
                  comment.origin!.entityId,
                  threadId,
                );
                if (Option.isSome(twin))
                  return yield* Effect.fail(createConflictError(ACTIVE_TWIN));
              }
            }
            if (body === comment.body && state === comment.state) return comment;
            const at = yield* nowIso;
            yield* comments.update(comment.id, { body, state, at });
            yield* audit.append({
              kind: "reviewComment.updated",
              actor: stamp,
              record: { topic: "reviewComment", id: comment.sessionId },
              payload: {
                commentId: comment.id,
                sessionId: comment.sessionId,
                ...(state === comment.state ? {} : { from: comment.state, to: state }),
              },
              at,
            });
            return { ...comment, body, state, updatedAt: at };
          }),
        );
      }),

    /**
     * Posts a comment to its entity's source, as the user's account, and
     * returns it with its `publication`. Only the user posts. One
     * transaction claims the comment and reads it, so a mutation that began
     * first is seen; the source call runs outside any transaction; one
     * transaction then writes the receipt and the audit entry. While it runs, `update`, `delete` and a
     * message carrying the comment are refused, so an edit cannot race the
     * post. Fails with:
     *
     * - `Forbidden` for a session;
     * - `NotFound` for an unknown comment;
     * - `Conflict` when the same comment is being posted;
     * - `InvalidState` when the comment is not the user's own, quotes an
     *   outside thread, was posted already, is not `open` or `included`,
     *   does not point at an entity's diff, or has no commit; and as
     *   `ExternalEntityService.publishReviewComment` says.
     */
    publish: (id: Id): Effect.Effect<ReviewComment, OperationError | InvalidState | Conflict> =>
      Effect.gen(function* () {
        const actor = yield* requireActor("reviewComment.publish");
        yield* requireSessionReach;
        if (actor._tag !== "user") {
          return yield* Effect.fail(createForbiddenError("review.write", ONLY_THE_USER_POSTS));
        }
        return yield* Effect.acquireUseRelease(
          claimAndRead(id),
          (comment) =>
            Effect.gen(function* () {
              const { anchor, commit } = yield* requirePostable(comment);
              const { url } = yield* entities.publishReviewComment(actor.userId, anchor.entityId, {
                commit,
                path: anchor.path,
                side: anchor.side,
                startLine: anchor.startLine,
                endLine: anchor.endLine,
                body: comment.body,
              });
              return yield* withTransaction(
                sql,
                Effect.gen(function* () {
                  const refusal = `${BAD_ADDRESS} ${url}`;
                  if (!isReviewThreadUrl(url)) {
                    return yield* Effect.fail(createInvalidStateError(refusal));
                  }
                  const publishedAt = yield* nowIso;
                  const written = yield* comments.markPublished(id, { url, publishedAt });
                  if (written === 0) {
                    return yield* Effect.fail(
                      createInvalidStateError(`${GONE_AFTER_POSTING} ${url}`),
                    );
                  }
                  yield* audit.append({
                    kind: "reviewComment.updated",
                    actor: buildActorStamp(actor),
                    record: { topic: "reviewComment", id: comment.sessionId },
                    payload: {
                      commentId: comment.id,
                      sessionId: comment.sessionId,
                      published: true,
                    },
                    at: publishedAt,
                  });
                  return { ...comment, publication: { url, publishedAt }, updatedAt: publishedAt };
                }),
              );
            }),
          () => Effect.sync(() => inFlight.delete(id)),
        );
      }),

    /**
     * Deletes a comment. Fails with `InvalidState` for a `sent` comment,
     * with `Forbidden` for a session that is not its author, and with
     * `Conflict` while the comment is being posted.
     */
    delete: (id: Id): Effect.Effect<void, OperationError | InvalidState | Conflict> =>
      Effect.gen(function* () {
        const actor = yield* requireActor("reviewComment.delete");
        yield* requireSessionReach;
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            yield* refuseWhilePosting(id);
            const comment = yield* readOrFail(id);
            if (comment.state === "sent") {
              return yield* Effect.fail(createInvalidStateError(SENT_IS_FINAL));
            }
            const stamp = buildActorStamp(actor);
            if (actor._tag !== "user" && stamp !== comment.createdBy) {
              return yield* Effect.fail(
                createForbiddenError("review.write", ONLY_THE_USER_OR_AUTHOR),
              );
            }
            yield* comments.delete(id);
            yield* audit.append({
              kind: "reviewComment.deleted",
              actor: stamp,
              record: { topic: "reviewComment", id: comment.sessionId },
              payload: { commentId: comment.id, sessionId: comment.sessionId },
            });
          }),
        );
      }),

    /**
     * Checks the comments a `session.input` names and returns the review
     * block written from them, after the caller's `words`. Joins the
     * caller's transaction, which stores the input and then calls
     * `markSent`. Fails with:
     *
     * - `NotFound` for an id that names no comment, naming the id;
     * - `InvalidState` for a comment of another session, or one that is not
     *   `open` or `included`, naming the comment and its state;
     * - `Validation` at `["context"]` when the words, a blank line and the
     *   block together pass `MAX_PROMPT_LENGTH`.
     *
     * It checks no grant: the controller daemon checks the grants of
     * `session.input` before it calls this.
     */
    renderForInput: (
      sessionId: string,
      context: ReadonlyArray<ReviewCommentContextReference>,
      words: string,
    ): Effect.Effect<string, NotFound | InvalidState | Validation | SqlError> =>
      Effect.gen(function* () {
        const found = yield* comments.readMany(context.map((reference) => reference.commentId));
        const carried: ReviewComment[] = [];
        for (const { commentId } of context) {
          const comment = found.get(commentId);
          if (comment === undefined) {
            return yield* Effect.fail(createNotFoundError(`no Review Comment ${commentId}`));
          }
          if (comment.sessionId !== sessionId) {
            return yield* Effect.fail(
              createInvalidStateError(
                `Review Comment ${commentId} is another session's: a message carries only its own session's comments.`,
              ),
            );
          }
          if (inFlight.has(commentId)) {
            return yield* Effect.fail(
              createInvalidStateError(
                `Review Comment ${commentId} is being posted to GitHub right now: send it once that ends.`,
              ),
            );
          }
          if (comment.state !== "open" && comment.state !== "included") {
            return yield* Effect.fail(
              createInvalidStateError(
                `Review Comment ${commentId} is ${comment.state}: a message carries only open or included comments.`,
              ),
            );
          }
          carried.push(comment);
        }
        const block = formatReviewContext(
          words,
          carried.map((comment) => ({
            id: comment.id,
            path: comment.anchor.path,
            side: comment.anchor.side,
            startLine: comment.anchor.startLine,
            endLine: comment.anchor.endLine,
            excerpt: comment.anchor.excerpt,
            body: comment.body,
            author: readBlockAuthor(comment),
            ...(comment.origin === undefined ? {} : { url: comment.origin.url }),
          })),
        );
        if (composePrompt(words, block).length > MAX_PROMPT_LENGTH) {
          return yield* Effect.fail(
            createValidationError([{ path: ["context"], message: TOO_LONG }]),
          );
        }
        return block;
      }),

    /**
     * Marks the comments `context` names `sent` with the input `inputId`,
     * sent by the caller, and announces the session. Joins the caller's
     * transaction, after `renderForInput` checked them.
     */
    markSent: (
      sessionId: string,
      context: ReadonlyArray<ReviewCommentContextReference>,
      inputId: string,
    ): Effect.Effect<void, SqlError> =>
      Effect.gen(function* () {
        yield* comments.markSent(
          context.map((reference) => reference.commentId),
          inputId,
          yield* currentStamp,
          yield* nowIso,
        );
        yield* announceSession(sessionId);
      }),
  };
});

/**
 * The Review Comment service. Its six operations each check their own
 * grant, and a route handler calls them directly. `renderForInput` and
 * `markSent` check none: only the controller daemon's `session.input`
 * calls them, after checking that operation's grants.
 */
export class ReviewCommentService extends Context.Service<
  ReviewCommentService,
  Effect.Success<typeof make>
>()("hercule/controller/review-comments/ReviewCommentService") {}

export const ReviewCommentServiceLayer: Layer.Layer<
  ReviewCommentService,
  never,
  SqlClient.SqlClient | AuditLog | ExternalEntityService
> = Layer.effect(ReviewCommentService)(make);

/**
 * The state a comment returns to when the input that carried it is
 * cancelled, by who sent that input: to `included` when the user did, and to
 * `open` when a session did, so a session can never put a comment in the
 * user's composer.
 */
const decideReturnState = (sentBy: string | undefined): ReviewCommentState =>
  sentBy === "user" ? "included" : "open";

/**
 * Provides `SessionInputObserver` to the sessions domain: when inputs that
 * carried Review Comments are cancelled, their comments come back, in the
 * transaction that cancelled the inputs. Input by input in the given order,
 * each comment goes back by its `sentBy`, the original sender, never the
 * input's current actor (`decideReturnState`). A comment that quotes an
 * outside review thread the session already has an active comment for,
 * counting one given back earlier in the same call, goes to `dismissed`
 * instead, so a cancel never breaks the rule of one active comment per
 * thread, and never deletes a comment an input's `context` names.
 */
export const SessionInputObserverLayer: Layer.Layer<
  SessionInputObserver,
  never,
  SqlClient.SqlClient
> = Layer.effect(SessionInputObserver)(
  Effect.gen(function* () {
    const comments = yield* reviewCommentRepository;
    return SessionInputObserver.of({
      inputsCancelled: (inputIds) =>
        Effect.gen(function* () {
          const carried = yield* comments.listSentWith(inputIds);
          if (carried.length === 0) return;
          const at = yield* nowIso;
          for (const comment of carried) {
            const threadId = comment.origin?.externalThreadId;
            const twin =
              threadId === undefined
                ? Option.none()
                : yield* comments.readActiveForThread(
                    comment.sessionId,
                    comment.origin!.entityId,
                    threadId,
                  );
            const state = Option.isSome(twin) ? "dismissed" : decideReturnState(comment.sentBy);
            yield* comments.returnFromInput(comment.id, state, at);
          }
          for (const sessionId of new Set(carried.map((comment) => comment.sessionId))) {
            yield* announce({
              _tag: "record",
              topic: "reviewComment",
              id: sessionId,
              kind: "updated",
            });
          }
        }),
    });
  }),
);

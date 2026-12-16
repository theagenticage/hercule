/**
 * Review Comments: comments on lines of a diff, kept by the controller for one
 * session until a message carries them to that session's agent (GLOSSARY
 * Review Comment, spec 02 Review Comment, ADR 0060).
 *
 * A comment points at lines of a checkout's diff (`workspaceDiff`) or of an
 * External Entity's diff, such as a pull request's (`entityDiff`), and keeps
 * an excerpt of those lines. A comment a session writes is a finding. A
 * comment may quote a thread of an outside review (`origin`); only the user
 * creates one that does.
 *
 * A comment moves through `open`, `included`, `sent` and `dismissed`:
 *
 * - a comment starts `open`, the user's too: it is kept, and only the user
 *   includes it in a message;
 * - `session.input` with `context` naming it makes it `sent`, and cancelling
 *   that input gives it back.
 *
 * `reviewComment.include` includes several of the user's comments at once, in
 * one transaction, so the composer's "Add N kept comments" is one round trip
 * and one push, not one of each per comment.
 */
import { Schema } from "effect";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { CommitSha, DiffPath } from "@hercule/protocol";
import { closedStruct } from "../closed";
import {
  Conflict,
  Forbidden,
  Internal,
  InvalidState,
  NotFound,
  Unauthenticated,
  Validation,
} from "../errors";
import { Actor, ExternalRef, Id, Timestamp } from "../ids";
import { cursorParams, page } from "../pagination";
import { Authenticated } from "../security";
import { bounded } from "../strings";
import { EntityPerson } from "./external-entity";
import { MAX_REVIEW_COMMENTS_PER_INPUT } from "./session";

/** The longest body of a Review Comment, in UTF-16 code units, as `MAX_PROMPT_LENGTH` counts. */
export const MAX_REVIEW_COMMENT_BODY_LENGTH = 4096;

/**
 * The longest excerpt of a Review Comment, in UTF-16 code units. A client cuts
 * a longer quote in the middle.
 */
export const MAX_REVIEW_COMMENT_EXCERPT_LENGTH = 4096;

/**
 * The longest id of an outside review thread a comment quotes: the longest a
 * `ReviewThread`'s id may be, so every thread a source answers can be quoted
 * and matched again.
 */
export const MAX_EXTERNAL_THREAD_ID_LENGTH = 256;

/** The longest address of an outside review thread a comment quotes. */
export const MAX_REVIEW_THREAD_URL_LENGTH = 2048;

/**
 * Where a Review Comment is:
 *
 * - `open`: a session's finding, or a comment the user wrote or took off the
 *   next message. It waits; only the user includes it.
 * - `included`: goes with the user's next message.
 * - `sent`: a message carried it to the agent. Final, unless that message is
 *   cancelled before it is delivered.
 * - `dismissed`: set aside. It can be opened again.
 */
export const REVIEW_COMMENT_STATES = ["open", "included", "sent", "dismissed"] as const;

export const ReviewCommentState = Schema.Literals(REVIEW_COMMENT_STATES);

export type ReviewCommentState = Schema.Schema.Type<typeof ReviewCommentState>;

/** Which side of a diff the lines are on: the file before the change, or after it. */
export const ReviewCommentSide = Schema.Literals(["old", "new"]);

export type ReviewCommentSide = Schema.Schema.Type<typeof ReviewCommentSide>;

/** A line number of a diff side, counted from 1. */
const LineNumber = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));

/** The lines an anchor points at, as the author saw them. */
const ANCHOR_LINE_FIELDS = {
  /** The file's path in the diff: relative, POSIX, with no leading `/` and no `..` segment. */
  path: DiffPath,
  side: ReviewCommentSide,
  startLine: LineNumber,
  /** At least `startLine`. */
  endLine: LineNumber,
  /** The quoted lines, which place the comment again after the file changed and which the agent reads. */
  excerpt: bounded(1, MAX_REVIEW_COMMENT_EXCERPT_LENGTH),
} as const;

/** Refuses an anchor whose last line comes before its first. */
const refuseReversedLines = Schema.makeFilter(
  (anchor: { readonly startLine: number; readonly endLine: number }) =>
    anchor.endLine >= anchor.startLine
      ? undefined
      : { path: ["endLine"], issue: "endLine must be at least startLine." },
);

/** Lines of a checkout's diff. `checkoutId` must be a checkout of the comment's session's workspace. */
export const WorkspaceDiffAnchor = closedStruct({
  kind: Schema.Literal("workspaceDiff"),
  checkoutId: Id,
  ...ANCHOR_LINE_FIELDS,
}).check(refuseReversedLines);

/**
 * Lines of an External Entity's diff, such as a pull request's. `commit` is
 * the head commit of the pull request page that supplied the file's patch
 * when the comment was written: GitHub numbers lines against a commit, so
 * posting the comment needs it.
 */
export const EntityDiffAnchor = closedStruct({
  kind: Schema.Literal("entityDiff"),
  entityId: Id,
  commit: Schema.optionalKey(CommitSha),
  ...ANCHOR_LINE_FIELDS,
}).check(refuseReversedLines);

/** Where a Review Comment points: lines of a checkout's diff, or of an External Entity's. */
export const ReviewCommentAnchor = Schema.Union([WorkspaceDiffAnchor, EntityDiffAnchor]);

export type ReviewCommentAnchor = Schema.Schema.Type<typeof ReviewCommentAnchor>;

/** An http or https address with no whitespace, as an outside review thread has. */
const ReviewThreadUrl = bounded(1, MAX_REVIEW_THREAD_URL_LENGTH).check(
  Schema.isPattern(/^https?:\/\/\S+$/, {
    title: "review thread URL",
    description: "an http or https address with no whitespace",
  }),
);

/** Checks whether a text is an address an outside review thread may have (`ReviewThreadUrl`). */
export const isReviewThreadUrl = Schema.is(ReviewThreadUrl);

/**
 * The outside review thread a comment quotes: the External Entity and its
 * External Ref, the source's id of the thread, its author and its address.
 */
export const ReviewCommentOrigin = closedStruct({
  entityId: Id,
  entityRef: ExternalRef,
  externalThreadId: Schema.optionalKey(bounded(1, MAX_EXTERNAL_THREAD_ID_LENGTH)),
  author: EntityPerson,
  url: ReviewThreadUrl,
});

export type ReviewCommentOrigin = Schema.Schema.Type<typeof ReviewCommentOrigin>;

/**
 * The receipt of a comment the user posted at its entity's source: the
 * address of the comment there, and when it was posted. It is not `origin`,
 * which says a comment quotes an outside thread.
 */
export const ReviewCommentPublication = closedStruct({
  url: ReviewThreadUrl,
  publishedAt: Timestamp,
});

export type ReviewCommentPublication = Schema.Schema.Type<typeof ReviewCommentPublication>;

/** The text of a Review Comment. */
const ReviewCommentBody = bounded(1, MAX_REVIEW_COMMENT_BODY_LENGTH);

export const ReviewComment = Schema.Struct({
  id: Id,
  /** The session the comment is for. */
  sessionId: Id,
  anchor: ReviewCommentAnchor,
  body: ReviewCommentBody,
  origin: Schema.optionalKey(ReviewCommentOrigin),
  /** Present once the user posted the comment at its entity's source (`reviewComment.publish`). */
  publication: Schema.optionalKey(ReviewCommentPublication),
  state: ReviewCommentState,
  /** The input that carried it; present exactly when `state` is `sent`. */
  sentInputId: Schema.optionalKey(Id),
  /** Who sent that input; present exactly when `state` is `sent`. */
  sentBy: Schema.optionalKey(Actor),
  createdAt: Timestamp,
  /** The author: the user, or the session that wrote the finding. */
  createdBy: Actor,
  updatedAt: Timestamp,
});

export type ReviewComment = Schema.Schema.Type<typeof ReviewComment>;

/** What a postable comment points at: an entity's diff, at the commit its lines are numbered against. */
export type PostableAnchor = Schema.Schema.Type<typeof EntityDiffAnchor> & {
  readonly commit: string;
};

/**
 * Checks whether `comment` can be posted to its entity's source. Returns its
 * anchor when it can, or why not, in words that say what to do. The first
 * rule that fails speaks: it is the user's own; it quotes no outside thread;
 * it is not posted yet; it is `open` or `included`; it is on an entity's
 * diff; and it has the commit its lines are numbered against.
 */
export const checkPublishable = (
  comment: ReviewComment,
): { readonly anchor: PostableAnchor } | { readonly refusal: string } => {
  if (comment.createdBy !== "user") {
    return {
      refusal:
        "Only a comment you wrote yourself is posted to GitHub, not a session's finding. Write it again as your own comment.",
    };
  }
  if (comment.origin !== undefined) {
    return {
      refusal:
        "This comment quotes a thread from GitHub, so it is already there. Reply on GitHub instead.",
    };
  }
  if (comment.publication !== undefined) {
    return { refusal: "This Review Comment is already on GitHub." };
  }
  if (comment.state !== "open" && comment.state !== "included") {
    return {
      refusal: `This Review Comment is ${comment.state}, so it is not posted. Open it again first.`,
    };
  }
  const { anchor } = comment;
  if (anchor.kind !== "entityDiff") {
    return {
      refusal:
        "Only a comment on a pull request's diff is posted to GitHub. Write it again on the pull request's diff.",
    };
  }
  const { commit } = anchor;
  if (commit === undefined) {
    return {
      refusal:
        "This comment was written without the commit GitHub numbers its lines against. Write it again on the pull request's diff.",
    };
  }
  return { anchor: { ...anchor, commit } };
};

/** Why a comment is not posted when neither its repository nor the user names a GitHub account. */
export const CHOOSE_A_POSTING_ACCOUNT =
  "Hercule cannot tell which account posts this comment. In Settings, give the pull request's repository a GitHub Connection, or choose a default GitHub account, then post again.";

/** Why a comment is not posted when the account its repository names cannot post it now. */
export const REPOSITORY_POSTING_ACCOUNT_UNUSABLE =
  "The GitHub account of this pull request's repository cannot be used now. Fix its Connection, or set another on the repository in Settings, then post again.";

/** Why a comment is not posted when the default account cannot post it now. */
export const DEFAULT_POSTING_ACCOUNT_UNUSABLE =
  "Your default GitHub account cannot be used now. Fix its Connection, or choose another default in Settings, then post again.";

/**
 * Who names the account a Review Comment is posted as: the Connection the
 * pull request's repository designates (its repo Resource's `connectionId`),
 * and the user's default GitHub account (`github.defaultConnectionId`). Each
 * is undefined when nothing is named.
 */
export interface PostingChoice {
  readonly repositoryConnectionId: string | undefined;
  readonly defaultConnectionId: string | undefined;
}

/**
 * Chooses the Connection a Review Comment is posted as, from the Connections
 * that can post it now (`eligible`) and `choice`. Returns the Connection, or
 * why none is chosen, in words that say what to do:
 *
 * - the repository's Connection when it names one, else the user's default,
 *   so a work repository posts as the work account (Rogier, 2026-12-05);
 * - that one Connection when it is eligible, else a refusal that says which
 *   account cannot be used. No other account replaces it, not even the
 *   default for a broken repository Connection, because whose account posts
 *   a comment is not for Hercule to guess;
 * - a refusal when neither names one.
 *
 * The controller decides with it when it posts, and a client decides with it
 * to name the account before the user posts, so both always agree.
 */
export const choosePostingConnection = <C extends { readonly id: string }>(
  eligible: ReadonlyArray<C>,
  choice: PostingChoice,
): { readonly connection: C } | { readonly refusal: string } => {
  const named =
    choice.repositoryConnectionId === undefined
      ? choice.defaultConnectionId === undefined
        ? undefined
        : { id: choice.defaultConnectionId, unusable: DEFAULT_POSTING_ACCOUNT_UNUSABLE }
      : { id: choice.repositoryConnectionId, unusable: REPOSITORY_POSTING_ACCOUNT_UNUSABLE };
  if (named === undefined) return { refusal: CHOOSE_A_POSTING_ACCOUNT };
  const connection = eligible.find(({ id }) => id === named.id);
  return connection === undefined ? { refusal: named.unusable } : { connection };
};

/** The message of the issue for a comment whose `origin` does not match an `entityDiff` anchor. */
const ORIGIN_NEEDS_ITS_ENTITY =
  "A comment that quotes an outside review thread points at that entity's diff: give an entityDiff anchor whose entityId is origin.entityId.";

/**
 * Refuses a comment with `origin` whose anchor is not an `entityDiff` anchor
 * on the same entity. The quoted thread is about that entity's diff, so the
 * comment must point there too.
 */
const refuseOriginElsewhere = Schema.makeFilter(
  (create: {
    readonly anchor: ReviewCommentAnchor;
    readonly origin?: { readonly entityId: string };
  }) =>
    create.origin === undefined ||
    (create.anchor.kind === "entityDiff" && create.anchor.entityId === create.origin.entityId)
      ? undefined
      : { path: ["origin", "entityId"], issue: ORIGIN_NEEDS_ITS_ENTITY },
);

/** The fields of `reviewComment.create`'s body. The session's id is in the path. */
export const REVIEW_COMMENT_CREATE_FIELDS = {
  anchor: ReviewCommentAnchor,
  body: ReviewCommentBody,
  /** The outside review thread the comment quotes. Only the user sends it. */
  origin: Schema.optionalKey(ReviewCommentOrigin),
} as const;

/** The body of `reviewComment.create`. */
export const ReviewCommentCreateInput = closedStruct(REVIEW_COMMENT_CREATE_FIELDS).check(
  refuseOriginElsewhere,
);

export type ReviewCommentCreateInput = Schema.Schema.Type<typeof ReviewCommentCreateInput>;

/** The fields `reviewComment.update` can change. `sent` is never one of the states it takes. */
export const REVIEW_COMMENT_UPDATE_FIELDS = {
  /** A new text. Only the author changes it. */
  body: Schema.optionalKey(ReviewCommentBody),
  /**
   * The state to move to. `sent` is refused: only `session.input` sends a
   * comment.
   */
  state: Schema.optionalKey(ReviewCommentState),
} as const;

/** Refuses an update that changes nothing, which would still announce a change. */
const refuseEmptyReviewCommentUpdate = Schema.makeFilter(
  (update: { readonly body?: string; readonly state?: string }) =>
    update.body !== undefined || update.state !== undefined
      ? undefined
      : "A Review Comment update must change body, state or both. Add the field to change.",
);

/** The message of the issue for an update that names the state `sent`. */
export const ONLY_AN_INPUT_SENDS_A_COMMENT =
  "A Review Comment becomes sent only when session.input carries it: name it in that call's context instead.";

/** Refuses an update to `sent`, which only `session.input` makes. */
const refuseUpdateToSent = Schema.makeFilter((update: { readonly state?: string }) =>
  update.state === "sent" ? { path: ["state"], issue: ONLY_AN_INPUT_SENDS_A_COMMENT } : undefined,
);

/** The body of `reviewComment.update`. At least one field is set. */
export const ReviewCommentUpdateInput = closedStruct(REVIEW_COMMENT_UPDATE_FIELDS).check(
  refuseEmptyReviewCommentUpdate,
  refuseUpdateToSent,
);

export type ReviewCommentUpdateInput = Schema.Schema.Type<typeof ReviewCommentUpdateInput>;

/**
 * The body of `reviewComment.include`: the comments of the session to include
 * in the user's next message, each named once, at most as many as one message
 * carries (`MAX_REVIEW_COMMENTS_PER_INPUT`).
 */
export const ReviewCommentIncludeInput = closedStruct({
  commentIds: Schema.Array(Id).check(
    Schema.isBetweenLength(1, MAX_REVIEW_COMMENTS_PER_INPUT),
    Schema.isUnique({
      message: "Each comment can be named once in commentIds; remove the repeated id.",
    }),
  ),
});

export type ReviewCommentIncludeInput = Schema.Schema.Type<typeof ReviewCommentIncludeInput>;

/**
 * What `reviewComment.include` did with one comment: `included`, with the
 * comment as it is now (also one that was included already), or `refused`,
 * with the comment's id and why, in the words `reviewComment.update` would
 * have used. A refused comment is left as it was.
 */
export const ReviewCommentIncludeResult = Schema.Union([
  Schema.TaggedStruct("included", { comment: ReviewComment }),
  Schema.TaggedStruct("refused", { commentId: Id, message: Schema.String }),
]);

export type ReviewCommentIncludeResult = Schema.Schema.Type<typeof ReviewCommentIncludeResult>;

/** The answer of `reviewComment.include`: one result per named comment, in the order named. */
export const ReviewCommentIncludeResults = Schema.Struct({
  results: Schema.Array(ReviewCommentIncludeResult),
});

export type ReviewCommentIncludeResults = Schema.Schema.Type<typeof ReviewCommentIncludeResults>;

/**
 * One state, or several. The query string carries several as repeated
 * `state` keys (`state=open&state=included`).
 */
export const ReviewCommentStateFilter = Schema.Union([
  ReviewCommentState,
  Schema.NonEmptyArray(ReviewCommentState),
]);

/** The filters and paging of `reviewComment.query`. The list is oldest first, and takes no `sort`. */
export const ReviewCommentQuery = Schema.Struct({
  /** Only the comments in this state, or in one of these states. */
  state: Schema.optionalKey(ReviewCommentStateFilter),
  ...cursorParams.fields,
});

export type ReviewCommentQuery = Schema.Schema.Type<typeof ReviewCommentQuery>;

export const reviewComment = HttpApiGroup.make("reviewComment")
  .add(
    HttpApiEndpoint.post("create", "/sessions/:id/review-comments", {
      params: { id: Id },
      payload: ReviewCommentCreateInput,
      success: ReviewComment,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.get("query", "/sessions/:id/review-comments", {
      params: { id: Id },
      query: ReviewCommentQuery,
      success: page(ReviewComment),
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.get("read", "/review-comments/:id", {
      params: { id: Id },
      success: ReviewComment,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.patch("update", "/review-comments/:id", {
      params: { id: Id },
      payload: ReviewCommentUpdateInput,
      success: ReviewComment,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Conflict, InvalidState, Internal],
    }),
    /**
     * Includes several comments of the session in the user's next message in
     * one transaction, which announces the session once. Each comment gets a
     * result of its own: one that cannot be included (sent, dismissed, being
     * posted, or not the session's) is refused without failing the others.
     */
    HttpApiEndpoint.post("include", "/sessions/:id/review-comments/include", {
      params: { id: Id },
      payload: ReviewCommentIncludeInput,
      success: ReviewCommentIncludeResults,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.post("publish", "/review-comments/:id/publish", {
      params: { id: Id },
      success: ReviewComment,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Conflict, InvalidState, Internal],
    }),
    HttpApiEndpoint.delete("delete", "/review-comments/:id", {
      params: { id: Id },
      success: Schema.Struct({}),
      error: [Unauthenticated, Forbidden, Validation, NotFound, Conflict, InvalidState, Internal],
    }),
  )
  .middleware(Authenticated);

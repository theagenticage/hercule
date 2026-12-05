/**
 * The Review Comments a message carries, as chips (spec 17 §Change views,
 * Review Comments): above the composer's field, one per comment included in
 * the next message, and under a queued input, one per comment it carries.
 */
import type { JSX } from "react";
import {
  countCommentsOverLimit,
  decideRemovalFromMessage,
  describeCommentLines,
  describeCommentPlace,
  isOwnComment,
  listIncludedComments,
  planIncludeKept,
  showsReviewRow,
} from "@hercule/client-core/changes";
import { openSidePaneTab, readErrorMessage, type SidePaneTab } from "@hercule/client-core";
import { MAX_REVIEW_COMMENTS_PER_INPUT, type ReviewComment } from "@hercule/contract";
import { ChatIcon } from "../../icons/chat";
import { CloseIcon } from "../../icons/close";
import { changeSidePaneLayout } from "../side-pane/use-side-pane";
import { revealReviewComment } from "./reveal-comment";
import { useReviewCommentActions, useReviewComments } from "./use-review-comments";
import "./review.css";

/** Returns "1 comment" or "N comments". */
export const countComments = (count: number): string =>
  `${String(count)} ${count === 1 ? "comment" : "comments"}`;

/** Returns a chip's tooltip: where the comment is, in full, and its text. */
const describeChip = (comment: ReviewComment): string =>
  `${comment.anchor.path}:${describeCommentLines(comment.anchor)}\n${comment.body}`;

/**
 * Renders the comments of the thread `sessionId` that go with the next
 * message, as a row of chips above the composer's field, or nothing when
 * there are none. Each chip names the comment's file and lines, the session
 * that wrote it when one did, and the start of its text:
 *
 * - pressing it opens the Changes of the comment's checkout in the side pane
 *   of the work `workKey` and shows the comment there, with its card
 *   focused, or, for a comment on an entity's diff, that entity's tab and
 *   the comment there. Without a side pane (`workKey` undefined) it opens
 *   nothing, nor does a comment on a checkout's diff of a thread with no
 *   workspace (`workspaceId` undefined);
 * - its × takes the comment off the message (`decideRemovalFromMessage`): the
 *   user's own words and a session's finding go back to `open`, kept on the
 *   diff; a quote of an outside review thread is deleted, and adding the
 *   thread again makes it anew.
 *
 * With two or more of the user's own words kept (`open`, no quote), the row ends in
 * a quiet "Add 3 kept comments" that includes them, the oldest that fit in the
 * message when not all do ("Add 2 of 3 kept comments"); it stands alone when
 * nothing is included yet. A failed write says how many failed, and the rest
 * stay included.
 */
export function ReviewChips({
  sessionId,
  workKey,
  workspaceId,
}: {
  readonly sessionId: string;
  readonly workKey: string | undefined;
  readonly workspaceId: string | undefined;
}): JSX.Element | null {
  const comments = useReviewComments(sessionId);
  const included = listIncludedComments(comments);
  const actions = useReviewCommentActions(sessionId);
  const over = countCommentsOverLimit(included);
  const { kept, add } = planIncludeKept(comments);
  if (!showsReviewRow(comments)) return null;
  return (
    <div className="review-chips" role="group" aria-label="Review comments in the next message">
      {included.length === 0 ? null : (
        <span className="review-chips-label">
          <ChatIcon size={14} />
          Review · {countComments(included.length)}
        </span>
      )}
      {included.map((comment) => {
        const { anchor } = comment;
        // A comment on an entity's diff opens that entity's tab, which needs no workspace.
        const tab: SidePaneTab | undefined =
          workKey === undefined
            ? undefined
            : anchor.kind === "entityDiff"
              ? { kind: "entity", entityId: anchor.entityId }
              : workspaceId === undefined
                ? undefined
                : { kind: "changes", workspaceId, checkoutId: anchor.checkoutId };
        return (
          <span key={comment.id} className="review-chip" title={describeChip(comment)}>
            <button
              type="button"
              className="review-chip-open"
              disabled={tab === undefined}
              onClick={() => {
                if (workKey === undefined || tab === undefined) return;
                changeSidePaneLayout(workKey, (layout) => openSidePaneTab(layout, tab));
                revealReviewComment(comment.id);
              }}
            >
              <span className="review-chip-place">{describeCommentPlace(anchor)}</span>
              {isOwnComment(comment) ? null : <span className="review-chip-who">Finding</span>}
              <span className="review-chip-body">{comment.body}</span>
            </button>
            <button
              type="button"
              className="review-chip-x"
              aria-label={`Take ${describeCommentPlace(anchor)} off the message`}
              title="Take it off the message"
              aria-disabled={actions.pending || undefined}
              onClick={() => {
                if (actions.pending) return;
                actions.change(
                  decideRemovalFromMessage(comment) === "delete"
                    ? { comment, delete: true }
                    : { comment, update: { state: "open" } },
                );
              }}
            >
              <CloseIcon size={12} />
            </button>
          </span>
        );
      })}
      {add.length > 0 ? (
        <button
          type="button"
          className="review-chips-add"
          aria-disabled={actions.pending || undefined}
          onClick={() => {
            if (actions.pending) return;
            actions.includeKept();
          }}
        >
          {add.length === kept
            ? `Add ${String(kept)} kept comments`
            : `Add ${String(add.length)} of ${String(kept)} kept comments`}
        </button>
      ) : null}
      {over === 0 ? null : (
        <span className="review-chips-error" role="status">
          A message carries at most {MAX_REVIEW_COMMENTS_PER_INPUT} review comments. Take{" "}
          {countComments(over)} off to send it.
        </span>
      )}
      {actions.error === null ? null : (
        <span className="review-chips-error" role="alert">
          {readErrorMessage(actions.error)}
        </span>
      )}
    </div>
  );
}

/**
 * Renders the comments `ids`, those a queued input carries
 * (`listCarriedCommentIds`), as quiet chips under its row. A comment the
 * thread's list no longer holds is left out. Its caller draws it only for an
 * input that carries comments, so a row without any reads nothing.
 */
export function QueuedReviewChips({
  sessionId,
  ids,
}: {
  readonly sessionId: string;
  readonly ids: readonly string[];
}): JSX.Element | null {
  const comments = useReviewComments(sessionId);
  const carried = ids.flatMap((id) => comments.filter((comment) => comment.id === id));
  if (carried.length === 0) return null;
  return (
    <span className="queued-review" role="group" aria-label="Review comments it carries">
      {carried.map((comment) => (
        <span
          key={comment.id}
          className="review-chip review-chip--quiet"
          title={describeChip(comment)}
        >
          <ChatIcon size={12} />
          <span className="review-chip-place">{describeCommentPlace(comment.anchor)}</span>
        </span>
      ))}
    </span>
  );
}

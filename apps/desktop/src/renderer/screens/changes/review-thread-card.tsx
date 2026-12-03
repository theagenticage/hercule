/**
 * An outside review thread in a diff's margin, such as a pull request's
 * thread on GitHub (spec 17 §Change views, Review Comments): in Review mode
 * and, overlaid, on the Changes surface of the checkout on its branch. It is
 * read from the source and never stored; it becomes a Review Comment only
 * when the user adds it to the next message.
 */
import { useState, type JSX } from "react";
import { readErrorMessage } from "@hercule/client-core";
import {
  buildThreadCommentInput,
  readThreadExcerpt,
  readThreadLines,
} from "@hercule/client-core/changes";
import type { ReviewComment, ReviewThread, TaskLinkedEntity } from "@hercule/contract";
import { CheckIcon } from "../../icons/check";
import { ChevronDownIcon } from "../../icons/chevron-down";
import { ChevronRightIcon } from "../../icons/chevron-right";
import { ExternalIcon } from "../../icons/external";
import { PlusIcon } from "../../icons/plus";
import { Excerpt } from "../review/excerpt";
import { useReviewCommentActions } from "../review/use-review-comments";

/** The entity whose thread a card shows: what the card names and what a quote of it points at. */
export type ThreadEntity = Pick<TaskLinkedEntity, "id" | "ref" | "identifier">;

/**
 * Renders `thread`, a review thread of `entity`, for the thread `sessionId`:
 *
 * - its head: the source's mark and the first comment's author, the
 *   entity's identifier (so it never reads as a finding), "Resolved" and
 *   "Outdated" when the source says so, and its action: Add to message, or
 *   "In next message", pressed, which takes it out again, or "Sent";
 * - its comments, oldest first, each with its author. A resolved thread
 *   starts folded to its head, and unfolds on its chevron.
 *
 * `comment` is the session's Review Comment that already quotes the thread
 * (`findThreadComment`), matched by entity and thread, so a thread added
 * from either tab shows its state in both and never twice. With `quoted`, as
 * in the outdated strip, the card shows the lines the thread is about.
 */
export function ReviewThreadCard({
  sessionId,
  entity,
  thread,
  comment,
  quoted,
}: {
  readonly sessionId: string;
  readonly entity: ThreadEntity;
  readonly thread: ReviewThread;
  readonly comment: ReviewComment | undefined;
  readonly quoted: boolean;
}): JSX.Element {
  const actions = useReviewCommentActions(sessionId);
  const [unfolded, setUnfolded] = useState(!thread.resolved);
  const first = thread.comments[0]!;
  const state = comment?.state;
  const input = buildThreadCommentInput(entity, thread);
  const busy = actions.pending || undefined;
  const lines = readThreadLines(thread);
  const excerpt = quoted ? readThreadExcerpt(thread) : undefined;

  let action: JSX.Element | null = null;
  if (state === "sent") {
    action = <span className="changes-comment-tag">Sent</span>;
  } else if (comment !== undefined || input !== undefined) {
    const included = state === "included";
    action = (
      <button
        type="button"
        className={
          included ? "btn btn--sm changes-comment-add is-on" : "btn btn--sm changes-comment-add"
        }
        aria-pressed={included}
        aria-disabled={busy}
        title={included ? "Take it out of the next message" : undefined}
        onClick={() => {
          if (busy) return;
          if (comment === undefined) actions.quote(sessionId, input!);
          else actions.change({ comment, update: { state: included ? "open" : "included" } });
        }}
      >
        {included ? <CheckIcon size={12} /> : <PlusIcon size={12} />}
        {included ? "In next message" : "Add to message"}
      </button>
    );
  }

  return (
    <div
      className="changes-comment changes-thread"
      data-state={state ?? "outside"}
      data-thread-id={thread.id}
      role="group"
      aria-label={`Review thread by ${first.author.name} on ${entity.identifier}`}
    >
      <div className="changes-comment-head">
        <span className="changes-thread-author" title={first.url}>
          <ExternalIcon size={12} />
          {first.author.name}
        </span>
        <span className="changes-comment-kind">{entity.identifier}</span>
        {thread.resolved ? <span className="changes-comment-tag">Resolved</span> : null}
        {thread.outdated ? <span className="changes-comment-tag">Outdated</span> : null}
        <span className="changes-comment-gap" />
        {action}
        {thread.resolved ? (
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-expanded={unfolded}
            aria-label={unfolded ? "Fold the thread" : "Unfold the thread"}
            title={unfolded ? "Fold the thread" : "Unfold the thread"}
            onClick={() => {
              setUnfolded(!unfolded);
            }}
          >
            {unfolded ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
          </button>
        ) : null}
      </div>
      {excerpt === undefined || lines === undefined ? null : (
        <Excerpt excerpt={excerpt} firstLine={lines.startLine} />
      )}
      {unfolded
        ? thread.comments.map((each, index) => (
            // A thread's comments never change order, so the position is a comment's identity.
            <p key={index} className="review-body changes-thread-comment">
              {index === 0 ? null : <b>{each.author.name} </b>}
              {each.body}
            </p>
          ))
        : null}
      {actions.error === null ? null : (
        <p className="changes-comment-error" role="alert">
          {readErrorMessage(actions.error)}
        </p>
      )}
    </div>
  );
}

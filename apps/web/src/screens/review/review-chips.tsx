/**
 * The Review Comments a message carries, as chips (spec 14 §Change views on
 * the thread surface): above the composer's field, one per comment included
 * in the next message, and under a queued input, one per comment it carries.
 */
import type { JSX } from "react";
import { openSidePaneTab, readErrorMessage, type SidePaneTab } from "@hercule/client-core";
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
import { MAX_REVIEW_COMMENTS_PER_INPUT, type ReviewComment } from "@hercule/contract";
import { Button } from "@hercule/ui";
import { changeSidePaneLayout } from "../side-pane/use-side-pane";
import { countComments } from "./count-comments";
import { revealReviewComment } from "./reveal-comment";
import { useReviewCommentActions, useReviewComments } from "./use-review-comments";

/** Returns a chip's tooltip: where the comment is, in full, and its text. */
const describeChip = (comment: ReviewComment): string =>
  `${comment.anchor.path}:${describeCommentLines(comment.anchor)}\n${comment.body}`;

/** A speech mark, 12px, drawn on a 12px grid in the chip's ink. */
function CommentGlyph(): JSX.Element {
  return (
    <svg
      viewBox="0 0 12 12"
      className="size-3 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.15}
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 2.5h8v5.5H5.5L3 10V8H2z" />
    </svg>
  );
}

/**
 * Renders the comments of the thread `sessionId` that go with the next
 * message, as a row of chips above the composer's field, or nothing when
 * there are none. Each chip names the comment's file and lines, "Finding"
 * when a session wrote it, and the start of its text:
 *
 * - pressing it opens the Changes of the comment's checkout in the side pane
 *   of the work `workKey` and shows the comment there, with its card
 *   focused, or, for a comment on an External Entity's diff, that entity's
 *   tab and the comment there, which needs no workspace. A comment on a
 *   checkout's diff of a thread with no workspace (`workspaceId` undefined)
 *   opens nothing;
 * - its × takes the comment off the message (`decideRemovalFromMessage`): the
 *   user's own words and a finding go back to `open`, kept on the diff; a
 *   quote of an outside review thread is deleted, and adding the thread
 *   again makes it anew.
 *
 * With two or more of the user's own words kept (`open`, no quote), the row
 * ends in a quiet "Add 3 kept comments" that includes them, the oldest that
 * fit in the message when not all do ("Add 2 of 3 kept comments"); it stands
 * alone when nothing is included yet. A failed write says how many failed,
 * and the rest stay included.
 *
 * Past `MAX_REVIEW_COMMENTS_PER_INPUT` comments it says how many to take off,
 * and the composer's Send waits until they are.
 */
export function ReviewChips({
  sessionId,
  workKey,
  workspaceId,
}: {
  readonly sessionId: string;
  readonly workKey: string;
  readonly workspaceId: string | undefined;
}): JSX.Element | null {
  const comments = useReviewComments(sessionId);
  const included = listIncludedComments(comments);
  const actions = useReviewCommentActions(sessionId);
  const over = countCommentsOverLimit(included);
  const { kept, add } = planIncludeKept(comments);
  if (!showsReviewRow(comments)) return null;
  return (
    <div
      role="group"
      aria-label="Review comments in the next message"
      className="flex flex-wrap items-center gap-1.5"
    >
      {included.length === 0 ? null : (
        <span className="flex items-center gap-1.5 pr-0.5 text-meta text-muted">
          <CommentGlyph />
          Review · {countComments(included.length)}
        </span>
      )}
      {included.map((comment) => {
        const { anchor } = comment;
        // A comment on an entity's diff opens that entity's tab, which needs no workspace.
        const tab: SidePaneTab | undefined =
          anchor.kind === "entityDiff"
            ? { kind: "entity", entityId: anchor.entityId }
            : workspaceId === undefined
              ? undefined
              : { kind: "changes", workspaceId, checkoutId: anchor.checkoutId };
        const place = describeCommentPlace(anchor);
        return (
          <span
            key={comment.id}
            title={describeChip(comment)}
            className="flex h-6 max-w-[280px] min-w-0 items-center rounded-control border border-line bg-surface text-meta text-ink"
          >
            <button
              type="button"
              disabled={tab === undefined}
              onClick={() => {
                if (tab === undefined) return;
                changeSidePaneLayout(workKey, (layout) => openSidePaneTab(layout, tab));
                revealReviewComment(comment.id);
              }}
              className="flex h-full min-w-0 cursor-pointer items-center gap-1.5 rounded-l-control pr-1 pl-2 enabled:hover:bg-line-soft disabled:cursor-default focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live"
            >
              <span className="shrink-0 font-mono text-fine">{place}</span>
              {isOwnComment(comment) ? null : <span className="shrink-0 text-faint">Finding</span>}
              <span className="min-w-0 truncate text-muted">{comment.body}</span>
            </button>
            <button
              type="button"
              aria-label={`Take ${place} off the message`}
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
              className="flex h-full w-6 shrink-0 cursor-pointer items-center justify-center rounded-r-control text-faint hover:bg-line-soft hover:text-ink aria-disabled:cursor-not-allowed aria-disabled:hover:bg-transparent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live"
            >
              <svg
                viewBox="0 0 12 12"
                className="size-2.5"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.3}
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M3 3l6 6M9 3l-6 6" />
              </svg>
            </button>
          </span>
        );
      })}
      {add.length > 0 ? (
        <Button
          aria-disabled={actions.pending || undefined}
          onClick={() => {
            if (actions.pending) return;
            actions.includeKept();
          }}
          className="h-6 px-2 text-meta"
        >
          {add.length === kept
            ? `Add ${String(kept)} kept comments`
            : `Add ${String(add.length)} of ${String(kept)} kept comments`}
        </Button>
      ) : null}
      {over === 0 ? null : (
        <span role="status" className="basis-full text-fine text-fail">
          A message carries at most {MAX_REVIEW_COMMENTS_PER_INPUT} review comments. Take{" "}
          {countComments(over)} off to send it.
        </span>
      )}
      {actions.error === null ? null : (
        <span role="alert" className="basis-full text-fine text-fail">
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
    <span
      role="group"
      aria-label="Review comments it carries"
      className="flex flex-wrap items-center gap-1.5"
    >
      {carried.map((comment) => (
        <span
          key={comment.id}
          title={describeChip(comment)}
          className="flex h-5 items-center gap-1 rounded-control border border-line-soft px-1.5 font-mono text-fine text-muted"
        >
          <CommentGlyph />
          {describeCommentPlace(comment.anchor)}
        </span>
      ))}
    </span>
  );
}

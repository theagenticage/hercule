/**
 * An outside review thread in a diff's margin, such as a pull request's
 * thread on GitHub (spec 17 §Change views, Review Comments): in Review mode
 * and, overlaid, on the Changes surface of the checkout on its branch. It is
 * read from the source and never stored; it becomes a Review Comment only
 * when the user adds it to the next message.
 */
import { useEffect, useRef, useState, type JSX } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import {
  buildThreadCommentInput,
  explainUnquotable,
  extractPlainFirstLine,
  readThreadExcerpt,
  readThreadLines,
  planInclusionToggle,
} from "@hercule/client-core/changes";
import type { ReviewComment, ReviewThread, TaskLinkedEntity } from "@hercule/contract";
import { reviewCommentsQuery } from "../../app/queries";
import { useWindowVisible } from "../../app/window-visibility";
import { CheckIcon } from "../../icons/check";
import { ChevronDownIcon } from "../../icons/chevron-down";
import { ChevronRightIcon } from "../../icons/chevron-right";
import { ExternalIcon } from "../../icons/external";
import { PlusIcon } from "../../icons/plus";
import { Excerpt } from "../review/excerpt";
import { useReviewCommentActions } from "../review/use-review-comments";
import { focusCard } from "./focus-card";
import { CommentBody, CommentTime } from "./thread-comment";

/** The entity whose thread a card shows: what the card names and what a quote of it points at. */
export type ThreadEntity = Pick<TaskLinkedEntity, "id" | "ref" | "identifier">;

/** What the user can do with an outside thread in the next message, and why not when nothing. */
export interface ThreadQuote {
  /**
   * `add` while it can be added, `included` while it is in the next message,
   * `sent` once a message carried it, `none` when it cannot be quoted.
   */
  readonly state: "add" | "included" | "sent" | "none";
  /** Why it cannot be quoted, when `state` is `none` (`explainUnquotable`). */
  readonly unquotable: string | undefined;
  /**
   * Whether the toggle waits: until the session's comments are read, since
   * a thread not found among comments not read yet may be one a message
   * already carried, and while any write to them is on its way, this
   * toggle's or another's, such as "Add all to message", so no two writes
   * can pass the most a message carries.
   */
  readonly busy: boolean;
  /** Adds it to the next message, or takes it out; does nothing while `busy`, sent or `none`. */
  readonly toggle: () => void;
  /** Why the last write failed, or null. */
  readonly error: Error | null;
}

/**
 * Returns what the user can do with `thread`, a review thread of `entity`,
 * for the thread `sessionId`, given `comment`, the session's Review Comment
 * that already quotes it (`findThreadComment`). Adding creates the comment
 * (`buildThreadCommentInput`), and an open one the controller answers with
 * is included; taking it out moves it back to `open`. Until the session's
 * comments have been read, `comment` may be missing only because the list is
 * not there yet, so the toggle waits, as "Add all to message" does, and
 * never writes a second copy of a thread a message already carried. The
 * margin's card and Review mode's list of threads share it, so both always
 * say the same.
 */
export function useThreadQuote(
  sessionId: string,
  entity: ThreadEntity,
  thread: ReviewThread,
  comment: ReviewComment | undefined,
): ThreadQuote {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const actions = useReviewCommentActions(sessionId);
  const read = useQuery({
    ...reviewCommentsQuery(client, sessionId),
    subscribed: useWindowVisible(),
  }).isSuccess;
  const busy = actions.pending || !read;
  const input = buildThreadCommentInput(entity, thread);
  const state =
    comment?.state === "sent"
      ? "sent"
      : comment?.state === "included"
        ? "included"
        : comment !== undefined || input !== undefined
          ? "add"
          : "none";
  return {
    state,
    unquotable: state === "none" ? explainUnquotable(thread) : undefined,
    busy,
    toggle: () => {
      if (busy || state === "sent" || state === "none") return;
      // A failure shows in `error`; nothing else waits on the write.
      if (comment === undefined) actions.quote(sessionId, input!).catch(() => undefined);
      else actions.change({ comment, ...planInclusionToggle(comment) });
    },
    error: actions.error,
  };
}

/**
 * Renders `thread`, a review thread of `entity`, for the thread `sessionId`:
 *
 * - its head: the source's mark and the first comment's author, the
 *   entity's identifier (so it never reads as a finding), "Resolved" and
 *   "Outdated" when the source says so, and its action: Add to message, or
 *   "In next message", pressed, which takes it out again, or "Sent"; a
 *   thread that cannot be quoted says why in its place, such as "About the
 *   whole file";
 * - its comments, oldest first, each with its author (the first one's is in
 *   the head) and when it was written, linking to it on the source, and its
 *   body as Markdown, with a suggestion drawn as a suggested change. A
 *   resolved or outdated thread starts folded to its head, which then counts
 *   its comments, over the first line of its text, plain
 *   (`extractPlainFirstLine`), so two folded threads can be told apart; it
 *   unfolds on its chevron; one the source changes to or
 *   from resolved or outdated goes back to its default, whatever its fold
 *   was.
 *
 * `comment` is the session's Review Comment that already quotes the thread
 * (`findThreadComment`), matched by entity and thread, so a thread added
 * from either tab, or from Review mode's list, shows its state everywhere
 * and never twice. With `quoted`, as in the outdated strip, the card shows
 * the lines the thread is about. The card takes the focus once drawn when
 * `takeFocus` is true, and calls `onFocusTaken`.
 */
export function ReviewThreadCard({
  sessionId,
  entity,
  thread,
  comment,
  quoted,
  takeFocus,
  onFocusTaken,
}: {
  readonly sessionId: string;
  readonly entity: ThreadEntity;
  readonly thread: ReviewThread;
  readonly comment: ReviewComment | undefined;
  readonly quoted: boolean;
  readonly takeFocus: boolean;
  readonly onFocusTaken: () => void;
}): JSX.Element {
  const quote = useThreadQuote(sessionId, entity, thread, comment);
  const cardRef = useRef<HTMLDivElement>(null);
  // A resolved or outdated thread starts folded. The user's choice holds only
  // while the thread is as resolved and as outdated as when they made it; when
  // the source changes either, the thread goes back to its default.
  const foldable = thread.resolved || thread.outdated;
  const [choice, setChoice] = useState<
    { resolved: boolean; outdated: boolean; unfolded: boolean } | undefined
  >();
  const unfolded =
    choice?.resolved === thread.resolved && choice.outdated === thread.outdated
      ? choice.unfolded
      : !foldable;
  useEffect(() => {
    if (!takeFocus) return;
    if (cardRef.current !== null) focusCard(cardRef.current);
    onFocusTaken();
  }, [takeFocus, onFocusTaken]);
  const first = thread.comments[0]!;
  const busy = quote.busy || undefined;
  const lines = readThreadLines(thread);
  const replaced = readThreadExcerpt(thread);
  const excerpt = quoted ? replaced : undefined;
  const preview = unfolded ? "" : extractPlainFirstLine(first.body);

  let action: JSX.Element;
  if (quote.state === "sent") {
    action = <span className="changes-comment-tag">Sent</span>;
  } else if (quote.state === "none") {
    action = <span className="changes-thread-why">{quote.unquotable}</span>;
  } else {
    const included = quote.state === "included";
    action = (
      <button
        type="button"
        className={
          included ? "btn btn--sm changes-comment-add is-on" : "btn btn--sm changes-comment-add"
        }
        aria-pressed={included}
        aria-disabled={busy}
        title={included ? "Take it out of the next message" : undefined}
        onClick={quote.toggle}
      >
        {included ? <CheckIcon size={12} /> : <PlusIcon size={12} />}
        {included ? "In next message" : "Add to message"}
      </button>
    );
  }

  return (
    <div
      ref={cardRef}
      className="changes-comment changes-thread"
      data-state={comment?.state ?? "outside"}
      data-thread-id={thread.id}
      tabIndex={-1}
      role="group"
      aria-label={`Review thread by ${first.author.name} on ${entity.identifier}`}
    >
      <div className="changes-comment-head">
        <span className="changes-thread-author" title={first.url}>
          <ExternalIcon size={12} />
          {first.author.name}
        </span>
        <CommentTime comment={first} />
        <span className="changes-comment-kind">{entity.identifier}</span>
        {thread.resolved ? <span className="changes-comment-tag">Resolved</span> : null}
        {thread.outdated ? <span className="changes-comment-tag">Outdated</span> : null}
        {unfolded ? null : (
          <span className="changes-thread-folded">
            {thread.comments.length} {thread.comments.length === 1 ? "comment" : "comments"}
          </span>
        )}
        <span className="changes-comment-gap" />
        {action}
        {foldable ? (
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-expanded={unfolded}
            aria-label={unfolded ? "Fold the thread" : "Unfold the thread"}
            title={unfolded ? "Fold the thread" : "Unfold the thread"}
            onClick={() => {
              setChoice({
                resolved: thread.resolved,
                outdated: thread.outdated,
                unfolded: !unfolded,
              });
            }}
          >
            {unfolded ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
          </button>
        ) : null}
      </div>
      {excerpt === undefined || lines === undefined ? null : (
        <Excerpt excerpt={excerpt} path={thread.path} firstLine={lines.startLine} />
      )}
      {unfolded
        ? thread.comments.map((each, index) => (
            <div key={each.url} className="changes-thread-comment">
              {index === 0 ? null : (
                <div className="changes-thread-reply-head">
                  <span className="changes-thread-reply-author">{each.author.name}</span>
                  <CommentTime comment={each} />
                </div>
              )}
              <CommentBody body={each.body} replaced={replaced} />
            </div>
          ))
        : null}
      {preview === "" ? null : <p className="changes-thread-preview">{preview}</p>}
      {quote.error === null ? null : (
        <p className="changes-comment-error" role="alert">
          {readErrorMessage(quote.error)}
        </p>
      )}
    </div>
  );
}

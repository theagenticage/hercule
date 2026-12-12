/**
 * An outside review thread in a diff's margin, such as a pull request's
 * thread on GitHub (spec 14 §Change views on the thread surface): in an
 * Entity tab's Review mode and, overlaid, on the Changes surface of the
 * checkout on its branch. It is read from the source and never stored; it
 * becomes a Review Comment only when the user adds it to the next message.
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
import { Button, cn } from "@hercule/ui";
import { reviewCommentsQuery } from "../../app/screen-queries";
import { Excerpt } from "../review/excerpt";
import { useReviewCommentActions } from "../review/use-review-comments";
import { SourceMark } from "../source-mark";
import { useDocumentVisible } from "../use-document-visible";
import { CARD, CARD_BUTTON, CARD_HEAD, CARD_NAME, CARD_NAMED_AUTHOR } from "./comment-card";
import { focusCard } from "./focus-card";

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
  const { client } = useRouteContext({ from: "/_shell" });
  const actions = useReviewCommentActions(sessionId);
  const read = useQuery({
    ...reviewCommentsQuery(client, sessionId),
    subscribed: useDocumentVisible(),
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
 * - its comments, oldest first, each with its author. A resolved thread
 *   starts folded to its head, over the first line of its text, plain
 *   (`extractPlainFirstLine`), so two folded threads can be told apart, and
 *   unfolds on its chevron; one the source opens again shows its comments
 *   whatever its fold was.
 *
 * `comment` is the session's Review Comment that already quotes the thread
 * (`findThreadComment`), matched by entity and thread, so a thread added
 * from the Changes overlay, the Entity tab or Review mode's list shows its
 * state everywhere and never twice. With `quoted`, as in the outdated strip,
 * the card shows the lines the thread is about. The card takes the focus
 * once drawn when `takeFocus` is true, and calls `onFocusTaken`.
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
  const [unfolded, setUnfolded] = useState(!thread.resolved);
  useEffect(() => {
    if (!takeFocus) return;
    if (cardRef.current !== null) focusCard(cardRef.current);
    onFocusTaken();
  }, [takeFocus, onFocusTaken]);
  const first = thread.comments[0]!;
  const lines = readThreadLines(thread);
  const excerpt = quoted ? readThreadExcerpt(thread) : undefined;
  const sent = quote.state === "sent";
  const preview = thread.resolved && !unfolded ? extractPlainFirstLine(first.body) : "";

  let action: JSX.Element;
  if (sent) {
    action = <span className="text-fine text-faint">Sent</span>;
  } else if (quote.state === "none") {
    action = <span className="shrink-0 text-fine text-faint">{quote.unquotable}</span>;
  } else {
    const included = quote.state === "included";
    action = (
      <Button
        variant={included ? "primary" : "quiet"}
        aria-pressed={included}
        aria-disabled={quote.busy || undefined}
        title={included ? "Take it out of the next message" : undefined}
        onClick={quote.toggle}
        className={CARD_BUTTON}
      >
        {included ? "✓ In next message" : "+ Add to message"}
      </Button>
    );
  }

  const tag = "shrink-0 text-fine text-faint";
  return (
    <div
      ref={cardRef}
      data-state={comment?.state ?? "outside"}
      data-thread-id={thread.id}
      tabIndex={-1}
      role="group"
      aria-label={`Review thread by ${first.author.name} on ${entity.identifier}`}
      className={cn(
        CARD,
        // Clear of the file's sticky 36px header when brought into view (focus-card.ts).
        "scroll-mt-11 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-live",
        sent
          ? "border-line-soft bg-surface text-muted"
          : "border-line bg-raised text-ink shadow-card",
      )}
    >
      <div className={CARD_HEAD}>
        <span className={CARD_NAMED_AUTHOR}>
          <span
            title={first.url}
            className={cn(
              CARD_NAME,
              "flex items-center gap-1.5 text-meta font-emph [&>svg]:text-muted",
            )}
          >
            <SourceMark />
            <span className="truncate">{first.author.name}</span>
          </span>
          <span className={cn(tag, "font-mono")}>{entity.identifier}</span>
          {thread.resolved ? <span className={tag}>Resolved</span> : null}
          {thread.outdated ? <span className={tag}>Outdated</span> : null}
        </span>

        {/* The fold sits beside the action wherever the action wraps to. */}
        <span className="flex shrink-0 items-center gap-2">
          {action}
          {thread.resolved ? (
            <button
              type="button"
              aria-expanded={unfolded}
              aria-label={unfolded ? "Fold the thread" : "Unfold the thread"}
              title={unfolded ? "Fold the thread" : "Unfold the thread"}
              onClick={() => {
                setUnfolded(!unfolded);
              }}
              className="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-control text-faint hover:bg-line-soft hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live"
            >
              <svg
                viewBox="0 0 12 12"
                className="size-3"
                fill="none"
                stroke="currentColor"
                strokeWidth={1.3}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d={unfolded ? "M3 4.5l3 3 3-3" : "M4.5 3l3 3-3 3"} />
              </svg>
            </button>
          ) : null}
        </span>
      </div>
      {excerpt === undefined || lines === undefined ? null : (
        <Excerpt excerpt={excerpt} path={thread.path} firstLine={lines.startLine} />
      )}
      {!thread.resolved || unfolded
        ? thread.comments.map((each, index) => (
            // A thread's comments never change order, so the position is a comment's identity.
            <p key={index} className="mt-1 wrap-break-word whitespace-pre-wrap">
              {index === 0 ? null : <b className="font-emph">{each.author.name} </b>}
              {each.body}
            </p>
          ))
        : null}
      {preview === "" ? null : <p className="mt-0.5 truncate text-meta text-muted">{preview}</p>}
      {quote.error === null ? null : (
        <p role="alert" className="mt-1.5 text-fine text-fail">
          {readErrorMessage(quote.error)}
        </p>
      )}
    </div>
  );
}

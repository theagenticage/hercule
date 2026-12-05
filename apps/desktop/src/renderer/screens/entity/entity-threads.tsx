/**
 * Review mode's Review Threads: the change's outside review threads as one
 * list between the Checks and the description (spec 17 §Change views, The
 * Entity surface). The list is the overview; each thread's card in the
 * diff's margin is its place in the code. Both read the same Review
 * Comments, so a thread added from one shows as added in the other.
 */
import { useState, type JSX } from "react";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import {
  createQuoteComment,
  describeThreadPlace,
  findThreadComment,
  includeComment,
  planQuoteAll,
  extractPlainFirstLine,
} from "@hercule/client-core/changes";
import {
  MAX_REVIEW_COMMENTS_PER_INPUT,
  type ReviewComment,
  type ReviewThread,
} from "@hercule/contract";
import { reviewCommentsQuery } from "../../app/queries";
import { useWindowVisible } from "../../app/window-visibility";
import { CheckIcon } from "../../icons/check";
import { ChevronDownIcon } from "../../icons/chevron-down";
import { ChevronRightIcon } from "../../icons/chevron-right";
import { ExternalIcon } from "../../icons/external";
import { PlusIcon } from "../../icons/plus";
import { useThreadQuote, type ThreadEntity } from "../changes/review-thread-card";
import {
  putIntoComments,
  reviewCommentMutationKey,
  settleComments,
} from "../review/use-review-comments";

/** Returns "1 thread" or "N threads". */
const countThreads = (count: number): string =>
  `${String(count)} ${count === 1 ? "thread" : "threads"}`;

/**
 * Renders the Review Threads of `entity`, `threads` as its source answered
 * them (the open ones newest first, then the resolved), for the thread
 * `sessionId`, whose Review Comments are `comments`:
 *
 * - a head with how many are open and "Add all to message", which quotes
 *   every open thread that can be quoted and is not in the next message
 *   yet, as many as the message has room for (`planQuoteAll`), and says how
 *   many did not fit. It is one write of the thread `sessionId`, under that
 *   thread's key, planned again against the thread's comments when it
 *   starts; it waits until those comments are read, and while any write to
 *   them is on its way, and so do the rows' toggles, so no two writes can
 *   pass the most a message carries. The caller keys the list by
 *   `sessionId`, so a write begun for one thread stays that thread's when
 *   the pane moves to a sibling;
 * - one row per open thread: its file and lines, the source's mark and its
 *   first author, and the start of its text, which shows the thread's card
 *   in the diff (`onShow`), and a quiet `+` that adds it to the next message,
 *   a check while it is in it, "Sent" once sent, or why it cannot be quoted,
 *   such as "About the whole file";
 * - the resolved threads under one fold, "N resolved", closed at first.
 *
 * Nothing is drawn for a change with no thread.
 */
export function EntityThreads({
  sessionId,
  entity,
  threads,
  comments,
  onShow,
}: {
  readonly sessionId: string;
  readonly entity: ThreadEntity;
  readonly threads: readonly ReviewThread[];
  readonly comments: readonly ReviewComment[];
  readonly onShow: (thread: ReviewThread) => void;
}): JSX.Element | null {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const [resolvedOpen, setResolvedOpen] = useState(false);
  // Planning against a list not read yet would plan against no comment at all.
  const read = useQuery({
    ...reviewCommentsQuery(client, sessionId),
    subscribed: useWindowVisible(),
  }).isSuccess;
  const writing = useIsMutating({ mutationKey: reviewCommentMutationKey(sessionId) }) > 0;
  const addAll = useMutation({
    mutationKey: reviewCommentMutationKey(sessionId),
    mutationFn: async ({ owner }: { readonly owner: string }) => {
      const held = await queryClient.ensureQueryData(reviewCommentsQuery(client, owner));
      for (const step of planQuoteAll(entity, threads, held).steps) {
        putIntoComments(
          queryClient,
          client,
          "include" in step
            ? await includeComment(client, step.include)
            : await createQuoteComment(client, owner, step.create),
        );
      }
    },
    onSettled: (_done, _error, { owner }) => settleComments(queryClient, client, owner),
  });
  if (threads.length === 0) return null;
  const open = threads.filter((thread) => !thread.resolved);
  const resolved = threads.filter((thread) => thread.resolved);
  const plan = planQuoteAll(entity, threads, comments);
  const renderRow = (thread: ReviewThread): JSX.Element => (
    <ThreadRow
      key={thread.id}
      sessionId={sessionId}
      entity={entity}
      thread={thread}
      comment={findThreadComment(comments, entity.id, thread)}
      onShow={onShow}
    />
  );
  return (
    <section className="entity-fold entity-threads" aria-label="Review threads">
      <div className="entity-fold-head entity-threads-head">
        <b>Review threads</b>
        <span>{open.length === 0 ? "none open" : `${String(open.length)} open`}</span>
        <span className="entity-threads-gap" />
        {plan.steps.length === 0 ? null : (
          <button
            type="button"
            className="btn btn--sm"
            aria-disabled={!read || writing || undefined}
            onClick={() => {
              if (read && !writing) addAll.mutate({ owner: sessionId });
            }}
          >
            <PlusIcon size={12} />
            Add all to message
          </button>
        )}
      </div>
      {plan.over === 0 ? null : (
        <p className="entity-threads-note">
          {countThreads(plan.over)} more {plan.over === 1 ? "does" : "do"} not fit: a message
          carries at most {MAX_REVIEW_COMMENTS_PER_INPUT} comments.
        </p>
      )}
      {addAll.error === null ? null : (
        <p className="entity-threads-note changes-comment-error" role="alert">
          {readErrorMessage(addAll.error)}
        </p>
      )}
      {open.length === 0 ? null : <div className="entity-threads-rows">{open.map(renderRow)}</div>}
      {resolved.length === 0 ? null : (
        <>
          <button
            type="button"
            className="entity-threads-resolved"
            aria-expanded={resolvedOpen}
            onClick={() => {
              setResolvedOpen(!resolvedOpen);
            }}
          >
            {resolvedOpen ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />}
            {resolved.length} resolved
          </button>
          {resolvedOpen ? (
            <div className="entity-threads-rows">{resolved.map(renderRow)}</div>
          ) : null}
        </>
      )}
    </section>
  );
}

/**
 * Renders one thread of the list: a press that shows its card in the diff,
 * and its toggle (`useThreadQuote`), the card's own.
 */
function ThreadRow({
  sessionId,
  entity,
  thread,
  comment,
  onShow,
}: {
  readonly sessionId: string;
  readonly entity: ThreadEntity;
  readonly thread: ReviewThread;
  readonly comment: ReviewComment | undefined;
  readonly onShow: (thread: ReviewThread) => void;
}): JSX.Element {
  const quote = useThreadQuote(sessionId, entity, thread, comment);
  const first = thread.comments[0]!;
  const place = describeThreadPlace(thread);
  return (
    <>
      <div className="entity-thread-row" data-thread-row={thread.id}>
        <button
          type="button"
          className="entity-thread-show"
          title={`Show the thread on ${thread.path}`}
          onClick={() => {
            onShow(thread);
          }}
        >
          <code className="entity-thread-place">{place}</code>
          <span className="entity-thread-author">
            <ExternalIcon size={12} />
            {first.author.name}
          </span>
          <span className="entity-thread-text">{extractPlainFirstLine(first.body)}</span>
        </button>
        {quote.state === "sent" ? (
          <span className="changes-comment-tag">Sent</span>
        ) : quote.state === "none" ? (
          <span className="changes-thread-why">{quote.unquotable}</span>
        ) : (
          <button
            type="button"
            className={quote.state === "included" ? "icon-btn is-on" : "icon-btn"}
            aria-pressed={quote.state === "included"}
            aria-disabled={quote.busy || undefined}
            aria-label={
              quote.state === "included"
                ? `Take the thread on ${place} out of the next message`
                : `Add the thread on ${place} to the next message`
            }
            title={quote.state === "included" ? "In next message" : "Add to message"}
            onClick={quote.toggle}
          >
            {quote.state === "included" ? <CheckIcon size={14} /> : <PlusIcon size={14} />}
          </button>
        )}
      </div>
      {quote.error === null ? null : (
        <p className="entity-threads-note changes-comment-error" role="alert">
          {readErrorMessage(quote.error)}
        </p>
      )}
    </>
  );
}

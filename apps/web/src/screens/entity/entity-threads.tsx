/**
 * Review mode's Review Threads: the change's outside review threads as one
 * list between the Checks and the description (spec 14 §Change views on the
 * thread surface). The list is the overview; each thread's card in the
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
} from "@hercule/client-core/changes";
import {
  MAX_REVIEW_COMMENTS_PER_INPUT,
  type ReviewComment,
  type ReviewThread,
} from "@hercule/contract";
import { Button, cn } from "@hercule/ui";
import { reviewCommentsQuery } from "../../app/screen-queries";
import { useThreadQuote, type ThreadEntity } from "../changes/review-thread-card";
import {
  putIntoComments,
  reviewCommentMutationKey,
  settleComments,
} from "../review/use-review-comments";
import { SourceMark } from "../source-mark";
import { useDocumentVisible } from "../use-document-visible";
import { Chevron, FOLD_BOX, FOLD_HEAD } from "./entity-folds";

/** Returns "1 thread" or "N threads". */
const countThreads = (count: number): string =>
  `${String(count)} ${count === 1 ? "thread" : "threads"}`;

/**
 * The rows' box: their words start where the head's title does, 30px in, as
 * the Checks' rows do; a row's press reaches 4px further left, for its hover.
 */
const ROWS = "flex flex-col pr-1.5 pb-1.5 pl-[26px]";

/** A focus ring inside a row, which the list's box would clip outside it. */
const FOCUS = "focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live";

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
  const { client } = useRouteContext({ from: "/_shell" });
  const queryClient = useQueryClient();
  const [resolvedOpen, setResolvedOpen] = useState(false);
  // Planning against a list not read yet would plan against no comment at all.
  const read = useQuery({
    ...reviewCommentsQuery(client, sessionId),
    subscribed: useDocumentVisible(),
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
  const waits = !read || writing;
  const renderRow = (thread: ReviewThread): JSX.Element => (
    <ThreadRow
      key={thread.id}
      sessionId={sessionId}
      entity={entity}
      thread={thread}
      comment={findThreadComment(comments, entity.id, thread.id)}
      onShow={onShow}
    />
  );
  return (
    <section aria-label="Review threads" className={FOLD_BOX}>
      <div className={cn(FOLD_HEAD, "pr-1")}>
        {/* Room for the chevron the folds carry, so the titles line up. */}
        <span className="size-3 shrink-0" />
        <b className="shrink-0 font-emph text-ink">Review threads</b>
        <span className="min-w-0 flex-1 truncate">
          {open.length === 0 ? "none open" : `${String(open.length)} open`}
        </span>
        {plan.steps.length === 0 ? null : (
          <Button
            variant="quiet"
            aria-disabled={waits || undefined}
            onClick={() => {
              if (!waits) addAll.mutate({ owner: sessionId });
            }}
            className="h-6 shrink-0 px-2 text-meta"
          >
            + Add all to message
          </Button>
        )}
      </div>
      {plan.over === 0 ? null : (
        <p className="mx-2.5 mb-1.5 text-muted">
          {countThreads(plan.over)} more {plan.over === 1 ? "does" : "do"} not fit: a message
          carries at most {MAX_REVIEW_COMMENTS_PER_INPUT} comments.
        </p>
      )}
      {addAll.error === null ? null : (
        <p role="alert" className="mx-2.5 mb-1.5 text-fine text-fail">
          {readErrorMessage(addAll.error)}
        </p>
      )}
      {open.length === 0 ? null : <div className={ROWS}>{open.map(renderRow)}</div>}
      {resolved.length === 0 ? null : (
        <>
          <button
            type="button"
            aria-expanded={resolvedOpen}
            onClick={() => {
              setResolvedOpen(!resolvedOpen);
            }}
            className={cn(
              "mx-1.5 mb-1.5 flex min-h-7 cursor-pointer items-center gap-2 rounded-control px-1 text-muted hover:bg-line-soft hover:text-ink",
              FOCUS,
            )}
          >
            <Chevron open={resolvedOpen} />
            {resolved.length} resolved
          </button>
          {resolvedOpen ? <div className={ROWS}>{resolved.map(renderRow)}</div> : null}
        </>
      )}
    </section>
  );
}

/**
 * Renders one thread of the list: a press that shows its card in the diff,
 * and its toggle (`useThreadQuote`), the card's own. Why the toggle's last
 * write failed shows under the row.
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
  const included = quote.state === "included";
  return (
    <>
      <div data-thread-row={thread.id} className="flex min-h-7 items-center gap-1">
        <button
          type="button"
          title={`Show the thread on ${thread.path}`}
          onClick={() => {
            onShow(thread);
          }}
          className={cn(
            "flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-control px-1 text-left text-ink hover:bg-line-soft",
            FOCUS,
          )}
        >
          <code className="shrink-0 font-mono text-fine text-muted">{place}</code>
          <span className="flex shrink-0 items-center gap-1 font-emph [&>svg]:text-muted">
            <SourceMark />
            {first.author.name}
          </span>
          <span className="min-w-0 flex-1 truncate text-muted">{first.body}</span>
        </button>
        {quote.state === "sent" ? (
          <span className="mr-1 shrink-0 text-fine text-faint">Sent</span>
        ) : quote.state === "none" ? (
          <span className="mr-1 shrink-0 text-fine text-faint">{quote.unquotable}</span>
        ) : (
          <button
            type="button"
            aria-pressed={included}
            aria-disabled={quote.busy || undefined}
            aria-label={
              included
                ? `Take the thread on ${place} out of the next message`
                : `Add the thread on ${place} to the next message`
            }
            title={included ? "In next message" : "Add to message"}
            onClick={quote.toggle}
            className={cn(
              "flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-control hover:bg-line-soft hover:text-ink aria-disabled:cursor-not-allowed",
              included ? "text-ink" : "text-muted",
              FOCUS,
            )}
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
              <path d={included ? "M2.5 6.2 5 8.5l4.5-5" : "M6 2.5v7M2.5 6h7"} />
            </svg>
          </button>
        )}
      </div>
      {quote.error === null ? null : (
        <p role="alert" className="mx-1 mb-1 text-fine text-fail">
          {readErrorMessage(quote.error)}
        </p>
      )}
    </>
  );
}

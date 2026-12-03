/**
 * Review mode of the Entity surface: a change review, such as a pull
 * request, beside the thread (spec 17 §Change views, The Entity surface).
 */
import { useEffect, useEffectEvent, useRef, useState, type JSX, type ReactNode } from "react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import {
  countOpenThreadsByPath,
  explainEntityReadFailure,
  explainUnreadableEntity,
  findThreadComment,
  groupCommentsByPath,
  groupThreadsByPath,
  listEntityComments,
  listUnlistedComments,
  orderChangedFiles,
  splitReviewBlocks,
  startsFolded,
} from "@hercule/client-core/changes";
import type { FileDiff, ReviewComment, TaskLinkedEntity } from "@hercule/contract";
import { ageClock } from "../../app/age-clock";
import { entityBlocksQuery } from "../../app/queries";
import { useWindowVisible } from "../../app/window-visibility";
import { WrapIcon } from "../../icons/wrap";
import { ChangeCounts } from "../changes/change-counts";
import { entityChangesQuery, entityReviewThreadsQuery } from "../changes/changes-queries";
import { CommentCard } from "../changes/comment-card";
import { DiffFileCard, estimateDiffRows, type FileThread } from "../changes/diff-file-card";
import { ReviewThreadCard } from "../changes/review-thread-card";
import { CHANGES_SCROLLER_ATTRIBUTE } from "../changes/use-file-diffs";
import { useDiffLayout } from "../changes/use-diff-layout";
import { useEntityPush } from "../changes/use-entity-push";
import { takeReviewCommentReveal, useWantedReviewComment } from "../review/reveal-comment";
import { useReviewComments } from "../review/use-review-comments";
import { useVirtualLines } from "../use-virtual-lines";
import { EntityHead, EntityNotice } from "./entity-head";
import { ChecksFold, DetailsFold } from "./entity-folds";
import { useDisplayTimezone } from "./use-display-timezone";
import "../changes/changes.css";

export { preloadDiffHighlighter } from "../changes/diff-view";

/** One file of the virtual list: its File Diff, and whether it is unfolded. */
interface FileLine {
  readonly key: string;
  readonly file: FileDiff;
  readonly open: boolean;
}

/** About how tall a file is before it is measured: its header, and its diff's rows while unfolded. */
const estimateFileHeight = (line: FileLine): number =>
  46 + (line.open ? estimateDiffRows(line.file) * 20 + 4 : 0);

/** What a file with no comment holds, one list for all. */
const NO_COMMENTS: readonly ReviewComment[] = [];

/** What a file with no review thread holds, one list for all. */
const NO_THREADS: readonly FileThread[] = [];

/** Returns "1 file" or "N files". */
const countFiles = (count: number): string => `${String(count)} ${count === 1 ? "file" : "files"}`;

/**
 * Renders Review mode for `entity`, beside the thread `sessionId`:
 *
 * - the head, from what Hercule stores of it, with the change's branches,
 *   commits, files and lines once its blocks are read; then the compact
 *   Checks, naming every check not passing, and the description, folded;
 * - one quiet toolbar: the files read so far, stacked or split (the user's
 *   `ui.diff.layout`), wrap, and Hide whitespace;
 * - the change's files (`externalEntity.readChanges`), a page at a time, in
 *   a virtual list, each drawn by the Changes surface's file card. A file
 *   over 400 changed lines, a lockfile and a generated file start folded.
 *   When the change's base or head moves between two pages, the files are
 *   read again from the first page;
 * - its review threads (`externalEntity.readReviewThreads`), each placed on
 *   its file's diff by the lines its hunk ends with, the resolved ones
 *   folded, those whose lines are gone in the file's outdated strip. A
 *   thread already in a message shows that, never a second card;
 * - the thread's own comments on the change's diff; the "+" in the gutter
 *   and a drag over line numbers write one.
 *
 * It reads the blocks, the first page of files and the threads when the tab
 * opens, and again on Refresh and when a push names the thing, never on a
 * timer. A thing no Connection can read is not read; a read that fails says
 * why, and how long to wait when the source asked to.
 */
export function EntityReview({
  entity,
  sessionId,
}: {
  readonly entity: TaskLinkedEntity;
  readonly sessionId: string;
}): JSX.Element {
  const { client } = useRouteContext({ from: "/_connected" }).controller;
  const queryClient = useQueryClient();
  const visible = useWindowVisible();
  const timezone = useDisplayTimezone();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const unreadable = explainUnreadableEntity(entity);
  const readable = unreadable === undefined;

  const blocks = useQuery({
    ...entityBlocksQuery(client, entity.id),
    enabled: readable,
    subscribed: visible,
  });
  const changesQuery = entityChangesQuery(client, entity.id);
  const changes = useInfiniteQuery({ ...changesQuery, enabled: readable, subscribed: visible });
  const threadRead = useQuery({
    ...entityReviewThreadsQuery(client, entity.id),
    enabled: readable,
    subscribed: visible,
  });

  // Every page carries the change's base and head: one that moved since the first page was
  // read means the pages are of two versions, so the files are read again from the first.
  const pages = changes.data?.pages ?? [];
  const firstPage = pages[0];
  const lastPage = pages.at(-1);
  const moved =
    firstPage !== undefined &&
    pages.some((page) => page.head !== firstPage.head || page.base !== firstPage.base);
  const readAgainFromFirst = useEffectEvent(() => {
    void queryClient.resetQueries({ queryKey: changesQuery.queryKey, exact: true });
  });
  useEffect(() => {
    if (moved) readAgainFromFirst();
  }, [moved]);
  const files = orderChangedFiles(moved ? firstPage.files : pages.flatMap((page) => page.files));
  const paths = files.map((file) => file.path);
  const allRead = lastPage !== undefined && lastPage.nextCursor === undefined;

  const refresh = (): void => {
    void blocks.refetch();
    void threadRead.refetch();
    void changes.refetch();
  };
  useEntityPush(readable ? [entity.id] : [], refresh);
  const refreshing = blocks.isRefetching || threadRead.isRefetching || changes.isRefetching;

  const sessionComments = useReviewComments(sessionId);
  const threads = threadRead.data?.threads ?? [];
  const fileThreads: FileThread[] = threads.map((thread) => ({
    entity,
    thread,
    comment: findThreadComment(sessionComments, entity.id, thread.id),
  }));
  const comments = listEntityComments(sessionComments, entity.id, threads);
  const commentsByPath = groupCommentsByPath(comments);
  const threadsByPath = groupThreadsByPath(fileThreads);
  const openThreads = countOpenThreadsByPath(threads);
  // Until every page is read, a comment's file may be on a page not read yet.
  const unlistedComments = allRead ? listUnlistedComments(comments, paths) : NO_COMMENTS;
  const unlistedThreads = allRead
    ? fileThreads.filter((each) => !paths.includes(each.thread.path))
    : NO_THREADS;

  const { layout, pickLayout, saveError } = useDiffLayout();
  const [wrap, setWrap] = useState(true);
  const [hideWhitespace, setHideWhitespace] = useState(false);
  const look = { layout, wrap, hideWhitespace };

  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
  const setOpen = (path: string, open: boolean): void => {
    setFolds((current) => new Map(current).set(path, open));
  };
  const isOpen = (file: FileDiff): boolean => folds.get(file.path) ?? !startsFolded(file);

  // The comment a chip asked to show, whose card takes the focus once drawn: the virtual
  // list keeps its file drawn meanwhile.
  const [commentFocus, setCommentFocus] = useState<
    { readonly id: string; readonly path: string } | undefined
  >(undefined);
  const clearCommentFocus = (): void => {
    setCommentFocus(undefined);
  };
  const lines = files.map((file) => ({ key: file.path, file, open: isOpen(file) }));
  const virtual = useVirtualLines({
    items: lines,
    scrollRef: scrollerRef,
    estimateSize: estimateFileHeight,
    focusedKey: commentFocus?.path ?? null,
  });

  // A chip asked to show one of the thread's comments on this change: once its file is
  // listed, the file unfolds and scrolls into view, once per press, and the press is taken.
  const wanted = useWantedReviewComment();
  const wantedComment = sessionComments.find((each) => each.id === wanted?.commentId);
  const wantedPath =
    wantedComment?.anchor.kind === "entityDiff" && wantedComment.anchor.entityId === entity.id
      ? wantedComment.anchor.path
      : undefined;
  const [revealedPress, setRevealedPress] = useState<number | undefined>(undefined);
  // The file of the comment last asked for, once per press, which the list scrolls to.
  const [revealed, setRevealed] = useState<
    { readonly path: string; readonly press: number } | undefined
  >(undefined);
  if (
    wanted !== undefined &&
    wantedPath !== undefined &&
    paths.includes(wantedPath) &&
    revealedPress !== wanted.press
  ) {
    setRevealedPress(wanted.press);
    setOpen(wantedPath, true);
    setRevealed({ path: wantedPath, press: wanted.press });
    // A comment that quotes a thread shown here has no card of its own: its thread's stands for it.
    if (comments.some((each) => each.id === wanted.commentId)) {
      setCommentFocus({ id: wanted.commentId, path: wantedPath });
    }
  }
  const scrollToFile = useEffectEvent((path: string) => {
    virtual.scrollToKey(path);
  });
  useEffect(() => {
    // Scrolled once the file is unfolded, so the list is laid out with its diff.
    if (revealed !== undefined) scrollToFile(revealed.path);
  }, [revealed]);
  useEffect(() => {
    if (revealedPress !== undefined) takeReviewCommentReveal(revealedPress);
  }, [revealedPress]);

  const { change, checks, rest } = splitReviewBlocks(blocks.data?.blocks ?? []);
  let meta: ReactNode = entity.noun;
  if (change !== undefined) {
    meta = (
      <>
        <code>{change.from}</code> into <code>{change.to}</code>
        {change.commits === undefined
          ? null
          : ` · ${String(change.commits)} ${change.commits === 1 ? "commit" : "commits"}`}
        {` · ${countFiles(change.files)} · `}
        <ChangeCounts additions={change.additions} deletions={change.deletions} />
      </>
    );
  } else if (firstPage !== undefined) {
    meta = <ChangeCounts additions={firstPage.additions} deletions={firstPage.deletions} />;
  }

  let body: ReactNode;
  if (changes.data === undefined) {
    if (changes.isError) {
      const notice = explainEntityReadFailure(changes.error);
      body = <EntityNotice title={notice.title} detail={notice.detail} alert />;
    } else {
      body = <EntityNotice title="Reading the changes…" />;
    }
  } else if (files.length === 0) {
    body = <EntityNotice title="No changes" detail="This change changes no file." />;
  } else {
    body = (
      <>
        <div className="changes-files" style={{ minHeight: virtual.totalSize }}>
          {virtual.lines.map((line) =>
            line.kind === "gap" ? (
              <div key={line.key} style={{ height: line.height }} />
            ) : (
              <div
                key={line.item.key}
                ref={virtual.measureElement}
                data-index={line.index}
                className="changes-file-slot"
              >
                <DiffFileCard
                  file={line.item.file}
                  diff={line.item.file}
                  failure={undefined}
                  notCurrent={undefined}
                  open={line.item.open}
                  look={look}
                  takeFocus={false}
                  viewed={undefined}
                  onSetOpen={setOpen}
                  onFocusTaken={clearCommentFocus}
                  sessionId={sessionId}
                  comments={commentsByPath.get(line.item.key) ?? NO_COMMENTS}
                  canComment
                  anchorFor={(anchor) => ({ kind: "entityDiff", entityId: entity.id, ...anchor })}
                  focusCommentId={commentFocus?.id}
                  onCommentFocused={clearCommentFocus}
                  threads={threadsByPath.get(line.item.key) ?? NO_THREADS}
                  openThreads={openThreads.get(line.item.key) ?? 0}
                />
              </div>
            ),
          )}
        </div>
        {changes.hasNextPage ? (
          <div className="entity-more">
            <button
              type="button"
              className="btn btn--sm"
              aria-disabled={changes.isFetchingNextPage || undefined}
              onClick={() => {
                if (!changes.isFetchingNextPage) void changes.fetchNextPage();
              }}
            >
              {changes.isFetchingNextPage ? "Reading more files…" : "Show more files"}
            </button>
          </div>
        ) : null}
      </>
    );
  }

  const failures = [
    blocks.isError ? `The checks and description: ${readErrorMessage(blocks.error)}` : undefined,
    threadRead.isError ? `The review threads: ${readErrorMessage(threadRead.error)}` : undefined,
    changes.isFetchNextPageError || (changes.isRefetchError && changes.data !== undefined)
      ? `The files: ${readErrorMessage(changes.error)}`
      : undefined,
    saveError === null ? undefined : `The layout: ${readErrorMessage(saveError)}`,
  ].filter((each) => each !== undefined);

  return (
    <>
      <div className="entity-top">
        <EntityHead
          entity={entity}
          meta={meta}
          refreshing={refreshing}
          onRefresh={readable ? refresh : undefined}
        />
        {readable ? (
          <>
            <ChecksFold checks={checks} totals={change?.checks} />
            <DetailsFold blocks={rest} timezone={timezone} now={ageClock.readNow()} />
          </>
        ) : null}
      </div>
      {unreadable !== undefined ? (
        <EntityNotice title={unreadable.title} detail={unreadable.detail} />
      ) : (
        <>
          <div className="changes-toolbar entity-toolbar">
            <b>Files</b>
            {changes.data === undefined ? null : (
              <span className="entity-file-count">
                {change === undefined || allRead
                  ? String(files.length)
                  : `${String(files.length)} of ${String(change.files)}`}
              </span>
            )}
            <span className="changes-toolbar-gap" />
            <div className="seg changes-layout" role="group" aria-label="Layout">
              <button
                type="button"
                aria-pressed={layout === "stacked"}
                onClick={() => {
                  pickLayout("stacked");
                }}
              >
                Stacked
              </button>
              <button
                type="button"
                aria-pressed={layout === "split"}
                onClick={() => {
                  pickLayout("split");
                }}
              >
                Split
              </button>
            </div>
            <button
              type="button"
              className={wrap ? "icon-btn is-on" : "icon-btn"}
              aria-pressed={wrap}
              aria-label="Wrap lines"
              title="Wrap lines"
              onClick={() => {
                setWrap(!wrap);
              }}
            >
              <WrapIcon size={16} />
            </button>
            <button
              type="button"
              className={hideWhitespace ? "btn btn--quiet btn--sm is-on" : "btn btn--quiet btn--sm"}
              aria-pressed={hideWhitespace}
              title="Draw a change of whitespace alone as unchanged lines"
              onClick={() => {
                setHideWhitespace(!hideWhitespace);
              }}
            >
              Hide whitespace
            </button>
          </div>
          {failures.map((failure) => (
            <p key={failure} className="changes-error" role="alert">
              Could not read {failure}
            </p>
          ))}
          {threadRead.data?.truncated === true ? (
            <p className="changes-cut">
              Shows the newest {threadRead.data.threads.length} review threads; the source holds
              more.
            </p>
          ) : null}
          {allRead && lastPage.truncated ? (
            <p className="changes-cut">
              Some files are left out: the source lists no more of this change.
            </p>
          ) : null}
          {unlistedComments.length + unlistedThreads.length === 0 ? null : (
            <div
              className="changes-outdated changes-unlisted"
              role="group"
              aria-label="Comments on files not in this change"
            >
              <p className="changes-outdated-head">
                {unlistedComments.length + unlistedThreads.length === 1
                  ? "1 comment is on a file this change does not hold."
                  : `${String(unlistedComments.length + unlistedThreads.length)} comments are on files this change does not hold.`}
              </p>
              {unlistedComments.map((comment) => (
                <CommentCard
                  key={comment.id}
                  sessionId={sessionId}
                  comment={comment}
                  quoted
                  takeFocus={commentFocus?.id === comment.id}
                  onFocusTaken={clearCommentFocus}
                />
              ))}
              {unlistedThreads.map((each) => (
                <ReviewThreadCard
                  key={`thread:${each.thread.id}`}
                  sessionId={sessionId}
                  entity={entity}
                  thread={each.thread}
                  comment={each.comment}
                  quoted
                />
              ))}
            </div>
          )}
          <div
            ref={scrollerRef}
            className="changes-scroll"
            tabIndex={0}
            aria-label="The change's diffs"
            {...{ [CHANGES_SCROLLER_ATTRIBUTE]: "" }}
          >
            {body}
          </div>
        </>
      )}
    </>
  );
}

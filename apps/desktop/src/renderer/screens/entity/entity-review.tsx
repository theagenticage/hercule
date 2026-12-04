/**
 * Review mode of the Entity surface: a change review, such as a pull
 * request, beside the thread (spec 17 §Change views, The Entity surface).
 */
import { useEffect, useEffectEvent, useRef, useState, type JSX, type ReactNode } from "react";
import { flushSync } from "react-dom";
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
  isRepeatedCursor,
  listEntityComments,
  listUnlistedComments,
  mergeChangesPages,
  orderChangedFiles,
  splitReviewBlocks,
  startsFolded,
} from "@hercule/client-core/changes";
import type { FileDiff, ReviewComment, ReviewThread, TaskLinkedEntity } from "@hercule/contract";
import { ageClock } from "../../app/age-clock";
import { useWindowVisible } from "../../app/window-visibility";
import { WrapIcon } from "../../icons/wrap";
import { ChangeCounts } from "../changes/change-counts";
import {
  entityChangesQuery,
  entityReviewThreadsQuery,
  entitySurfaceBlocksQuery,
  readSourceAgain,
} from "../changes/changes-queries";
import { CommentCard } from "../changes/comment-card";
import { DiffFileCard, estimateDiffRows, type FileThread } from "../changes/diff-file-card";
import { FileRows } from "../changes/file-rows";
import { ReviewThreadCard } from "../changes/review-thread-card";
import { CHANGES_SCROLLER_ATTRIBUTE } from "../changes/use-file-diffs";
import { useDiffLayout } from "../changes/use-diff-layout";
import { useEntityPush } from "../changes/use-entity-push";
import { takeReviewCommentReveal, useWantedReviewComment } from "../review/reveal-comment";
import { useReviewComments } from "../review/use-review-comments";
import { useVirtualLines } from "../use-virtual-lines";
import { EntityHead, EntityNotice } from "./entity-head";
import { ChecksFold, DetailsFold } from "./entity-folds";
import { EntityThreads } from "./entity-threads";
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
 * The card the surface brings into view and focuses: a comment's or a
 * thread's, by its key (`comment:<id>` or `thread:<id>`), and its file when
 * the list holds it, which the virtual list keeps drawn meanwhile. A card on
 * a file the pages read so far do not list is in the strip above the files.
 */
interface CardFocus {
  readonly key: string;
  readonly path: string | undefined;
}

/**
 * Renders Review mode for `entity`, beside the thread `sessionId`:
 *
 * - the head, from what Hercule stores of it, with the change's branches,
 *   commits, files and lines once its blocks are read; then the compact
 *   Checks, naming every check not passing; the Review Threads
 *   (`EntityThreads`), whose rows show each thread's card in the diff; and
 *   the description, folded;
 * - one quiet toolbar: "N files", which shows and hides the list of the
 *   files read so far, stacked or split (the user's `ui.diff.layout`), and
 *   wrap. There is no Viewed: an entity's file has no revision to keep it by;
 * - the change's files (`externalEntity.readChanges`), a page at a time, in
 *   a virtual list, each drawn by the Changes surface's file card. A file
 *   over 400 changed lines, a lockfile and a generated file start folded.
 *   When the change's base or head moves between two pages, the files are
 *   read again from the first page. "Show more files" stays while the
 *   source names a next page, even after a page that listed no file, and a
 *   source that names a page it already gave stops the list there, which
 *   says it may be cut;
 * - its review threads (`externalEntity.readReviewThreads`), each placed on
 *   its file's diff by the lines its hunk ends with, the resolved ones
 *   folded, those whose lines are gone in the file's outdated strip, and
 *   those on a file not listed in the strip above the files. A thread
 *   already in a message shows that, never a second card;
 * - the thread's own comments on the change's diff; the "+" in the gutter
 *   and a drag over line numbers write one.
 *
 * A composer chip of a comment on this change shows its card: the card of
 * the thread it quotes, in the file the thread is on now, or its own, in its
 * file's diff when the list holds the file, else in the strip above.
 *
 * It reads the blocks, the first page of files and the threads when the tab
 * opens, and again on Refresh and when a push names the thing, never on a
 * timer; a first read still on its way then is waited for and followed by
 * another (`readSourceAgain`). A read of the files again and "Show more
 * files" run one after the other, never cancelling each other, and one whose
 * turn comes while the window is hidden or after the tab closed reads
 * nothing. A thing no
 * Connection can read is not read; a read that fails says why, and how long
 * to wait when the source asked to.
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

  const blocksQuery = entitySurfaceBlocksQuery(client, entity.id);
  const blocks = useQuery({ ...blocksQuery, enabled: readable, subscribed: visible });
  const changesQuery = entityChangesQuery(client, entity.id);
  const changes = useInfiniteQuery({ ...changesQuery, enabled: readable, subscribed: visible });
  const threadsQuery = entityReviewThreadsQuery(client, entity.id);
  const threadRead = useQuery({ ...threadsQuery, enabled: readable, subscribed: visible });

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
  const files = orderChangedFiles(mergeChangesPages(moved ? [firstPage] : pages));
  const paths = files.map((file) => file.path);
  const looped =
    lastPage !== undefined && isRepeatedCursor(lastPage.nextCursor, changes.data?.pageParams ?? []);
  const allRead = lastPage !== undefined && !changes.hasNextPage;

  // A read of the files again and a read of the next page share one query, and either would
  // cancel the other: they run one after the other, in the order they were asked for. A
  // read again after "Show more files" reads every page it gave; "Show more files" after a
  // read again pages on from what that read gave. Work still queued when the tab closes, the
  // thing can no longer be read, or the window is hidden is dropped when its turn comes: it
  // reads nothing, and "Show more files" is offered again.
  const changesWork = useRef<Promise<void>>(Promise.resolve());
  const workable = useRef(false);
  useEffect(() => {
    workable.current = readable && visible;
    return () => {
      workable.current = false;
    };
  }, [readable, visible]);
  const queueChangesWork = (work: () => Promise<unknown>): Promise<void> => {
    const done = changesWork.current
      .then(() => (workable.current ? work() : undefined))
      .then(
        () => undefined,
        () => undefined,
      );
    changesWork.current = done;
    return done;
  };
  const [askingMore, setAskingMore] = useState(false);
  const { fetchNextPage } = changes;
  const showMore = (): void => {
    if (askingMore) return;
    setAskingMore(true);
    void queueChangesWork(() => fetchNextPage()).then(() => {
      setAskingMore(false);
    });
  };
  const refresh = (): void => {
    void readSourceAgain(queryClient, blocksQuery.queryKey);
    void readSourceAgain(queryClient, threadsQuery.queryKey);
    void queueChangesWork(() => readSourceAgain(queryClient, changesQuery.queryKey));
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
  // Before the first page answers, no file is listed and nothing is in the strip.
  const unlistedComments =
    changes.data === undefined ? NO_COMMENTS : listUnlistedComments(comments, paths);
  const unlistedThreads =
    changes.data === undefined
      ? NO_THREADS
      : fileThreads.filter((each) => !paths.includes(each.thread.path));
  const unlistedCount = unlistedComments.length + unlistedThreads.length;

  const { layout, pickLayout, saveError } = useDiffLayout();
  const [wrap, setWrap] = useState(true);
  const look = { layout, wrap };
  const [fileListOpen, setFileListOpen] = useState(false);

  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
  const setOpen = (path: string, open: boolean): void => {
    setFolds((current) => new Map(current).set(path, open));
  };
  const isOpen = (file: FileDiff): boolean => folds.get(file.path) ?? !startsFolded(file);

  const [focus, setFocus] = useState<CardFocus | undefined>(undefined);
  const clearFocus = (): void => {
    setFocus(undefined);
  };
  const lines = files.map((file) => ({ key: file.path, file, open: isOpen(file) }));
  const virtual = useVirtualLines({
    items: lines,
    scrollRef: scrollerRef,
    estimateSize: estimateFileHeight,
    focusedKey: focus?.path ?? null,
  });

  // The file last asked to be shown, with a count of the asks, so asking for the same file
  // again scrolls to it again.
  const [revealed, setRevealed] = useState<
    { readonly path: string; readonly count: number } | undefined
  >(undefined);
  /**
   * Brings the card `key` into view and focuses it: in the diff of `path`,
   * unfolded, when the list holds the file, else in the strip above the
   * files.
   */
  const reveal = (key: string, path: string): void => {
    const listed = paths.includes(path);
    setFocus({ key, path: listed ? path : undefined });
    if (!listed) return;
    setOpen(path, true);
    setRevealed((current) => ({ path, count: (current?.count ?? 0) + 1 }));
  };
  const scrollToFile = useEffectEvent((path: string) => {
    virtual.scrollToKey(path);
  });
  useEffect(() => {
    // Scrolled once the file is unfolded, so the list is laid out with its diff.
    if (revealed !== undefined) scrollToFile(revealed.path);
  }, [revealed]);
  /** Shows `thread`'s card, from its row in the Review Threads. */
  const showThread = (thread: ReviewThread): void => {
    reveal(`thread:${thread.id}`, thread.path);
  };

  // A chip asked to show one of the thread's comments on this change: once the first page
  // and the threads have answered, its card is shown, once per press, and the press is
  // taken. A comment that quotes a thread shown here is shown by its thread's card.
  const wanted = useWantedReviewComment();
  const wantedComment = sessionComments.find((each) => each.id === wanted?.commentId);
  const [revealedPress, setRevealedPress] = useState<number | undefined>(undefined);
  if (
    wanted !== undefined &&
    wantedComment?.anchor.kind === "entityDiff" &&
    wantedComment.anchor.entityId === entity.id &&
    changes.data !== undefined &&
    (threadRead.data !== undefined || threadRead.isError) &&
    revealedPress !== wanted.press
  ) {
    setRevealedPress(wanted.press);
    // The source may have moved the thread to another file since it was quoted: its card is
    // where the thread is now.
    const threadId = wantedComment.origin?.externalThreadId;
    const live = threads.find((thread) => thread.id === threadId);
    if (live === undefined) reveal(`comment:${wantedComment.id}`, wantedComment.anchor.path);
    else reveal(`thread:${live.id}`, live.path);
  }
  useEffect(() => {
    if (revealedPress !== undefined) takeReviewCommentReveal(revealedPress);
  }, [revealedPress]);
  const focusCommentId =
    focus?.key.startsWith("comment:") === true ? focus.key.slice(8) : undefined;
  const focusThreadId = focus?.key.startsWith("thread:") === true ? focus.key.slice(7) : undefined;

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
  } else if (files.length === 0 && allRead) {
    body = <EntityNotice title="No changes" detail="This change changes no file." />;
  } else {
    body = (
      <>
        {files.length === 0 ? (
          <p className="entity-cut">The pages read so far list no file.</p>
        ) : (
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
                    onFocusTaken={clearFocus}
                    sessionId={sessionId}
                    comments={commentsByPath.get(line.item.key) ?? NO_COMMENTS}
                    canComment
                    anchorFor={(anchor) => ({ kind: "entityDiff", entityId: entity.id, ...anchor })}
                    focusCommentId={focusCommentId}
                    onCommentFocused={clearFocus}
                    threads={threadsByPath.get(line.item.key) ?? NO_THREADS}
                    openThreads={openThreads.get(line.item.key) ?? 0}
                    focusThreadId={focusThreadId}
                  />
                </div>
              ),
            )}
          </div>
        )}
        {changes.hasNextPage ? (
          <div className="entity-more">
            <button
              type="button"
              className="btn btn--sm"
              aria-disabled={askingMore || undefined}
              onClick={showMore}
            >
              {askingMore ? "Reading more files…" : "Show more files"}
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
            <EntityThreads
              // A write "Add all" began stays its thread's when the pane moves to a sibling.
              key={sessionId}
              sessionId={sessionId}
              entity={entity}
              threads={threads}
              comments={sessionComments}
              onShow={showThread}
            />
            <DetailsFold blocks={rest} timezone={timezone} now={ageClock.readNow()} />
          </>
        ) : null}
      </div>
      {unreadable !== undefined ? (
        <EntityNotice title={unreadable.title} detail={unreadable.detail} />
      ) : (
        <>
          <div className="changes-toolbar">
            {changes.data === undefined ? null : (
              <button
                type="button"
                className="changes-file-count"
                aria-pressed={fileListOpen}
                aria-label={`${countFiles(files.length)}, ${fileListOpen ? "hide" : "show"} the list`}
                disabled={files.length === 0}
                onClick={() => {
                  setFileListOpen(!fileListOpen);
                }}
              >
                {change === undefined || allRead
                  ? countFiles(files.length)
                  : `${String(files.length)} of ${countFiles(change.files)}`}
              </button>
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
          {looped ? (
            <p className="changes-cut" role="alert">
              The source named a page of files it had already given, so the list stops here and may
              be cut.
            </p>
          ) : allRead && lastPage.truncated ? (
            <p className="changes-cut">
              Some files are left out: the source lists no more of this change.
            </p>
          ) : null}
          {fileListOpen && files.length > 0 ? (
            <FileRows
              files={files}
              onPick={(path) => {
                // The file unfolds first, so the list is laid out with its diff before it scrolls.
                flushSync(() => {
                  setOpen(path, true);
                });
                virtual.scrollToKey(path);
              }}
            />
          ) : null}
          {unlistedCount === 0 ? null : (
            <div
              className="changes-outdated changes-unlisted"
              role="group"
              aria-label="Comments on files not listed"
            >
              <p className="changes-outdated-head">
                {unlistedCount === 1 ? "1 comment is" : `${String(unlistedCount)} comments are`}{" "}
                {allRead
                  ? "on files this change does not hold."
                  : "on files not read yet: Show more files places them."}
              </p>
              {unlistedComments.map((comment) => (
                <CommentCard
                  key={comment.id}
                  sessionId={sessionId}
                  comment={comment}
                  quoted
                  takeFocus={focusCommentId === comment.id}
                  onFocusTaken={clearFocus}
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
                  takeFocus={focusThreadId === each.thread.id}
                  onFocusTaken={clearFocus}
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

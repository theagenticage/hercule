/**
 * Review mode of the Entity surface: a change review, such as a pull
 * request, beside the thread (spec 14 §Change views on the thread surface).
 * The Entity surface loads this module with `import()` the first time a
 * change review opens, together with the diff's library and its
 * highlighter, so Reference mode never loads them.
 */
import { memo, useEffect, useEffectEvent, useRef, useState, type JSX, type ReactNode } from "react";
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
  standsForThread,
  startsFolded,
} from "@hercule/client-core/changes";
import type {
  EntityChanges,
  FileDiff,
  ReviewComment,
  ReviewThread,
  TaskLinkedEntity,
} from "@hercule/contract";
import { ChangeCounts } from "../changes/change-counts";
import { FileListToggle, LookControls, countFiles } from "../changes/changes-toolbar";
import { CommentCard } from "../changes/comment-card";
import { DiffFileCard, type AnchorLines, type FileThread } from "../changes/diff-file-card";
import type { DiffLook } from "../changes/diff-view";
import { DIFF_TOKENS } from "../changes/diff-view";
import { FileRows } from "../changes/file-rows";
import { ReviewThreadCard } from "../changes/review-thread-card";
import { useDiffLayout } from "../changes/use-diff-layout";
import { CHANGES_SCROLLER_ATTRIBUTE, useNearViewport } from "../changes/use-file-diffs";
import { takeReviewCommentReveal, useWantedReviewComment } from "../review/reveal-comment";
import { useReviewComments } from "../review/use-review-comments";
import { useDocumentVisible } from "../use-document-visible";
import { EntityHead, EntityNotice } from "./entity-head";
import { ChecksFold, DetailsFold } from "./entity-folds";
import {
  entityBlocksQuery,
  entityChangesQuery,
  entityReviewThreadsQuery,
  readSourceAgain,
} from "./entity-queries";
import { EntityThreads } from "./entity-threads";
import { useDisplayTimezone } from "./use-display-timezone";
import { useEntityPush } from "./use-entity-push";

export { preloadDiffHighlighter } from "../changes/diff-view";

/** What a file with no comment holds, one list for all. */
const NO_COMMENTS: readonly ReviewComment[] = [];

/** What a file with no review thread holds, one list for all. */
const NO_THREADS: readonly FileThread[] = [];

/** A line of words between the toolbar and the files. */
const NOTE = "mx-4 mb-2 shrink-0 text-meta";

/**
 * The card the surface brings into view and focuses: a comment's or a
 * thread's, by its key (`comment:<id>` or `thread:<id>`), and its file when
 * the list holds it. A card on a file the pages read so far do not list is
 * in the strip above the files.
 */
interface CardFocus {
  readonly key: string;
  readonly path: string | undefined;
}

/** Returns the element of the file at `path` in `scroller`'s list, if it is drawn. */
const findFileSection = (scroller: HTMLElement, path: string): HTMLElement | undefined =>
  [...scroller.querySelectorAll<HTMLElement>("[data-file-path]")].find(
    (section) => section.dataset.filePath === path,
  );

/**
 * Renders Review mode for `entity`, beside the thread `sessionId`:
 *
 * - the head, from what Hercule stores of it, with the change's branches,
 *   commits, files and lines once its blocks are read; then, in this order,
 *   the compact Checks, naming every check not passing; the Review Threads
 *   (`EntityThreads`), whose rows show each thread's card in the diff; and
 *   the description, folded;
 * - one quiet toolbar: "N files", which shows and hides the list of the
 *   files read so far, stacked or split (the user's `ui.diff.layout`), and
 *   wrap. There is no Viewed and no whitespace toggle: an entity's file has
 *   no revision to keep a mark by, and the source gives one diff;
 * - the change's files (`externalEntity.readChanges`), a page at a time,
 *   each drawn by the Changes surface's file card once it comes near the
 *   screen (`EntityFile`). A file over 400 changed lines, a lockfile and a
 *   generated file start folded. When the change's base or head moves
 *   between two pages, the files are read again from the first page. "Show
 *   more files" stays while the source names a next page, even after a page
 *   that listed no file, and a source that names a page it already gave
 *   stops the list there, which says it may be cut;
 * - its review threads (`externalEntity.readReviewThreads`), each placed on
 *   its file's diff by the lines its hunk ends with, the resolved ones
 *   folded, those whose lines are gone in the file's outdated strip, and
 *   those on a file not listed in the strip above the files. A thread
 *   already in a message shows that, never a second card;
 * - the thread's own comments on the change's diff; the "+" in the gutter
 *   and a drag over line numbers write one (`entityDiff`).
 *
 * A composer chip of a comment on this change shows its card: the card of
 * the thread it quotes, in the file the thread is on now, or its own, in its
 * file's diff when the list holds the file, else in the strip above.
 *
 * It reads the blocks, the first page of files and the threads when the tab
 * opens, and again on Refresh and when a push names the thing, never on a
 * timer; a first read still on its way then is waited for and followed by
 * another (`readSourceAgain`). A read of the files again and "Show more
 * files" run one after the other, never cancelling each other. A thing no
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
  const { client } = useRouteContext({ from: "/_shell" });
  const queryClient = useQueryClient();
  const visible = useDocumentVisible();
  const timezone = useDisplayTimezone();
  const scrollerRef = useRef<HTMLDivElement>(null);
  const unreadable = explainUnreadableEntity(entity);
  const readable = unreadable === undefined;

  const blocksQuery = entityBlocksQuery(client, entity.id);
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
  // A file is drawn once near the screen in the version of the change it was listed in.
  const version = firstPage === undefined ? "" : `${firstPage.base}:${firstPage.head}`;
  const looped =
    lastPage !== undefined && isRepeatedCursor(lastPage.nextCursor, changes.data?.pageParams ?? []);
  const allRead = lastPage !== undefined && !changes.hasNextPage;

  // A read of the files again and a read of the next page share one query, and either would
  // cancel the other: they run one after the other, in the order they were asked for. A
  // read again after "Show more files" reads every page it gave; "Show more files" after a
  // read again pages on from what that read gave. Work still queued when the tab closes, or
  // the thing can no longer be read, is dropped when its turn comes: it reads nothing.
  const changesWork = useRef<Promise<void>>(Promise.resolve());
  const workable = useRef(false);
  useEffect(() => {
    workable.current = readable;
    return () => {
      workable.current = false;
    };
  }, [readable]);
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
  // "Refreshing" shows from a Refresh (or a push) until its reads settle, never for the
  // threads' own poll or "Show more files", which also set `isRefetching`.
  const [refreshing, setRefreshing] = useState(false);
  const refresh = (): void => {
    setRefreshing(true);
    void Promise.all([
      readSourceAgain(queryClient, blocksQuery.queryKey),
      readSourceAgain(queryClient, threadsQuery.queryKey),
      queueChangesWork(() => readSourceAgain(queryClient, changesQuery.queryKey)),
    ]).then(() => {
      setRefreshing(false);
    });
  };
  useEntityPush(readable ? [entity.id] : [], refresh);

  const sessionComments = useReviewComments(sessionId);
  const threads = threadRead.data?.threads ?? [];
  const fileThreads: FileThread[] = threads.map((thread) => ({
    entity,
    thread,
    comment: findThreadComment(sessionComments, entity.id, thread),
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

  /** Scrolls the list so the file at `path` starts at its top. */
  const scrollToFile = (path: string): void => {
    const scroller = scrollerRef.current;
    if (scroller !== null) findFileSection(scroller, path)?.scrollIntoView({ block: "start" });
  };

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
  const scrollToRevealed = useEffectEvent((path: string) => {
    scrollToFile(path);
  });
  useEffect(() => {
    // Scrolled once the file is unfolded, so it comes near the screen and its diff is drawn,
    // and its card is drawn to take the focus. A card already drawn brings itself into view
    // on the next frame, after this scroll (focus-card.ts).
    if (revealed !== undefined) scrollToRevealed(revealed.path);
  }, [revealed]);
  /** Shows `thread`'s card, from its row in the Review Threads. */
  const showThread = (thread: ReviewThread): void => {
    reveal(`thread:${thread.id}`, thread.path);
  };

  // A chip asked to show one of the thread's comments on this change: once the first page
  // and the threads have answered, its card is shown, once per press, and the press is
  // taken. A comment that stands for a thread shown here (`standsForThread`) is shown by
  // its thread's card, whichever comment that card offers to send.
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
    const live = threads.find((thread) => standsForThread(wantedComment, entity.id, thread));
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
        <code className="font-mono text-fine text-ink">{change.from}</code> into{" "}
        <code className="font-mono text-fine text-ink">{change.to}</code>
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
          <p className="text-meta text-muted">The pages read so far list no file.</p>
        ) : (
          files.map((file) => (
            <EntityFile
              key={file.path}
              entityId={entity.id}
              version={version}
              file={file}
              open={isOpen(file)}
              look={look}
              onSetOpen={setOpen}
              sessionId={sessionId}
              comments={commentsByPath.get(file.path) ?? NO_COMMENTS}
              threads={threadsByPath.get(file.path) ?? NO_THREADS}
              openThreads={openThreads.get(file.path) ?? 0}
              focusCommentId={focusCommentId}
              focusThreadId={focusThreadId}
              onCardFocused={clearFocus}
            />
          ))
        )}
        {changes.hasNextPage ? (
          <div className="flex justify-center pt-1 pb-2">
            <button
              type="button"
              aria-disabled={askingMore || undefined}
              onClick={showMore}
              className="h-7 cursor-pointer rounded-control border border-line bg-raised px-3 text-meta text-ink hover:bg-line-soft aria-disabled:cursor-default aria-disabled:text-muted focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-live"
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
    <div style={DIFF_TOKENS} className="flex min-h-0 flex-1 flex-col">
      {/* The head and its folds stay above the files, which scroll on their own; an unfolded
          description scrolls inside the head past half the pane. */}
      <div className="flex max-h-[50%] shrink-0 flex-col gap-1.5 overflow-y-auto px-4 pb-3">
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
            <DetailsFold blocks={rest} timezone={timezone} now={new Date()} />
          </>
        ) : null}
      </div>
      {unreadable !== undefined ? (
        <EntityNotice title={unreadable.title} detail={unreadable.detail} />
      ) : (
        <>
          <div
            role="toolbar"
            aria-label="Files"
            className="flex min-h-8 shrink-0 items-center gap-1.5 px-4 pb-2 text-meta"
          >
            {changes.data === undefined ? null : (
              <FileListToggle
                files={files.length}
                label={
                  change === undefined || allRead
                    ? countFiles(files.length)
                    : `${String(files.length)} of ${countFiles(change.files)}`
                }
                open={fileListOpen}
                onToggle={() => {
                  setFileListOpen(!fileListOpen);
                }}
              />
            )}
            <span className="flex-1" />
            <LookControls
              layout={layout}
              wrap={wrap}
              onPickLayout={pickLayout}
              onToggleWrap={() => {
                setWrap(!wrap);
              }}
            />
          </div>
          {failures.map((failure) => (
            <p key={failure} role="alert" className={`${NOTE} text-fail`}>
              Could not read {failure}
            </p>
          ))}
          {threadRead.data?.truncated === true ? (
            <p className={`${NOTE} text-muted`}>
              Shows the newest {threadRead.data.threads.length} review threads; the source holds
              more.
            </p>
          ) : null}
          {looped ? (
            <p role="alert" className={`${NOTE} text-muted`}>
              The source named a page of files it had already given, so the list stops here and may
              be cut.
            </p>
          ) : allRead && lastPage.truncated ? (
            <p className={`${NOTE} text-muted`}>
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
                scrollToFile(path);
              }}
            />
          ) : null}
          {unlistedCount === 0 ? null : (
            <div
              role="group"
              aria-label="Comments on files not listed"
              className="mx-4 mb-2 max-h-[40%] shrink-0 overflow-y-auto rounded-card border border-line-soft pt-1.5 pb-0.5"
            >
              <p className="mx-3.5 mt-1 mb-0.5 text-meta text-muted">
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
            // A scroller the keyboard can reach, so the arrows work from the start.
            role="region"
            tabIndex={0}
            aria-label="The change's diffs"
            className="min-h-0 flex-1 overflow-y-auto px-4 pb-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live"
            {...{ [CHANGES_SCROLLER_ATTRIBUTE]: "" }}
          >
            {body}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * One file of the change of the entity `entityId`, `file` as its source
 * listed it with its patch, drawn by `DiffFileCard`. The page holds every
 * listed file's diff, but its diff is drawn only once the file has come near
 * the visible part of the list in the change's `version`, so a page of 100
 * files draws only the diffs the user scrolls towards; until then the file
 * keeps about the room its diff takes. A comment written on it points at
 * the entity's diff (`entityDiff`). It draws again only when its own props
 * change.
 */
const EntityFile = memo(function EntityFile({
  entityId,
  version,
  file,
  open,
  look,
  onSetOpen,
  sessionId,
  comments,
  threads,
  openThreads,
  focusCommentId,
  focusThreadId,
  onCardFocused,
}: {
  readonly entityId: string;
  readonly version: string;
  readonly file: FileDiff & { readonly head: EntityChanges["head"] };
  readonly open: boolean;
  readonly look: DiffLook;
  readonly onSetOpen: (path: string, open: boolean) => void;
  readonly sessionId: string;
  readonly comments: readonly ReviewComment[];
  readonly threads: readonly FileThread[];
  readonly openThreads: number;
  readonly focusCommentId: string | undefined;
  readonly focusThreadId: string | undefined;
  readonly onCardFocused: () => void;
}): JSX.Element {
  const sectionRef = useRef<HTMLElement>(null);
  const near = useNearViewport(sectionRef, version);
  return (
    <DiffFileCard
      sectionRef={sectionRef}
      file={file}
      diff={near ? file : undefined}
      failure={undefined}
      notCurrent={undefined}
      open={open}
      look={look}
      takeFocus={false}
      viewed={undefined}
      onSetOpen={onSetOpen}
      onFocusTaken={onCardFocused}
      sessionId={sessionId}
      comments={comments}
      canComment
      anchorFor={(lines: AnchorLines) => ({
        kind: "entityDiff",
        entityId,
        commit: file.head,
        ...lines,
      })}
      focusCommentId={focusCommentId}
      onCommentFocused={onCardFocused}
      threads={threads}
      openThreads={openThreads}
      focusThreadId={focusThreadId}
    />
  );
});

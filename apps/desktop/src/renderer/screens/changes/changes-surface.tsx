/**
 * The Changes surface: one checkout's diff in the thread's side pane (spec
 * 17 §Change views). The side pane loads this module with `import()` the
 * first time a Changes tab opens, together with the diff's highlighter, so
 * none of it is in the first screen's chunk.
 */
import { useEffect, useEffectEvent, useRef, useState, type JSX, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useQueries, useQuery, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import {
  countOpenThreadsByPath,
  explainEntityReadFailure,
  explainMissingBranch,
  explainUnreadableChanges,
  findThreadComment,
  groupCommentsByPath,
  groupThreadsByPath,
  keyDiffScope,
  listCheckoutComments,
  listDiffScopes,
  listUnlistedComments,
  orderChangedFiles,
  orderSteppedComments,
  planInclusionToggle,
  pickObservedPaths,
  startsFolded,
  type DiffScopeChoice,
} from "@hercule/client-core/changes";
import { findCheckoutChangeReviews } from "@hercule/client-core/thread-card";
import type { ChangedFile, DiffScope, ReviewComment, TaskLinkedEntity } from "@hercule/contract";
import {
  resourcesQuery,
  runnersQuery,
  sessionQuery,
  taskLinkedEntitiesQuery,
  workspacesQuery,
} from "../../app/queries";
import { useWindowVisible } from "../../app/window-visibility";
import { takeReviewCommentReveal, useWantedReviewComment } from "../review/reveal-comment";
import { useReviewCommentActions, useReviewComments } from "../review/use-review-comments";
import { ChangesToolbar } from "./changes-toolbar";
import { CommentCard } from "./comment-card";
import {
  entityReviewThreadsQuery,
  readSourceAgain,
  workspaceChangesQuery,
  workspaceFileDiffQuery,
} from "./changes-queries";
import { DiffFile, estimateDiffRows } from "./diff-file";
import type { FileThread } from "./diff-file-card";
import { ReviewThreadCard } from "./review-thread-card";
import { useEntityPush } from "./use-entity-push";
import { readDiffKey, type DiffKeyAction } from "./diff-keys";
import { FileRows } from "./file-rows";
import { useVirtualLines } from "../use-virtual-lines";
import { useChangesRefresh } from "./use-changes-refresh";
import { useDiffLayout } from "./use-diff-layout";
import { useFileViewed } from "./use-file-viewed";
import "./changes.css";

import { DiffList } from "./diff-view";
export { preloadDiffHighlighter } from "./diff-view";

/** One file of the virtual list: its Changed File, and whether it is unfolded. */
interface FileLine {
  readonly key: string;
  readonly file: ChangedFile;
  readonly open: boolean;
}

/**
 * How many files past each edge of the view stay drawn. A file is as tall as
 * a screen or more, so 2 of them hold the scroll of a flick; the default,
 * tuned for lines of 30px, drew about 18 whole diffs and the browser spent
 * its frames on laying them out.
 */
const FILE_OVERSCAN = 2;

/**
 * Returns about how tall a file of the list is before it is measured: its
 * 36px header and the 10px under it, and its diff's rows while unfolded.
 */
const estimateFileHeight = (line: FileLine): number =>
  46 + (line.open ? estimateDiffRows(line.file) * 20 + 4 : 0);

/** What a file with no comment holds: one list for all, so a file's props stay the same. */
const NO_COMMENTS: readonly ReviewComment[] = [];

/** What a file with no outside review thread holds, one list for all. */
const NO_THREADS: readonly FileThread[] = [];

/** What a thread with no Task, or whose Task's links are not read yet, links. */
const NO_ENTITIES: readonly TaskLinkedEntity[] = [];

/** The comment whose card takes the focus once drawn, and the file it is on, if the list holds it. */
interface CommentFocus {
  readonly id: string;
  readonly path: string | undefined;
}

/** Returns the id of the Review Comment whose card holds the focus, if one does. */
const readFocusedCommentId = (): string | undefined =>
  document.activeElement?.closest<HTMLElement>("[data-comment-id]")?.dataset.commentId;

/** Returns the words the surface shows when a scope holds no change. */
const describeNoChanges = (scope: DiffScope): string =>
  scope.kind === "branch"
    ? "Nothing changed on this branch against its base."
    : scope.kind === "uncommitted"
      ? "Every change is in a commit."
      : "This commit changes no file.";

/**
 * Returns the file a key of the surface acts on, as an index into
 * `sections`, the files' elements in list order: the file holding the
 * focus, else the first file not yet scrolled past the top of `scroller`.
 * Returns -1 for an empty list.
 */
const findCurrentFile = (sections: readonly HTMLElement[], scroller: HTMLElement): number => {
  const focused = sections.findIndex((section) => section.contains(document.activeElement));
  if (focused !== -1) return focused;
  const top = scroller.getBoundingClientRect().top;
  const index = sections.findIndex((section) => section.getBoundingClientRect().bottom > top + 1);
  return index === -1 ? sections.length - 1 : index;
};

/**
 * Renders the Changes surface of the checkout `checkoutId` of the workspace
 * `workspaceId`, open beside the thread `sessionId`:
 *
 * - the toolbar (`ChangesToolbar`): the Diff Scope, "N files", the lines,
 *   the read's age when it may be behind, stacked or split (saved as
 *   `ui.diff.layout`), wrap, and Refresh;
 * - the compact file list, while "N files" shows it;
 * - each Changed File (`DiffFile`), in path order, in a virtual list: only
 *   the files in and near the view are drawn, so a list of 500 costs about
 *   what a list of 20 does, and of a drawn file only its lines in and near the
 *   view (`DiffList`), so a file of 3,000 lines costs about what a screen of
 *   them does. A file over 400 changed lines, a lockfile and a
 *   generated file start folded, and so does a file marked Viewed.
 *
 * It reads the file list when it opens and again 2 seconds after the thread
 * edits a file, and the diff of each unfolded file the list draws, and of the
 * next few files just outside what it draws, so a scroll rarely meets a file
 * whose diff is not read yet (`pickObservedPaths`). A
 * read in the background that fails never replaces what is shown: the last
 * list and diffs stay, marked as not current, and the next edit tries again.
 * Only a Refresh the user pressed shows why it failed. A workspace that is
 * gone, not ready or on an offline runner says so instead of being read.
 *
 * The margin shows the Review Comments of the thread `sessionId` on this
 * checkout's diff, each under its lines (`DiffFile`), and those on a file
 * the list no longer holds above the files. When the thread works in
 * another workspace than this tab's, it cannot comment here: the surface
 * offers no "+" and no form, and says so. A chip in the composer asks the
 * surface to show its comment (`revealReviewComment`): the surface unfolds
 * its file, scrolls to it and focuses its card.
 *
 * When the thread's Task links a change review whose head is this
 * checkout's branch (`findCheckoutChangeReviews`, the rule the Thread Card
 * promotes by), such as the branch's pull request, and some Connection can
 * read it, its open review threads are read from the source and drawn in
 * the margin too, each placed by the lines its hunk ends with, never by its
 * line number, since the working tree may be ahead of or behind the pull
 * request. Each file's header counts its open threads before its diff is
 * read. A thread already added to a message, from here or from its Review
 * tab, shows its state rather than a second card. They are read again on
 * Refresh and when a push names the pull request.
 *
 * While the focus is in the surface, the keys j and k (or ] and [) step to
 * the next and the previous file, v marks the current file Viewed, n and p
 * step to the next and the previous comment not sent yet and focus its
 * card, and a adds the focused comment to the next message or takes it
 * out.
 */
export function ChangesSurface({
  workspaceId,
  checkoutId,
  sessionId,
}: {
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly sessionId: string;
}): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const { client } = controller;
  const queryClient = useQueryClient();
  const visible = useWindowVisible();
  const scrollerRef = useRef<HTMLDivElement>(null);

  // The thread's session is in the cache before its split renders: the thread's loader reads it.
  const { workspaceId: sessionWorkspaceId, taskId } = useSuspenseQuery({
    ...sessionQuery(client, sessionId),
    select: (session) => ({ workspaceId: session.workspaceId, taskId: session.taskId }),
  }).data;
  // A comment's checkout must be in its session's workspace.
  const canComment = sessionWorkspaceId === workspaceId;
  const workspaces = useSuspenseQuery(workspacesQuery(client)).data;
  const runners = useSuspenseQuery(runnersQuery(client)).data;
  const workspace = workspaces.find((each) => each.id === workspaceId);
  const runner = runners.find((each) => each.id === workspace?.runnerId);
  const unreadable = explainUnreadableChanges(workspace, runner);
  const readable = unreadable === undefined;

  const [scope, setScope] = useState<DiffScope | undefined>(undefined);
  const defaults = useQuery({
    ...workspaceChangesQuery(client, workspaceId, checkoutId, undefined),
    enabled: readable,
    subscribed: visible,
  });
  const changes = useQuery({
    ...workspaceChangesQuery(client, workspaceId, checkoutId, scope),
    enabled: readable,
    subscribed: visible,
  });
  // A read held from before the workspace became unreadable is not drawn: the surface says why instead.
  const read = readable ? changes.data : undefined;
  const files = read === undefined ? [] : orderChangedFiles(read.files);
  const scopeKey = read === undefined ? undefined : keyDiffScope(read.scope);
  const paths = files.map((file) => file.path);

  const sessionComments = useReviewComments(sessionId);
  const comments = listCheckoutComments(sessionComments, checkoutId);
  const commentsByPath = groupCommentsByPath(comments);
  const unlisted = read === undefined ? NO_COMMENTS : listUnlistedComments(comments, paths);
  const commentActions = useReviewCommentActions(sessionId);

  // The change reviews on this checkout's branch, and their review threads, overlaid.
  const resources = useSuspenseQuery(resourcesQuery(client)).data;
  const linked =
    useQuery({
      ...taskLinkedEntitiesQuery(client, taskId ?? ""),
      enabled: taskId !== undefined,
      subscribed: visible,
    }).data ?? NO_ENTITIES;
  const checkout = workspace?.checkouts.find((each) => each.checkoutId === checkoutId);
  // A pull request no Connection can read is never read, and none of its threads shows.
  const reviews =
    checkout === undefined
      ? []
      : findCheckoutChangeReviews(linked, checkout, resources).filter(
          (entity) => entity.access === "ok",
        );
  const threadReads = useQueries({
    queries: reviews.map((entity) => entityReviewThreadsQuery(client, entity.id)),
    subscribed: visible,
  });
  const overlay: FileThread[] = reviews.flatMap((entity, index) =>
    (threadReads[index]?.data?.threads ?? []).map((thread) => ({
      entity,
      thread,
      comment: findThreadComment(sessionComments, entity.id, thread),
    })),
  );
  const openThreads = countOpenThreadsByPath(overlay.map((each) => each.thread));
  const threadsByPath = groupThreadsByPath(overlay);
  const unlistedThreads =
    read === undefined ? NO_THREADS : overlay.filter((each) => !paths.includes(each.thread.path));
  const refreshThreads = (entityId: string): void => {
    void readSourceAgain(queryClient, entityReviewThreadsQuery(client, entityId).queryKey);
  };
  useEntityPush(
    reviews.map((entity) => entity.id),
    refreshThreads,
  );

  const { layout, pickLayout, saveError } = useDiffLayout();
  const [wrap, setWrap] = useState(true);
  const look = { layout, wrap };

  const [fileListOpen, setFileListOpen] = useState(false);
  const [folds, setFolds] = useState<ReadonlyMap<string, boolean>>(new Map());
  const viewedMarks = useFileViewed({
    workspaceId,
    checkoutId,
    scopeKey,
    listReadAt: changes.dataUpdatedAt,
    workspaces,
  });
  const { isViewedAt } = viewedMarks;
  const isOpen = (file: ChangedFile): boolean =>
    folds.get(file.path) ?? !(isViewedAt(file.path, file.revision) || startsFolded(file));

  /**
   * Marks the file at `path` Viewed at `revision`, the revision of the diff
   * it shows, which folds it, or takes the mark off, which unfolds it.
   */
  const setViewed = (path: string, revision: ChangedFile["revision"], viewed: boolean): void => {
    if (scopeKey === undefined) return;
    viewedMarks.setViewed(path, revision, viewed);
    // The fold follows the mark again, whatever the user chose before.
    setFolds((current) => new Map([...current].filter(([each]) => each !== path)));
  };

  const refresh = useChangesRefresh({
    workspaceId,
    checkoutId,
    sessionId,
    scope,
    readable,
    read,
    listReadAt: changes.dataUpdatedAt,
    workspace,
  });

  const setOpen = (path: string, open: boolean): void => {
    setFolds((current) => new Map(current).set(path, open));
  };

  // The file whose header holds the focus, which the virtual list keeps drawn however far
  // the list scrolls, and the file a jump moves the focus to once it is drawn.
  const [focusedPath, setFocusedPath] = useState<string | undefined>(undefined);
  const [focusTarget, setFocusTarget] = useState<string | undefined>(undefined);
  const clearFocusTarget = (): void => {
    setFocusTarget(undefined);
  };

  // The comment whose card takes the focus once drawn: the virtual list keeps its file drawn.
  const [commentFocus, setCommentFocus] = useState<CommentFocus | undefined>(undefined);
  const clearCommentFocus = (): void => {
    setCommentFocus(undefined);
  };

  const lines = files.map((file) => ({ key: file.path, file, open: isOpen(file) }));
  const virtual = useVirtualLines({
    items: lines,
    scrollRef: scrollerRef,
    estimateSize: estimateFileHeight,
    focusedKey: focusTarget ?? commentFocus?.path ?? focusedPath ?? null,
    overscan: FILE_OVERSCAN,
  });
  // Reads the diffs just outside the drawn files, as queries observed like a drawn file's, and
  // keeps the drawn files' queries observed too: a file that moves between the two as the list
  // scrolls must never be left without an observer, which would cancel its read in flight and
  // send it again. An observer that leaves cancels its read while it is still queued. The drawn
  // files' reads queue first, because child effects run before this component's.
  useQueries({
    queries: (virtual.firstDrawnIndex === undefined || virtual.lastDrawnIndex === undefined
      ? []
      : pickObservedPaths(lines, virtual.firstDrawnIndex, virtual.lastDrawnIndex)
    ).map((path) => ({
      ...workspaceFileDiffQuery(client, workspaceId, checkoutId, scope, path, "readAhead"),
      notifyOnChangeProps: [],
    })),
    subscribed: visible,
  });

  /** Unfolds the file of `comment`, scrolls to it, and focuses the comment's card once drawn. */
  const revealComment = (comment: ReviewComment): void => {
    const { path } = comment.anchor;
    const listed = paths.includes(path);
    if (listed) setOpen(path, true);
    setCommentFocus({ id: comment.id, path: listed ? path : undefined });
  };
  const scrollToFocusedFile = useEffectEvent((path: string) => {
    virtual.scrollToKey(path);
  });
  const focusedCommentPath = commentFocus?.path;
  useEffect(() => {
    // Scrolled once the file is unfolded, so the list is laid out with its diff.
    if (focusedCommentPath !== undefined) scrollToFocusedFile(focusedCommentPath);
  }, [focusedCommentPath]);

  // A chip asked to show one of this surface's comments: once the list is read, it is shown,
  // once per press, and the press is marked as taken.
  const wanted = useWantedReviewComment();
  const wantedComment = comments.find((each) => each.id === wanted?.commentId);
  const [revealedPress, setRevealedPress] = useState<number | undefined>(undefined);
  if (
    wanted !== undefined &&
    wantedComment !== undefined &&
    read !== undefined &&
    revealedPress !== wanted.press
  ) {
    setRevealedPress(wanted.press);
    revealComment(wantedComment);
  }
  useEffect(() => {
    if (revealedPress !== undefined) takeReviewCommentReveal(revealedPress);
  }, [revealedPress]);

  /** Scrolls the list so the file at `path` starts at its top, and moves the focus to its header once drawn. */
  const showFile = (path: string): void => {
    setFocusTarget(path);
    virtual.scrollToKey(path);
  };

  /**
   * Steps to the next comment not sent yet, or the previous one: from the
   * focused card, else from the current file, whose own comments come first
   * when stepping on and last when stepping back.
   */
  const stepComment = (step: 1 | -1, currentPath: string | undefined): void => {
    const stepped = orderSteppedComments(comments, paths);
    const focusedId = readFocusedCommentId();
    const at = stepped.findIndex((comment) => comment.id === focusedId);
    let target: ReviewComment | undefined;
    if (at !== -1) {
      target = stepped[at + step];
    } else {
      const fileIndex = currentPath === undefined ? 0 : paths.indexOf(currentPath);
      const ofFile = (comment: ReviewComment): number => paths.indexOf(comment.anchor.path);
      target =
        step === 1
          ? stepped.find((comment) => ofFile(comment) >= fileIndex)
          : stepped.findLast((comment) => ofFile(comment) <= fileIndex);
    }
    if (target !== undefined) revealComment(target);
  };

  /** Adds the focused comment to the next message, or takes it out; a sent one stays as it is. */
  const toggleFocusedComment = (): void => {
    const comment = comments.find((each) => each.id === readFocusedCommentId());
    if (comment === undefined || comment.state === "sent" || commentActions.pending) return;
    commentActions.change({ comment, ...planInclusionToggle(comment) });
  };

  const actOnKey = (action: DiffKeyAction): void => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    if (action === "toggleComment") {
      toggleFocusedComment();
      return;
    }
    const sections = [...scroller.querySelectorAll<HTMLElement>("[data-file-path]")];
    const current = findCurrentFile(sections, scroller);
    if (action === "nextComment" || action === "previousComment") {
      stepComment(action === "nextComment" ? 1 : -1, sections[current]?.dataset.filePath);
      return;
    }
    if (current === -1) return;
    if (action === "toggleViewed") {
      // The checkbox knows the revision of the diff the file shows.
      sections[current]!.querySelector<HTMLInputElement>(".changes-viewed input")?.click();
      return;
    }
    const index = files.findIndex((file) => file.path === sections[current]!.dataset.filePath);
    const step = action === "nextFile" ? 1 : -1;
    showFile(files[Math.min(files.length - 1, Math.max(0, index + step))]!.path);
  };

  const pickScope = (choice: DiffScopeChoice): void => {
    const defaultKey = defaults.data === undefined ? undefined : keyDiffScope(defaults.data.scope);
    // The default scope is read under its own key, so picking it again reads nothing new.
    setScope(keyDiffScope(choice.scope) === defaultKey ? undefined : choice.scope);
  };

  const shownScopeKey =
    scope === undefined
      ? defaults.data === undefined
        ? undefined
        : keyDiffScope(defaults.data.scope)
      : keyDiffScope(scope);
  const behind = read !== undefined && (changes.isRefetchError || refresh.observedBehind);

  let body: ReactNode;
  if (unreadable !== undefined) {
    body = <ChangesNotice title="Changes cannot be read" detail={unreadable} />;
  } else if (read === undefined) {
    body = changes.isError ? (
      <ChangesNotice
        title="Could not read the changes"
        detail={readErrorMessage(changes.error)}
        alert
      />
    ) : (
      <ChangesNotice title="Reading the changes…" />
    );
  } else if (files.length === 0) {
    body = <ChangesNotice title="No changes" detail={describeNoChanges(read.scope)} />;
  } else {
    body = (
      <DiffList className="changes-files" style={{ minHeight: virtual.totalSize }}>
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
              <DiffFile
                workspaceId={workspaceId}
                checkoutId={checkoutId}
                scope={scope}
                file={line.item.file}
                listReadAt={changes.dataUpdatedAt}
                onScreen={line.onScreen}
                foldOverride={folds.get(line.item.key)}
                look={look}
                takeFocus={focusTarget === line.item.key}
                isViewedAt={isViewedAt}
                onSetOpen={setOpen}
                onToggleViewed={setViewed}
                onFocusTaken={clearFocusTarget}
                sessionId={sessionId}
                comments={commentsByPath.get(line.item.key) ?? NO_COMMENTS}
                canComment={canComment}
                focusCommentId={commentFocus?.id}
                onCommentFocused={clearCommentFocus}
                threads={threadsByPath.get(line.item.key) ?? NO_THREADS}
                openThreads={openThreads.get(line.item.key) ?? 0}
              />
            </div>
          ),
        )}
      </DiffList>
    );
  }

  return (
    <section
      className="changes"
      aria-label="Changes"
      onKeyDown={(event) => {
        const action = readDiffKey(event.nativeEvent);
        if (action === undefined) return;
        event.preventDefault();
        actOnKey(action);
      }}
    >
      <ChangesToolbar
        scopes={!readable || defaults.data === undefined ? [] : listDiffScopes(defaults.data)}
        shownScopeKey={shownScopeKey}
        scopeNote={defaults.data === undefined ? undefined : explainMissingBranch(defaults.data)}
        read={
          read === undefined
            ? undefined
            : { files: files.length, additions: read.additions, deletions: read.deletions }
        }
        fileListOpen={fileListOpen}
        look={look}
        staleSince={behind ? new Date(changes.dataUpdatedAt).toISOString() : undefined}
        refreshing={refresh.refreshing}
        refreshDisabled={!readable}
        onPickScope={pickScope}
        onToggleFileList={() => {
          setFileListOpen(!fileListOpen);
        }}
        onPickLayout={pickLayout}
        onToggleWrap={() => {
          setWrap(!wrap);
        }}
        onRefresh={() => {
          refresh.refresh();
          for (const entity of reviews) refreshThreads(entity.id);
        }}
      />
      {refresh.failure === undefined && saveError === null ? null : (
        <p className="changes-error" role="alert">
          {refresh.failure ?? `Could not save the layout: ${readErrorMessage(saveError)}`}
        </p>
      )}
      {canComment || read === undefined ? null : (
        <p className="changes-cut">Open a thread in this workspace to comment.</p>
      )}
      {reviews.map((entity, index) => {
        const threads = threadReads[index];
        if (threads?.isError !== true) return null;
        // Worded as the entity's own tab words it, with how long to wait when the source asked.
        const failure = explainEntityReadFailure(threads.error);
        return (
          <p key={entity.id} className="changes-cut" role="alert">
            The review threads of {entity.identifier}: {failure.title}. {failure.detail}
          </p>
        );
      })}
      {read?.truncated === true ? (
        <p className="changes-cut">
          Some changes are left out: a read lists at most 500 files and 100 commits.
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
            showFile(path);
          }}
        />
      ) : null}
      {unlisted.length === 0 ? null : (
        <div
          className="changes-outdated changes-unlisted"
          role="group"
          aria-label="Comments on files not in this diff"
        >
          <p className="changes-outdated-head">
            {unlisted.length === 1
              ? "1 comment is on a file this diff does not change."
              : `${String(unlisted.length)} comments are on files this diff does not change.`}
          </p>
          {unlisted.map((comment) => (
            <CommentCard
              key={comment.id}
              sessionId={sessionId}
              comment={comment}
              quoted
              takeFocus={commentFocus?.id === comment.id}
              onFocusTaken={clearCommentFocus}
            />
          ))}
        </div>
      )}
      {unlistedThreads.length === 0 ? null : (
        <div
          className="changes-outdated changes-unlisted"
          role="group"
          aria-label="Review threads on files not in this diff"
        >
          <p className="changes-outdated-head">
            {unlistedThreads.length === 1
              ? "1 review thread is on a file this diff does not change."
              : `${String(unlistedThreads.length)} review threads are on files this diff does not change.`}
          </p>
          {unlistedThreads.map((each) => (
            <ReviewThreadCard
              key={`thread:${each.thread.id}`}
              sessionId={sessionId}
              entity={each.entity}
              thread={each.thread}
              comment={each.comment}
              quoted
              takeFocus={false}
              onFocusTaken={clearCommentFocus}
            />
          ))}
        </div>
      )}
      <div
        ref={scrollerRef}
        className="changes-scroll"
        tabIndex={0}
        aria-label="Changed files' diffs"
        onFocus={(event) => {
          setFocusedPath(
            (event.target as HTMLElement).closest<HTMLElement>("[data-file-path]")?.dataset
              .filePath,
          );
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocusedPath(undefined);
        }}
      >
        {body}
      </div>
    </section>
  );
}

/** Renders what the surface shows in place of the diffs: a title and, below it, why. */
function ChangesNotice({
  title,
  detail,
  alert,
}: {
  readonly title: string;
  readonly detail?: string;
  readonly alert?: boolean;
}): JSX.Element {
  return (
    <div className="changes-notice" role={alert === true ? "alert" : undefined}>
      <b>{title}</b>
      {detail === undefined ? null : <span>{detail}</span>}
    </div>
  );
}

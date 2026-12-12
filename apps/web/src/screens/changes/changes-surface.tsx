/**
 * The Changes surface: one checkout's diff in the thread's side pane (spec
 * 14 §Change views on the thread surface). The side pane loads this module
 * with `import()` the first time a Changes tab opens, together with the
 * diff's library and its highlighter, so none of it is on the first paint.
 */
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from "react";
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
  pickObservedPaths,
  planInclusionToggle,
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
} from "../../app/screen-queries";
import { entityReviewThreadsQuery, readSourceAgain } from "../entity/entity-queries";
import { useEntityPush } from "../entity/use-entity-push";
import { takeReviewCommentReveal, useWantedReviewComment } from "../review/reveal-comment";
import { useReviewCommentActions, useReviewComments } from "../review/use-review-comments";
import { hasOpenOverlay } from "../side-pane/has-open-overlay";
import { useDocumentVisible } from "../use-document-visible";
import { useStableCallback } from "../use-stable-callback";
import { ChangesToolbar } from "./changes-toolbar";
import { workspaceChangesQuery, workspaceFileDiffQuery } from "./changes-queries";
import { CommentCard } from "./comment-card";
import { DiffFile } from "./diff-file";
import type { FileThread } from "./diff-file-card";
import { readDiffKey, type DiffKeyAction } from "./diff-keys";
import { DIFF_TOKENS } from "./diff-view";
import { FileRows } from "./file-rows";
import { ReviewThreadCard } from "./review-thread-card";
import { DiffPickContext } from "./diff-hold";
import { useChangesRefresh } from "./use-changes-refresh";
import { useDiffLayout } from "./use-diff-layout";
import { CHANGES_SCROLLER_ATTRIBUTE } from "./use-file-diffs";
import { useFilesOnScreen } from "./use-files-on-screen";
import { useFileViewed } from "./use-file-viewed";

export { preloadDiffHighlighter } from "./diff-view";

/**
 * How many files past each edge of the scroller have their diffs drawn. A
 * file is often as tall as the screen, so 2 hold the scroll of a flick.
 */
const FILE_OVERSCAN = 2;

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

/** Returns the elements of the files `scroller` lists, in list order. */
const readFileSections = (scroller: HTMLElement): HTMLElement[] => [
  ...scroller.querySelectorAll<HTMLElement>("[data-file-path]"),
];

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
 * - each Changed File (`DiffFile`), in path order. Every file's header is
 *   drawn, but only the diffs of the files on screen and `FILE_OVERSCAN`
 *   past each edge are drawn and read, at most 4 reads at a time, and the 2
 *   files after those and the 1 before are read ahead (`pickObservedPaths`).
 *   A read still waiting when its file leaves that window is not sent. The
 *   file holding the focus, an open form or the lines picked (one pick at
 *   a time) stays drawn wherever the list scrolls. A file over 400 changed lines, a lockfile and a generated file start
 *   folded, and so does a file marked Viewed.
 *
 * It reads the file list when it opens and again 2 seconds after the thread
 * edits a file, and each file's diff as the file comes near the screen. A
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
 * read it (`access` is `ok`), its open review threads are read from the
 * source and drawn in the margin too, each placed by the lines its hunk ends
 * with, never by its line number, since the working tree may be ahead of or
 * behind the pull request. Each file's header counts its open threads
 * beside the source's mark before its diff is read. A thread already added
 * to a message, from here or from its Entity tab, shows its state rather
 * than a second card. They are read again on Refresh and when a push names
 * the pull request, never on a timer.
 *
 * While the focus is in the surface, and nothing is open over the page
 * (`hasOpenOverlay`), the keys j and k (or ] and [) step to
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
  const { client } = useRouteContext({ from: "/_shell" });
  const visible = useDocumentVisible();
  const scrollerRef = useRef<HTMLDivElement>(null);

  const queryClient = useQueryClient();
  // The thread's session is in the cache before its pane renders: the thread's loader reads it.
  const { workspaceId: sessionWorkspaceId, taskId } = useSuspenseQuery({
    ...sessionQuery(client, sessionId),
    select: (session) => ({ workspaceId: session.workspaceId, taskId: session.taskId }),
  }).data;
  // A comment's checkout must be in its session's workspace.
  const canComment = sessionWorkspaceId === workspaceId;
  const workspaces = useSuspenseQuery(workspacesQuery(client)).data.items;
  const runners = useSuspenseQuery(runnersQuery(client)).data.items;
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
  const resources = useQuery({
    ...resourcesQuery(client),
    select: (page) => page.items,
  }).data;
  const linked =
    useQuery({
      ...taskLinkedEntitiesQuery(client, taskId ?? ""),
      enabled: taskId !== undefined,
      subscribed: visible,
    }).data ?? NO_ENTITIES;
  const checkout = workspace?.checkouts.find((each) => each.checkoutId === checkoutId);
  // A pull request no Connection can read is never read, and none of its threads shows.
  const reviews =
    checkout === undefined || resources === undefined
      ? NO_ENTITIES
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

  /**
   * Marks the file at `path` Viewed at `revision`, the revision of the diff
   * it shows, which folds it, or takes the mark off, which unfolds it.
   */
  // Stable, so a list read again, which gives every file a new `listReadAt`, draws no file's
  // card again whose diff and marks are the same.
  const setViewed = useStableCallback(
    (path: string, revision: ChangedFile["revision"], viewed: boolean): void => {
      if (scopeKey === undefined) return;
      viewedMarks.setViewed(path, revision, viewed);
      // The fold follows the mark again, whatever the user chose before.
      setFolds((current) => new Map([...current].filter(([each]) => each !== path)));
    },
  );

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

  // The file a jump moves the focus to, once drawn.
  const [focusTarget, setFocusTarget] = useState<string | undefined>(undefined);
  const clearFocusTarget = (): void => {
    setFocusTarget(undefined);
  };

  // The comment whose card takes the focus once drawn.
  const [commentFocus, setCommentFocus] = useState<CommentFocus | undefined>(undefined);
  const clearCommentFocus = (): void => {
    setCommentFocus(undefined);
  };

  // The file that holds the focus, whose diff stays drawn however far the list scrolls: a
  // focused element taken out of the page drops the focus to the page's body.
  const [focusedPath, setFocusedPath] = useState<string | undefined>(undefined);

  // Lines are picked in one diff at a time, which its pick keeps drawn: a pick in another diff
  // drops the one before (`DiffPickContext`).
  const dropPick = useRef<(() => void) | undefined>(undefined);
  const takePick = useCallback((drop: () => void) => {
    dropPick.current?.();
    dropPick.current = drop;
    return () => {
      if (dropPick.current === drop) dropPick.current = undefined;
    };
  }, []);

  // Only the diffs of the files on screen and `FILE_OVERSCAN` past each edge are drawn, with
  // the file holding the focus and the file of the comment to focus.
  const onScreen = useFilesOnScreen(scrollerRef, paths);
  const firstDrawn = Math.max(onScreen.first - FILE_OVERSCAN, 0);
  const lastDrawn = onScreen.last + FILE_OVERSCAN;
  const isOpen = (file: ChangedFile): boolean =>
    folds.get(file.path) ?? !(isViewedAt(file.path, file.revision) || startsFolded(file));
  // Reads the diffs just outside the drawn files, as queries observed like a drawn file's, and
  // keeps the drawn files' queries observed too: a file that moves between the two as the list
  // scrolls is never left without an observer, which would cancel its read in flight and send
  // it again. An observer that leaves cancels its read while it is still queued. The drawn
  // files' reads queue first, because child effects run before this component's.
  useQueries({
    queries: pickObservedPaths(
      files.map((file) => ({ file, open: isOpen(file) })),
      firstDrawn,
      lastDrawn,
    ).map((path) => ({
      ...workspaceFileDiffQuery(client, workspaceId, checkoutId, scope, path, "readAhead"),
      notifyOnChangeProps: [],
    })),
    subscribed: visible,
  });

  /** Scrolls the list so the file at `path` starts at its top. */
  const scrollToFile = (path: string): void => {
    const scroller = scrollerRef.current;
    if (scroller === null) return;
    readFileSections(scroller)
      .find((section) => section.dataset.filePath === path)
      ?.scrollIntoView({ block: "start" });
  };

  /** Unfolds the file of `comment`, scrolls to it, and focuses the comment's card once drawn. */
  const revealComment = (comment: ReviewComment): void => {
    const { path } = comment.anchor;
    const listed = paths.includes(path);
    if (listed) setOpen(path, true);
    setCommentFocus({ id: comment.id, path: listed ? path : undefined });
  };
  const scrollToFocusedFile = useEffectEvent((path: string) => {
    scrollToFile(path);
  });
  const focusedCommentPath = commentFocus?.path;
  useEffect(() => {
    // Scrolled once the file is unfolded, so it comes near the screen and its diff is read,
    // and its card is drawn to take the focus. A card already drawn brings itself into view
    // on the next frame, after this scroll (focus-card.ts).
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

  /** Scrolls the list so the file at `path` starts at its top, and moves the focus to its header. */
  const showFile = (path: string): void => {
    setFocusTarget(path);
    scrollToFile(path);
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
    const sections = readFileSections(scroller);
    const current = findCurrentFile(sections, scroller);
    if (action === "nextComment" || action === "previousComment") {
      stepComment(action === "nextComment" ? 1 : -1, sections[current]?.dataset.filePath);
      return;
    }
    if (current === -1) return;
    if (action === "toggleViewed") {
      // The checkbox knows the revision of the diff the file shows.
      sections[current]!.querySelector<HTMLInputElement>('header input[type="checkbox"]')?.click();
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
    body = files.map((file, index) => (
      <DiffFile
        key={file.path}
        workspaceId={workspaceId}
        checkoutId={checkoutId}
        scope={scope}
        file={file}
        drawn={
          (index >= firstDrawn && index <= lastDrawn) ||
          file.path === focusedPath ||
          file.path === commentFocus?.path
        }
        onScreen={index >= onScreen.first && index <= onScreen.last}
        listReadAt={changes.dataUpdatedAt}
        foldOverride={folds.get(file.path)}
        look={look}
        takeFocus={focusTarget === file.path}
        isViewedAt={isViewedAt}
        onSetOpen={setOpen}
        onToggleViewed={setViewed}
        onFocusTaken={clearFocusTarget}
        sessionId={sessionId}
        comments={commentsByPath.get(file.path) ?? NO_COMMENTS}
        canComment={canComment}
        focusCommentId={commentFocus?.id}
        onCommentFocused={clearCommentFocus}
        threads={threadsByPath.get(file.path) ?? NO_THREADS}
        openThreads={openThreads.get(file.path) ?? 0}
      />
    ));
  }

  const note = "mx-4 mb-2 shrink-0 text-meta";
  return (
    <section
      aria-label="Changes"
      style={DIFF_TOKENS}
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        // A key pressed in a menu or a dialog over the page, such as the scope menu, which
        // React hands to this handler through its portal, is that overlay's.
        if (hasOpenOverlay()) return;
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
        layout={layout}
        wrap={wrap}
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
        <p role="alert" className={`${note} text-fail`}>
          {refresh.failure ?? `Could not save the layout: ${readErrorMessage(saveError)}`}
        </p>
      )}
      {canComment || read === undefined ? null : (
        <p className={`${note} text-muted`}>Open a thread in this workspace to comment.</p>
      )}
      {reviews.map((entity, index) => {
        const threads = threadReads[index];
        if (threads?.isError !== true) return null;
        // Worded as the entity's own tab words it, with how long to wait when the source asked.
        const failure = explainEntityReadFailure(threads.error);
        return (
          <p key={entity.id} role="alert" className={`${note} text-fail`}>
            The review threads of {entity.identifier}: {failure.title}. {failure.detail}
          </p>
        );
      })}
      {read?.truncated === true ? (
        <p className={`${note} text-muted`}>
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
          role="group"
          aria-label="Comments on files not in this diff"
          className="mx-4 mb-2 max-h-[40%] shrink-0 overflow-y-auto rounded-card border border-line-soft pt-1.5 pb-0.5"
        >
          <p className="mx-3.5 mt-1 mb-0.5 text-meta text-muted">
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
          role="group"
          aria-label="Review threads on files not in this diff"
          className="mx-4 mb-2 max-h-[40%] shrink-0 overflow-y-auto rounded-card border border-line-soft pt-1.5 pb-0.5"
        >
          <p className="mx-3.5 mt-1 mb-0.5 text-meta text-muted">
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
        // A scroller the keyboard can reach, so the keys and the arrows work from the start.
        role="region"
        tabIndex={0}
        aria-label="Changed files' diffs"
        className="min-h-0 flex-1 overflow-y-auto px-4 pb-4 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-live"
        {...{ [CHANGES_SCROLLER_ATTRIBUTE]: "" }}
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
        <DiffPickContext value={takePick}>{body}</DiffPickContext>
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
    <div
      role={alert === true ? "alert" : undefined}
      className="mx-auto mt-[18vh] flex max-w-[320px] flex-col items-center gap-1 text-center text-meta text-muted"
    >
      <b className="text-row font-emph text-ink">{title}</b>
      {detail === undefined ? null : <span>{detail}</span>}
    </div>
  );
}

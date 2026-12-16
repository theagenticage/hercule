/**
 * One Changed File of the Changes surface: reads its diff from the checkout's
 * runner and draws it with `DiffFileCard` (spec 17 §Change views, Files).
 */
import { useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import {
  getFileDiffBatcher,
  isFileDiffBehind,
  shouldReadFileDiffAgain,
  startsFolded,
} from "@hercule/client-core/changes";
import type { ChangedFile, DiffScope, ReviewComment } from "@hercule/contract";
import { useWindowVisible } from "../../app/window-visibility";
import { isAnimationPlaying, isMotionReduced } from "../workflows/change-motion";
import { workspaceFileDiffQuery } from "./changes-queries";
import { DiffFileCard, type AnchorLines, type FileThread } from "./diff-file-card";
import type { DiffLook } from "./diff-view";

export { estimateDiffRows } from "./diff-file-card";

/**
 * Where the settling in of a file's diff stands: "waiting" for the diff to
 * arrive, "playing" from its arrival on screen until its animation ends, and
 * "settled" for good after that, or at once when it never plays.
 */
type Arrival = "waiting" | "playing" | "settled";

/**
 * Renders the Changed File `file` of the checkout `checkoutId` under
 * `scope`, as the list read at `listReadAt` (milliseconds since the epoch)
 * lists it, with `DiffFileCard`. The list draws only the files in and near
 * its view, so a drawn file that is unfolded reads its diff (the surface reads
 * those just outside); "Not current" says when the last read of it failed.
 *
 * Its Viewed mark is kept under the revision of the diff it shows
 * (`isViewedAt`, `onToggleViewed`), so a mark never stands for a newer
 * revision than the one the user saw; before its diff is read, or while it
 * is folded, the list's revision. While it shows a diff older than the list,
 * Viewed cannot be changed. It is unfolded when `foldOverride` says so, and
 * otherwise unless it is viewed or starts folded (`startsFolded`).
 *
 * A diff read before the list that says the file changed, and a read that
 * failed before the list, are read again once per list
 * (`shouldReadFileDiffAgain`), so a read that keeps failing is tried again by
 * the next list, such as the one Refresh reads, never by drawing the file
 * again. While a failed read is read again, the file shows it is reading.
 * A comment written on it points at the checkout's diff (`workspaceDiff`).
 * `threads` are the outside review threads overlaid on it, and
 * `openThreads` how many of them are open.
 */
export function DiffFile({
  workspaceId,
  checkoutId,
  scope,
  file,
  listReadAt,
  onScreen,
  foldOverride,
  look,
  takeFocus,
  isViewedAt,
  onSetOpen,
  onToggleViewed,
  onFocusTaken,
  sessionId,
  comments,
  canComment,
  focusCommentId,
  onCommentFocused,
  threads,
  openThreads,
}: {
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly scope: DiffScope | undefined;
  readonly file: ChangedFile;
  readonly listReadAt: number;
  /** Whether the file is in the list's visible part, not only drawn near it. */
  readonly onScreen: boolean;
  readonly foldOverride: boolean | undefined;
  readonly look: DiffLook;
  readonly takeFocus: boolean;
  readonly isViewedAt: (path: string, revision: ChangedFile["revision"]) => boolean;
  readonly onSetOpen: (path: string, open: boolean) => void;
  readonly onToggleViewed: (
    path: string,
    revision: ChangedFile["revision"],
    viewed: boolean,
  ) => void;
  readonly onFocusTaken: () => void;
  readonly sessionId: string;
  readonly comments: readonly ReviewComment[];
  readonly canComment: boolean;
  readonly focusCommentId: string | undefined;
  readonly onCommentFocused: () => void;
  readonly threads: readonly FileThread[];
  readonly openThreads: number;
}): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const visible = useWindowVisible();
  const query = workspaceFileDiffQuery(
    controller.client,
    workspaceId,
    checkoutId,
    scope,
    file.path,
    takeFocus ? "focused" : "drawn",
  );
  // The file may have a read already waiting to be sent, started by the read-ahead: the user
  // jumped to it, so it goes now. The query keeps that read, and asks the batcher nothing more.
  useEffect(() => {
    if (takeFocus) {
      getFileDiffBatcher(controller.client).focus({ workspaceId, checkoutId, scope }, file.path);
    }
  }, [takeFocus, controller.client, workspaceId, checkoutId, scope, file.path]);
  // The diff held, read without fetching, decides the fold, which decides whether to fetch.
  // A diff older than the list does not: the file changed since, so it is not viewed.
  const held = useQuery({ ...query, enabled: false, subscribed: visible }).data;
  const behind = held !== undefined && isFileDiffBehind(held, file, listReadAt);
  const shownRevision = held === undefined || behind ? file.revision : held.revision;
  const viewed = isViewedAt(file.path, shownRevision);
  const open = foldOverride ?? !(viewed || startsFolded(file));
  // A file the list calls binary is not read, unless a diff of it is already held.
  const reads = open && (!file.binary || held !== undefined);
  const diff = useQuery({ ...query, enabled: reads, subscribed: visible });

  // Whether this list already read the file again is taken from the query's state, not from
  // this component, so a file drawn again, which is a new component, reads nothing more.
  const readsAgain =
    reads &&
    !diff.isFetching &&
    shouldReadFileDiffAgain(held, diff.isError ? diff.errorUpdatedAt : undefined, file, listReadAt);
  useEffect(() => {
    if (readsAgain) void diff.refetch();
  }, [readsAgain, diff]);

  // The first diff to arrive while the file is on screen settles in (changes.css). A diff held
  // at mount, one that arrives off screen, and one that arrives while Reduce motion is on never
  // do, so scrolling a file in never flickers and turning motion on later plays no old arrival.
  // The arrival is kept until its animation has ended, as a workflow row keeps its change
  // (`useRowChange`).
  const sectionRef = useRef<HTMLElement>(null);
  const [arrival, setArrival] = useState<Arrival>(held === undefined ? "waiting" : "settled");
  if (arrival === "waiting" && diff.data !== undefined) {
    setArrival(onScreen && !isMotionReduced() ? "playing" : "settled");
  }
  // Folding the file draws its body anew, which must not play the arrival again.
  if (arrival === "playing" && !open) setArrival("settled");
  useLayoutEffect(() => {
    // An arrival that starts no animation is settled as soon as it is drawn, or it would play later.
    if (arrival === "playing" && !isAnimationPlaying(sectionRef.current!)) setArrival("settled");
  }, [arrival]);

  // A diff shown from before the list's revision cannot be marked as seen at it.
  const locked = open && behind;
  return (
    <DiffFileCard
      sectionRef={sectionRef}
      arriving={arrival === "playing"}
      onArrivalEnd={() => {
        if (!isAnimationPlaying(sectionRef.current!)) setArrival("settled");
      }}
      file={file}
      diff={diff.data}
      failure={diff.isError && !diff.isFetching ? readErrorMessage(diff.error) : undefined}
      notCurrent={
        diff.isRefetchError
          ? `The diff shown is from an earlier read: ${readErrorMessage(diff.error)}`
          : undefined
      }
      open={open}
      look={look}
      takeFocus={takeFocus}
      viewed={{
        checked: viewed,
        lockedBecause: locked ? "Shows an older diff of this file; it is read again." : undefined,
        onToggle: () => {
          onToggleViewed(file.path, shownRevision, !viewed);
        },
      }}
      onSetOpen={onSetOpen}
      onFocusTaken={onFocusTaken}
      sessionId={sessionId}
      comments={comments}
      canComment={canComment}
      anchorFor={(lines: AnchorLines) => ({ kind: "workspaceDiff", checkoutId, ...lines })}
      focusCommentId={focusCommentId}
      onCommentFocused={onCommentFocused}
      threads={threads}
      openThreads={openThreads}
      focusThreadId={undefined}
    />
  );
}

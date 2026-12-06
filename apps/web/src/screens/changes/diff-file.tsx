/**
 * One Changed File of the Changes surface: reads its diff from the checkout's
 * runner and draws it with `DiffFileCard`.
 */
import { memo, useEffect, useRef, type JSX } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import { isFileDiffBehind, startsFolded } from "@hercule/client-core/changes";
import type { ChangedFile, DiffScope, ReviewComment } from "@hercule/contract";
import { useDocumentVisible } from "../use-document-visible";
import { keyQueryScope, workspaceFileDiffQuery } from "./changes-queries";
import { DiffFileCard, type AnchorLines, type FileThread } from "./diff-file-card";
import type { DiffLook } from "./diff-view";
import { useNearViewport } from "./use-file-diffs";

/**
 * Renders the Changed File `file` of the checkout `checkoutId` under
 * `scope`, as the list read at `listReadAt` (milliseconds since the epoch)
 * lists it, with `DiffFileCard`. Its diff is read once the file is unfolded
 * and comes near the visible part of the list; "Not current" says when the
 * last read of it failed.
 *
 * Its Viewed mark is kept under the revision of the diff it shows
 * (`isViewedAt`, `onToggleViewed`), so a mark never stands for a newer
 * revision than the one the user saw; before its diff is read, or while it
 * is folded, the list's revision. While it shows a diff older than the list,
 * Viewed cannot be changed. It is unfolded when `foldOverride` says so, and
 * otherwise unless it is viewed or starts folded (`startsFolded`).
 *
 * It draws again only when its own props change, so a fold, a mark or a
 * comment on one file of a long list draws that file alone; its props from
 * the surface keep their identity otherwise.
 *
 * A diff read before the list that says the file changed is read again,
 * once per list (`isFileDiffBehind`). A file the list calls binary is never
 * read. A comment written on it points at the checkout's diff
 * (`workspaceDiff`). `threads` are the open review threads of the pull
 * request on the checkout's branch on this file, overlaid, and
 * `openThreads` their count.
 */
export const DiffFile = memo(function DiffFile({
  workspaceId,
  checkoutId,
  scope,
  file,
  listReadAt,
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
  const { client } = useRouteContext({ from: "/_shell" });
  const sectionRef = useRef<HTMLElement>(null);
  // Near under the scope shown: a file the user scrolled past under another scope is read
  // under this one only once it comes near again.
  const near = useNearViewport(sectionRef, keyQueryScope(scope));
  const visible = useDocumentVisible();
  const query = workspaceFileDiffQuery(client, workspaceId, checkoutId, scope, file.path, "drawn");
  // The diff held, read without fetching, decides the fold, which decides whether to fetch.
  // A diff older than the list does not: the file changed since, so it is not viewed.
  const held = useQuery({ ...query, enabled: false, subscribed: visible }).data;
  const behind = held !== undefined && isFileDiffBehind(held, file, listReadAt);
  const shownRevision = held === undefined || behind ? file.revision : held.revision;
  const viewed = isViewedAt(file.path, shownRevision);
  const open = foldOverride ?? !(viewed || startsFolded(file));
  // A file the list calls binary is not read, unless a diff of it is already held.
  const reads = open && near && (!file.binary || held !== undefined);
  const diff = useQuery({ ...query, enabled: reads, subscribed: visible });

  // Reads the diff again once per list that says the file changed, so a read that keeps
  // failing is not sent again and again; the next list tries again.
  const readAgainFor = useRef<number | null>(null);
  useEffect(() => {
    if (!reads || !behind || readAgainFor.current === listReadAt) return;
    readAgainFor.current = listReadAt;
    void diff.refetch();
  }, [reads, behind, listReadAt, diff]);

  // A diff shown from before the list's revision cannot be marked as seen at it.
  const locked = open && behind;
  return (
    <DiffFileCard
      sectionRef={sectionRef}
      file={file}
      diff={diff.data}
      failure={diff.isError ? readErrorMessage(diff.error) : undefined}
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
});

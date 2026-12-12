/**
 * One Changed File of the Changes surface: reads its diff from the checkout's
 * runner and draws it with `DiffFileCard`.
 */
import { memo, useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import {
  isFileDiffBehind,
  shouldReadFileDiffAgain,
  startsFolded,
} from "@hercule/client-core/changes";
import type { ChangedFile, DiffScope, ReviewComment } from "@hercule/contract";
import { useDocumentVisible } from "../use-document-visible";
import { useStableCallback } from "../use-stable-callback";
import { workspaceFileDiffQuery } from "./changes-queries";
import { DiffFileCard, type AnchorLines, type FileThread } from "./diff-file-card";
import { DiffHoldContext } from "./diff-hold";
import type { DiffLook } from "./diff-view";

/**
 * Where the settling in of a file's diff stands: "waiting" for the diff to
 * arrive, "playing" from its arrival on screen until its animation ends, and
 * "settled" for good after that, or at once when it never plays.
 */
type Arrival = "waiting" | "playing" | "settled";

/**
 * Checks whether a CSS animation is still playing on `element` or inside it.
 * Transitions do not count.
 */
const isAnimationPlaying = (element: Element): boolean =>
  element.getAnimations({ subtree: true }).some((animation) => animation instanceof CSSAnimation);

/**
 * Renders the Changed File `file` of the checkout `checkoutId` under
 * `scope`, as the list read at `listReadAt` (milliseconds since the epoch)
 * lists it, with `DiffFileCard`. The surface draws only the diffs of the
 * files in and near its view (`drawn`), so only an unfolded drawn file reads
 * its diff and draws it; an undrawn file draws its header and keeps its
 * body's room. A file stays drawn while a comment form in it is open or
 * lines in it are picked (`DiffHoldContext`), so the form keeps its text
 * and the pick its lines. A read still waiting when
 * the file stops being drawn, and no other part of the surface wants it, is
 * not sent. "Not current" says when the last read of it failed.
 *
 * The first diff to arrive while the file is `onScreen` fades in once
 * (styles.css). A diff held when the file is drawn, one that arrives off
 * screen, and one that arrives under Reduce motion never do, so a file
 * scrolled in never flickers.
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
 * A diff read before the list that says the file changed, and a read that
 * failed before the list, are read again once per list
 * (`shouldReadFileDiffAgain`), so a read that keeps failing is tried again by
 * the next list, such as the one Refresh reads, never by drawing the file
 * again. While a failed read is read again, the file shows it is reading. A
 * file the list calls binary is never read. A comment written on it points at the checkout's diff
 * (`workspaceDiff`). `threads` are the open review threads of the pull
 * request on the checkout's branch on this file, overlaid, and
 * `openThreads` their count.
 */
export const DiffFile = memo(function DiffFile({
  workspaceId,
  checkoutId,
  scope,
  file,
  drawn,
  onScreen,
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
  readonly drawn: boolean;
  readonly onScreen: boolean;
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
  // What keeps the file drawn: its open comment forms and its picked lines.
  const [holds, setHolds] = useState(0);
  const holdDiff = useStableCallback(() => {
    setHolds((count) => count + 1);
    return () => {
      setHolds((count) => count - 1);
    };
  });
  const shown = drawn || holds > 0;
  // An undrawn file does not observe its diff, so a read of it still waiting is not sent once
  // no part of the surface wants it. It still draws what the cache holds when it renders.
  const subscribed = useDocumentVisible() && shown;
  // A file drawn past the edge of the view reads as a read ahead does, after the files on
  // screen, so a jump draws the file it lands on first.
  const query = workspaceFileDiffQuery(
    client,
    workspaceId,
    checkoutId,
    scope,
    file.path,
    onScreen ? "drawn" : "readAhead",
  );
  // The diff held, read without fetching, decides the fold, which decides whether to fetch.
  // A diff older than the list does not: the file changed since, so it is not viewed.
  const held = useQuery({ ...query, enabled: false, subscribed }).data;
  const behind = held !== undefined && isFileDiffBehind(held, file, listReadAt);
  const shownRevision = held === undefined || behind ? file.revision : held.revision;
  const viewed = isViewedAt(file.path, shownRevision);
  const open = foldOverride ?? !(viewed || startsFolded(file));
  // A file the list calls binary is not read, unless a diff of it is already held. An undrawn
  // file stays enabled and only stops observing: drawn again, it observes again, which does not
  // send a failed read again (`retryOnMount`), where enabling it again would.
  const reads = open && (!file.binary || held !== undefined);
  const diff = useQuery({ ...query, enabled: reads, subscribed });

  // Whether this list already read the file again is taken from the query's state, not from
  // this component, so drawing the file again reads nothing more.
  const readsAgain =
    reads &&
    subscribed &&
    !diff.isFetching &&
    shouldReadFileDiffAgain(held, diff.isError ? diff.errorUpdatedAt : undefined, file, listReadAt);
  useEffect(() => {
    if (readsAgain) void diff.refetch();
  }, [readsAgain, diff]);

  // The arrival plays only for a diff that arrives while the file is drawn and on screen. A
  // diff already held when the file is drawn, read ahead or read before, just shows. Reduce
  // motion turns the animation off (styles.css), which settles it at once, so turning motion
  // on later plays no old arrival.
  const [arrival, setArrival] = useState<Arrival>(held === undefined ? "waiting" : "settled");
  const [wasShown, setWasShown] = useState(shown);
  if (wasShown !== shown) setWasShown(shown);
  if (arrival === "waiting" && diff.data !== undefined) {
    setArrival(shown && wasShown && onScreen ? "playing" : "settled");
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
    <DiffHoldContext value={holdDiff}>
      <DiffFileCard
        sectionRef={sectionRef}
        drawn={shown}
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
    </DiffHoldContext>
  );
});

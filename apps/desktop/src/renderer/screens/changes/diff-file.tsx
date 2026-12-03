/**
 * One Changed File of the Changes surface: its sticky header and, while it
 * is unfolded, its diff (spec 17 §Change views, Files).
 */
import { useEffect, useRef, type JSX } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import { startsFolded } from "@hercule/client-core/changes";
import type { ChangedFile, DiffScope } from "@hercule/contract";
import { useWindowVisible } from "../../app/window-visibility";
import { CheckIcon } from "../../icons/check";
import { ChevronDownIcon } from "../../icons/chevron-down";
import { ChevronRightIcon } from "../../icons/chevron-right";
import { ChangeCounts, ChangeMark } from "./change-counts";
import { isFileDiffBehind, workspaceFileDiffQuery } from "./changes-queries";
import { DiffView, type DiffLook } from "./diff-view";
import { useNearViewport } from "./use-file-diffs";

declare module "react" {
  interface CSSProperties {
    /** About how many rows a file's diff takes, as `estimateDiffRows` works it out. */
    "--diff-rows"?: number;
  }
}

/** The most rows a placeholder makes room for, so a huge file does not push the rest far away. */
const MAX_ESTIMATED_ROWS = 80;

/**
 * Returns about how many rows the diff of `file` takes: its changed lines
 * and a few lines of context around them, at most `MAX_ESTIMATED_ROWS`.
 */
export const estimateDiffRows = (file: ChangedFile): number =>
  Math.min(MAX_ESTIMATED_ROWS, file.additions + file.deletions + 6);

/**
 * Renders the Changed File `file` of the checkout `checkoutId` under
 * `scope`, as the list read at `listReadAt` (milliseconds since the epoch)
 * lists it:
 *
 * - its header sticks to the top of the list while its diff scrolls under
 *   it: a fold button with the change's mark and the path (`previous → path`
 *   for a rename), "Not current" when the last read of its diff failed, its
 *   lines added and removed, and the Viewed checkbox;
 * - while unfolded, its diff, read once the file comes near the visible part
 *   of the list. A binary file, a diff too large to send, a diff that holds
 *   no changed line and a read that failed each say so in words.
 *
 * Once its File Diff is read, the file draws that diff's own fields, its
 * header and whether it is binary, because a file read on its own can pair a
 * rename the list did not. Its Viewed mark is kept under the revision of the
 * diff it shows (`isViewedAt`, `onToggleViewed`), so a mark never stands for
 * a newer revision than the one the user saw; before its diff is read, or
 * while it is folded, the list's revision. While it shows a diff older than
 * the list, Viewed cannot be changed. It is unfolded when `foldOverride` says so, and otherwise
 * unless it is viewed or starts folded (`startsFolded`).
 *
 * A diff read before the list that says the file changed is read again,
 * once per list (`isFileDiffBehind`). With `takeFocus`, the fold button
 * takes the focus once it is drawn, and `onFocusTaken` is called.
 */
export function DiffFile({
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
}): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const sectionRef = useRef<HTMLElement>(null);
  const foldRef = useRef<HTMLButtonElement>(null);
  const near = useNearViewport(sectionRef);
  const visible = useWindowVisible();
  const query = workspaceFileDiffQuery(
    controller.client,
    workspaceId,
    checkoutId,
    scope,
    file.path,
  );
  // The diff held, read without fetching, decides the fold, which decides whether to fetch.
  // A diff older than the list does not: the file changed since, so it is not viewed.
  const held = useQuery({ ...query, enabled: false, subscribed: visible }).data;
  const heldBehind = held !== undefined && isFileDiffBehind(held, file, listReadAt);
  const shownRevision = held === undefined || heldBehind ? file.revision : held.revision;
  const viewed = isViewedAt(file.path, shownRevision);
  const open = foldOverride ?? !(viewed || startsFolded(file));
  // A file the list calls binary is not read, unless a diff of it is already held.
  const reads = open && near && (!file.binary || held !== undefined);
  const diff = useQuery({ ...query, enabled: reads, subscribed: visible });
  const shown = diff.data ?? file;
  const behind = heldBehind;

  // Reads the diff again once per list that says the file changed, so a read that keeps
  // failing is not sent again and again; the next list tries again.
  const readAgainFor = useRef<number | null>(null);
  useEffect(() => {
    if (!reads || !behind || readAgainFor.current === listReadAt) return;
    readAgainFor.current = listReadAt;
    void diff.refetch();
  }, [reads, behind, listReadAt, diff]);

  useEffect(() => {
    if (!takeFocus) return;
    foldRef.current!.focus({ preventScroll: true });
    onFocusTaken();
  }, [takeFocus, onFocusTaken]);

  const slash = shown.path.lastIndexOf("/");
  return (
    <section
      ref={sectionRef}
      className="changes-file"
      data-file-path={file.path}
      data-open={open ? "" : undefined}
    >
      <header className="changes-file-head">
        <button
          type="button"
          className="changes-file-fold"
          aria-expanded={open}
          ref={foldRef}
          title={shown.previousPath === null ? shown.path : `${shown.previousPath} → ${shown.path}`}
          onClick={() => {
            onSetOpen(file.path, !open);
          }}
        >
          {open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
          <ChangeMark change={shown.change} />
          <span className="changes-path">
            {shown.previousPath === null ? null : (
              <>
                <span className="changes-path-dir">{shown.previousPath}</span>
                <span className="changes-path-arrow" aria-label="renamed to">
                  →
                </span>
              </>
            )}
            <span className="changes-path-dir">{shown.path.slice(0, slash + 1)}</span>
            <span className="changes-path-name">{shown.path.slice(slash + 1)}</span>
          </span>
        </button>
        {diff.isRefetchError ? (
          <span
            className="changes-tag"
            title={`The diff shown is from an earlier read: ${readErrorMessage(diff.error)}`}
          >
            Not current
          </span>
        ) : null}
        {shown.binary ? null : (
          <ChangeCounts additions={shown.additions} deletions={shown.deletions} />
        )}
        <label className="changes-viewed">
          <span className="choice-box">
            <input
              type="checkbox"
              checked={viewed}
              // A diff shown from before the list's revision cannot be marked as seen at it.
              disabled={open && behind}
              title={
                open && behind ? "Shows an older diff of this file; it is read again." : undefined
              }
              onChange={() => {
                onToggleViewed(file.path, shownRevision, !viewed);
              }}
            />
            <CheckIcon size={12} />
          </span>
          Viewed
        </label>
      </header>
      {open ? (
        <div className="changes-file-body">
          {shown.binary || diff.data?.patchOmitted === "binary" ? (
            <p className="changes-file-note">A binary file. Its changes are not shown.</p>
          ) : diff.data?.patchOmitted === "tooLarge" ? (
            <p className="changes-file-note">This diff is too large to show here.</p>
          ) : diff.data !== undefined && diff.data.patch !== null ? (
            <DiffView
              patch={diff.data.patch}
              look={look}
              emptyNotice={
                <p className="changes-file-note">
                  {diff.data.change === "renamed"
                    ? "Renamed, with no changed lines."
                    : "No changed lines."}
                </p>
              }
            />
          ) : diff.isError ? (
            <p className="changes-file-note" role="alert">
              Could not read this diff: {readErrorMessage(diff.error)}
            </p>
          ) : (
            // Until it is read, the file keeps about the room its diff takes, so the files
            // under it stay where they will be and only the files near the screen are read.
            <p
              className="changes-file-note changes-file-reading"
              style={{ "--diff-rows": estimateDiffRows(file) }}
            >
              Reading the diff…
            </p>
          )}
        </div>
      ) : null}
    </section>
  );
}

/**
 * One Changed File of the Changes surface: its sticky header and, while it
 * is unfolded, its diff (spec 17 §Change views, Files).
 */
import { useRef, type JSX } from "react";
import { useQuery } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { readErrorMessage } from "@hercule/client-core";
import type { ChangedFile, DiffScope } from "@hercule/contract";
import { useWindowVisible } from "../../app/window-visibility";
import { CheckIcon } from "../../icons/check";
import { ChevronDownIcon } from "../../icons/chevron-down";
import { ChevronRightIcon } from "../../icons/chevron-right";
import { ChangeCounts, ChangeMark } from "./change-counts";
import { workspaceFileDiffQuery } from "./changes-queries";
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
 * `scope`:
 *
 * - its header sticks to the top of the list while its diff scrolls under
 *   it: a fold button with the change's mark and the path (`previous → path`
 *   for a rename), "Not current" when the last read of its diff failed, its
 *   lines added and removed, and the Viewed checkbox;
 * - while `open`, its diff, read once the file comes near the visible part
 *   of the list. A binary file, a diff too large to send, a diff that holds
 *   no changed line and a read that failed each say so in words.
 *
 * The header draws the File Diff's own fields once they are read, because a
 * file read on its own can pair a rename the list did not.
 */
export function DiffFile({
  workspaceId,
  checkoutId,
  scope,
  file,
  open,
  viewed,
  look,
  onToggleOpen,
  onToggleViewed,
}: {
  readonly workspaceId: string;
  readonly checkoutId: string;
  readonly scope: DiffScope | undefined;
  readonly file: ChangedFile;
  readonly open: boolean;
  readonly viewed: boolean;
  readonly look: DiffLook;
  readonly onToggleOpen: () => void;
  readonly onToggleViewed: () => void;
}): JSX.Element {
  const { controller } = useRouteContext({ from: "/_connected" });
  const sectionRef = useRef<HTMLElement>(null);
  const near = useNearViewport(sectionRef);
  const visible = useWindowVisible();
  const diff = useQuery({
    ...workspaceFileDiffQuery(controller.client, workspaceId, checkoutId, scope, file.path),
    enabled: open && near && !file.binary,
    subscribed: visible,
  });
  const drawn = diff.data ?? file;
  const slash = drawn.path.lastIndexOf("/");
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
          title={drawn.previousPath === null ? drawn.path : `${drawn.previousPath} → ${drawn.path}`}
          onClick={onToggleOpen}
        >
          {open ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
          <ChangeMark change={drawn.change} />
          <span className="changes-path">
            {drawn.previousPath === null ? null : (
              <>
                <span className="changes-path-dir">{drawn.previousPath}</span>
                <span className="changes-path-arrow" aria-label="renamed to">
                  →
                </span>
              </>
            )}
            <span className="changes-path-dir">{drawn.path.slice(0, slash + 1)}</span>
            <span className="changes-path-name">{drawn.path.slice(slash + 1)}</span>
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
        {drawn.binary ? null : (
          <ChangeCounts additions={drawn.additions} deletions={drawn.deletions} />
        )}
        <label className="changes-viewed">
          <span className="choice-box">
            <input type="checkbox" checked={viewed} onChange={onToggleViewed} />
            <CheckIcon size={12} />
          </span>
          Viewed
        </label>
      </header>
      {open ? (
        <div className="changes-file-body">
          {file.binary || diff.data?.patchOmitted === "binary" ? (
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

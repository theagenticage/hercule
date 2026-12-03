/**
 * The two pills at the end of a thread's header that its row's moves add:
 * the More menu, with Mark done or Reopen above "Archive…", and the note an
 * archived thread shows instead of More. They sit apart from
 * `thread-header.tsx` to keep that file about the tabs.
 */
import { useState, type JSX } from "react";
import {
  findArchiveBlockReason,
  formatDay,
  resolveBrowserTimezone,
  type GroupRow,
} from "@hercule/client-core";
import { useDoneMoves } from "../../app/done-moves";
import { ArchiveIcon } from "../../icons/archive";
import { CheckIcon } from "../../icons/check";
import { MoreIcon } from "../../icons/more";
import { UndoIcon } from "../../icons/undo";
import { ArchiveDialog } from "../archive-dialog";
import { usePopoverMenu } from "../use-popover-menu";
import "./menus.css";
import "./thread-header.css";

/**
 * Renders the header's More pill for the row `row` of the open thread: a
 * menu with Mark done or Reopen, then "Archive…".
 *
 * - While a Thread of the row is not done, the first entry is "Mark done",
 *   and marks exactly those Threads (`row.doneIds`). Once every Thread is
 *   done, it is "Reopen", and reopens every Thread of the row
 *   (`row.threadIds`), as the Done shelf's Reopen does. Either shows the
 *   shell's toast, with Undo, as the sidebar row's Done does.
 * - "Archive…" opens the confirmation. While a session of the row works, the
 *   entry is disabled and its tooltip says why. Confirming archives every
 *   Thread of the row and shows the shell's toast.
 */
export function ThreadMorePill({ row }: { readonly row: GroupRow }): JSX.Element {
  const { triggerProps, menuProps, buildItemProps, close } = usePopoverMenu();
  const { markDone, reopen } = useDoneMoves();
  const [confirming, setConfirming] = useState(false);
  const blockReason = findArchiveBlockReason(row);
  const marksDone = row.doneIds.length > 0;
  return (
    <span className="pill">
      <button type="button" className="icon-btn" aria-label="More" title="More" {...triggerProps}>
        <MoreIcon />
      </button>
      <div
        {...menuProps}
        popover="auto"
        role="menu"
        aria-label="More"
        className="pop popover-menu more-menu"
      >
        <button
          type="button"
          {...buildItemProps("done")}
          onClick={() => {
            close();
            if (marksDone) markDone(row.doneIds);
            else reopen(row.threadIds);
          }}
        >
          {marksDone ? <CheckIcon size={14} /> : <UndoIcon size={14} />}
          <span>{marksDone ? "Mark done" : "Reopen"}</span>
        </button>
        <button
          type="button"
          {...buildItemProps("archive", { disabled: blockReason !== null })}
          title={blockReason ?? undefined}
          onClick={() => {
            if (blockReason !== null) return;
            close();
            setConfirming(true);
          }}
        >
          <ArchiveIcon size={14} />
          <span>Archive…</span>
        </button>
      </div>
      {/* Inside the pill, which takes pointer events: the header's other children do not,
          and the dialog would inherit that. */}
      {confirming && (
        <ArchiveDialog
          plan={{ rows: [row], skippedWorking: 0, leftOver: 0 }}
          onClose={() => {
            setConfirming(false);
          }}
        />
      )}
    </span>
  );
}

/**
 * Renders the pill an archived thread shows in place of More:
 * "Archived 2 Nov", the day `archivedAt` falls on in the browser's time zone.
 */
export function ArchivedPill({ archivedAt }: { readonly archivedAt: string }): JSX.Element {
  const [timezone] = useState(resolveBrowserTimezone);
  const day = formatDay(new Date(archivedAt), timezone);
  return (
    <span className="pill">
      <span className="pill-note">
        <ArchiveIcon size={14} />
        {day === undefined ? "Archived" : `Archived ${day}`}
      </span>
    </span>
  );
}

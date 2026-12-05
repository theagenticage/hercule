/**
 * The two pills at the end of a thread's header that its row's moves add:
 * the More menu, with Mark done or Reopen above "Archive…", and the note an
 * archived thread shows instead of More. They sit apart from
 * `thread-header.tsx` to keep that file about the tabs.
 */
import { useState, type JSX } from "react";
import {
  canMarkUnread,
  findArchiveBlockReason,
  formatDay,
  isRowSnoozed,
  resolveBrowserTimezone,
  type ArchivePlan,
  type GroupRow,
} from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useDoneMoves } from "../../app/done-moves";
import { useMarkUnread } from "../../app/mark-unread";
import { useSessionPresentation } from "../../app/session-presentation";
import { useSnooze } from "../../app/snooze";
import { ArchiveIcon } from "../../icons/archive";
import { CheckIcon } from "../../icons/check";
import { EyeIcon } from "../../icons/eye";
import { MoreIcon } from "../../icons/more";
import { UndoIcon } from "../../icons/undo";
import { ArchiveDialog } from "../archive-dialog";
import { SnoozeChoices, SnoozeItem, useSnoozeView } from "../snooze-menu";
import { usePopoverMenu } from "../use-popover-menu";
import "./menus.css";
import "./thread-header.css";

/**
 * Renders the header's More pill for the row `row` of the open thread
 * `session`: a menu with Mark done or Reopen, "Mark as unread", then
 * "Snooze" or "Unsnooze", then "Archive…".
 *
 * - "Snooze" opens the choices in the same menu, while the row waits on
 *   nothing and is not done (`row.ask`, `row.doneAt`); a choice snoozes every
 *   counted session of the row (`useSnooze`). "Unsnooze" shows while the row
 *   is snoozed and ends the snooze. Closing the menu returns it to its items.
 * - "Mark as unread" marks `session`, the open thread, unread
 *   (`useMarkUnread`): the sidebar's dot shows at once and stays while the
 *   thread is open. It is left out while `canMarkUnread` is false.

 * - While a Thread of the row is not done, the first entry is "Mark done",
 *   and marks exactly those Threads (`row.doneIds`). Once every Thread is
 *   done, it is "Reopen", and reopens every Thread of the row
 *   (`row.threadIds`), as the Done shelf's Reopen does. Either shows the
 *   shell's toast, with Undo, as the sidebar row's Done does.
 * - "Archive…" opens the confirmation. While a session of the row works, the
 *   entry is disabled and its tooltip says why. Confirming archives every
 *   Thread of the row as it was when the user chose "Archive…", even when the
 *   row changes while the confirmation is open, and shows the shell's toast.
 */
export function ThreadMorePill({
  row,
  session,
}: {
  readonly row: GroupRow;
  readonly session: Session;
}): JSX.Element {
  const { triggerProps, menuProps, buildItemProps, close } = usePopoverMenu();
  const { markDone, reopen } = useDoneMoves();
  // The session as presented, so a mark that is on its way counts: the entry is not offered twice.
  const presented =
    useSessionPresentation().sessions.find((each) => each.id === session.id) ?? session;
  const markUnread = useMarkUnread(presented);
  const { snooze, unsnooze } = useSnooze(row);
  const view = useSnoozeView(menuProps.ref);
  const canSnooze = row.ask === null && row.doneAt === null;
  // The time the menu last opened at, which decides whether the row counts as snoozed.
  const [openedAt, setOpenedAt] = useState(Date.now);
  const snoozed = isRowSnoozed(row, openedAt);
  // The plan the open confirmation asks about, fixed when it opens.
  const [confirmPlan, setConfirmPlan] = useState<ArchivePlan | null>(null);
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
        onToggle={(event) => {
          menuProps.onToggle(event);
          if (event.newState === "open") setOpenedAt(Date.now());
          else view.reset();
        }}
      >
        {view.snoozing && canSnooze ? (
          <SnoozeChoices
            buildItemProps={buildItemProps}
            onBack={view.showItems}
            onPick={(until) => {
              close();
              snooze(until);
            }}
          />
        ) : (
          <>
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
            {canMarkUnread(presented) ? (
              <button
                type="button"
                {...buildItemProps("unread")}
                onClick={() => {
                  close();
                  markUnread();
                }}
              >
                <EyeIcon size={14} />
                <span>Mark as unread</span>
              </button>
            ) : null}
            {canSnooze ? (
              <SnoozeItem itemProps={buildItemProps("snooze")} onOpen={view.showChoices} />
            ) : null}
            {snoozed ? (
              <button
                type="button"
                {...buildItemProps("unsnooze")}
                onClick={() => {
                  close();
                  unsnooze();
                }}
              >
                <UndoIcon size={14} />
                <span>Unsnooze</span>
              </button>
            ) : null}
            <button
              type="button"
              {...buildItemProps("archive", { disabled: blockReason !== null })}
              title={blockReason ?? undefined}
              onClick={() => {
                if (blockReason !== null) return;
                close();
                setConfirmPlan({ rows: [row], skippedWorking: 0, leftOver: 0 });
              }}
            >
              <ArchiveIcon size={14} />
              <span>Archive…</span>
            </button>
          </>
        )}
      </div>
      {/* Inside the pill, which takes pointer events: the header's other children do not,
          and the dialog would inherit that. */}
      {confirmPlan === null ? null : (
        <ArchiveDialog
          plan={confirmPlan}
          onClose={() => {
            setConfirmPlan(null);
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

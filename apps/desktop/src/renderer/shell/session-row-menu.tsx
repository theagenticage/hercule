import { useEffect, useLayoutEffect, type JSX } from "react";
import { canMarkUnread, canSnoozeRow, isRowSnoozed, type GroupRow } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useMarkUnread } from "../app/mark-unread";
import { useSessionPresentation } from "../app/session-presentation";
import { useSnooze, useSnoozeNow } from "../app/snooze";
import { EyeIcon } from "../icons/eye";
import { PinItem } from "../screens/pin-item";
import { SnoozeChoices, SnoozeToggleItem, useSnoozeView } from "../screens/snooze-menu";
import { usePopoverMenu } from "../screens/use-popover-menu";
import "../screens/thread/menus.css";
import "./session-row-menu.css";

/** The space the menu keeps between itself and the window's edge, in CSS pixels. */
const WINDOW_MARGIN = 8;

/**
 * Renders a group row's context menu, open, at the point (`x`, `y`) in the
 * window where the user right-clicked the row `groupKey`, which opens the
 * session `sessionId`. It holds, in this order:
 *
 * - "Pin", or "Unpin" while the row is pinned (`PinItem`);
 * - "Mark as unread", while that session can be marked unread
 *   (`canMarkUnread`): it closes the menu, calls `onClose` and marks the
 *   session unread (`useMarkUnread`), so the row's dot shows at once;
 * - "Snooze", while the row waits on nothing: it opens the choices in the
 *   same menu, with a Back row, and a choice snoozes every counted session of
 *   the row (`useSnooze`);
 * - "Unsnooze", while the row is snoozed: it ends the snooze.
 *
 * A row that is done, or one that is gone, shows no menu and calls `onClose`,
 * so the request to open it ends.
 *
 * The menu is a popover, so Esc and a click outside close it; both call
 * `onClose`. If the menu would run past the window's edge, it moves in.
 */
export function SessionRowMenu({
  sessionId,
  groupKey,
  x,
  y,
  onClose,
}: {
  readonly sessionId: string;
  readonly groupKey: string;
  readonly x: number;
  readonly y: number;
  readonly onClose: () => void;
}): JSX.Element | null {
  const { sessions, groupRows } = useSessionPresentation();
  const session = sessions.find((each) => each.id === sessionId);
  const row = groupRows.find((each) => each.key === groupKey);
  // The sidebar's wake clock: a row that wakes while the menu is open stops offering Unsnooze.
  const now = useSnoozeNow(row === undefined ? [] : [row]);
  const isOffered = row !== undefined && row.doneAt === null;
  // The request to open the menu ends when the row is done: the menu would
  // otherwise come back at the old point when the row is reopened.
  useEffect(() => {
    if (!isOffered) onClose();
  }, [isOffered, onClose]);
  if (!isOffered) return null;
  return (
    <Menu
      session={session !== undefined && canMarkUnread(session) ? session : undefined}
      row={row}
      snoozed={isRowSnoozed(row, now)}
      canSnooze={canSnoozeRow(row)}
      x={x}
      y={y}
      onClose={onClose}
    />
  );
}

/** The open menu for `row`, with "Mark as unread" while `session` is given. */
function Menu({
  session,
  row,
  snoozed,
  canSnooze,
  x,
  y,
  onClose,
}: {
  readonly session: Session | undefined;
  readonly row: GroupRow;
  readonly snoozed: boolean;
  /** Whether the row still waits on nothing: the choices close back when it does not. */
  readonly canSnooze: boolean;
  readonly x: number;
  readonly y: number;
  readonly onClose: () => void;
}): JSX.Element {
  const { menuProps, buildItemProps, close } = usePopoverMenu();
  const { snooze, unsnooze } = useSnooze(row);
  const view = useSnoozeView(menuProps.ref, canSnooze && !snoozed);

  // Opens the menu where the user clicked, moved in if it would run past the
  // window's edge. The popover must be shown before its size can be measured.
  const { ref: menuRef } = menuProps;
  const { snoozing } = view;
  useLayoutEffect(() => {
    const menu = menuRef.current!;
    // The choices are not as tall as the items, or taller, so the menu is placed again.
    if (!menu.matches(":popover-open")) menu.showPopover();
    menu.style.left = `${String(x)}px`;
    menu.style.top = `${String(y)}px`;
    const { width, height } = menu.getBoundingClientRect();
    const keepInside = (at: number, size: number, windowSize: number): string =>
      `${String(Math.max(WINDOW_MARGIN, Math.min(at, windowSize - size - WINDOW_MARGIN)))}px`;
    menu.style.left = keepInside(x, width, window.innerWidth);
    menu.style.top = keepInside(y, height, window.innerHeight);
  }, [menuRef, x, y, snoozing]);

  return (
    <div
      {...menuProps}
      popover="auto"
      role="menu"
      aria-label={row.title}
      className="pop popover-menu session-menu"
      // The popover closes itself on Esc and on a click outside it.
      onToggle={(event) => {
        menuProps.onToggle(event);
        if (event.newState === "closed") onClose();
      }}
    >
      {snoozing ? (
        <SnoozeChoices
          buildItemProps={buildItemProps}
          onBack={view.showItems}
          onPick={(until) => {
            close();
            onClose();
            snooze(until);
          }}
        />
      ) : (
        <>
          <PinItem
            row={row}
            itemProps={buildItemProps("pin")}
            onPress={() => {
              close();
              onClose();
            }}
          />
          {session === undefined ? null : (
            <MarkUnreadItem
              session={session}
              itemProps={buildItemProps("mark-unread")}
              onPress={() => {
                close();
                onClose();
              }}
            />
          )}
          <SnoozeToggleItem
            snoozed={snoozed}
            canSnooze={canSnooze}
            buildItemProps={buildItemProps}
            onOpen={view.showChoices}
            onUnsnooze={() => {
              close();
              onClose();
              unsnooze();
            }}
          />
        </>
      )}
    </div>
  );
}

/** Renders "Mark as unread" for `session`: it marks it, then calls `onPress`, which closes the menu. */
function MarkUnreadItem({
  session,
  itemProps,
  onPress,
}: {
  readonly session: Session;
  readonly itemProps: ReturnType<ReturnType<typeof usePopoverMenu>["buildItemProps"]>;
  readonly onPress: () => void;
}): JSX.Element {
  const markUnread = useMarkUnread(session);
  return (
    <button
      type="button"
      {...itemProps}
      onClick={() => {
        onPress();
        markUnread();
      }}
    >
      <EyeIcon size={14} />
      <span>Mark as unread</span>
    </button>
  );
}

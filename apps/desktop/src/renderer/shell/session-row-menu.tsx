import { useEffect, useLayoutEffect, type JSX } from "react";
import { canMarkUnread } from "@hercule/client-core";
import type { Session } from "@hercule/contract";
import { useMarkUnread } from "../app/mark-unread";
import { useSessionPresentation } from "../app/session-presentation";
import { EyeIcon } from "../icons/eye";
import { usePopoverMenu } from "../screens/use-popover-menu";
import "../screens/thread/menus.css";
import "./session-row-menu.css";

/** The space the menu keeps between itself and the window's edge, in CSS pixels. */
const WINDOW_MARGIN = 8;

/**
 * Renders a group row's context menu, open, at the point (`x`, `y`) in the
 * window where the user right-clicked the row, for the session `sessionId`
 * the row opens. It holds "Mark as unread", which closes the menu, calls
 * `onClose` and marks that session unread (`useMarkUnread`), so the row's
 * dot shows at once. A session that cannot be marked unread any more, or is
 * gone, shows no menu and calls `onClose`, so the request to open it ends.
 *
 * The menu is a popover, so Esc and a click outside close it; both call
 * `onClose`. If the menu would run past the window's edge, it moves in.
 */
export function SessionRowMenu({
  sessionId,
  x,
  y,
  onClose,
}: {
  readonly sessionId: string;
  readonly x: number;
  readonly y: number;
  readonly onClose: () => void;
}): JSX.Element | null {
  const session = useSessionPresentation().sessions.find((each) => each.id === sessionId);
  const isOffered = session !== undefined && canMarkUnread(session);
  // The request to open the menu ends with its target: a session that cannot be marked unread
  // any more, or is gone, would otherwise bring the menu back at the old point when it can be again.
  useEffect(() => {
    if (!isOffered) onClose();
  }, [isOffered, onClose]);
  if (session === undefined || !isOffered) return null;
  return <Menu session={session} x={x} y={y} onClose={onClose} />;
}

/** The open menu for `session`, which can be marked unread. */
function Menu({
  session,
  x,
  y,
  onClose,
}: {
  readonly session: Session;
  readonly x: number;
  readonly y: number;
  readonly onClose: () => void;
}): JSX.Element {
  const { menuProps, buildItemProps, close } = usePopoverMenu();
  const markUnread = useMarkUnread(session);

  // Opens the menu where the user clicked, moved in if it would run past the
  // window's edge. The popover must be shown before its size can be measured.
  const { ref: menuRef } = menuProps;
  useLayoutEffect(() => {
    const menu = menuRef.current!;
    menu.showPopover();
    const { width, height } = menu.getBoundingClientRect();
    const keepInside = (at: number, size: number, windowSize: number): string =>
      `${String(Math.max(WINDOW_MARGIN, Math.min(at, windowSize - size - WINDOW_MARGIN)))}px`;
    menu.style.left = keepInside(x, width, window.innerWidth);
    menu.style.top = keepInside(y, height, window.innerHeight);
  }, [menuRef, x, y]);

  return (
    <div
      {...menuProps}
      popover="auto"
      role="menu"
      aria-label={session.title}
      className="pop popover-menu session-menu"
      // The popover closes itself on Esc and on a click outside it.
      onToggle={(event) => {
        menuProps.onToggle(event);
        if (event.newState === "closed") onClose();
      }}
    >
      <button
        type="button"
        {...buildItemProps("mark-unread")}
        onClick={() => {
          close();
          onClose();
          markUnread();
        }}
      >
        <EyeIcon size={14} />
        <span>Mark as unread</span>
      </button>
    </div>
  );
}

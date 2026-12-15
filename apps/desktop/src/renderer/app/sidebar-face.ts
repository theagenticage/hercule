import { useLayoutEffect, useSyncExternalStore } from "react";
import { useLocation } from "@tanstack/react-router";

/**
 * Which of its two faces the sidebar shows: `threads`, the user's threads
 * and assistants, or `orchestration`, the places of Hercule itself, which
 * the switch labels "Work" (spec 17 §The Hercule face).
 */
export type SidebarFace = "threads" | "orchestration";

/**
 * Returns the face the screen at `pathname` shows, or `null` when the screen
 * keeps the face that was showing.
 *
 * - A thread, the new-thread screen and an assistant's Conversation show the
 *   threads face.
 * - Work (the Overview's view of the board), the Inbox, Notifications, Workflows, a run's page,
 *   Discussions, the Wiki and Fleet (the Fleet page and a machine's pages)
 *   show the orchestration face, where their rows are. A run's page belongs
 *   to the Workflows row.
 * - The Office and Settings keep the face, because their ways in sit on both
 *   faces: the Office in the shared row, Settings at the foot. So nothing on
 *   the sidebar moves when one of them opens.
 */
export const decideScreenFace = (pathname: string): SidebarFace | null => {
  if (pathname === "/" || pathname.startsWith("/threads/") || pathname.startsWith("/assistants/")) {
    return "threads";
  }
  return pathname === "/work" ||
    pathname === "/inbox" ||
    pathname === "/notifications" ||
    pathname === "/workflows" ||
    pathname.startsWith("/workflows/") ||
    pathname.startsWith("/runs/") ||
    pathname === "/discussions" ||
    pathname.startsWith("/discussions/") ||
    pathname === "/wiki" ||
    pathname.startsWith("/wiki/") ||
    pathname === "/fleet" ||
    pathname.startsWith("/fleet/")
    ? "orchestration"
    : null;
};

let currentFace: SidebarFace = "threads";

const listeners = new Set<() => void>();

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * Shows `face` on the sidebar. The switch, View › Threads and View › Work in
 * the menu, and the palette's Show Threads and Show Work all call it, and none
 * of them leaves the screen. A hidden sidebar stays hidden.
 */
export const showSidebarFace = (face: SidebarFace): void => {
  if (face === currentFace) return;
  currentFace = face;
  for (const listener of listeners) listener();
};

/**
 * Returns the face the sidebar shows, and draws the component again when it
 * changes. The sidebar calls it once, and with it the face follows the screen:
 * each time the address changes to a screen with a face of its own, that face
 * is shown (`decideScreenFace`), before the frame paints. The whole address is
 * compared, not only the path, because a new Draft Thread opens at "/" with
 * other search parameters.
 */
export function useSidebarFace(): SidebarFace {
  const { pathname, href } = useLocation();
  useLayoutEffect(() => {
    const screenFace = decideScreenFace(pathname);
    if (screenFace !== null) showSidebarFace(screenFace);
  }, [pathname, href]);
  return useSyncExternalStore(subscribe, () => currentFace);
}

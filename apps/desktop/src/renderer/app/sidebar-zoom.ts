import { useSyncExternalStore } from "react";
import type { ProjectZoom } from "@hercule/client-core";
import { showSidebarFace } from "./sidebar-face";

let currentZoom: ProjectZoom | null = null;

const listeners = new Set<() => void>();

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/**
 * Zooms the sidebar's thread rows in on one project (`null` for the threads
 * in no project), over the user's Projects filter, or out again with `null`
 * for `zoom`. A project's tile on the rail zooms in; pressing it again, the
 * Threads tile or the strip over the list zooms out, and so does changing
 * the filter. The zoom is kept in memory only: a new window shows the filter.
 */
export const setSidebarZoom = (zoom: ProjectZoom | null): void => {
  const isSame = zoom === null ? currentZoom === null : currentZoom?.projectId === zoom.projectId;
  if (isSame) return;
  currentZoom = zoom;
  for (const listener of listeners) listener();
};

/**
 * Returns the zoom as it is now, without subscribing: for code that reads it
 * once, as the new-thread screen's project picker does when it opens.
 */
export const readSidebarZoom = (): ProjectZoom | null => currentZoom;

/** Returns the sidebar's zoom, and draws the component again when it changes. */
export function useSidebarZoom(): ProjectZoom | null {
  return useSyncExternalStore(subscribe, readSidebarZoom);
}

/**
 * Shows the Threads face as the Projects filter has it, zooming out of a
 * project. The rail's Threads tile, View › Threads in the menu and the
 * palette's Show Threads all call it, and none of them leaves the screen.
 */
export const showThreads = (): void => {
  setSidebarZoom(null);
  showSidebarFace("threads");
};

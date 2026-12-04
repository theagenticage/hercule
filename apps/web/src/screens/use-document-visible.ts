import { useSyncExternalStore } from "react";

const subscribe = (listener: () => void): (() => void) => {
  document.addEventListener("visibilitychange", listener);
  return () => {
    document.removeEventListener("visibilitychange", listener);
  };
};

const readVisible = (): boolean => document.visibilityState !== "hidden";

/**
 * Returns whether the page can be seen: false while its browser tab is in
 * the background or its window is minimized. Renders the caller again when
 * that changes, so a read that only decorates the page can rest while no one
 * sees it and resume when the page shows again.
 */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribe, readVisible);
}

/**
 * Tells the controller what the user is looking at, so the things on the
 * screen are read again at their source while it is in view
 * (`externalEntity.reportAttention`).
 */
import { useEffect, useSyncExternalStore } from "react";
import { startAttentionReports, type HerculeClient } from "@hercule/client-core";
import type { AttentionTarget } from "@hercule/contract";

/** Calls `onChange` each time the tab is hidden or shown. Returns a function that stops. */
const subscribeToVisibility = (onChange: () => void): (() => void) => {
  document.addEventListener("visibilitychange", onChange);
  return () => {
    document.removeEventListener("visibilitychange", onChange);
  };
};

/** Checks whether the tab can be seen: it is the open tab of a window that is not minimized. */
const isTabVisible = (): boolean => document.visibilityState === "visible";

/**
 * Reports attention to `target` while the tab can be seen: at once, every 45
 * seconds after that, and at once again when the tab is shown after it was
 * hidden. Reports nothing while `target` is null, the tab is hidden, or after
 * the calling component unmounts. Draws nothing and changes no state.
 */
export const useEntityAttention = (client: HerculeClient, target: AttentionTarget | null): void => {
  const isVisible = useSyncExternalStore(subscribeToVisibility, isTabVisible);
  const kind = target?.kind;
  const id = target?.id;
  useEffect(() => {
    if (!isVisible || kind === undefined || id === undefined) return undefined;
    return startAttentionReports(client, { kind, id });
  }, [client, isVisible, kind, id]);
};

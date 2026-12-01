/**
 * Tells the controller what the user is looking at, so the things on the
 * screen are read again at their source while it is in view
 * (`externalEntity.reportAttention`).
 */
import { useEffect } from "react";
import { startAttentionReports, type HerculeClient } from "@hercule/client-core";
import type { AttentionTarget } from "@hercule/contract";
import { useWindowVisible } from "./window-visibility";

/**
 * Reports attention to `target` while the window can be seen: at once, every
 * 45 seconds after that, and at once again when the window is shown after it
 * was hidden. Reports nothing while `target` is null, the window is hidden,
 * or after the calling component unmounts. Draws nothing and changes no
 * state, so a screen that calls it looks the same.
 */
export const useEntityAttention = (client: HerculeClient, target: AttentionTarget | null): void => {
  const isVisible = useWindowVisible();
  const kind = target?.kind;
  const id = target?.id;
  useEffect(() => {
    if (!isVisible || kind === undefined || id === undefined) return undefined;
    return startAttentionReports(client, { kind, id });
  }, [client, isVisible, kind, id]);
};

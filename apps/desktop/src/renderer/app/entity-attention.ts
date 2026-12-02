/**
 * Tells the controller what the user is looking at, so the things on the
 * screen are read again at their source while it is in view
 * (`externalEntity.reportAttention`).
 */
import { useEffect } from "react";
import { startAttentionReports, type HerculeClient } from "@hercule/client-core";
import type { AttentionTarget } from "@hercule/contract";

/**
 * Reports attention to `target` while the page can be seen, as
 * `startAttentionReports` does, until `target` changes or the calling
 * component unmounts. Reports nothing while `target` is null. Draws nothing
 * and changes no state, so a screen that calls it looks the same.
 */
export const useEntityAttention = (client: HerculeClient, target: AttentionTarget | null): void => {
  const kind = target?.kind;
  const id = target?.id;
  useEffect(() => {
    if (kind === undefined || id === undefined) return undefined;
    return startAttentionReports(client, { kind, id });
  }, [client, kind, id]);
};

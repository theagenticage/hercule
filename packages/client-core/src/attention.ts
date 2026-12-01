/**
 * Attention reports: how a screen tells the controller what the user is
 * looking at, so the things on it are read again at their source
 * (`externalEntity.reportAttention`).
 */
import { ATTENTION_RENEW_INTERVAL_MS, type AttentionTarget } from "@hercule/contract";
import type { HerculeClient } from "./client";

/**
 * Reports attention to `target` now, and again every 45 seconds, until the
 * returned function is called. Call it while the screen is in view, and call
 * the returned function when it leaves the view or the window is hidden.
 *
 * A report that fails is dropped without a word: it only asks for fresher
 * data, the screen already shows what is stored, and the next report asks
 * again.
 */
export const startAttentionReports = (
  client: HerculeClient,
  target: AttentionTarget,
): (() => void) => {
  const report = (): void => {
    client.externalEntity.reportAttention({ payload: { target } }).catch(() => undefined);
  };
  report();
  const timer = setInterval(report, ATTENTION_RENEW_INTERVAL_MS);
  return () => {
    clearInterval(timer);
  };
};

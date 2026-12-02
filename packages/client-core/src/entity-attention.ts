/**
 * Attention reports: how a screen tells the controller what the user is
 * looking at, so the things on it are read again at their source
 * (`externalEntity.reportAttention`).
 */
import { ATTENTION_RENEW_INTERVAL_MS, type AttentionTarget } from "@hercule/contract";
import type { HerculeClient } from "./client";

/** Whether the page can be seen, and a way to hear when that changes. */
export interface PageVisibility {
  readonly isVisible: () => boolean;
  /** Calls `onChange` each time the page is hidden or shown. Returns a function that stops. */
  readonly subscribe: (onChange: () => void) => () => void;
}

/** The part of the DOM `document` read here; client-core is typed without the DOM. */
interface VisibilityDocument {
  readonly visibilityState: string;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

/** The visibility of the page this runs in (a browser tab or an Electron window); always visible without a page. */
const pageVisibility = (): PageVisibility => {
  const page = (globalThis as { readonly document?: VisibilityDocument }).document;
  if (page === undefined) return { isVisible: () => true, subscribe: () => () => undefined };
  return {
    isVisible: () => page.visibilityState === "visible",
    subscribe: (onChange) => {
      page.addEventListener("visibilitychange", onChange);
      return () => {
        page.removeEventListener("visibilitychange", onChange);
      };
    },
  };
};

/**
 * Reports attention to `target` while the page can be seen: at once, every
 * 45 seconds after that, and at once again when the page is shown after it
 * was hidden. Reports nothing while the page is hidden, and nothing after the
 * returned function is called. `visibility` defaults to the page's own.
 *
 * A report that fails is dropped without a word: it only asks for fresher
 * data, the screen already shows what is stored, and the next report asks
 * again.
 */
export const startAttentionReports = (
  client: HerculeClient,
  target: AttentionTarget,
  visibility: PageVisibility = pageVisibility(),
): (() => void) => {
  const report = (): void => {
    client.externalEntity.reportAttention({ payload: { target } }).catch(() => undefined);
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  const follow = (): void => {
    const isVisible = visibility.isVisible();
    if (isVisible === (timer !== undefined)) return;
    clearInterval(timer);
    timer = undefined;
    if (!isVisible) return;
    report();
    timer = setInterval(report, ATTENTION_RENEW_INTERVAL_MS);
  };
  follow();
  const unsubscribe = visibility.subscribe(follow);
  return () => {
    clearInterval(timer);
    unsubscribe();
  };
};

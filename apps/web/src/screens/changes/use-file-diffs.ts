/**
 * Reads a Changed File's diff only once the file is unfolded and near the part
 * of the list on screen (spec 14 §Change views on the thread surface). A list
 * of 500 files draws 500 headers, but reads only the diffs the user scrolls
 * towards. Reads asked for together go to the controller as one request,
 * and at most 4 requests are out at a time across the app
 * (`workspaceFileDiffQuery`).
 *
 * One IntersectionObserver per scroller watches every file of its list.
 */
import { useEffect, useState, type RefObject } from "react";

/** How far outside the scroller's visible part a file counts as near: about one screen. */
const NEAR_MARGIN = "800px 0px";

/** The attribute that marks the element a Changes list scrolls in. */
export const CHANGES_SCROLLER_ATTRIBUTE = "data-changes-scroller";

/** The observer of one scroller, and what to call when each element it watches comes near. */
interface NearWatch {
  readonly observer: IntersectionObserver;
  readonly callbacks: Map<Element, () => void>;
}

const watches = new WeakMap<Element, NearWatch>();

/**
 * Calls `onNear` once, when `element` comes within `NEAR_MARGIN` of the
 * visible part of the scroller around it, and then stops watching it.
 * Returns a function that stops watching sooner.
 */
const watchNear = (element: HTMLElement, onNear: () => void): (() => void) => {
  const root = element.closest(`[${CHANGES_SCROLLER_ATTRIBUTE}]`);
  let watch = root === null ? undefined : watches.get(root);
  if (watch === undefined) {
    const callbacks = new Map<Element, () => void>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const callback = callbacks.get(entry.target);
          callbacks.delete(entry.target);
          observer.unobserve(entry.target);
          callback?.();
        }
      },
      { root, rootMargin: NEAR_MARGIN },
    );
    watch = { observer, callbacks };
    if (root !== null) watches.set(root, watch);
  }
  const { observer, callbacks } = watch;
  callbacks.set(element, onNear);
  observer.observe(element);
  return () => {
    callbacks.delete(element);
    observer.unobserve(element);
  };
};

/**
 * Returns whether the element `ref` holds has come near the visible part of
 * its Changes list since the list began to show the read keyed `readKey`,
 * such as the Diff Scope's key. Once it has, it stays near while that read
 * shows, so a diff that was read is never dropped while the user scrolls.
 * Every change of `readKey` starts it over, a return to an earlier key too:
 * a file is read under a scope only once it is near the screen there, never
 * because it once was.
 */
export function useNearViewport(ref: RefObject<HTMLElement | null>, readKey: string): boolean {
  const [latch, setLatch] = useState({ readKey, near: false });
  if (latch.readKey !== readKey) setLatch({ readKey, near: false });
  const near = latch.readKey === readKey && latch.near;
  useEffect(() => {
    if (near) return;
    return watchNear(ref.current!, () => {
      setLatch((current) => (current.readKey === readKey ? { readKey, near: true } : current));
    });
  }, [near, ref, readKey]);
  return near;
}

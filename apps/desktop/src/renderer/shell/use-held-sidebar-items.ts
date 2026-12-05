import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { holdSidebarItems, type SidebarItem } from "./sidebar-items";

/** Checks whether two lists hold the same keys in the same order. */
const hasSameKeys = (a: readonly SidebarItem[], b: readonly SidebarItem[]): boolean =>
  a.length === b.length && a.every((item, index) => item.key === b[index]?.key);

/**
 * Decides which items the sidebar's list draws, so rows do not move under the
 * user's pointer. `newest` is the list `buildSidebar` just built and `listRef`
 * is the list's `nav`.
 *
 * While the pointer is over the list, a press that began in it is still down,
 * or the keyboard focus is inside it, the list is held
 * (`holdSidebarItems`): it keeps the items and the order it had when the hold
 * began, with each item's fresh content. When none of the three is true any
 * more, the newest list is drawn at once, without motion.
 *
 * The user's own action also draws the newest list, once the action changes
 * it. The action calls the `commitNext` the hook returns before it starts.
 * Such an action can show its result late, like a Done move that waits for
 * the controller's reads to stop, so the hook waits for the first change of
 * the list's keys after the call. An action that changes no key leaves the
 * request waiting until the hold ends or another change arrives.
 *
 * Returns the list to draw and `commitNext`, which keeps its identity.
 */
export function useHeldSidebarItems(
  newest: readonly SidebarItem[],
  listRef: RefObject<HTMLElement | null>,
): { readonly items: readonly SidebarItem[]; readonly commitNext: () => void } {
  // The list drawn when the hold began, or `null` while nothing holds the list.
  const [held, setHeld] = useState<readonly SidebarItem[] | null>(null);
  // The newest list when the user acted, while its change is still awaited.
  const [commitAfter, setCommitAfter] = useState<readonly SidebarItem[] | null>(null);
  // The newest list as of the last render, and whether the list is held, for event handlers to read.
  const latest = useRef(newest);
  const isHeld = useRef(false);

  // The change the user's action made has arrived. The newest list is drawn in
  // this very render, not after it, so a row that took the focus is still
  // there when the list picks where the focus goes. The state is reset while
  // rendering, which React runs again at once, before anything is drawn.
  const isCommitting = commitAfter !== null && !hasSameKeys(commitAfter, newest);
  if (isCommitting) {
    setCommitAfter(null);
    setHeld(newest);
  }

  useLayoutEffect(() => {
    latest.current = newest;
  });

  useEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    const touching = { pointer: false, press: false, focus: false };
    let holding = false;
    const set = (name: keyof typeof touching, value: boolean): void => {
      touching[name] = value;
      const now = touching.pointer || touching.press || touching.focus;
      if (now === holding) return;
      holding = now;
      isHeld.current = now;
      setCommitAfter(null);
      setHeld(now ? latest.current : null);
    };
    const enter = (): void => {
      set("pointer", true);
    };
    const leave = (): void => {
      set("pointer", false);
    };
    const press = (): void => {
      set("press", true);
    };
    const release = (): void => {
      set("press", false);
    };
    const focusIn = (): void => {
      set("focus", true);
    };
    const focusOut = (event: FocusEvent): void => {
      if (event.relatedTarget instanceof Node && list.contains(event.relatedTarget)) return;
      // Focus that moves to nothing is either the window losing it, which
      // leaves it on the element that had it, or a click on something that
      // takes no focus, which leaves it on the page.
      queueMicrotask(() => {
        set("focus", list.contains(document.activeElement));
      });
    };
    list.addEventListener("pointerenter", enter);
    list.addEventListener("pointerleave", leave);
    list.addEventListener("pointerdown", press);
    list.addEventListener("focusin", focusIn);
    list.addEventListener("focusout", focusOut);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("dragend", release);
    return () => {
      list.removeEventListener("pointerenter", enter);
      list.removeEventListener("pointerleave", leave);
      list.removeEventListener("pointerdown", press);
      list.removeEventListener("focusin", focusIn);
      list.removeEventListener("focusout", focusOut);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("dragend", release);
    };
  }, [listRef]);

  const commitNext = useCallback(() => {
    if (isHeld.current) setCommitAfter(latest.current);
  }, []);

  return {
    items: held === null || isCommitting ? newest : holdSidebarItems(held, newest),
    commitNext,
  };
}

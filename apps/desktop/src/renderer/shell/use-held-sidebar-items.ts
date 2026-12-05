import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { holdSidebarItems, type SidebarItem } from "./sidebar-items";

/**
 * Decides which items the sidebar's list draws, so rows do not move under the
 * user's pointer. `newest` is the list `buildSidebar` just built and `listRef`
 * is the list's `nav`.
 *
 * While the pointer is over the list, a press that began in it is still down,
 * or the keyboard focus is inside it, the list keeps the order its rows had
 * when that began (`holdSidebarItems`). Nothing else is held: each row shows
 * its newest state and marks, and rows that arrive or leave do so at once, as
 * do the results of the user's own actions. When none of the three is true
 * any more, the newest list is drawn as it is, without motion. Focus holds
 * the list only while it is keyboard focus (`:focus-visible`): a click leaves
 * the focus on the row's link, and the list must not stay held for as long as
 * the user reads the thread they opened.
 */
export function useHeldSidebarItems(
  newest: readonly SidebarItem[],
  listRef: RefObject<HTMLElement | null>,
): readonly SidebarItem[] {
  // The list drawn when the hold began, or `null` while nothing holds the list.
  const [held, setHeld] = useState<readonly SidebarItem[] | null>(null);
  // The newest list as of the last render, for the event handlers to read.
  const latest = useRef(newest);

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
    // Re-read on every focus change and key press: a key press makes the
    // focus on a clicked row visible, with no focus event.
    const syncFocus = (): void => {
      const active = document.activeElement;
      set("focus", active !== null && list.contains(active) && active.matches(":focus-visible"));
    };
    const focusOut = (event: FocusEvent): void => {
      if (event.relatedTarget instanceof Node && list.contains(event.relatedTarget)) return;
      // Focus that moves to nothing is either the window losing it, which
      // leaves it on the element that had it, or a click on something that
      // takes no focus, which leaves it on the page.
      queueMicrotask(syncFocus);
    };
    list.addEventListener("pointerenter", enter);
    list.addEventListener("pointerleave", leave);
    list.addEventListener("pointerdown", press);
    list.addEventListener("focusin", syncFocus);
    list.addEventListener("keydown", syncFocus);
    list.addEventListener("focusout", focusOut);
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("dragend", release);
    return () => {
      list.removeEventListener("pointerenter", enter);
      list.removeEventListener("pointerleave", leave);
      list.removeEventListener("pointerdown", press);
      list.removeEventListener("focusin", syncFocus);
      list.removeEventListener("keydown", syncFocus);
      list.removeEventListener("focusout", focusOut);
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("dragend", release);
    };
  }, [listRef]);

  return held === null ? newest : holdSidebarItems(held, newest);
}

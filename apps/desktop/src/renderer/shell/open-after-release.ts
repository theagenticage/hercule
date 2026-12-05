import type { MouseEvent } from "react";

/** Ends the wait of the `openAfterRelease` that is waiting now, without opening; `null` when none waits. */
let stopWaiting: (() => void) | null = null;

/**
 * Calls `open`, for a `contextmenu` event, once the pointer button that raised
 * it is released. Linux and macOS raise it on the press, and a popover that
 * shows before the release is light-dismissed by it, so a menu opened in the
 * press closed at once. A keyboard's menu key or a press already released
 * (`buttons` is 0, as on Windows) opens at once.
 *
 * Only the release of that button opens. A cancelled pointer, the window losing
 * the focus, and Escape while the button is held end the wait and open nothing,
 * and so does a second `contextmenu` before the release. Nothing stays listening
 * after the wait ends, whichever way it ends.
 */
export const openAfterRelease = (event: MouseEvent<HTMLElement>, open: () => void): void => {
  stopWaiting?.();
  if (event.buttons === 0) {
    open();
    return;
  }
  const { button } = event;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    window.removeEventListener("pointerup", release, true);
    window.removeEventListener("pointercancel", stop, true);
    window.removeEventListener("blur", stop);
    window.removeEventListener("keydown", stopOnEscape, true);
    clearTimeout(timer);
    if (stopWaiting === stop) stopWaiting = null;
  };
  const stopOnEscape = (keyEvent: KeyboardEvent): void => {
    if (keyEvent.key === "Escape") stop();
  };
  const release = (pointerEvent: PointerEvent): void => {
    if (pointerEvent.button !== button) return;
    stop();
    // After the release's own dispatch, which is where the light dismiss runs.
    timer = setTimeout(open, 0);
  };
  stopWaiting = stop;
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", stop, true);
  window.addEventListener("blur", stop);
  window.addEventListener("keydown", stopOnEscape, true);
};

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
 * The wait ends with the next `pointerup`, which a mouse sends only when its last
 * button is released. It is not matched by `pointerId`: the `contextmenu` event of a
 * press does not always carry the id of the press's pointer. It opens only if that button is the one that raised the
 * menu: after a chord (right down, left down, right up, left up) the last release is
 * the left button's, and the request is dropped. A cancelled pointer, the window
 * losing the focus, and Escape end the wait and open nothing, and so does a second
 * `contextmenu`; they still do between the release and the open. Nothing stays
 * listening after the wait ends, whichever way it ends.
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
    window.removeEventListener("pointerup", release, true);
    window.removeEventListener("pointercancel", stop, true);
    if (pointerEvent.button !== button) {
      stop();
      return;
    }
    // After the release's own dispatch, which is where the light dismiss runs. The blur and
    // Escape handlers and the ownership stay until then, so they can still cancel it.
    timer = setTimeout(() => {
      stop();
      open();
    }, 0);
  };
  stopWaiting = stop;
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", stop, true);
  window.addEventListener("blur", stop);
  window.addEventListener("keydown", stopOnEscape, true);
};

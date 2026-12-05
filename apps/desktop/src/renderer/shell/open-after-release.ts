import type { MouseEvent } from "react";

/**
 * Calls `open`, for a `contextmenu` event, once the pointer button that raised
 * it is released. Linux and macOS raise it on the press, and a popover that
 * shows before the release is light-dismissed by it, so a menu opened in the
 * press closed at once. A keyboard's menu key or a press already released
 * (`buttons` is 0, as on Windows) opens at once.
 */
export const openAfterRelease = (event: MouseEvent<HTMLElement>, open: () => void): void => {
  if (event.buttons === 0) {
    open();
    return;
  }
  const release = (): void => {
    window.removeEventListener("pointerup", release, true);
    window.removeEventListener("pointercancel", release, true);
    // After the release's own dispatch, which is where the light dismiss runs.
    setTimeout(open, 0);
  };
  window.addEventListener("pointerup", release, true);
  window.addEventListener("pointercancel", release, true);
};

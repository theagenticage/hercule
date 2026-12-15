import { useEffect } from "react";

/** How many scrims are open, so the last one to close undims the room. */
let openScrims = 0;

/**
 * Dims the room the page keeps for its scrollbar while `active`, as a scrim
 * over the page does to the rest of it. The page keeps that room (see
 * `scrollbar-gutter` in the stylesheet), and a fixed backdrop cannot cover it,
 * so the stylesheet dims the root's own background, which is what shows
 * there, while `data-scrim-open` is set. Every overlay drawn over a scrim
 * calls it: the drawer, the dialogs, the pickers and the command palette.
 */
export const useScrimGutter = (active: boolean): void => {
  useEffect(() => {
    if (!active) return;
    const root = document.documentElement;
    openScrims += 1;
    root.toggleAttribute("data-scrim-open", true);
    return () => {
      openScrims -= 1;
      if (openScrims === 0) root.removeAttribute("data-scrim-open");
    };
  }, [active]);
};

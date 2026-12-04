/**
 * The shell's side-pane slot: a place to the right of the main column, full
 * window height, outside the scrolling `main`, that a screen can fill.
 *
 * The shell owns the element and knows nothing about what goes in it. A
 * screen fills it by rendering `SidePaneSlot`, which draws its children into
 * the slot through a portal. The children stay part of the screen's React
 * tree, so they read the same router and query context as the screen, and
 * they leave the slot when the screen unmounts.
 *
 * What the slot holds may cover the main column, as a maximized side pane
 * does: the slot then takes the whole width beside the sidebar, and the main
 * column stays laid out under it, so it keeps its scroll, and is inert, so
 * the keyboard cannot reach what it hides.
 *
 * It lives here rather than in `shell/`, because a screen may not import the
 * shell, and the shell and the screens both need it.
 */
import { createContext, useContext, useLayoutEffect, type JSX, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** The shell's side-pane slot and the room around it. The shell provides it. */
export interface SidePaneSlotState {
  /** The slot's element, or null until the shell has mounted it. */
  readonly element: HTMLElement | null;
  /**
   * The width the main pane and the slot share, in pixels, so a pane drawn
   * in the slot can leave the main pane room. Undefined until it is
   * measured, and in a browser that lays nothing out, such as jsdom.
   */
  readonly availableWidth: number | undefined;
  /** Makes the slot cover the main column, or gives the main column back. */
  readonly cover: (covers: boolean) => void;
}

export const SidePaneSlotContext = createContext<SidePaneSlotState>({
  element: null,
  availableWidth: undefined,
  cover: () => undefined,
});

/**
 * Renders `children` into the shell's side-pane slot, covering the main
 * column while `covers` holds. Renders nothing until the slot has mounted,
 * which is one render after the shell's first, and nothing outside a shell.
 * The main column is given back when the slot's content leaves.
 */
export function SidePaneSlot({
  covers,
  children,
}: {
  readonly covers: boolean;
  readonly children: ReactNode;
}): JSX.Element | null {
  const { element, cover } = useContext(SidePaneSlotContext);
  // Before the paint, so the main column never shows uncovered for a frame.
  useLayoutEffect(() => {
    cover(covers);
    return () => {
      cover(false);
    };
  }, [cover, covers]);
  return element === null ? null : createPortal(children, element);
}

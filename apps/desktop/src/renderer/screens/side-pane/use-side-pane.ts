/**
 * The state of a thread's side pane: whether it is open and maximized, which
 * tabs it holds, which one it shows, and how wide it is.
 *
 * The pane, the tally pill, the header's toggle and the menu's Maximize Side
 * Pane all read and change the same state from different parts of the React
 * tree, so the state lives in this module and every reader subscribes to it:
 *
 * - The layout is kept per work key (`resolveWorkKey`), in memory, for as
 *   long as the app runs. Each piece of work starts with the pane closed,
 *   and its sibling threads, and each of their pages, show the pane as the
 *   user left it there. When a thread's work key changes, such as when the
 *   thread moves to another Task, the pane shows the new work's layout; no
 *   state moves between keys. The artifact its Artifacts tab shows is kept
 *   the same way, beside the layout.
 * - The width is one value for every thread, kept in `localStorage`, because
 *   it depends on the screen rather than on the thread.
 *
 * The layout's changes and the width's limits live in `@hercule/client-core`.
 */
import { createContext, useContext, useSyncExternalStore } from "react";
import { CLOSED_SIDE_PANE, parseSidePaneWidth, type SidePaneLayout } from "@hercule/client-core";

const WIDTH_KEY = "hercule.side-pane.width";

const layouts = new Map<string, SidePaneLayout>();
const shownArtifacts = new Map<string, string>();

/**
 * Returns a set of listeners with a `subscribe` for `useSyncExternalStore`
 * and a `notify` that calls them all. The layout and the width each keep
 * their own, so a layout change never makes the width's readers read
 * `localStorage` again.
 */
const createListeners = (): {
  readonly subscribe: (listener: () => void) => () => void;
  readonly notify: () => void;
} => {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notify: () => {
      for (const listener of listeners) listener();
    },
  };
};

const layoutListeners = createListeners();
const widthListeners = createListeners();

/** Returns the layout of the side pane of the work `workKey`, closed until the user opens it. */
const readLayout = (workKey: string): SidePaneLayout => layouts.get(workKey) ?? CLOSED_SIDE_PANE;

/**
 * Returns the width stored in `localStorage`, or undefined when none is
 * stored or the storage cannot be read.
 */
const readWidth = (): number | undefined => {
  try {
    return parseSidePaneWidth(localStorage.getItem(WIDTH_KEY));
  } catch {
    return undefined;
  }
};

/**
 * Changes the layout of the side pane of the work `workKey` with `change`,
 * such as `changeSidePaneLayout(key, toggleSidePane)`, and renders its
 * readers again.
 */
export const changeSidePaneLayout = (
  workKey: string,
  change: (layout: SidePaneLayout) => SidePaneLayout,
): void => {
  const next = change(readLayout(workKey));
  // A layout back to the start holds nothing to remember, so its key is not kept.
  if (next === CLOSED_SIDE_PANE) layouts.delete(workKey);
  else layouts.set(workKey, next);
  layoutListeners.notify();
};

/**
 * Whether the caller is drawn inside a thread's split (`ThreadSplit`), the
 * one place with a side pane. The Office's thread drawer and the screen
 * shown while a thread opens draw the thread's page outside it.
 */
export const SidePaneHostContext = createContext(false);

/**
 * Whether the thread's split keeps its main pane mounted but covered, which a
 * maximized side pane does. What the main pane draws is then not on screen.
 */
export const MainPaneCoveredContext = createContext(false);

/** Returns whether the caller's main pane is covered by a maximized side pane. */
export function useIsMainPaneCovered(): boolean {
  return useContext(MainPaneCoveredContext);
}

/**
 * Returns whether the caller is drawn inside a thread's split, so it shows
 * nothing that would open a pane the screen does not have.
 */
export function useHasSidePane(): boolean {
  return useContext(SidePaneHostContext);
}

/**
 * Returns the layout of the side pane of the work `workKey`, and a function
 * that changes it, such as `changeLayout(toggleSidePane)`. Renders the caller
 * again when the layout changes.
 */
export function useSidePaneLayout(workKey: string): {
  readonly layout: SidePaneLayout;
  readonly changeLayout: (change: (layout: SidePaneLayout) => SidePaneLayout) => void;
} {
  const layout = useSyncExternalStore(layoutListeners.subscribe, () => readLayout(workKey));
  return {
    layout,
    changeLayout: (change) => {
      changeSidePaneLayout(workKey, change);
    },
  };
}

/**
 * Returns the artifact the Artifacts tab of the work `workKey` shows, or
 * undefined before one is chosen, when `selectThreadArtifacts` picks it.
 * Renders the caller again when it changes.
 */
export function usePaneArtifact(workKey: string): string | undefined {
  return useSyncExternalStore(layoutListeners.subscribe, () => shownArtifacts.get(workKey));
}

/** Shows the artifact `artifactId` in the Artifacts tab of the work `workKey`. */
export const showPaneArtifact = (workKey: string, artifactId: string): void => {
  shownArtifacts.set(workKey, artifactId);
  layoutListeners.notify();
};

/**
 * Returns the width the user last dragged the side pane to, or undefined
 * before the first drag, and a function that stores a new one. When the
 * storage refuses the new width, the pane keeps the width it had, which
 * loses nothing that matters.
 */
export function useSidePaneWidth(): readonly [number | undefined, (width: number) => void] {
  const width = useSyncExternalStore(widthListeners.subscribe, readWidth);
  return [
    width,
    (next) => {
      try {
        localStorage.setItem(WIDTH_KEY, String(next));
      } catch {
        // The storage is full or denied, so the pane keeps the width it had.
      }
      widthListeners.notify();
    },
  ];
}

/** Forgets every work's side pane layout, so each test starts with every pane closed. */
export const forgetSidePaneLayouts = (): void => {
  layouts.clear();
  shownArtifacts.clear();
  layoutListeners.notify();
};

/**
 * What the Thread Card remembers apart from the controller (spec 14 §Change
 * views on the thread surface): whether it shows where it fits inline, a
 * per-browser choice kept in `localStorage`, and whether its Linked fold is
 * open, kept per work key in memory and closed at first. The card and the
 * header's toggle read the same values from different parts of the tree, so
 * they live in this module and every reader subscribes to it.
 */
import { createContext, useSyncExternalStore } from "react";

const SHOWN_KEY = "hercule.thread-card.shown";

const listeners = new Set<() => void>();

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const notify = (): void => {
  for (const listener of listeners) listener();
};

/** The work keys whose Linked fold is open. */
const unfoldedLinked = new Set<string>();

/** Returns whether the card shows: true unless the user hid it, or the storage cannot be read. */
const readShown = (): boolean => {
  try {
    return localStorage.getItem(SHOWN_KEY) !== "false";
  } catch {
    return true;
  }
};

/**
 * Returns whether the user wants the card to show where it fits inline, and
 * a function that changes that. When the storage refuses the change, the
 * card keeps showing as it did.
 */
export function useThreadCardShown(): readonly [boolean, (shown: boolean) => void] {
  const shown = useSyncExternalStore(subscribe, readShown);
  return [
    shown,
    (next) => {
      try {
        localStorage.setItem(SHOWN_KEY, String(next));
      } catch {
        // The storage is full or denied, so the card stays as it was.
      }
      notify();
    },
  ];
}

/** Returns whether the Linked fold of the work `workKey` is open, and a function that opens or closes it. */
export function useLinkedUnfolded(workKey: string): readonly [boolean, (open: boolean) => void] {
  const open = useSyncExternalStore(subscribe, () => unfoldedLinked.has(workKey));
  return [
    open,
    (next) => {
      if (next) unfoldedLinked.add(workKey);
      else unfoldedLinked.delete(workKey);
      notify();
    },
  ];
}

/**
 * What the header's Thread Card toggle draws and does, which the thread's
 * layout decides (`ThreadCardHost`): undefined where the page draws no card,
 * as on a subagent's page.
 */
export interface ThreadCardToggle {
  /** Whether the card has no row, so there is nothing to show. */
  readonly disabled: boolean;
  readonly pressed: boolean;
  /** The floating card's id, which the toggle opens and closes as the browser's popover. */
  readonly popoverTarget: string | undefined;
  /** Shows or hides the inline card; a floating card is the browser's to toggle. */
  readonly onPress: () => void;
}

export const ThreadCardToggleContext = createContext<ThreadCardToggle | undefined>(undefined);

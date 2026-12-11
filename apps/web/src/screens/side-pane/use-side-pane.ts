/**
 * The state of a thread's side pane: whether it is open and maximized, which
 * tabs it holds, which one it shows, and how wide it is.
 *
 * The pane, the tally pill, the header's toggle and the Thread Card's rows
 * all read and change the same state, but they sit in different parts of the
 * React tree, so the state lives in browser storage and every reader
 * subscribes to it:
 *
 * - The layout is kept per work key (`resolveWorkKey`), so the sibling
 *   threads of one piece of work, and each of their pages, share one pane.
 *   The layouts are kept per browser tab, in `sessionStorage`, so a reload
 *   keeps them and two tabs can show different things. At most
 *   `MAX_KEPT_LAYOUTS` works are kept, the one changed longest ago dropped
 *   first, so a long session never fills the storage. A layout back to the
 *   start (`CLOSED_SIDE_PANE`) is not kept at all.
 * - The width is kept per browser, in `localStorage`, because it depends on
 *   the screen rather than on what the user is doing.
 *
 * The layout's changes and the width's limits live in `@hercule/client-core`.
 */
import { useSyncExternalStore } from "react";
import {
  CLOSED_SIDE_PANE,
  parseSidePaneLayout,
  parseSidePaneWidth,
  type SidePaneLayout,
} from "@hercule/client-core";

/** How many works' layouts a browser tab keeps. */
export const MAX_KEPT_LAYOUTS = 50;

/** The layouts kept, by work key, from the one changed longest ago to the latest. */
type Layouts = ReadonlyMap<string, SidePaneLayout>;

/**
 * A value kept in browser storage under one key, which every component that
 * reads it through `useSyncExternalStore` sees change at once.
 */
export interface StoredValue<T> {
  readonly read: () => T;
  readonly write: (value: T) => void;
  readonly subscribe: (listener: () => void) => () => void;
}

/**
 * Creates a `StoredValue` kept in `storage` under `key`. The stored text is
 * the single source of truth: `read` parses it again only when it changed, so
 * React sees the same value until a write. When the browser denies storage,
 * or refuses a write, the value lives in memory until a write succeeds again,
 * such as once the storage has room, or until the page reloads.
 */
export const createStoredValue = <T>(
  storage: () => Storage,
  key: string,
  parse: (raw: string | null) => T,
  serialize: (value: T) => string,
): StoredValue<T> => {
  const listeners = new Set<() => void>();
  let memory: string | null = null;
  // Once a write is refused, such as when storage is full, the value in
  // memory is the newer one, so reads keep coming from memory.
  let inMemory = false;
  let last: { readonly raw: string | null; readonly value: T } | undefined;
  const readRaw = (): string | null => {
    if (inMemory) return memory;
    try {
      return storage().getItem(key);
    } catch {
      return memory;
    }
  };
  return {
    read: () => {
      const raw = readRaw();
      if (last === undefined || last.raw !== raw) last = { raw, value: parse(raw) };
      return last.value;
    },
    write: (value) => {
      const raw = serialize(value);
      // What was written is what a read of it would parse, so it is not parsed again.
      last = { raw, value };
      try {
        storage().setItem(key, raw);
        // The storage holds the newest value again, so reads come from it again.
        memory = null;
        inMemory = false;
      } catch {
        // The value stays in memory instead; losing it on a reload is harmless.
        memory = raw;
        inMemory = true;
      }
      for (const listener of listeners) listener();
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

/**
 * Parses the stored layouts: a list of `[workKey, layout]` pairs, oldest
 * first. Anything that is not such a list reads as no layout at all, and each
 * pair that is not one is dropped, so a bad value closes a pane instead of
 * breaking the thread. Each layout is read by `parseSidePaneLayout`.
 */
const parseLayouts = (raw: string | null): Layouts => {
  let value: unknown;
  try {
    value = JSON.parse(raw ?? "[]");
  } catch {
    return new Map();
  }
  if (!Array.isArray(value)) return new Map();
  return new Map(
    value.flatMap((entry): [string, SidePaneLayout][] => {
      if (!Array.isArray(entry) || typeof entry[0] !== "string") return [];
      const layout = parseSidePaneLayout(JSON.stringify(entry[1] ?? null));
      return layout === CLOSED_SIDE_PANE ? [] : [[entry[0], layout]];
    }),
  );
};

const storedLayouts = createStoredValue(
  () => sessionStorage,
  "hercule.side-pane.works",
  parseLayouts,
  (layouts) => JSON.stringify([...layouts]),
);

const storedWidth = createStoredValue(
  () => localStorage,
  "hercule.side-pane.width",
  parseSidePaneWidth,
  String,
);

/** Returns the layout of the side pane of the work `workKey`, closed until the user opens it. */
const readLayout = (workKey: string): SidePaneLayout =>
  storedLayouts.read().get(workKey) ?? CLOSED_SIDE_PANE;

/**
 * Changes the layout of the side pane of the work `workKey` with `change`,
 * such as `changeSidePaneLayout(key, toggleSidePane)`, and renders its
 * readers again. The work becomes the latest changed, and the work changed
 * longest ago is dropped once more than `MAX_KEPT_LAYOUTS` are kept.
 */
export const changeSidePaneLayout = (
  workKey: string,
  change: (layout: SidePaneLayout) => SidePaneLayout,
): void => {
  const layouts = new Map(storedLayouts.read());
  const next = change(layouts.get(workKey) ?? CLOSED_SIDE_PANE);
  layouts.delete(workKey);
  if (next !== CLOSED_SIDE_PANE) layouts.set(workKey, next);
  for (const oldest of layouts.keys()) {
    if (layouts.size <= MAX_KEPT_LAYOUTS) break;
    layouts.delete(oldest);
  }
  storedLayouts.write(layouts);
};

/**
 * Returns the layout of the side pane of the work `workKey` in this browser
 * tab, and a function that changes it, such as `changeLayout(toggleSidePane)`.
 * Renders the caller again when the layout changes.
 */
export function useSidePaneLayout(workKey: string): {
  readonly layout: SidePaneLayout;
  readonly changeLayout: (change: (layout: SidePaneLayout) => SidePaneLayout) => void;
} {
  const layout = useSyncExternalStore(storedLayouts.subscribe, () => readLayout(workKey));
  return {
    layout,
    changeLayout: (change) => {
      changeSidePaneLayout(workKey, change);
    },
  };
}

/**
 * Returns the width the user last dragged the side pane to in this browser,
 * or undefined before the first drag, and a function that stores a new one.
 */
export function useSidePaneWidth(): readonly [number | undefined, (width: number) => void] {
  return [useSyncExternalStore(storedWidth.subscribe, storedWidth.read), storedWidth.write];
}

/**
 * Loads the code of a side pane surface once, on demand, and remembers it, so
 * the surface is out of the first screen's chunk (spec 17 §What change views
 * cost) and opening a tab never goes through React's Suspense.
 *
 * `React.lazy` suspends on its first render even when its chunk is already
 * loaded. React then commits the fallback and holds the reveal for its
 * fallback throttle (about 300 ms), which is idle time the user waits through.
 * Here a loaded surface renders in the very commit that opens the tab, and a
 * surface still loading shows nothing and renders as soon as it has loaded.
 */
import { useEffect, useSyncExternalStore } from "react";

/** Where a surface's load stands: absent until it settles. */
type LoadState<T> =
  | { readonly status: "loaded"; readonly value: T }
  | { readonly status: "failed"; readonly error: unknown };

/**
 * One load of a surface's code, shared by every tab that shows the surface:
 * its state, a way to watch the state, and the call that starts the load.
 * Make one with `createSurfaceLoader`, read it with `useSurfaceLoader`.
 */
export interface SurfaceLoader<T> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly read: () => LoadState<T> | undefined;
  /** Starts the load the first time it is called; later calls do nothing. */
  readonly start: () => void;
}

/** Returns a loader that calls `load` once, the first time something wants its value. */
export function createSurfaceLoader<T>(load: () => Promise<T>): SurfaceLoader<T> {
  let state: LoadState<T> | undefined;
  let started = false;
  const listeners = new Set<() => void>();
  const settle = (next: LoadState<T>): void => {
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    read: () => state,
    start: () => {
      if (started) return;
      started = true;
      load().then(
        (value) => settle({ status: "loaded", value }),
        (error: unknown) => settle({ status: "failed", error }),
      );
    },
  };
}

/**
 * Returns what `loader` loaded, or undefined while it loads, and starts the
 * load on the first mount. A load that failed throws its error, so the
 * nearest error boundary shows it, as a failed `React.lazy` does. The load is
 * never tried again, so a failed load stays failed until the app reloads.
 */
export function useSurfaceLoader<T>(loader: SurfaceLoader<T>): T | undefined {
  const state = useSyncExternalStore(loader.subscribe, loader.read);
  useEffect(() => {
    loader.start();
  }, [loader]);
  if (state?.status === "failed") throw state.error;
  return state?.value;
}

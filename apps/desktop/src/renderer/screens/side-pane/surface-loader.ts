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
 * Returns a hook that gives the value `load` loads, or undefined while it
 * loads, and starts the load on the first mount. `load` is called once, the
 * first time any component using the hook mounts, and every tab that shows
 * the surface shares its result. A load that failed throws its error from
 * the hook, so the nearest error boundary shows it, as a failed `React.lazy`
 * does. The load is never tried again, so a failed load stays failed until
 * the app reloads.
 */
export function createSurfaceLoader<T>(load: () => Promise<T>): () => T | undefined {
  let state: LoadState<T> | undefined;
  let promise: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const settle = (next: LoadState<T>): void => {
    state = next;
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const read = (): LoadState<T> | undefined => state;
  const start = (): void => {
    promise ??= load().then(
      (value) => settle({ status: "loaded", value }),
      (error: unknown) => settle({ status: "failed", error }),
    );
  };
  return function useSurface() {
    const current = useSyncExternalStore(subscribe, read);
    useEffect(start, []);
    if (current?.status === "failed") throw current.error;
    return current?.value;
  };
}

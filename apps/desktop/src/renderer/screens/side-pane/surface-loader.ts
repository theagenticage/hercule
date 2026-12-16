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
 *
 * A load that fails is returned to the caller rather than thrown, so the pane
 * can show the failure in place of the surface while the thread beside it
 * keeps working. A thrown error would reach the route's failure screen and
 * take the thread with it.
 */
import { useEffect, useSyncExternalStore } from "react";

/** Where the load of a surface's code stands. */
export type SurfaceLoad<T> =
  | { readonly status: "loading" }
  | { readonly status: "loaded"; readonly value: T }
  | { readonly status: "failed"; readonly error: unknown };

const LOADING: SurfaceLoad<never> = { status: "loading" };

/**
 * Returns a hook that gives where the load of `load`'s value stands, and
 * starts the load on the first mount. `load` is called once, the first time
 * any component using the hook mounts, and every tab that shows the surface
 * shares its result.
 *
 * The load is never tried again: Chromium keeps a dynamic import that failed
 * and fails every later import of the same module without fetching it, until
 * the page reloads. So a failed load stays failed until the window reloads
 * (`reloadOnScreen`).
 */
export function createSurfaceLoader<T>(load: () => Promise<T>): () => SurfaceLoad<T> {
  let state: SurfaceLoad<T> = LOADING;
  let promise: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const settle = (next: SurfaceLoad<T>): void => {
    state = next;
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void): (() => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const read = (): SurfaceLoad<T> => state;
  const start = (): void => {
    promise ??= load().then(
      (value) => settle({ status: "loaded", value }),
      (error: unknown) => settle({ status: "failed", error }),
    );
  };
  return function useSurface() {
    const current = useSyncExternalStore(subscribe, read);
    useEffect(start, []);
    return current;
  };
}

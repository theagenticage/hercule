import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * Returns a function that never changes identity and calls the newest
 * `callback` that was committed.
 *
 * A screen's callbacks close over its state, so they are new on every render.
 * Handed to something that compares them, such as the diff library's options
 * or an effect's dependencies, they would redo its work on a render that
 * changed nothing it shows. The stable function does not.
 *
 * Call the result from event handlers and effects only: it runs the callback
 * of the last commit, not the one of a render still in progress.
 */
export const useStableCallback = <Args extends readonly unknown[], Result>(
  callback: (...args: Args) => Result,
): ((...args: Args) => Result) => {
  const latest = useRef(callback);
  useLayoutEffect(() => {
    latest.current = callback;
  });
  return useCallback((...args: Args) => latest.current(...args), []);
};

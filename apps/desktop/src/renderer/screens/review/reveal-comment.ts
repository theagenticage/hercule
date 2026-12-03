/**
 * The Review Comment a chip asked the Changes surface to show. A chip lives
 * in the composer, and the surface in the side pane, which may not be open
 * yet, so the request waits here until the surface that draws the comment
 * takes it.
 */
import { useSyncExternalStore } from "react";

/** One press of a chip: the comment to show, and a number no other press has. */
export interface CommentReveal {
  readonly commentId: string;
  readonly press: number;
}

const listeners = new Set<() => void>();

/** The press waiting for a surface to take it. */
let wanted: CommentReveal | undefined;
let presses = 0;

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

const notify = (): void => {
  for (const listener of listeners) listener();
};

/** Asks the Changes surface that draws the comment `commentId` to show it and focus its card. */
export const revealReviewComment = (commentId: string): void => {
  presses += 1;
  wanted = { commentId, press: presses };
  notify();
};

/** Marks the press `press` as taken, so its comment is shown once. */
export const takeReviewCommentReveal = (press: number): void => {
  if (wanted?.press !== press) return;
  wanted = undefined;
  notify();
};

/** Returns the press waiting to be taken, or undefined; renders the caller again when it changes. */
export function useWantedReviewComment(): CommentReveal | undefined {
  return useSyncExternalStore(subscribe, () => wanted);
}

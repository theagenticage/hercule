/**
 * The Viewed marks of Changed Files on this machine, kept in `localStorage`
 * (spec 14 §Change views on the thread surface, Viewed). The marks' rules,
 * their keys, the cap and the pruning, live in `@hercule/client-core/changes`;
 * this module only stores them and renders their readers again when they
 * change.
 */
import { useSyncExternalStore } from "react";
import {
  markViewedFile,
  parseViewedFiles,
  pruneViewedFiles,
  type ViewedFiles,
} from "@hercule/client-core/changes";

const VIEWED_KEY = "hercule.changes.viewed";

const listeners = new Set<() => void>();

/** The marks as last read or written, read from `localStorage` the first time they are needed. */
let marks: ViewedFiles | undefined;
/** `marks` as a set, built once per change, so each file's check is a lookup. */
let markSet: ReadonlySet<string> = new Set();

/** Returns the marks as a set, reading them from `localStorage` the first time. */
const readMarkSet = (): ReadonlySet<string> => {
  if (marks === undefined) {
    try {
      marks = parseViewedFiles(localStorage.getItem(VIEWED_KEY));
    } catch {
      marks = [];
    }
    markSet = new Set(marks);
  }
  return markSet;
};

/**
 * Replaces the marks with `next`, stores them, and renders every reader
 * again. When the storage refuses them, the marks still hold until the page
 * reloads.
 */
const writeMarks = (next: ViewedFiles): void => {
  marks = next;
  markSet = new Set(next);
  try {
    localStorage.setItem(VIEWED_KEY, JSON.stringify(next));
  } catch {
    // The storage is full or denied: the marks last until the page reloads.
  }
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Returns the Viewed marks as a set of keys (`keyViewedFile`), and renders the caller again when they change. */
export function useViewedFiles(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, readMarkSet);
}

/** Sets the Viewed mark under `key` when `viewed` is true, or removes it. */
export const markViewed = (key: string, viewed: boolean): void => {
  readMarkSet();
  writeMarks(markViewedFile(marks!, key, viewed));
};

/**
 * Drops the marks of every workspace not in `workspaceIds`, the workspaces
 * the app's workspace read holds. Writes nothing when nothing is dropped.
 */
export const pruneViewed = (workspaceIds: ReadonlySet<string>): void => {
  readMarkSet();
  const kept = pruneViewedFiles(marks!, workspaceIds);
  if (kept.length !== marks!.length) writeMarks(kept);
};

/** Forgets the marks read so far, so each test reads `localStorage` afresh. */
export const forgetViewedFiles = (): void => {
  marks = undefined;
  markSet = new Set();
};

/**
 * The Viewed marks of Changed Files, as a client keeps them on one machine
 * (spec 17 §Change views, Viewed). A mark is kept under the file's place and
 * its `revision` from `workspace.readChanges`, so a file the agent edits
 * again gets a new revision and shows as not viewed.
 *
 * The marks are a list of keys, least recently used first. The functions
 * here change the list; the app decides where it is stored.
 */
import type { ChangedFile } from "@hercule/contract";

/** Where a Changed File is: its checkout, the Diff Scope it was read under, and its path. */
export interface ChangedFilePlace {
  readonly workspaceId: string;
  readonly checkoutId: string;
  /** The scope's key, from `keyDiffScope`. */
  readonly scopeKey: string;
  readonly path: string;
}

/** The Viewed marks, least recently used first. */
export type ViewedFiles = readonly string[];

/** The most marks kept; the least recently used go first. */
export const MAX_VIEWED_FILES = 500;

/**
 * Returns the key a Viewed mark of the file at `place` with `revision` is
 * kept under, or undefined when the file has no revision. A runner leaves
 * the revision null when it left the file's content out, and a runner that
 * predates the field leaves it absent; either way a change to the file
 * cannot be seen, so its mark is never kept.
 */
export const keyViewedFile = (
  place: ChangedFilePlace,
  revision: ChangedFile["revision"],
): string | undefined =>
  revision === undefined || revision === null
    ? undefined
    : JSON.stringify([place.workspaceId, place.checkoutId, place.scopeKey, place.path, revision]);

/**
 * Parses the stored marks. Returns no mark for nothing stored and for
 * anything that is not a list of keys, so a bad value forgets the marks
 * instead of breaking the surface.
 */
export const parseViewedFiles = (raw: string | null): ViewedFiles => {
  if (raw === null) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value)
      ? value.filter((key): key is string => typeof key === "string").slice(-MAX_VIEWED_FILES)
      : [];
  } catch {
    return [];
  }
};

/**
 * Returns `marks` with the mark under `key` set when `viewed` is true, as
 * the most recently used, or removed when it is false. Past
 * `MAX_VIEWED_FILES`, the least recently used marks are dropped.
 */
export const markViewedFile = (marks: ViewedFiles, key: string, viewed: boolean): ViewedFiles => {
  const others = marks.filter((each) => each !== key);
  return viewed ? [...others, key].slice(-MAX_VIEWED_FILES) : others;
};

/**
 * Returns `marks` without the marks of a workspace that is not in
 * `workspaceIds`, the workspaces the app's workspace read still holds. A
 * key that does not parse is dropped too.
 */
export const pruneViewedFiles = (
  marks: ViewedFiles,
  workspaceIds: ReadonlySet<string>,
): ViewedFiles =>
  marks.filter((key) => {
    try {
      const value: unknown = JSON.parse(key);
      return Array.isArray(value) && workspaceIds.has(value[0] as string);
    } catch {
      return false;
    }
  });

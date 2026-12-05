/**
 * Which file diffs the Changes surface reads ahead of the files it draws
 * (spec 17 §Change views). The window is fixed: a few files just outside the
 * drawn range, so a scroll rarely meets a diff that is not read yet, and the
 * reads stay few however long the list is.
 */
import type { ChangedFile } from "@hercule/contract";

/** How many files after the drawn range are in the read-ahead window. */
const READ_AHEAD_AFTER = 2;

/** How many files before the drawn range are in the read-ahead window. */
const READ_AHEAD_BEFORE = 1;

/** A file of the list, as the read-ahead sees it. */
export interface ReadAheadFile {
  readonly file: Pick<ChangedFile, "path" | "binary">;
  readonly open: boolean;
}

/**
 * Returns the paths whose diffs the surface keeps observed besides the cards
 * of the drawn files `first` to `last` (indexes into `files`): the drawn
 * files, then the `READ_AHEAD_AFTER` files after `last`, then the
 * `READ_AHEAD_BEFORE` file before `first`. The drawn files are included so a
 * file that moves between the drawn range and the read-ahead window as the
 * list scrolls is never without an observer: a query without an observer
 * aborts the read in flight, which would send it again. The window is fixed
 * in the list, so a file in it that needs no read, because it is folded or
 * the list calls it binary, uses up its place and no file further away takes
 * it. The window stops at the ends of the list.
 */
export const pickObservedPaths = (
  files: readonly ReadAheadFile[],
  first: number,
  last: number,
): string[] =>
  [
    ...files.slice(first, last + 1),
    ...files.slice(last + 1, last + 1 + READ_AHEAD_AFTER),
    ...files.slice(Math.max(first - READ_AHEAD_BEFORE, 0), first),
  ]
    .filter(({ file, open }) => open && !file.binary)
    .map(({ file }) => file.path);

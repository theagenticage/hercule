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
 * Returns the paths of the diffs to read ahead of the drawn files `first` to
 * `last` (indexes into `files`): of the `READ_AHEAD_AFTER` files after `last`,
 * then of the `READ_AHEAD_BEFORE` file before `first`. The window is fixed in
 * the list, so a file in it that needs no read, because it is folded or the
 * list calls it binary, uses up its place and no file further away takes it.
 * The window stops at the ends of the list.
 */
export const pickReadAheadPaths = (
  files: readonly ReadAheadFile[],
  first: number,
  last: number,
): string[] => {
  const window = [
    ...files.slice(last + 1, last + 1 + READ_AHEAD_AFTER),
    ...files.slice(Math.max(first - READ_AHEAD_BEFORE, 0), first),
  ];
  return window.filter(({ file, open }) => open && !file.binary).map(({ file }) => file.path);
};

import type { ChangedFile } from "@hercule/contract";

/** How many files past the drawn range are read ahead. */
export const READ_AHEAD_AFTER = 2;

/** How many files before the drawn range are read ahead. */
export const READ_AHEAD_BEFORE = 1;

/** A file of the list, as the read-ahead sees it. */
export interface ReadAheadFile {
  readonly file: ChangedFile;
  readonly open: boolean;
}

/**
 * Returns the paths of the diffs to read ahead of the files `first` to `last`
 * (indexes into `files`) that are drawn: the next `READ_AHEAD_AFTER` files
 * after them, then the `READ_AHEAD_BEFORE` before them. Only an unfolded
 * file the list does not call binary, whose diff `isHeld` says is not held,
 * counts.
 */
export const pickReadAheadPaths = (
  files: readonly ReadAheadFile[],
  first: number,
  last: number,
  isHeld: (path: string) => boolean,
): string[] => {
  const picked: string[] = [];
  const take = (from: number, step: 1 | -1, count: number): void => {
    let taken = 0;
    for (let at = from; at >= 0 && at < files.length && taken < count; at += step) {
      const { file, open } = files[at]!;
      if (!open || file.binary || isHeld(file.path)) continue;
      picked.push(file.path);
      taken += 1;
    }
  };
  take(last + 1, 1, READ_AHEAD_AFTER);
  take(first - 1, -1, READ_AHEAD_BEFORE);
  return picked;
};

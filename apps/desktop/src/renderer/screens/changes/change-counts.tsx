/** The lines a change adds and removes, as the Changes surface draws them: "+20 −3". */
import type { JSX } from "react";
import "./change-counts.css";

/**
 * Renders `additions` and `deletions` as "+20 −3", leaving out a side that
 * is zero, except that a change of no lines at all reads "+0". The words
 * for a screen reader name both.
 */
export function ChangeCounts({
  additions,
  deletions,
}: {
  readonly additions: number;
  readonly deletions: number;
}): JSX.Element {
  return (
    <span
      className="changes-counts"
      aria-label={`${String(additions)} lines added, ${String(deletions)} removed`}
    >
      {additions === 0 && deletions !== 0 ? null : (
        <span className="changes-counts-add">+{additions}</span>
      )}
      {deletions === 0 ? null : <span className="changes-counts-del">−{deletions}</span>}
    </span>
  );
}

/** The letter a Changed File's kind of change is marked with, and its name for a screen reader. */
const CHANGE_MARKS = {
  added: { letter: "A", name: "Added" },
  modified: { letter: "M", name: "Modified" },
  removed: { letter: "D", name: "Deleted" },
  renamed: { letter: "R", name: "Renamed" },
} as const;

/**
 * Renders the mark of a file's kind of change: A, M, D or R on its colour,
 * named in words, such as "Modified", for a screen reader and a tooltip.
 */
export function ChangeMark({
  change,
}: {
  readonly change: keyof typeof CHANGE_MARKS;
}): JSX.Element {
  const mark = CHANGE_MARKS[change];
  return (
    <span
      className={`changes-mark changes-mark--${change}`}
      role="img"
      aria-label={mark.name}
      title={mark.name}
    >
      {mark.letter}
    </span>
  );
}

/**
 * The lines a change adds and removes, "+20 −3", and the letter of a file's
 * kind of change, as the Changes surface draws them. Colour stays at word
 * scale: the numbers and the letter are tinted, nothing behind them is.
 */
import type { JSX } from "react";
import { cn } from "@hercule/ui";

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
      aria-label={`${String(additions)} lines added, ${String(deletions)} removed`}
      className="flex shrink-0 gap-1.5 font-mono text-fine tabular-nums"
    >
      {additions === 0 && deletions !== 0 ? null : <span className="text-ok">+{additions}</span>}
      {deletions === 0 ? null : <span className="text-fail">−{deletions}</span>}
    </span>
  );
}

/** The letter a Changed File's kind of change is marked with, its name, and its ink. */
const CHANGE_MARKS = {
  added: { letter: "A", name: "Added", ink: "text-ok" },
  modified: { letter: "M", name: "Modified", ink: "text-muted" },
  removed: { letter: "D", name: "Deleted", ink: "text-fail" },
  renamed: { letter: "R", name: "Renamed", ink: "text-muted" },
} as const;

/**
 * Renders the mark of a file's kind of change: A, M, D or R in its ink,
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
      role="img"
      aria-label={mark.name}
      title={mark.name}
      className={cn("w-3 shrink-0 text-center font-mono text-fine font-emph", mark.ink)}
    >
      {mark.letter}
    </span>
  );
}

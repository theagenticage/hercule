import type { JSX } from "react";
import "./earlier-turns.css";

/**
 * Renders the line above the latest turns of a thread that opened before its
 * earlier turns were read (see `transcriptQuery`), so the first turn shown
 * never passes for the thread's first:
 *
 * - `reading`: the earlier turns are being read. The line is a status, so a
 *   screen reader says it once.
 * - `failed`: they could not be read, with a button that reads them again
 *   with `onRetry`. The line is an alert.
 */
export function EarlierTurns({
  state,
  onRetry,
}: {
  readonly state: "reading" | "failed";
  readonly onRetry: () => void;
}): JSX.Element {
  return state === "reading" ? (
    <p className="earlier-turns" role="status">
      Reading earlier turns…
    </p>
  ) : (
    <p className="earlier-turns" role="alert">
      Earlier turns could not be read.
      <button type="button" onClick={onRetry}>
        Try again
      </button>
    </p>
  );
}

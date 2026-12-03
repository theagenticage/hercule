/**
 * Finds the file edits a thread's transcript reports, which tell an open
 * Changes surface to read the changes again (spec 17 §Change views,
 * Refresh).
 */
import type { TranscriptRow } from "@hercule/contract";

/**
 * Returns the position of the last completed `file_change` item in `rows`
 * after the position `after`, or undefined when there is none. `rows` is a
 * transcript in ascending order, so the search walks back from the end and
 * stops at the first row at or before `after`: each new batch of rows costs
 * only its own length.
 */
export const findFileChangeAfter = (
  rows: readonly TranscriptRow[],
  after: number,
): number | undefined => {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]!;
    if (row.position <= after) return undefined;
    if (row.event._tag === "item.completed" && row.event.kind === "file_change") {
      return row.position;
    }
  }
  return undefined;
};

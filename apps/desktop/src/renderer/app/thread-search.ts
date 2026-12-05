/**
 * The search params of a thread's pages, the thread's own and a subagent's.
 *
 * `position`: the `position` of a transcript row. The page opens with that
 * row's block near the top of the view, marks it, and removes the param. The
 * palette's search of transcripts links here with the row it found.
 */
export interface ThreadSearch {
  readonly position?: number | undefined;
}

/**
 * Returns a thread page's search params from the URL's. A `position` that is
 * not a non-negative whole number is dropped, so the page opens at the
 * bottom as it does with none.
 *
 * A dropped param is returned as `undefined` rather than left out, because
 * the router lays the returned params over the URL's: a param left out would
 * keep the URL's value.
 */
export const validateThreadSearch = (search: Record<string, unknown>): ThreadSearch => ({
  position:
    typeof search.position === "number" &&
    Number.isSafeInteger(search.position) &&
    search.position >= 0
      ? search.position
      : undefined,
});

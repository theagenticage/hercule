import { trimPathRight, useMatch, useNavigate, useRouter } from "@tanstack/react-router";

/**
 * A passage of a thread's transcript to open the thread at: the `position` of
 * its row, and the `subagentId` when the row is in a subagent's transcript
 * rather than the session's own. A transcript search names one for each hit.
 */
export interface ThreadPassage {
  readonly position: number;
  readonly subagentId?: string | undefined;
}

/**
 * The search params of a thread's pages, the thread's own and a subagent's.
 *
 * `position`: the `position` of a transcript row. The page opens with that
 * row's block near the top of the view, marks it, and removes the param, also
 * when no block draws the row. The palette's search of transcripts links here
 * with the row it found.
 */
export interface ThreadSearch {
  readonly position?: number | undefined;
}

/**
 * Returns a thread page's search params from the URL's. A `position` that is
 * not a whole number from 1 (positions start at 1) is dropped, so the page
 * opens at the bottom as it does with none.
 *
 * A dropped param is returned as `undefined` rather than left out, because
 * the router lays the returned params over the URL's: a param left out would
 * keep the URL's value.
 */
export const validateThreadSearch = (search: Record<string, unknown>): ThreadSearch => ({
  position:
    typeof search.position === "number" &&
    Number.isSafeInteger(search.position) &&
    search.position >= 1
      ? search.position
      : undefined,
});

/**
 * Returns the function a thread's page calls when it has opened at its
 * `position` or the reader has scrolled away: it removes the param with a
 * history replace, so Back, a reload and the stream's later rows do not jump
 * again.
 *
 * It removes the param only while the router is still at the page and the
 * `position` the page rendered with. A relative replace resolves against the
 * router's latest location, which is the next page's while that page's loader
 * runs, so a jump that ends then would take the param off the next page.
 */
export const useDropPosition = (): (() => void) => {
  const router = useRouter();
  const navigate = useNavigate();
  // The page's own match, which stays the page's while the next one loads.
  // The location hooks answer with the next page's.
  const pathname = useMatch({ strict: false, select: (match) => match.pathname });
  const position = useMatch({ strict: false, select: (match) => match.search.position });
  return () => {
    const { latestLocation } = router;
    if (
      trimPathRight(latestLocation.pathname) !== trimPathRight(pathname) ||
      latestLocation.search.position !== position
    ) {
      return;
    }
    void navigate({
      to: ".",
      search: (previous) => ({ ...previous, position: undefined }),
      replace: true,
    });
  };
};

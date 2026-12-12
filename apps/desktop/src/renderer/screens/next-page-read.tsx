/**
 * What every paged list shares about reading its next page: the state of the
 * read, the rule for when the list may start one, and the line that ends the
 * list when one failed.
 */
import type { JSX } from "react";
import { readErrorMessage } from "@hercule/client-core";
import "./next-page-read.css";

/**
 * The state of the paged read a list's items come from, as the query that
 * reads them reports it: the result of `useInfiniteQuery` and of
 * `useSuspenseInfiniteQuery` fits.
 */
export interface NextPageRead {
  readonly hasNextPage: boolean;
  /** True while any read of the list runs: the next page, or every page read again after a push. */
  readonly isFetching: boolean;
  readonly isFetchingNextPage: boolean;
  /** True while the last read of the next page failed, which `error` then describes. */
  readonly isFetchNextPageError: boolean;
  readonly error: Error | null;
  readonly fetchNextPage: () => Promise<unknown>;
}

/**
 * Returns whether a list at its end may start reading its next page by
 * itself: there is a next page, no read of the list runs, and the last read
 * of the next page did not fail.
 *
 * The next page waits for any read of the list to end, not only a read of the
 * next page. Reading the next page cancels a read of every page that a push
 * started, and the push then reads every page again. While a read of the
 * next page fails, each of those reads clears the failure, so the two would
 * cancel each other and read the failing page without end. After a failure
 * only `NextPageFailure`'s Retry reads the page again.
 */
export const canReadNextPage = (
  read: Pick<NextPageRead, "hasNextPage" | "isFetching" | "isFetchNextPageError">,
): boolean => read.hasNextPage && !read.isFetching && !read.isFetchNextPageError;

/**
 * Renders the line that ends a list whose next page could not be read: the
 * error, and the Retry that reads the page again. It draws nothing while the
 * last read of the next page did not fail. A list that pages with its own
 * code, such as the Inbox, gives the same fields.
 *
 * `pageName` names the page in the line, "the next page" unless given, such
 * as "earlier messages" for a list that reads upwards.
 *
 * While the page is read again, Retry says so and does nothing. It stays
 * enabled, so it keeps the keyboard focus, and a second failure leaves the
 * focus on it.
 */
export function NextPageFailure({
  read,
  pageName,
}: {
  readonly read: Pick<
    NextPageRead,
    "isFetchNextPageError" | "isFetchingNextPage" | "fetchNextPage"
  > & {
    readonly error: unknown;
  };
  readonly pageName?: string;
}): JSX.Element | null {
  if (!read.isFetchNextPageError) return null;
  const retrying = read.isFetchingNextPage;
  return (
    <p className="list-failure" role="alert">
      <span>
        Could not read {pageName ?? "the next page"}: {readErrorMessage(read.error)}
      </span>
      <button
        type="button"
        className="btn btn--sm btn--quiet"
        aria-disabled={retrying}
        onClick={() => {
          if (!retrying) void read.fetchNextPage();
        }}
      >
        {retrying ? "Retrying…" : "Retry"}
      </button>
    </p>
  );
}

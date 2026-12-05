/**
 * What the Changes benchmark's page (changes-perf.tsx) offers the benchmark
 * (scripts/perf-changes.ts), which reads it in the page. The types live apart
 * from the page, so the script can import them without the browser's types.
 */

/** What the page offers the benchmark, as `window.changesPerf`. */
export interface ChangesPerfPage {
  /** The requests the app sent, oldest first, as `METHOD /path`. */
  readonly listRequests: () => readonly string[];
  /** Checks whether no read or write is running. */
  readonly isIdle: () => boolean;
}

/** The names the page takes in its address: how long each stubbed read takes, in milliseconds. */
export const CHANGES_PERF_QUERY = { listMs: "listMs", fileMs: "fileMs" } as const;

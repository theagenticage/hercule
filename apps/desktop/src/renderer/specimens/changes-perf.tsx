/**
 * The page the Changes benchmark drives (scripts/perf-changes.ts): the real
 * app, booted as `main.tsx` boots it, on a thread whose workspace holds a
 * large change (changes-perf-world.ts). Nothing is seeded into the query
 * cache, so the app's own reads, and their cost, are what gets timed.
 *
 * The address takes `?listMs=<n>` and `?fileMs=<n>`: how long the stubbed
 * runner takes to answer the list of files and each file's diff, in
 * milliseconds (both 0 by default).
 *
 * The clock is stopped (./fixed-clock) as on the counts page, so no age label
 * or staleness check changes while a step is timed. `performance.now()` still
 * runs.
 */
import "./fixed-clock";
import { DEFAULT_APPEARANCE } from "../../ipc/appearance";
import { BOOT_HANDLERS, buildSidebarHandlers, SIDEBAR_FIXTURE } from "../app/fake-controller";
import { buildChangesPerfWorld, CHANGES_PERF_THREAD } from "./changes-perf-world";
import { mountProductionApp } from "./production-page";

/**
 * What the page offers the benchmark, as `window.changesPerf`. The benchmark
 * (scripts/perf-changes.ts) reads it as a string in the page, so nothing
 * imports this type.
 */
interface ChangesPerfPage {
  /** The requests the app sent, oldest first, as `METHOD /path`. */
  readonly listRequests: () => readonly string[];
  /** Checks whether no read or write is running. */
  readonly isIdle: () => boolean;
}

declare global {
  interface Window {
    changesPerf?: ChangesPerfPage;
  }
}

/** Reads the delay in milliseconds that the address names `name`, or 0 when it has none. */
const readDelay = (name: string): number => {
  const value = new URLSearchParams(location.search).get(name);
  if (value === null) return 0;
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error(`The address's ${name} must be a number of milliseconds, not "${value}".`);
  }
  return ms;
};

const { calls, context } = await mountProductionApp({
  handlers: {
    ...BOOT_HANDLERS,
    ...buildSidebarHandlers(SIDEBAR_FIXTURE),
    ...buildChangesPerfWorld({
      listMs: readDelay("listMs"),
      fileMs: readDelay("fileMs"),
    }),
  },
  path: `/threads/${CHANGES_PERF_THREAD.id}`,
  username: SIDEBAR_FIXTURE.username,
  appearance: DEFAULT_APPEARANCE,
});

window.changesPerf = {
  listRequests: () => calls.map((call) => `${call.method} ${call.path}`),
  isIdle: () => context.queryClient.isFetching() === 0 && context.queryClient.isMutating() === 0,
};

/**
 * The time an agent sat parked on a Request: from its `request.opened` row
 * until its `request.resolved` row, or the end of its turn. The thread's
 * "Worked for", "Working for", "Stopped after" and "Failed after" leave that
 * time out, because it is the user's time, not the agent's.
 */
import { isAsyncQuestion, type TranscriptRow } from "@hercule/contract";

type HarnessEvent = TranscriptRow["event"];

/** A span an agent sat parked on a Request, in milliseconds since the epoch. */
export interface Wait {
  readonly from: number;
  /** When the Request closed, or `null` while the transcript holds no end for it. */
  readonly to: number | null;
}

/** A `Wait` a transcript builder is still filling in. */
export interface BuildingWait {
  readonly from: number;
  to: number | null;
}

/**
 * Returns the bookkeeping of one agent's transcript for its waits:
 *
 * - `open(event)` returns the wait a `request.opened` row starts, or
 *   `undefined` for an async question, whose agent keeps working, and for a
 *   Request already open;
 * - `resolve(event)` ends the wait of the Request a `request.resolved` row
 *   names. A row for a Request that never opened changes nothing.
 *
 * A Request also closes when its agent's turn ends (`endWaits`).
 */
export const trackWaits = () => {
  const openWaits = new Map<string, BuildingWait>();
  return {
    open: (event: Extract<HarnessEvent, { _tag: "request.opened" }>): BuildingWait | undefined => {
      const { requestId } = event.request;
      if (isAsyncQuestion(event.request) || openWaits.has(requestId)) return undefined;
      const wait: BuildingWait = { from: Date.parse(event.at), to: null };
      openWaits.set(requestId, wait);
      return wait;
    },
    resolve: (event: Extract<HarnessEvent, { _tag: "request.resolved" }>): void => {
      const wait = openWaits.get(event.requestId);
      if (wait !== undefined) wait.to ??= Date.parse(event.at);
      openWaits.delete(event.requestId);
    },
  };
};

/** Ends, at `at`, each of `waits` that has no end yet: the turn they parked has ended. */
export const endWaits = (waits: readonly BuildingWait[], at: string): void => {
  for (const wait of waits) wait.to ??= Date.parse(at);
};

/**
 * Returns how many milliseconds of the time from `startedAt` to `end`
 * (milliseconds since the epoch) the agent worked: that time less every part
 * of it one of `waits` covers.
 *
 * - Waits that overlap count once.
 * - A wait with no end runs to `end`, so a live count stands still while the
 *   agent is parked.
 * - Only the part of a wait inside the time counts, so the result is never
 *   negative, even when the rows' times are out of order.
 */
export const measureWorkTime = (startedAt: string, end: number, waits: readonly Wait[]): number => {
  const start = Date.parse(startedAt);
  const spans = waits
    .map((wait) => ({ from: Math.max(start, wait.from), to: Math.min(end, wait.to ?? end) }))
    .filter((span) => span.to > span.from)
    .toSorted((a, b) => a.from - b.from);
  let waited = 0;
  let reached = start;
  for (const span of spans) {
    if (span.to <= reached) continue;
    waited += span.to - Math.max(span.from, reached);
    reached = span.to;
  }
  return Math.max(0, end - start - waited);
};

/**
 * Returns the moment a clock would have started to read `measureWorkTime`
 * from `startedAt` at any later moment while none of `waits` is open:
 * `startedAt` moved later by the time the waits took. A screen whose timer
 * wakes at each new second counted from a start passes this in place of
 * `startedAt`, so the timer wakes when the shown seconds change.
 */
export const findWorkClockStart = (startedAt: string, waits: readonly Wait[]): string => {
  const ended = waits.filter((wait) => wait.to !== null);
  if (ended.length === 0) return startedAt;
  const lastEnd = Math.max(...ended.map((wait) => wait.to!));
  const start = Date.parse(startedAt);
  const waited = Math.max(0, lastEnd - start) - measureWorkTime(startedAt, lastEnd, ended);
  return new Date(start + waited).toISOString();
};

/**
 * Returns when the agent was last parked with no end in sight: the start of
 * the earliest of `waits` still open, in milliseconds since the epoch, or
 * `null` when none is open. Its time stands still from then on.
 */
export const findParkedSince = (waits: readonly Wait[]): number | null => {
  const open = waits.filter((wait) => wait.to === null).map((wait) => wait.from);
  return open.length === 0 ? null : Math.min(...open);
};

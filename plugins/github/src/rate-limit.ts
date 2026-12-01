/**
 * The rate-limit governor of one GitHub Connection: what every feed of the
 * Connection knows together about how much GitHub still lets its token do.
 *
 * GitHub counts a token's requests in three separate buckets, each with its
 * own window:
 *
 * - `core`: the REST API, 5,000 requests an hour;
 * - `search`: REST search, 30 requests a minute;
 * - `graphql`: the GraphQL API, 5,000 points an hour.
 *
 * Every response says how much of its bucket is left and when the window
 * resets. The governor keeps that, and also any wait GitHub asked for. Then:
 *
 * - a request that would hit a known wait is refused before it is sent, so a
 *   rate limit one feed met pauses every feed of the Connection;
 * - background work stops when 15% of a bucket is left, so the rest stays
 *   free for what the user does now (interactive work);
 * - between 30% and 15% left, background feeds poll less and less often,
 *   up to 4 times their interval, so they slow down before they stop.
 *
 * It lives in memory, one per Connection, shared by the Connection's ingest
 * handle and its entity lookup (`readConnectionRateLimiter`): a restart
 * starts with nothing known, and the first responses fill it in again.
 */
import { Context } from "effect";
import { computeRateLimitWaitSeconds, readRequestedWaitSeconds, type GithubResponse } from "./api";

/** One of GitHub's rate-limit buckets. */
export type GithubBucket = "core" | "search" | "graphql";

/**
 * Who a request is for. `background` is a feed's poll; `interactive` is
 * what a user, the Attention view or a workflow action waits on.
 */
export type GithubPriority = "background" | "interactive";

/** The share of a bucket that background work leaves for interactive work. */
const INTERACTIVE_RESERVE = 0.15;

/** The share of a bucket left below which background feeds start to slow down. */
const SLOW_DOWN_FROM = 0.3;

/** How many times its interval a background feed waits at most while it slows down. */
const MAX_SLOW_DOWN_FACTOR = 4;

/** What the governor knows of one bucket. Every field is unknown until a response says it. */
interface BucketState {
  limit?: number;
  remaining?: number;
  /** When the current window ends, in milliseconds since the epoch. */
  resetAtMs?: number;
  /** Until when GitHub refused the bucket because it was empty, in milliseconds since the epoch. */
  blockedUntilMs?: number;
}

/**
 * Returns the bucket GitHub counts a request in, from its path or its full
 * URL: `graphql` for `/graphql`, `search` for anything below `/search/`,
 * and `core` for everything else.
 */
export const classifyGithubBucket = (path: string): GithubBucket => {
  const pathname = URL.canParse(path) ? new URL(path).pathname : path.split("?")[0]!;
  if (pathname === "/graphql") return "graphql";
  return pathname.startsWith("/search/") ? "search" : "core";
};

/** Returns the whole seconds from `nowMs` until `untilMs`, at least 1. */
const secondsUntil = (untilMs: number, nowMs: number): number =>
  Math.max(1, Math.ceil((untilMs - nowMs) / 1000));

/**
 * Returns the share of a bucket still left when it is tight: 30% of its
 * limit or less left, rounded down to whole requests, in a window that has
 * not reset. Returns undefined when it is not tight, or when its limit, what
 * is left or its reset is not known.
 */
const readTightShare = (state: BucketState, nowMs: number): number | undefined =>
  state.limit !== undefined &&
  state.limit > 0 &&
  state.remaining !== undefined &&
  state.resetAtMs !== undefined &&
  state.resetAtMs > nowMs &&
  state.remaining <= Math.floor(state.limit * SLOW_DOWN_FROM)
    ? state.remaining / state.limit
    : undefined;

/**
 * Creates the empty governor of a newly opened ingest handle. Every method
 * takes the current time in milliseconds since the epoch, so it reads no
 * clock of its own.
 */
export const makeGithubRateLimiter = () => {
  let buckets: Record<GithubBucket, BucketState> = { core: {}, search: {}, graphql: {} };
  // Until when GitHub asked the token to wait for a reason other than an
  // empty bucket, such as a secondary rate limit. It pauses every bucket.
  let secondaryBlockedUntilMs = 0;
  // The token the counts belong to. It is compared only, and never logged.
  let currentToken: string | undefined;

  /** Returns how long a request to `bucket` must wait, as `checkBudget` says. */
  const computeWait = (
    bucket: GithubBucket,
    priority: GithubPriority,
    nowMs: number,
  ): number | undefined => {
    const blockedUntil = readBlockedUntil(bucket);
    if (blockedUntil > nowMs) return secondsUntil(blockedUntil, nowMs);
    const { limit, remaining, resetAtMs } = buckets[bucket];
    if (remaining === undefined || resetAtMs === undefined || resetAtMs <= nowMs) {
      return undefined;
    }
    const reserve =
      priority === "background" && limit !== undefined && limit > 0
        ? Math.floor(limit * INTERACTIVE_RESERVE)
        : 0;
    return remaining <= reserve ? secondsUntil(resetAtMs, nowMs) : undefined;
  };

  /** Returns until when a bucket is paused by a wait GitHub asked for, or 0 when it is not. */
  const readBlockedUntil = (bucket: GithubBucket): number =>
    Math.max(secondaryBlockedUntilMs, buckets[bucket].blockedUntilMs ?? 0);

  /**
   * Records what a response to `path` said about its bucket, and returns
   * false when the response belongs to a window older than the one known,
   * so nothing it says about waiting holds any more.
   */
  const recordCounts = (bucket: GithubBucket, response: GithubResponse): boolean => {
    const state = buckets[bucket];
    if (response.rateLimitResetAt === undefined) return true;
    const resetAtMs = response.rateLimitResetAt * 1000;
    if (state.resetAtMs !== undefined && resetAtMs < state.resetAtMs) return false;
    if (response.rateLimitRemaining === undefined) return true;
    if (state.resetAtMs === undefined || resetAtMs > state.resetAtMs) {
      buckets[bucket] = {
        ...(response.rateLimitLimit === undefined ? {} : { limit: response.rateLimitLimit }),
        remaining: response.rateLimitRemaining,
        resetAtMs,
      };
    } else {
      if (response.rateLimitLimit !== undefined) state.limit = response.rateLimitLimit;
      state.remaining = Math.min(state.remaining ?? Infinity, response.rateLimitRemaining);
    }
    return true;
  };

  /**
   * Pauses for `waitSeconds` from `nowMs`: only the bucket when the response
   * says nothing is left in it, else the whole token.
   */
  const recordWait = (
    bucket: GithubBucket,
    response: GithubResponse,
    waitSeconds: number,
    nowMs: number,
  ): void => {
    const untilMs = nowMs + waitSeconds * 1000;
    if (response.rateLimitRemaining === 0) {
      buckets[bucket].blockedUntilMs = Math.max(buckets[bucket].blockedUntilMs ?? 0, untilMs);
    } else {
      secondaryBlockedUntilMs = Math.max(secondaryBlockedUntilMs, untilMs);
    }
  };

  return {
    /**
     * Returns how many seconds a request to `path` must wait before it may
     * be sent, or undefined when it may be sent now. A request waits:
     *
     * - while GitHub's last asked-for wait lasts, for its bucket or for the
     *   whole token;
     * - for `background` work, while 15% or less of its bucket, rounded down
     *   to whole requests, is left in the current window, until the window
     *   resets;
     * - for `interactive` work, only while nothing is left.
     */
    checkBudget: (path: string, priority: GithubPriority, nowMs: number): number | undefined =>
      computeWait(classifyGithubBucket(path), priority, nowMs),

    /**
     * Admits a request to `path` sent with `token`: returns how many seconds
     * it must wait, as `checkBudget` says, or undefined when it may be sent
     * now. An admitted request takes one unit of what is known to be left at
     * once, before it is sent. So requests that run at the same time, such as
     * a feed's poll and a lookup, cannot all pass on the last unit, or past
     * the reserve, before the first response says what is left.
     *
     * A `token` other than the one the counts were learned with starts the
     * governor afresh: a Connection that signed in again has a new token, and
     * the old token's counts and waits say nothing about it.
     */
    admitRequest: (
      path: string,
      token: string,
      priority: GithubPriority,
      nowMs: number,
    ): number | undefined => {
      if (token !== currentToken) {
        if (currentToken !== undefined) {
          buckets = { core: {}, search: {}, graphql: {} };
          secondaryBlockedUntilMs = 0;
        }
        currentToken = token;
      }
      const bucket = classifyGithubBucket(path);
      const wait = computeWait(bucket, priority, nowMs);
      const state = buckets[bucket];
      if (wait === undefined && state.remaining !== undefined && state.remaining > 0) {
        state.remaining -= 1;
      }
      return wait;
    },

    /**
     * Records what a response to `path` said about its bucket and about any
     * wait GitHub asked for (`readRequestedWaitSeconds`).
     *
     * A response without rate-limit headers, such as some 304s, changes
     * nothing that is known. Responses may arrive out of order: within one
     * window the lowest count left wins, and a newer window replaces the old
     * one and ends a wait for the empty bucket. A response of an older window
     * is ignored, the wait it asks for included, so a late refusal never
     * pauses a newer window. A wait with nothing left in the bucket pauses
     * that bucket; any other wait, such as a secondary rate limit, pauses the
     * whole token.
     */
    recordResponse: (path: string, response: GithubResponse, nowMs: number): void => {
      const bucket = classifyGithubBucket(path);
      if (!recordCounts(bucket, response)) return;
      const wait = readRequestedWaitSeconds(response, nowMs);
      if (wait !== undefined) recordWait(bucket, response, wait, nowMs);
    },

    /**
     * Records that GitHub refused the request to `path` for a rate limit,
     * whatever the response's status, and pauses as `recordResponse` does,
     * for `computeRateLimitWaitSeconds`. GitHub's GraphQL API answers a rate
     * limit with a 200 and a `RATE_LIMITED` error, which only the caller can
     * see. Call it after `recordResponse` recorded the same response.
     */
    recordRateLimit: (path: string, response: GithubResponse, nowMs: number): void => {
      const bucket = classifyGithubBucket(path);
      if (!recordCounts(bucket, response)) return;
      recordWait(bucket, response, computeRateLimitWaitSeconds(response, nowMs), nowMs);
    },

    /**
     * Checks whether 30% or less of a bucket, rounded down to whole
     * requests, is left in the current window, so optional background work on
     * it should be left out. False while that is not known.
     */
    isTight: (bucket: GithubBucket, nowMs: number): boolean =>
      readTightShare(buckets[bucket], nowMs) !== undefined,

    /**
     * Returns how long a background feed that uses `feedBuckets` should wait
     * before its next poll, in seconds, or undefined when its usual interval
     * of `intervalSeconds` will do. For each bucket:
     *
     * - while a wait GitHub asked for lasts, the time until it ends;
     * - with 30% or less left, the interval stretched in step with what is
     *   left, from 1 times at 30% to 4 times at 15% and below, but never past
     *   the window's reset.
     *
     * The longest of these wins.
     */
    computePaceDelaySeconds: (
      feedBuckets: ReadonlyArray<GithubBucket>,
      intervalSeconds: number,
      nowMs: number,
    ): number | undefined => {
      let delay = 0;
      for (const bucket of feedBuckets) {
        const blockedUntil = readBlockedUntil(bucket);
        if (blockedUntil > nowMs) delay = Math.max(delay, secondsUntil(blockedUntil, nowMs));
        const share = readTightShare(buckets[bucket], nowMs);
        if (share === undefined) continue;
        const depth = Math.min(
          1,
          Math.max(0, (SLOW_DOWN_FROM - share) / (SLOW_DOWN_FROM - INTERACTIVE_RESERVE)),
        );
        const stretched = Math.ceil(intervalSeconds * (1 + (MAX_SLOW_DOWN_FACTOR - 1) * depth));
        const untilReset = secondsUntil(buckets[bucket].resetAtMs!, nowMs);
        delay = Math.max(delay, Math.max(intervalSeconds, Math.min(stretched, untilReset)));
      }
      return delay > intervalSeconds ? delay : undefined;
    },
  };
};

/**
 * The rate-limit governor of the Connection a request is for. The ingest
 * handle provides it around each poll, and the entity lookup around each
 * call; a request made outside both, such as a workflow action's, finds none
 * and is not governed.
 */
export class GithubRateLimiter extends Context.Service<
  GithubRateLimiter,
  ReturnType<typeof makeGithubRateLimiter>
>()("hercule/plugins/github/GithubRateLimiter") {}

/**
 * Who the requests of an effect are for, `background` unless the effect is
 * run with `interactive`, as the entity lookup's calls are.
 */
export const GithubRequestPriority = Context.Reference<GithubPriority>(
  "hercule/plugins/github/GithubRequestPriority",
  { defaultValue: () => "background" },
);

/**
 * How long a governor no open ingest handle holds is kept after its last
 * use, in milliseconds. GitHub's windows last an hour, so after that it
 * knows nothing that still holds.
 */
const IDLE_GOVERNOR_MS = 60 * 60 * 1000;

/** The governor of each Connection, by the Connection's id. */
const rateLimiters = new Map<
  string,
  {
    readonly limiter: ReturnType<typeof makeGithubRateLimiter>;
    /** Whether an open ingest handle holds it, so it is kept however long it is idle. */
    held: boolean;
    lastUsedMs: number;
  }
>();

/**
 * Returns the governor of the Connection `connectionId`, and creates an empty
 * one the first time. The ingest handle and the entity lookup of one
 * Connection get the same governor, so a rate limit one of them met holds
 * the other back too. The ingest handle passes `held: true`, which keeps the
 * governor until `forgetConnectionRateLimiter`. A governor that only lookups
 * used is dropped once it has been idle for an hour, so a Connection deleted
 * without ever opening a handle leaves nothing behind.
 */
export const readConnectionRateLimiter = (
  connectionId: string,
  options: { readonly held?: boolean; readonly nowMs?: number } = {},
): ReturnType<typeof makeGithubRateLimiter> => {
  const nowMs = options.nowMs ?? Date.now();
  for (const [id, entry] of rateLimiters) {
    if (!entry.held && nowMs - entry.lastUsedMs > IDLE_GOVERNOR_MS) rateLimiters.delete(id);
  }
  const entry = rateLimiters.get(connectionId) ?? {
    limiter: makeGithubRateLimiter(),
    held: false,
    lastUsedMs: nowMs,
  };
  entry.held ||= options.held === true;
  entry.lastUsedMs = nowMs;
  rateLimiters.set(connectionId, entry);
  return entry.limiter;
};

/**
 * Forgets the governor of the Connection `connectionId`, when its ingest
 * handle closes. A handle opens again after the Connection's token or config
 * changed, and the counts of an old token say nothing about a new one.
 */
export const forgetConnectionRateLimiter = (connectionId: string): void => {
  rateLimiters.delete(connectionId);
};

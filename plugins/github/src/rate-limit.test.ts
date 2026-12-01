/**
 * Tests the rate-limit governor of one Connection: its buckets, the reserve
 * it keeps for interactive work, the waits GitHub asks for, and how it slows
 * background feeds down.
 */
import { describe, expect, it } from "vitest";
import type { GithubResponse } from "./api";
import {
  classifyGithubBucket,
  forgetConnectionRateLimiters,
  makeGithubRateLimiter,
  readConnectionRateLimiter,
} from "./rate-limit";

const NOW = Date.parse("2026-11-02T09:00:00Z");
/** The end of the current window: an hour from now, in seconds since the epoch. */
const RESET_AT = NOW / 1000 + 3600;

/** Builds a 200 response that reports `remaining` of `limit` left in the window ending at `resetAt`. */
const counted = (remaining: number, limit = 5000, resetAt = RESET_AT): GithubResponse => ({
  status: 200,
  body: null,
  rateLimitLimit: limit,
  rateLimitRemaining: remaining,
  rateLimitResetAt: resetAt,
});

describe("classifyGithubBucket", () => {
  it("tells GraphQL, search and the rest of the REST API apart, by path or full URL", () => {
    expect(classifyGithubBucket("/graphql")).toBe("graphql");
    expect(classifyGithubBucket("/search/issues")).toBe("search");
    expect(classifyGithubBucket("https://api.github.com/search/issues?page=2")).toBe("search");
    expect(classifyGithubBucket("/repos/acme/web/pulls")).toBe("core");
    expect(classifyGithubBucket("/notifications?all=true")).toBe("core");
  });
});

describe("the rate-limit governor's budget", () => {
  it("lets anything through while nothing is known", () => {
    const limiter = makeGithubRateLimiter();

    expect(limiter.checkBudget("/graphql", "background", NOW)).toBeUndefined();
    expect(limiter.isTight("graphql", NOW)).toBe(false);
  });

  it("keeps each bucket apart", () => {
    const limiter = makeGithubRateLimiter();

    limiter.recordResponse("/search/issues", counted(2, 30, NOW / 1000 + 60), NOW);

    expect(limiter.checkBudget("/search/issues", "background", NOW)).toBe(60);
    expect(limiter.checkBudget("/repos/acme/web/pulls", "background", NOW)).toBeUndefined();
    expect(limiter.checkBudget("/graphql", "background", NOW)).toBeUndefined();
  });

  it("stops background work at 15% left, and lets interactive work spend the rest", () => {
    const limiter = makeGithubRateLimiter();

    limiter.recordResponse("/graphql", counted(751), NOW);
    const above = limiter.checkBudget("/graphql", "background", NOW);
    limiter.recordResponse("/graphql", counted(750), NOW);
    const atReserve = limiter.checkBudget("/graphql", "background", NOW);
    const interactive = limiter.checkBudget("/graphql", "interactive", NOW);
    limiter.recordResponse("/graphql", counted(0), NOW);
    const empty = limiter.checkBudget("/graphql", "interactive", NOW);

    expect({ above, atReserve, interactive, empty }).toEqual({
      above: undefined,
      atReserve: 3600,
      interactive: undefined,
      empty: 3600,
    });
  });

  it("keeps what it knows when a response has no rate-limit headers, and the lowest count of one window", () => {
    const limiter = makeGithubRateLimiter();

    limiter.recordResponse("/graphql", counted(100), NOW);
    limiter.recordResponse("/graphql", { status: 304, body: null }, NOW);
    // A response that left earlier arrives later, with more left.
    limiter.recordResponse("/graphql", counted(4000), NOW);

    expect(limiter.checkBudget("/graphql", "background", NOW)).toBe(3600);
  });

  it("starts afresh when the window resets, which ends the wait for an empty bucket", () => {
    const limiter = makeGithubRateLimiter();
    limiter.recordResponse(
      "/graphql",
      { ...counted(0), status: 403, body: { message: "API rate limit exceeded" } },
      NOW,
    );
    const blocked = limiter.checkBudget("/graphql", "interactive", NOW);

    limiter.recordResponse("/graphql", counted(4999, 5000, RESET_AT + 3600), NOW + 1000);

    expect(blocked).toBe(3600);
    expect(limiter.checkBudget("/graphql", "background", NOW + 1000)).toBeUndefined();
    expect(limiter.computePaceDelaySeconds(["graphql"], 60, NOW + 1000)).toBeUndefined();
  });

  it("rounds the reserve down to whole requests: 4 of search's 30, 750 of 5,000", () => {
    const limiter = makeGithubRateLimiter();
    const searchReset = NOW / 1000 + 60;

    limiter.recordResponse("/search/issues", counted(5, 30, searchReset), NOW);
    const five = limiter.checkBudget("/search/issues", "background", NOW);
    limiter.recordResponse("/search/issues", counted(4, 30, searchReset), NOW);
    const four = limiter.checkBudget("/search/issues", "background", NOW);

    expect({ five, four }).toEqual({ five: undefined, four: 60 });
  });

  it("lets no late refusal of an older window pause the newer one", () => {
    const limiter = makeGithubRateLimiter();

    limiter.recordResponse("/graphql", counted(4000, 5000, RESET_AT + 3600), NOW);
    limiter.recordResponse(
      "/graphql",
      { ...counted(0), status: 403, body: { message: "API rate limit exceeded" } },
      NOW,
    );
    limiter.recordResponse("/repos/acme/web/issues", counted(4000, 5000, RESET_AT + 3600), NOW);
    limiter.recordResponse(
      "/repos/acme/web/issues",
      { ...counted(4000), status: 429, body: null, retryAfterSeconds: 90 },
      NOW,
    );
    limiter.recordRateLimit("/graphql", { ...counted(10), status: 200, body: null }, NOW);

    expect(limiter.checkBudget("/graphql", "background", NOW)).toBeUndefined();
  });

  it("ignores a response of a window that already ended", () => {
    const limiter = makeGithubRateLimiter();

    limiter.recordResponse("/graphql", counted(4000), NOW);
    limiter.recordResponse("/graphql", counted(10, 5000, RESET_AT - 3600), NOW);

    expect(limiter.checkBudget("/graphql", "background", NOW)).toBeUndefined();
  });

  it.each([
    { name: "a 429", response: { status: 429, body: null, retryAfterSeconds: 90 } },
    {
      name: "a secondary rate limit 403",
      response: {
        status: 403,
        body: { message: "You have exceeded a secondary rate limit" },
        rateLimitRemaining: 4000,
      },
    },
    {
      name: "a 503 with Retry-After",
      response: { status: 503, body: null, retryAfterSeconds: 90 },
    },
  ])("pauses every bucket after $name, until the wait ends", ({ response }) => {
    const limiter = makeGithubRateLimiter();

    limiter.recordResponse("/repos/acme/web/issues", response, NOW);
    const wait = limiter.checkBudget("/graphql", "background", NOW);

    expect(wait).toBeGreaterThanOrEqual(60);
    expect(limiter.checkBudget("/search/issues", "interactive", NOW)).toBe(wait);
    expect(limiter.checkBudget("/graphql", "background", NOW + wait! * 1000)).toBeUndefined();
  });

  it("pauses only its own bucket when it is empty", () => {
    const limiter = makeGithubRateLimiter();

    limiter.recordResponse(
      "/repos/acme/web/issues",
      { ...counted(0), status: 403, body: { message: "API rate limit exceeded" } },
      NOW,
    );

    expect(limiter.checkBudget("/repos/acme/web/pulls", "interactive", NOW)).toBe(3600);
    expect(limiter.checkBudget("/graphql", "background", NOW)).toBeUndefined();
  });
});

describe("how the governor slows background feeds down", () => {
  /** Returns the delay of a feed on GraphQL, polled every 60 seconds, with `remaining` of 5,000 left. */
  const delayAt = (remaining: number) => {
    const limiter = makeGithubRateLimiter();
    limiter.recordResponse("/graphql", counted(remaining), NOW);
    return limiter.computePaceDelaySeconds(["graphql"], 60, NOW);
  };

  it("stretches the interval from 1 times at 30% left to 4 times at 15% and below", () => {
    expect([delayAt(4000), delayAt(1500), delayAt(1125), delayAt(750), delayAt(10)]).toEqual([
      undefined,
      undefined,
      150,
      240,
      240,
    ]);
  });

  it("calls a bucket tight at 30% left", () => {
    const limiter = makeGithubRateLimiter();

    limiter.recordResponse("/graphql", counted(1501), NOW);
    const loose = limiter.isTight("graphql", NOW);
    limiter.recordResponse("/graphql", counted(1500), NOW);

    expect({ loose, tight: limiter.isTight("graphql", NOW) }).toEqual({
      loose: false,
      tight: true,
    });
  });

  it("never waits past the window's reset", () => {
    const limiter = makeGithubRateLimiter();

    limiter.recordResponse("/graphql", counted(100, 5000, NOW / 1000 + 90), NOW);

    expect(limiter.computePaceDelaySeconds(["graphql"], 60, NOW)).toBe(90);
  });

  it("takes the longest of the feed's buckets, and only those", () => {
    const limiter = makeGithubRateLimiter();

    limiter.recordResponse("/repos/acme/web/pulls", counted(1125), NOW);
    limiter.recordResponse("/graphql", counted(750), NOW);

    expect(limiter.computePaceDelaySeconds(["core"], 60, NOW)).toBe(150);
    expect(limiter.computePaceDelaySeconds(["core", "graphql"], 60, NOW)).toBe(240);
  });

  it("waits out a pause GitHub asked for", () => {
    const limiter = makeGithubRateLimiter();

    limiter.recordResponse(
      "/repos/acme/web/pulls",
      { status: 429, body: null, retryAfterSeconds: 300 },
      NOW,
    );

    expect(limiter.computePaceDelaySeconds(["graphql"], 60, NOW)).toBe(300);
  });
});

describe("the governor of each Connection and token", () => {
  it("is one governor per Connection and token, until the ingest handle forgets them", () => {
    const first = readConnectionRateLimiter("governor-a", "token-1", NOW);

    const again = readConnectionRateLimiter("governor-a", "token-1", NOW);
    const otherConnection = readConnectionRateLimiter("governor-b", "token-1", NOW);
    forgetConnectionRateLimiters("governor-a");
    const afresh = readConnectionRateLimiter("governor-a", "token-1", NOW);
    forgetConnectionRateLimiters("governor-a");
    forgetConnectionRateLimiters("governor-b");

    expect(again).toBe(first);
    expect(otherConnection).not.toBe(first);
    expect(afresh).not.toBe(first);
  });

  it("keeps a new token apart, so the old token's late rate limit or counts never touch it", () => {
    const oldToken = readConnectionRateLimiter("signed-in-again", "token-a", NOW);
    const newToken = readConnectionRateLimiter("signed-in-again", "token-b", NOW);

    oldToken.recordResponse("/graphql", { status: 429, body: null, retryAfterSeconds: 60 }, NOW);
    oldToken.recordResponse("/graphql", counted(0), NOW);
    forgetConnectionRateLimiters("signed-in-again");

    expect(oldToken.checkBudget("/graphql", "interactive", NOW)).toBe(60);
    expect(newToken.checkBudget("/graphql", "background", NOW)).toBeUndefined();
  });

  it("drops a governor after an hour without use", () => {
    const idle = readConnectionRateLimiter("idle-lookup", "token-1", NOW);

    const later = NOW + 60 * 60 * 1000 + 1;
    const idleAgain = readConnectionRateLimiter("idle-lookup", "token-1", later);
    forgetConnectionRateLimiters("idle-lookup");

    expect(idleAgain).not.toBe(idle);
  });
});

describe("admitting a request", () => {
  it("counts what is in flight as spent, so two requests at the same time cannot both take the last unit", () => {
    const limiter = makeGithubRateLimiter();
    limiter.recordResponse("/graphql", counted(1), NOW);

    const first = limiter.admitRequest("/graphql", "interactive", NOW);
    const second = limiter.admitRequest("/graphql", "interactive", NOW);

    expect([first, second]).toEqual([undefined, 3600]);
  });

  it("lets one background request past the reserve's edge, and keeps the rest for interactive work", () => {
    const limiter = makeGithubRateLimiter();
    limiter.recordResponse("/graphql", counted(751), NOW);

    const poll = limiter.admitRequest("/graphql", "background", NOW);
    const racingPoll = limiter.admitRequest("/graphql", "background", NOW);
    const lookup = limiter.admitRequest("/graphql", "interactive", NOW);

    expect([poll, racingPoll, lookup]).toEqual([undefined, 3600, undefined]);
  });

  it("gives back the unit of a request that spent nothing, such as a 304, or that failed", () => {
    const limiter = makeGithubRateLimiter();
    limiter.recordResponse("/notifications", counted(751), NOW);

    // A conditional request that GitHub answers with a 304, which costs nothing.
    limiter.admitRequest("/notifications", "background", NOW);
    limiter.releaseRequest("/notifications");
    limiter.recordResponse("/notifications", { ...counted(751), status: 304 }, NOW);
    const afterNotModified = limiter.admitRequest("/notifications", "background", NOW);
    // That request could not reach GitHub, so it is released with no response.
    limiter.releaseRequest("/notifications");
    const afterFailure = limiter.admitRequest("/notifications", "background", NOW);

    expect([afterNotModified, afterFailure]).toEqual([undefined, undefined]);
  });

  it("keeps one request's unit while another of the same bucket ends", () => {
    const limiter = makeGithubRateLimiter();
    limiter.recordResponse("/graphql", counted(2), NOW);

    limiter.admitRequest("/graphql", "interactive", NOW);
    limiter.admitRequest("/graphql", "interactive", NOW);
    limiter.releaseRequest("/graphql");
    const third = limiter.admitRequest("/graphql", "interactive", NOW);
    const fourth = limiter.admitRequest("/graphql", "interactive", NOW);

    expect([third, fourth]).toEqual([undefined, 3600]);
  });
});

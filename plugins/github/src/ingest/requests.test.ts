/**
 * Tests how a feed's call fails on an error status, `fetchNewestItems`,
 * which reads a listing GitHub sorts oldest first from its last page
 * backwards, and `truncateRaw`, which keeps an event's `raw` within what the
 * host accepts.
 */
import { describe, expect, it } from "vitest";
import { Clock, Effect, Exit, Fiber, Result } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import { TEST_TOKEN } from "../actions/testing";
import { readStubRequestTarget, runAgainstStub, stubGithub, type StubResponse } from "../testing";
import { MAX_EMITTED_FIELD_BYTES, PluginError } from "@hercule/plugin-host";
import { GithubRateLimiter, makeGithubRateLimiter } from "../rate-limit";
import { countJsonBytes } from "../text";
import {
  fetchFeedResponse,
  fetchGraphql,
  fetchListing,
  fetchNewestItems,
  GithubHttpError,
  GithubRateLimited,
  truncateRaw,
} from "./requests";

/** The page GitHub's gateway sends when a request took too long. Invented, but the same shape. */
const GATEWAY_PAGE = "<html><body><h1>504 Gateway Time-out</h1></body></html>";

describe("a call that GitHub answers with an error status", () => {
  const gatewayTimeout: StubResponse = {
    status: 504,
    text: GATEWAY_PAGE,
    headers: { "x-github-request-id": "0400:1A2B:3C4D" },
  };

  it("fails a GraphQL query with a GithubHttpError holding the status and request id", async () => {
    const result = await runAgainstStub(
      fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {}),
      stubGithub(() => gatewayTimeout),
    );

    if (!Result.isFailure(result)) throw new Error("the query was expected to fail");
    expect(result.failure).toBeInstanceOf(GithubHttpError);
    expect(result.failure).toMatchObject({
      status: 504,
      method: "POST",
      path: "/graphql",
      requestId: "0400:1A2B:3C4D",
      message: "GitHub returned status 504 for POST /graphql (request id 0400:1A2B:3C4D)",
    });
  });

  it.each([502, 503, 504])(
    "fails with GithubRateLimited when a %s says how long to wait",
    async (status) => {
      const result = await runAgainstStub(
        fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {}),
        stubGithub(() => ({ ...gatewayTimeout, status, headers: { "retry-after": "90" } })),
      );

      expect(result).toEqual(Result.fail(new GithubRateLimited({ retryAfterSeconds: 90 })));
    },
  );

  it("pauses the Connection's other requests when a GraphQL 200 says RATE_LIMITED with requests left", async () => {
    const limiter = makeGithubRateLimiter();
    const stub = stubGithub(() => ({
      status: 200,
      body: { data: null, errors: [{ type: "RATE_LIMITED", message: "slow down" }] },
      headers: {
        "retry-after": "120",
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "4000",
        "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
      },
    }));
    const governed = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
      runAgainstStub(effect.pipe(Effect.provideService(GithubRateLimiter, limiter)), stub);

    const query = await governed(fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {}));
    const notifications = await governed(
      fetchFeedResponse({ method: "GET", path: "/notifications", token: TEST_TOKEN }),
    );

    expect(query).toEqual(Result.fail(new GithubRateLimited({ retryAfterSeconds: 120 })));
    expect(Result.isFailure(notifications) && notifications.failure).toBeInstanceOf(
      GithubRateLimited,
    );
    expect(stub.requests).toHaveLength(1);
  });

  it("fails a REST call with a PluginError holding the same message", async () => {
    const result = await runAgainstStub(
      fetchFeedResponse({ method: "GET", path: "/notifications", token: TEST_TOKEN }),
      stubGithub(() => gatewayTimeout),
    );

    if (!Result.isFailure(result)) throw new Error("the call was expected to fail");
    expect(result.failure).toBeInstanceOf(PluginError);
    expect(result.failure.message).toBe(
      "GitHub returned status 504 for GET /notifications (request id 0400:1A2B:3C4D)",
    );
  });

  it("names a next page by its path, without the cursor in its query", async () => {
    const result = await runAgainstStub(
      fetchListing({ method: "GET", path: "/notifications", token: TEST_TOKEN }, 2),
      stubGithub((request) =>
        readStubRequestTarget(request).query["page"] === undefined
          ? {
              status: 200,
              body: [],
              headers: {
                link: '<https://api.github.com/notifications?page=2&before=secret-cursor>; rel="next"',
              },
            }
          : { status: 502, body: { message: "Server Error" } },
      ),
    );

    if (!Result.isFailure(result)) throw new Error("the listing was expected to fail");
    expect(result.failure.message).toBe(
      "Reading another page of GET /notifications failed. GitHub returned status 502 for GET /notifications: Server Error",
    );
  });
});

const PATH = "/repos/acme/webshop/issues/7/events";

/** Returns the `Link` header GitHub sends with page `page` of `pages`. */
const buildLinkHeader = (page: number, pages: number): string => {
  const url = (target: number) =>
    `<https://api.github.com${PATH}?per_page=2&page=${String(target)}>`;
  return [
    ...(page < pages ? [`${url(page + 1)}; rel="next"`, `${url(pages)}; rel="last"`] : []),
    ...(page > 1 ? [`${url(page - 1)}; rel="prev"`, `${url(1)}; rel="first"`] : []),
  ].join(", ");
};

/**
 * Answers a listing of `count` items with ids 1 to `count`, two a page,
 * oldest first, with GitHub's `Link` header.
 */
const answerListing =
  (count: number) =>
  (request: HttpClientRequest.HttpClientRequest): StubResponse => {
    const page = Number(readStubRequestTarget(request).query["page"] ?? "1");
    const pages = Math.max(1, Math.ceil(count / 2));
    const ids = [page * 2 - 1, page * 2].filter((id) => id <= count);
    const link = buildLinkHeader(page, pages);
    return {
      status: 200,
      body: ids.map((id) => ({ id })),
      ...(link === "" ? {} : { headers: { link } }),
    };
  };

/** Reads the newest items of a listing of `count` items, wanting every item with an id of at least `oldestWanted`. */
const readNewest = async (count: number, maxPages: number, oldestWanted: number) => {
  const stub = stubGithub(answerListing(count));
  const result = await runAgainstStub(
    fetchNewestItems(
      { method: "GET", path: PATH, token: TEST_TOKEN, query: { per_page: "2" } },
      maxPages,
      (items) => Number(items[0]?.["id"] ?? 0) >= oldestWanted,
    ),
    stub,
  );
  const pages = stub.requests.map((request) =>
    Number(readStubRequestTarget(request).query["page"] ?? "1"),
  );
  return { result, pages };
};

describe("fetchNewestItems", () => {
  it("returns a listing of one page as it is", async () => {
    const { result, pages } = await readNewest(2, 3, 1);

    expect(Result.getOrThrow(result)).toEqual({
      items: [{ id: 1 }, { id: 2 }],
      truncated: false,
      itemsBefore: 0,
    });
    expect(pages).toEqual([1]);
  });

  it("reads back from the last page until the oldest item wanted is read", async () => {
    const { result, pages } = await readNewest(9, 5, 6);

    // Pages 5 (item 9), 4 (items 7 and 8) and 3 (items 5 and 6) after the first.
    expect(Result.getOrThrow(result)).toEqual({
      items: [5, 6, 7, 8, 9].map((id) => ({ id })),
      truncated: false,
      itemsBefore: 4,
    });
    expect(pages).toEqual([1, 5, 4, 3]);
  });

  it("stops at the page limit and says older items were left unread", async () => {
    const { result, pages } = await readNewest(9, 3, 1);

    expect(Result.getOrThrow(result)).toEqual({
      items: [7, 8, 9].map((id) => ({ id })),
      truncated: true,
      itemsBefore: 6,
    });
    expect(pages).toEqual([1, 5, 4]);
  });

  it("ends with the first page, already read, when every item is wanted", async () => {
    const { result, pages } = await readNewest(5, 5, 1);

    expect(Result.getOrThrow(result)).toEqual({
      items: [1, 2, 3, 4, 5].map((id) => ({ id })),
      truncated: false,
      itemsBefore: 0,
    });
    expect(pages).toEqual([1, 3, 2]);
  });

  it("fails when a listing with more pages has no link to its last page", async () => {
    const stub = stubGithub(() => ({
      status: 200,
      body: [{ id: 1 }],
      headers: { link: `<https://api.github.com${PATH}?after=abc>; rel="next"` },
    }));

    const result = await runAgainstStub(
      fetchNewestItems({ method: "GET", path: PATH, token: TEST_TOKEN }, 3, () => true),
      stub,
    );

    expect(Result.isFailure(result) && result.failure.message).toContain(
      `GitHub sent no link to the last page of GET ${PATH}`,
    );
  });
});

describe("truncateRaw", () => {
  it("cuts a string longer than 2,000 characters and leaves shorter values alone", () => {
    const raw = truncateRaw({ body: "a".repeat(5000), title: "short", count: 3, merged: false });

    expect(raw).toEqual({ body: "a".repeat(2000), title: "short", count: 3, merged: false });
  });

  it("keeps the first 20 items of a list, at any depth, and a shorter list whole", () => {
    const numbers = (count: number) => Array.from({ length: count }, (_, index) => index);

    const raw = truncateRaw({
      top: numbers(50),
      nested: { inner: [numbers(30)] },
      few: numbers(5),
    });

    expect(raw).toEqual({ top: numbers(20), nested: { inner: [numbers(20)] }, few: numbers(5) });
  });

  it("replaces a value that is still too large with a note that it was left out", () => {
    // 40 lists of 20 strings of 2,000 characters: 1.6 MB after every cut above.
    const wide = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        `list${String(index)}`,
        Array(20).fill("a".repeat(2000)),
      ]),
    );

    const raw = truncateRaw(wide);

    expect(countJsonBytes(raw)).toBeLessThanOrEqual(MAX_EMITTED_FIELD_BYTES);
    expect(Object.keys(raw)).toEqual(["omitted"]);
  });
});

describe("a request interrupted once its response has arrived", () => {
  it("still records what the response said before it gives its slot back", async () => {
    const resetAt = Math.floor(Date.now() / 1000) + 3600;
    const stub = stubGithub(() => ({
      status: 200,
      body: { data: { viewer: { login: "octocat" } } },
      headers: {
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetAt),
      },
    }));
    /**
     * Runs the query with a clock that counts its reads, and that interrupts
     * the query on read `interruptAt`. Returns the exit, the number of reads
     * and the governor.
     */
    const runQuery = async (interruptAt: number | undefined) => {
      const limiter = makeGithubRateLimiter();
      let reads = 0;
      const countingRead = Effect.gen(function* () {
        reads += 1;
        if (reads === interruptAt) {
          const self = yield* Effect.fiber;
          yield* Effect.forkDetach(Fiber.interrupt(self));
          yield* Effect.yieldNow;
        }
        return Date.now();
      });
      const exit = await Effect.runPromiseExit(
        Clock.clockWith((real) =>
          fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {}).pipe(
            Effect.provideService(Clock.Clock, {
              currentTimeMillis: countingRead,
              currentTimeMillisUnsafe: () => real.currentTimeMillisUnsafe(),
              currentTimeNanos: real.currentTimeNanos,
              currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe(),
              monotonicTimeNanos: real.monotonicTimeNanos,
              monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
              sleep: (duration) => real.sleep(duration),
            }),
          ),
        ).pipe(Effect.provideService(GithubRateLimiter, limiter), Effect.provide(stub.layer)),
      );
      return { exit, reads, limiter };
    };

    // The last read of the clock is the one that stamps the response, just before it is recorded.
    const { reads } = await runQuery(undefined);
    const { exit, limiter } = await runQuery(reads);

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(limiter.checkBudget("/graphql", "interactive", Date.now())).toBeGreaterThan(0);
  });
});

/**
 * Tests how the plugin calls GitHub under the rate-limit governor of a
 * Connection, through the module's own calls against a stub client: how
 * GitHub's answers fail, the buckets, the reserve for interactive work, the
 * waits GitHub asks for, how background feeds slow down, requests in flight,
 * and which Connections and tokens share a governor.
 */
import { describe, expect, it } from "vitest";
import { Clock, Effect, Exit, Fiber, Result } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import { PluginError } from "@hercule/plugin-host";
import { TEST_TOKEN } from "./actions/testing";
import {
  checkBackgroundBudget,
  computeFeedPaceDelay,
  fallBackOnGatewayFailure,
  fetchFeedResponse,
  fetchGraphql,
  forgetConnectionGovernors,
  governGithubRequests,
  GithubRateLimited,
  isBucketTight,
  sendGithub,
  type GithubBucket,
  type GithubPriority,
} from "./github-client";
import {
  buildFixedClock,
  recordGithubAnswer,
  runAgainstStub,
  stubGithub,
  type GithubStub,
  type StubResponse,
} from "./testing";

const NOW = Date.parse("2026-11-02T09:00:00Z");
/** The end of the current window: an hour from now, in seconds since the epoch. */
const RESET_AT = NOW / 1000 + 3600;

/** Returns an id no other test uses, so each test's Connection has a governor of its own. */
let connections = 0;
const newConnection = (): string => `governor-test-${String((connections += 1))}`;

/** A 200 that says `remaining` of `limit` are left in the window ending at `resetAt`. */
const counted = (
  remaining: number,
  limit = 5000,
  resetAt = RESET_AT,
): StubResponse & { readonly headers: Readonly<Record<string, string>> } => ({
  status: 200,
  body: {},
  headers: {
    "x-ratelimit-limit": String(limit),
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-reset": String(resetAt),
  },
});

/** A 403 that says nothing is left of the window ending at `resetAt`. */
const emptied = (resetAt = RESET_AT): StubResponse => ({
  ...counted(0, 5000, resetAt),
  status: 403,
  body: { message: "API rate limit exceeded" },
});

/** Runs `effect` at `at` against `stub`, under the governor of `connection` as `priority` work. */
const runGoverned = <A, E>(
  connection: string,
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  options: { readonly stub?: GithubStub; readonly priority?: GithubPriority; readonly at?: number },
) =>
  runAgainstStub(
    effect.pipe(
      governGithubRequests(connection, TEST_TOKEN, options.priority ?? "background"),
      Effect.provideService(Clock.Clock, buildFixedClock(options.at ?? NOW)),
    ),
    options.stub ?? stubGithub(() => counted(4999)),
  );

/** The path of a request GitHub counts in each bucket. */
const BUCKET_PATHS: Record<GithubBucket, string> = {
  core: "/repos/acme/web/pulls",
  search: "/search/issues",
  graphql: "/graphql",
};

/**
 * Returns how many seconds a request to `bucket` must wait, or undefined
 * when it may be sent: background work asks `checkBackgroundBudget`, and
 * interactive work sends one and sees whether it was refused.
 */
const readWait = async (
  connection: string,
  bucket: GithubBucket,
  priority: GithubPriority,
  at = NOW,
): Promise<number | undefined> => {
  const path = BUCKET_PATHS[bucket];
  const result = await runGoverned(
    connection,
    priority === "background"
      ? checkBackgroundBudget(path)
      : sendGithub({ method: "GET", path, token: TEST_TOKEN }),
    // An answer that changes nothing the governor knows.
    { priority, at, stub: stubGithub(() => ({ status: 304 })) },
  );
  return Result.isFailure(result) && result.failure instanceof GithubRateLimited
    ? result.failure.retryAfterSeconds
    : undefined;
};

/** Records `response` as the answer to a request to `bucket`. */
const record = (connection: string, bucket: GithubBucket, response: StubResponse, at = NOW) =>
  recordGithubAnswer(connection, BUCKET_PATHS[bucket], response, at);

/** Returns the delay of a feed polled every 60 seconds that uses `buckets`. */
const readPace = async (connection: string, buckets: ReadonlyArray<GithubBucket>, at = NOW) =>
  Result.getOrThrow(await runGoverned(connection, computeFeedPaceDelay(buckets, 60), { at }));

describe("a call that GitHub refuses", () => {
  const gatewayTimeout: StubResponse = {
    status: 504,
    text: "<html><body><h1>504 Gateway Time-out</h1></body></html>",
    headers: { "x-github-request-id": "0400:1A2B:3C4D" },
  };

  it("fails a GraphQL query and a REST call with a PluginError naming the status and request id", async () => {
    const stub = stubGithub(() => gatewayTimeout);

    const query = await runAgainstStub(
      fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {}),
      stub,
    );
    const call = await runAgainstStub(
      fetchFeedResponse({ method: "GET", path: "/notifications", token: TEST_TOKEN }),
      stub,
    );

    expect(Result.isFailure(query) && query.failure).toBeInstanceOf(PluginError);
    expect(Result.isFailure(query) && query.failure.message).toBe(
      "GitHub returned status 504 for POST /graphql (request id 0400:1A2B:3C4D)",
    );
    expect(Result.isFailure(call) && call.failure.message).toBe(
      "GitHub returned status 504 for GET /notifications (request id 0400:1A2B:3C4D)",
    );
  });

  it("fails with GithubRateLimited when a 502, 503, or 504 carries Retry-After", async () => {
    for (const status of [502, 503, 504]) {
      const result = await runAgainstStub(
        fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {}),
        stubGithub(() => ({ ...gatewayTimeout, status, headers: { "retry-after": "90" } })),
      );
      expect(result, String(status)).toEqual(
        Result.fail(new GithubRateLimited({ retryAfterSeconds: 90 })),
      );
    }
  });

  it("reads again with the fallback when the gateway gives up, and passes any other failure on", async () => {
    const read = (status: number) =>
      fallBackOnGatewayFailure(
        fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {}),
        (detail) => Effect.succeed(`fell back after ${detail}`),
      ).pipe((effect) =>
        runAgainstStub(
          effect,
          stubGithub(() => ({ ...gatewayTimeout, status })),
        ),
      );

    const gateway = await read(502);
    const refused = await read(500);

    expect(gateway).toEqual(
      Result.succeed("fell back after status 502 (request id 0400:1A2B:3C4D)"),
    );
    expect(Result.isFailure(refused) && refused.failure.message).toBe(
      "GitHub returned status 500 for POST /graphql (request id 0400:1A2B:3C4D)",
    );
  });

  it("fails a GraphQL 200 that says RATE_LIMITED with GithubRateLimited, and pauses the Connection's other requests", async () => {
    const connection = newConnection();
    const stub = stubGithub(() => ({
      status: 200,
      body: { data: null, errors: [{ type: "RATE_LIMITED", message: "slow down" }] },
      headers: { ...counted(4000).headers, "retry-after": "120" },
    }));

    const query = await runGoverned(
      connection,
      fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {}),
      { stub },
    );
    const notifications = await runGoverned(
      connection,
      fetchFeedResponse({ method: "GET", path: "/notifications", token: TEST_TOKEN }),
      { stub },
    );

    expect(query).toEqual(Result.fail(new GithubRateLimited({ retryAfterSeconds: 120 })));
    expect(notifications).toEqual(Result.fail(new GithubRateLimited({ retryAfterSeconds: 120 })));
    expect(stub.requests).toHaveLength(1);
  });
});

describe("the governor's budget", () => {
  it("keeps each bucket apart, and rounds the reserve down to whole requests: 4 of search's 30", async () => {
    const connection = newConnection();
    const searchReset = NOW / 1000 + 60;

    await record(connection, "search", counted(5, 30, searchReset));
    const five = await readWait(connection, "search", "background");
    await record(connection, "search", counted(4, 30, searchReset));
    const four = await readWait(connection, "search", "background");

    expect({ five, four }).toEqual({ five: undefined, four: 60 });
    expect(await readWait(connection, "core", "background")).toBeUndefined();
    expect(await readWait(connection, "graphql", "background")).toBeUndefined();
  });

  it("stops background work at 15% left, and lets interactive work spend the rest", async () => {
    const connection = newConnection();

    await record(connection, "graphql", counted(751));
    const above = await readWait(connection, "graphql", "background");
    await record(connection, "graphql", counted(750));
    const atReserve = await readWait(connection, "graphql", "background");
    const interactive = await readWait(connection, "graphql", "interactive");
    await record(connection, "graphql", counted(0));
    const empty = await readWait(connection, "graphql", "interactive");

    expect({ above, atReserve, interactive, empty }).toEqual({
      above: undefined,
      atReserve: 3600,
      interactive: undefined,
      empty: 3600,
    });
  });

  it("keeps what it knows when a response has no rate-limit headers, and the lowest count of one window", async () => {
    const connection = newConnection();

    await record(connection, "graphql", counted(100));
    await record(connection, "graphql", { status: 304 });
    // A response that left earlier arrives later, with more left.
    await record(connection, "graphql", counted(4000));

    expect(await readWait(connection, "graphql", "background")).toBe(3600);
  });

  it("starts afresh when a response of a newer window arrives, which ends the wait for an empty bucket", async () => {
    const connection = newConnection();
    const answers = [emptied(), counted(4999, 5000, RESET_AT + 3600)];
    const read = fetchFeedResponse({ method: "GET", path: "/graphql", token: TEST_TOKEN });

    // Both requests are out before either answer is recorded.
    await runGoverned(connection, Effect.all([read, read].map(Effect.result), { concurrency: 2 }), {
      stub: stubGithub(() => answers.shift()!),
      priority: "interactive",
    });

    expect(await readWait(connection, "graphql", "background")).toBeUndefined();
    expect(await readPace(connection, ["graphql"])).toBeUndefined();
  });
  it("lets no late refusal of an older window pause the newer one", async () => {
    const connection = newConnection();
    const graphqlRateLimited: StubResponse = {
      ...counted(10),
      body: { data: null, errors: [{ type: "RATE_LIMITED" }] },
    };

    await record(connection, "graphql", counted(4000, 5000, RESET_AT + 3600));
    await record(connection, "graphql", emptied());
    await record(connection, "core", counted(4000, 5000, RESET_AT + 3600));
    await record(connection, "core", {
      ...counted(4000),
      status: 429,
      headers: { ...counted(4000).headers, "retry-after": "90" },
    });
    await runGoverned(connection, fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {}), {
      stub: stubGithub(() => graphqlRateLimited),
    });

    expect(await readWait(connection, "graphql", "background")).toBeUndefined();
  });

  it.each<{ readonly name: string; readonly response: StubResponse }>([
    { name: "a 429", response: { status: 429, headers: { "retry-after": "90" } } },
    {
      name: "a secondary rate limit 403",
      response: {
        status: 403,
        body: { message: "You have exceeded a secondary rate limit" },
        headers: { "x-ratelimit-remaining": "4000" },
      },
    },
    { name: "a 503 with Retry-After", response: { status: 503, headers: { "retry-after": "90" } } },
  ])("pauses every bucket after $name, until the wait ends", async ({ response }) => {
    const connection = newConnection();

    await record(connection, "core", response);
    const wait = await readWait(connection, "graphql", "background");

    expect(wait).toBeGreaterThanOrEqual(60);
    expect(await readWait(connection, "search", "interactive")).toBe(wait);
    expect(await readWait(connection, "graphql", "background", NOW + wait! * 1000)).toBeUndefined();
  });

  it("pauses only its own bucket when it is empty", async () => {
    const connection = newConnection();

    await record(connection, "core", emptied());

    expect(await readWait(connection, "core", "interactive")).toBe(3600);
    expect(await readWait(connection, "graphql", "background")).toBeUndefined();
  });
});

describe("how the governor slows background feeds down", () => {
  /** Returns the delay of a feed on GraphQL with `remaining` of 5,000 left. */
  const delayAt = async (remaining: number) => {
    const connection = newConnection();
    await record(connection, "graphql", counted(remaining));
    return readPace(connection, ["graphql"]);
  };

  it("stretches the interval from 1 times at 30% left to 4 times at 15% and below", async () => {
    const delays = [];
    for (const remaining of [4000, 1500, 1125, 750, 10]) delays.push(await delayAt(remaining));

    expect(delays).toEqual([undefined, undefined, 150, 240, 240]);
  });

  it("calls a bucket tight at 30% left", async () => {
    const connection = newConnection();
    const readTight = async () =>
      Result.getOrThrow(await runGoverned(connection, isBucketTight("graphql"), {}));

    await record(connection, "graphql", counted(1501));
    const loose = await readTight();
    await record(connection, "graphql", counted(1500));

    expect({ loose, tight: await readTight() }).toEqual({ loose: false, tight: true });
  });

  it("never waits past the window's reset", async () => {
    const connection = newConnection();

    await record(connection, "graphql", counted(100, 5000, NOW / 1000 + 90));

    expect(await readPace(connection, ["graphql"])).toBe(90);
  });

  it("takes the longest of the feed's buckets, and only those", async () => {
    const connection = newConnection();

    await record(connection, "core", counted(1125));
    await record(connection, "graphql", counted(750));

    expect(await readPace(connection, ["core"])).toBe(150);
    expect(await readPace(connection, ["core", "graphql"])).toBe(240);
  });

  it("waits out a pause GitHub asked for", async () => {
    const connection = newConnection();

    await record(connection, "core", { status: 429, headers: { "retry-after": "300" } });

    expect(await readPace(connection, ["graphql"])).toBe(300);
  });
});

describe("the governor of each Connection and token", () => {
  /** A 429 that asks for a minute's wait. */
  const slowDown: StubResponse = { status: 429, headers: { "retry-after": "60" } };

  it("is shared by one Connection and token, apart from other Connections, until it is forgotten", async () => {
    const connection = newConnection();
    const other = newConnection();

    await record(connection, "core", slowDown);
    const again = await readWait(connection, "core", "background");
    const otherConnection = await readWait(other, "core", "background");
    forgetConnectionGovernors(connection);
    const afresh = await readWait(connection, "core", "background");

    expect({ again, otherConnection, afresh }).toEqual({
      again: 60,
      otherConnection: undefined,
      afresh: undefined,
    });
  });

  it("keeps a new token apart, so the old token's rate limit never touches it", async () => {
    const connection = newConnection();

    await record(connection, "graphql", slowDown);
    const newToken = await runAgainstStub(
      checkBackgroundBudget("/graphql").pipe(
        governGithubRequests(connection, "ghp_a-new-token", "background"),
        Effect.provideService(Clock.Clock, buildFixedClock(NOW)),
      ),
      stubGithub(() => ({ status: 304 })),
    );

    expect(await readWait(connection, "graphql", "background")).toBe(60);
    expect(Result.isSuccess(newToken)).toBe(true);
  });

  it("drops a governor after an hour without use", async () => {
    const connection = newConnection();
    await record(connection, "graphql", counted(100, 5000, NOW / 1000 + 2 * 3600));

    const later = NOW + 60 * 60 * 1000 + 1;

    expect(await readWait(connection, "graphql", "background", later)).toBeUndefined();
  });
});

describe("requests in flight", () => {
  it("counts what is in flight as spent, so two requests at the same time cannot both take the last unit", async () => {
    const connection = newConnection();
    await record(connection, "graphql", counted(1));
    const stub = stubGithub(() => counted(0));
    const send = runGoverned(
      connection,
      Effect.all(
        [
          Effect.result(fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {})),
          Effect.result(fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {})),
        ],
        { concurrency: "unbounded" },
      ),
      { stub, priority: "interactive" },
    );

    const results = Result.getOrThrow(await send);

    expect(stub.requests).toHaveLength(1);
    expect(results.map((result) => Result.isFailure(result) && result.failure._tag)).toContain(
      "GithubRateLimited",
    );
  });

  it("lets one background request past the reserve's edge, and keeps the rest for interactive work", async () => {
    const connection = newConnection();
    await record(connection, "graphql", counted(751));
    const stub = stubGithub(() => counted(751));
    const read = fetchFeedResponse({ method: "GET", path: "/graphql", token: TEST_TOKEN });
    const lookup = read.pipe(governGithubRequests(connection, TEST_TOKEN, "interactive"));

    const results = Result.getOrThrow(
      await runGoverned(
        connection,
        Effect.all([read, read, lookup].map(Effect.result), { concurrency: "unbounded" }),
        { stub },
      ),
    );

    expect(stub.requests).toHaveLength(2);
    expect(results.map(Result.isSuccess)).toEqual([true, false, true]);
  });
  it("gives back the unit of a request that spent nothing, such as a 304, or that failed", async () => {
    const connection = newConnection();
    await record(connection, "core", counted(751));
    const send = (stub: GithubStub) =>
      runGoverned(
        connection,
        fetchFeedResponse({ method: "GET", path: "/notifications", token: TEST_TOKEN }),
        { stub },
      );

    await send(stubGithub(() => ({ status: 304 })));
    const afterNotModified = await readWait(connection, "core", "background");
    await send(stubGithub(() => ({ status: 401 })));
    const afterFailure = await readWait(connection, "core", "background");

    expect([afterNotModified, afterFailure]).toEqual([undefined, undefined]);
  });

  it("still records a response that arrived before the request was interrupted", async () => {
    const connection = newConnection();
    const stub = stubGithub(() => ({
      status: 200,
      body: { data: { viewer: { login: "octocat" } } },
      headers: counted(0).headers,
    }));
    /** Runs the query under `governed`, interrupting it on clock read `interruptAt`. */
    const runQuery = async (governed: string, interruptAt: number | undefined) => {
      let reads = 0;
      const countingRead = Effect.gen(function* () {
        reads += 1;
        if (reads === interruptAt) {
          const self = yield* Effect.fiber;
          yield* Effect.forkDetach(Fiber.interrupt(self));
          yield* Effect.yieldNow;
        }
        return NOW;
      });
      const exit = await Effect.runPromiseExit(
        fetchGraphql(TEST_TOKEN, "query { viewer { login } }", {}).pipe(
          governGithubRequests(governed, TEST_TOKEN, "interactive"),
          Effect.provideService(Clock.Clock, {
            ...buildFixedClock(NOW),
            currentTimeMillis: countingRead,
          }),
          Effect.provide(stub.layer),
        ),
      );
      return { exit, reads };
    };

    // The last read of the clock is the one that stamps the response, just before it is recorded.
    const { reads } = await runQuery(newConnection(), undefined);
    const { exit } = await runQuery(connection, reads);

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(await readWait(connection, "graphql", "interactive")).toBe(3600);
  });
});

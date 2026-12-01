/**
 * Tests what every feed shares: how GitHub's failures and rate limits reach
 * the host, the token, the config, and the watch list read on every poll.
 */
import { describe, expect, it } from "vitest";
import { Effect, Result } from "effect";
import * as HttpClientError from "effect/http/HttpClientError";
import { AuthError, PluginError } from "@hercule/plugin-host";
import {
  buildIngestHarness,
  runAgainstStub,
  stubGithub,
  stubHttpClient,
  type GithubStub,
  type IngestHarness,
  type StubResponse,
  TEST_IDENTITY,
} from "../testing";
import type { GithubConnectionConfig } from "../connection-type";
import {
  makeGithubIngestMemory,
  openGithubIngest,
  pollGithubFeed,
  type GithubFeed,
  type GithubIngestMemory,
} from "./index";

/** Polls `feed` once against `stub` and returns the result, success or failure. */
const poll = (
  stub: GithubStub,
  feed: GithubFeed = "notifications",
  harness: IngestHarness = buildIngestHarness(),
  config: GithubConnectionConfig = {},
) =>
  runAgainstStub(
    pollGithubFeed(feed, config, harness.context, TEST_IDENTITY, makeGithubIngestMemory()),
    stub,
  );

/** The Connection the ingest tests open: the test user's account. */
const TEST_CONNECTION = {
  id: "conn_1",
  accountId: TEST_IDENTITY.accountId,
  displayName: TEST_IDENTITY.login,
};

/** Returns a stub that answers every request with `response`. */
const answerAlways = (response: StubResponse): GithubStub => stubGithub(() => response);

describe("a GitHub feed's poll", () => {
  it("fails with an AuthError when GitHub rejects the token", async () => {
    const result = await poll(answerAlways({ status: 401, body: { message: "Bad credentials" } }));

    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) return;
    expect(result.failure).toBeInstanceOf(AuthError);
    expect(result.failure.message).toContain("Bad credentials");
  });

  it("fails with an AuthError when the Connection holds no token", async () => {
    const result = await poll(
      answerAlways({ status: 200, body: [] }),
      "notifications",
      buildIngestHarness({}),
    );

    expect(Result.isFailure(result) && result.failure instanceof AuthError).toBe(true);
  });

  it("fails with a PluginError on a server error, naming the request", async () => {
    const result = await poll(answerAlways({ status: 502, body: { message: "Server Error" } }));

    expect(Result.isFailure(result)).toBe(true);
    if (!Result.isFailure(result)) return;
    expect(result.failure).toBeInstanceOf(PluginError);
    expect(result.failure.message).toContain("502");
    expect(result.failure.message).toContain("GET /notifications");
  });

  it("fails with a PluginError when GitHub cannot be reached", async () => {
    const stub = stubHttpClient((request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: "connection refused",
          }),
        }),
      ),
    );

    const result = await poll(stub);

    expect(Result.isFailure(result) && result.failure instanceof PluginError).toBe(true);
  });

  it("succeeds with GitHub's Retry-After as the wait when rate limited", async () => {
    const limited = await poll(answerAlways({ status: 429, headers: { "retry-after": "90" } }));
    const forbidden = await poll(
      answerAlways({
        status: 403,
        body: { message: "secondary rate limit" },
        headers: { "retry-after": "30" },
      }),
    );

    expect(limited).toEqual(Result.succeed({ nextAfterSeconds: 90 }));
    expect(forbidden).toEqual(Result.succeed({ nextAfterSeconds: 30 }));
  });

  it("waits until the rate limit resets when the token has no requests left", async () => {
    const resetAt = Math.floor(Date.now() / 1000) + 600;

    const result = await poll(
      answerAlways({
        status: 403,
        body: { message: "API rate limit exceeded" },
        headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetAt) },
      }),
    );

    expect(Result.isSuccess(result)).toBe(true);
    if (!Result.isSuccess(result)) return;
    expect(result.success.nextAfterSeconds).toBeGreaterThanOrEqual(599);
    expect(result.success.nextAfterSeconds).toBeLessThanOrEqual(600);
  });

  it("treats a 403 that is not a rate limit as a failure", async () => {
    const result = await poll(
      answerAlways({
        status: 403,
        body: { message: "Resource not accessible by personal access token" },
      }),
    );

    expect(Result.isFailure(result) && result.failure instanceof PluginError).toBe(true);
  });

  it("reads the watch list on every poll, so a Resource linked later is watched from the next poll", async () => {
    const harness = buildIngestHarness();
    // Every repository is empty, so a first poll only records its state.
    const stub = answerAlways({ status: 200, body: [] });
    const config = { repos: ["Octocat/Spoon-Knife"] };

    /** Returns the keys of the repositories the repos feed keeps state for. */
    const listRepoKeys = () => [...harness.state.keys()].filter((key) => key.startsWith("repos/"));

    await poll(stub, "repos", harness, config);
    expect(listRepoKeys()).toEqual(["repos/octocat/spoon-knife"]);

    harness.resources.push({
      id: "res_1",
      kind: "repo",
      label: null,
      remote: "github.com/octocat/hello-world",
    });
    await poll(stub, "repos", harness, config);

    expect(listRepoKeys().sort()).toEqual([
      "repos/octocat/hello-world",
      "repos/octocat/spoon-knife",
    ]);
    expect(harness.events).toEqual([]);
  });
});

describe("the rate limits the feeds of one Connection share", () => {
  /** Polls `feed` once against `stub` with the handle's `memory`, watching one repository. */
  const pollShared = (
    stub: GithubStub,
    feed: GithubFeed,
    memory: GithubIngestMemory,
    harness: IngestHarness = buildIngestHarness(),
  ) =>
    runAgainstStub(
      pollGithubFeed(feed, { repos: ["acme/web"] }, harness.context, TEST_IDENTITY, memory),
      stub,
    );

  /** Returns the rate-limit headers of a window that ends in an hour, with `remaining` of 5,000 left. */
  const counted = (remaining: number, resetInSeconds = 3600) => ({
    "x-ratelimit-limit": "5000",
    "x-ratelimit-remaining": String(remaining),
    "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + resetInSeconds),
  });

  it.each([
    { name: "a 429", response: { status: 429, headers: { "retry-after": "120" } } },
    {
      name: "a secondary rate limit 403",
      response: {
        status: 403,
        body: { message: "You have exceeded a secondary rate limit" },
        headers: { "retry-after": "120", ...counted(4000) },
      },
    },
    {
      name: "a 503 with Retry-After",
      response: { status: 503, headers: { "retry-after": "120" } },
    },
  ])(
    "pauses every other feed after $name on one, without sending another request",
    async ({ response }) => {
      const memory = makeGithubIngestMemory();
      const stub = answerAlways(response);

      const limited = await pollShared(stub, "repos", memory);
      const sent = stub.requests.length;
      const others = [
        await pollShared(stub, "checks", memory),
        await pollShared(stub, "notifications", memory),
      ];

      expect(limited).toEqual(Result.succeed({ nextAfterSeconds: 120 }));
      expect(stub.requests).toHaveLength(sent);
      for (const other of others) {
        expect(Result.isSuccess(other)).toBe(true);
        if (!Result.isSuccess(other)) continue;
        expect(other.success.nextAfterSeconds).toBeGreaterThanOrEqual(119);
        expect(other.success.nextAfterSeconds).toBeLessThanOrEqual(120);
      }
    },
  );

  it("slows a feed down as its bucket runs low, and back to normal once the window resets", async () => {
    const memory = makeGithubIngestMemory();
    let headers: Record<string, string> = counted(1125);
    const stub = stubGithub(() => ({ status: 200, body: [], headers }));

    const low = await pollShared(stub, "notifications", memory);
    headers = counted(4999, 7200);
    const reset = await pollShared(stub, "notifications", memory);

    expect(low).toEqual(Result.succeed({ nextAfterSeconds: 150 }));
    expect(reset).toEqual(Result.succeed({}));
  });

  it("keeps the last 15% of a bucket from background polls, sending nothing", async () => {
    const memory = makeGithubIngestMemory();
    const stub = stubGithub(() => ({ status: 200, body: [], headers: counted(750, 600) }));

    await pollShared(stub, "notifications", memory);
    const sent = stub.requests.length;
    const held = await pollShared(stub, "notifications", memory);

    expect(stub.requests).toHaveLength(sent);
    expect(Result.isSuccess(held)).toBe(true);
    if (!Result.isSuccess(held)) return;
    expect(held.success.nextAfterSeconds).toBeGreaterThanOrEqual(599);
    expect(held.success.nextAfterSeconds).toBeLessThanOrEqual(600);
  });
});

describe("openGithubIngest", () => {
  it("refuses a Connection whose config is invalid", async () => {
    const harness = buildIngestHarness();

    const result = await Effect.runPromise(
      Effect.result(
        openGithubIngest({ ...TEST_CONNECTION, config: { checksWindowDays: 90 } }, harness.context),
      ),
    );

    expect(Result.isFailure(result) && result.failure instanceof PluginError).toBe(true);
  });

  it("opens a Connection with the empty config", async () => {
    const harness = buildIngestHarness();

    const result = await Effect.runPromise(
      Effect.result(openGithubIngest({ ...TEST_CONNECTION, config: {} }, harness.context)),
    );

    expect(Result.isSuccess(result)).toBe(true);
  });
});

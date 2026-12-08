/**
 * Tests how the plugin sends a request to GitHub: where it may send the
 * token, how long it waits for an answer, and how it tells a rate-limited
 * response from any other refusal.
 */
import { describe, expect, it } from "vitest";
import { Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import {
  computeRateLimitWaitSeconds,
  GITHUB_REQUEST_TIMEOUT,
  isRateLimited,
  MAX_GITHUB_RESPONSE_BYTES,
  parseRetryAfter,
  requestGithub,
  type GithubResponse,
} from "./api";
import { TEST_TOKEN } from "./actions/testing";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { runAgainstStub, stubGithub, stubHttpClient } from "./testing";

/** Builds a response with this status, and these rate-limit headers and body, already parsed. */
const buildResponse = (
  status: number,
  fields: Partial<
    Pick<GithubResponse, "retryAfterSeconds" | "rateLimitRemaining" | "rateLimitResetAt" | "body">
  > = {},
): GithubResponse => ({ status, body: null, ...fields });

/** The page GitHub's gateway sends when a request took too long. Invented, but the same shape. */
const GATEWAY_PAGE = "<!DOCTYPE html><html><body><h1>502 Bad Gateway</h1></body></html>";

describe("requestGithub", () => {
  it("returns an error status whose body is not JSON with a null body, its status and request id", async () => {
    const stub = stubGithub(() => ({
      status: 502,
      text: GATEWAY_PAGE,
      headers: { "x-github-request-id": "0400:1A2B:3C4D", "retry-after": "30" },
    }));

    const outcome = await runAgainstStub(
      requestGithub({ method: "POST", path: "/graphql", token: TEST_TOKEN }),
      stub,
    );

    expect(outcome).toEqual(
      Result.succeed({
        status: 502,
        body: null,
        requestId: "0400:1A2B:3C4D",
        retryAfterSeconds: 30,
      }),
    );
  });

  it("fails on a successful response whose body is not JSON, naming the request and its id but not the body", async () => {
    const stub = stubGithub(() => ({
      status: 200,
      text: GATEWAY_PAGE,
      headers: { "x-github-request-id": "0400:1A2B:3C4D" },
    }));

    const outcome = await runAgainstStub(
      requestGithub({
        method: "GET",
        path: "/search/issues",
        token: TEST_TOKEN,
        query: { q: "secret words" },
      }),
      stub,
    );

    if (!Result.isFailure(outcome)) throw new Error("the request was expected to fail");
    expect(outcome.failure.message).toBe(
      "GitHub answered GET /search/issues with status 200 and a body that is not JSON (request id 0400:1A2B:3C4D).",
    );
  });

  it("keeps status and headers of 5xx responses whose body breaks off, and fails 200 responses", async () => {
    for (const [status, kept] of [
      [502, true],
      [200, false],
    ] as const) {
      const broken = new ReadableStream({
        pull: (controller) => controller.error(new Error("connection reset")),
      });
      const stub = stubHttpClient((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(broken, {
              status,
              headers: { "x-github-request-id": "0400:1A2B:3C4D", "retry-after": "30" },
            }),
          ),
        ),
      );
      const outcome = await runAgainstStub(
        requestGithub({ method: "POST", path: "/graphql", token: TEST_TOKEN }),
        stub,
      );
      if (kept) {
        expect(outcome, String(status)).toEqual(
          Result.succeed({
            status,
            body: null,
            requestId: "0400:1A2B:3C4D",
            retryAfterSeconds: 30,
          }),
        );
      } else {
        expect(Result.isFailure(outcome) && outcome.failure._tag, String(status)).toBe(
          "GithubUnreachable",
        );
      }
    }
  });

  it("keeps status and headers of 5xx responses whose body stalls past the timeout, and fails 200 responses", async () => {
    for (const [status, kept] of [
      [503, true],
      [200, false],
    ] as const) {
      const stalled = new ReadableStream({ pull: () => new Promise<void>(() => {}) });
      const stub = stubHttpClient((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(stalled, {
              status,
              headers: { "x-github-request-id": "0400:1A2B:3C4D", "retry-after": "90" },
            }),
          ),
        ),
      );
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const running = yield* Effect.forkChild(
            Effect.result(requestGithub({ method: "POST", path: "/graphql", token: TEST_TOKEN })),
          );
          yield* TestClock.adjust(GITHUB_REQUEST_TIMEOUT);
          return yield* Fiber.join(running);
        }).pipe(Effect.provide(stub.layer), Effect.provide(TestClock.layer())),
      );
      if (kept) {
        expect(outcome, String(status)).toEqual(
          Result.succeed({
            status,
            body: null,
            requestId: "0400:1A2B:3C4D",
            retryAfterSeconds: 90,
          }),
        );
      } else {
        expect(Result.isFailure(outcome) && outcome.failure.message, String(status)).toContain(
          "did not answer POST /graphql within 30 seconds",
        );
      }
    }
  });

  it("returns an empty successful body as null", async () => {
    const outcome = await runAgainstStub(
      requestGithub({ method: "DELETE", path: "/x", token: TEST_TOKEN }),
      stubGithub(() => ({ status: 204 })),
    );

    expect(outcome).toEqual(Result.succeed({ status: 204, body: null }));
  });

  it("stops reading a body past the most it reads, and fails saying so", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    let pulled = 0;
    // A body that never ends, with no Content-Length, as a runaway answer would be.
    const endless = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        pulled++;
        controller.enqueue(chunk);
      },
    });
    const outcome = await runAgainstStub(
      requestGithub({ method: "GET", path: "/repos/acme/shop/pulls/1/files", token: TEST_TOKEN }),
      stubHttpClient((request) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, new Response(endless))),
      ),
    );

    expect(Result.isFailure(outcome) && outcome.failure.message).toContain(
      "GitHub's response to GET /repos/acme/shop/pulls/1/files is larger than 32 MiB",
    );
    expect(pulled * chunk.byteLength).toBeLessThan(
      MAX_GITHUB_RESPONSE_BYTES + 4 * chunk.byteLength,
    );
  });

  it("fails at once on a Content-Length past the most it reads", async () => {
    const outcome = await runAgainstStub(
      requestGithub({ method: "GET", path: "/x", token: TEST_TOKEN }),
      stubGithub(() => ({
        status: 200,
        body: {},
        headers: { "content-length": String(MAX_GITHUB_RESPONSE_BYTES + 1) },
      })),
    );

    expect(Result.isFailure(outcome) && outcome.failure.message).toContain("larger than 32 MiB");
  });

  it("sends a path to GitHub's API with the token", async () => {
    const stub = stubGithub(() => ({ status: 200, body: {} }));

    const outcome = await runAgainstStub(
      requestGithub({ method: "GET", path: "/user", token: TEST_TOKEN }),
      stub,
    );

    expect(Result.isSuccess(outcome)).toBe(true);
    expect(stub.requests.map((request) => request.url)).toEqual(["https://api.github.com/user"]);
    expect(stub.requests[0]?.headers["authorization"]).toBe(`Bearer ${TEST_TOKEN}`);
  });

  it("refuses to send the token to a full URL on another origin", async () => {
    const stub = stubGithub(() => ({ status: 200, body: {} }));

    const outcome = await runAgainstStub(
      requestGithub({ method: "GET", path: "https://example.com/user", token: TEST_TOKEN }),
      stub,
    );

    if (!Result.isFailure(outcome)) throw new Error("the request was expected to fail");
    expect(outcome.failure._tag).toBe("GithubUnreachable");
    expect(outcome.failure.message).toContain("https://example.com");
    expect(stub.requests).toEqual([]);
  });

  it("refuses a path that would move the request to another host", async () => {
    const stub = stubGithub(() => ({ status: 200, body: {} }));

    const outcome = await runAgainstStub(
      requestGithub({ method: "GET", path: "@example.com/user", token: TEST_TOKEN }),
      stub,
    );

    expect(Result.isFailure(outcome)).toBe(true);
    expect(stub.requests).toEqual([]);
  });

  it("refuses to follow a next-page link to another origin", async () => {
    const stub = stubGithub(() => ({
      status: 200,
      body: [],
      headers: { link: '<https://example.com/repos?page=2>; rel="next"' },
    }));

    const outcome = await runAgainstStub(
      Effect.gen(function* () {
        const first = yield* requestGithub({ method: "GET", path: "/repos", token: TEST_TOKEN });
        return yield* requestGithub({
          method: "GET",
          path: first.nextPageUrl ?? "",
          token: TEST_TOKEN,
        });
      }),
      stub,
    );

    expect(Result.isFailure(outcome)).toBe(true);
    expect(stub.requests.map((request) => request.url)).toEqual(["https://api.github.com/repos"]);
  });

  it("fails as unreachable when GitHub does not answer in time", async () => {
    const stub = stubHttpClient(() => Effect.never);

    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const running = yield* Effect.forkChild(
          Effect.result(requestGithub({ method: "GET", path: "/user", token: TEST_TOKEN })),
        );
        yield* TestClock.adjust(GITHUB_REQUEST_TIMEOUT);
        return yield* Fiber.join(running);
      }).pipe(Effect.provide(stub.layer), Effect.provide(TestClock.layer())),
    );

    if (!Result.isFailure(outcome)) throw new Error("the request was expected to fail");
    expect(outcome.failure._tag).toBe("GithubUnreachable");
    expect(outcome.failure.message).toBe("GitHub did not answer GET /user within 30 seconds.");
  });
});

describe("isRateLimited", () => {
  it("counts a 429 as a rate limit, with or without headers", () => {
    expect(isRateLimited(buildResponse(429))).toBe(true);
    expect(isRateLimited(buildResponse(429, { rateLimitRemaining: 5 }))).toBe(true);
  });

  it("counts a 403 with Retry-After as a rate limit", () => {
    expect(isRateLimited(buildResponse(403, { retryAfterSeconds: 60 }))).toBe(true);
  });

  it("counts a 403 with no requests left as a rate limit", () => {
    expect(isRateLimited(buildResponse(403, { rateLimitRemaining: 0 }))).toBe(true);
  });

  it("counts a 403 about a secondary rate limit as a rate limit, though requests are left", () => {
    const response = buildResponse(403, {
      rateLimitRemaining: 4999,
      body: {
        message:
          "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
      },
    });

    expect(isRateLimited(response)).toBe(true);
  });

  it("does not count any other 403", () => {
    expect(isRateLimited(buildResponse(403))).toBe(false);
    expect(
      isRateLimited(
        buildResponse(403, {
          rateLimitRemaining: 4999,
          body: { message: "Resource not accessible by personal access token" },
        }),
      ),
    ).toBe(false);
  });

  it("does not count a success, even one that used the last request", () => {
    expect(isRateLimited(buildResponse(200, { rateLimitRemaining: 0 }))).toBe(false);
  });
});

describe("computeRateLimitWaitSeconds", () => {
  const NOW_MILLIS = 1_000_000_000_000;
  const NOW_SECONDS = NOW_MILLIS / 1000;

  it("waits as long as Retry-After asks", () => {
    const response = buildResponse(403, {
      retryAfterSeconds: 30,
      rateLimitRemaining: 0,
      rateLimitResetAt: NOW_SECONDS + 600,
    });

    expect(computeRateLimitWaitSeconds(response, NOW_MILLIS)).toBe(30);
  });

  it("waits until the window resets when no requests are left", () => {
    const response = buildResponse(403, {
      rateLimitRemaining: 0,
      rateLimitResetAt: NOW_SECONDS + 600,
    });

    expect(computeRateLimitWaitSeconds(response, NOW_MILLIS)).toBe(600);
  });

  it("waits a minute for a secondary rate limit, whenever the window resets", () => {
    const response = buildResponse(403, {
      rateLimitRemaining: 4999,
      rateLimitResetAt: NOW_SECONDS + 3000,
    });

    expect(computeRateLimitWaitSeconds(response, NOW_MILLIS)).toBe(60);
  });
});

describe("parseRetryAfter", () => {
  const NOW = Date.parse("2026-11-02T09:00:00Z");

  it("parses valid seconds and HTTP date formats, and ignores invalid values", () => {
    const valid: ReadonlyArray<readonly [string, string, number]> = [
      ["seconds", "120", 120],
      ["the preferred date", "Mon, 02 Nov 2026 09:01:30 GMT", 90],
      ["the RFC 850 date", "Monday, 02-Nov-26 09:01:30 GMT", 90],
      ["the asctime date", "Mon Nov  2 09:01:30 2026", 90],
      ["the asctime date with a two-digit day", "Mon Nov 02 09:01:30 2026", 90],
      ["an asctime date already past", "Sat Feb 07 09:00:00 2026", 0],
      ["a date already past", "Mon, 02 Nov 2026 08:00:00 GMT", 0],
    ];
    for (const [label, value, seconds] of valid) {
      expect(parseRetryAfter(value, NOW), label).toBe(seconds);
    }

    for (const value of [
      "1.5",
      "-1",
      "soon",
      "2026-11-02T09:01:30Z",
      "",
      "99999999999999999999",
      "Tue, 31 Feb 2026 09:00:00 GMT",
      "Sat Feb  28 09:00:00 2026",
      "Sat Feb 7 09:00:00 2026",
    ]) {
      expect(parseRetryAfter(value, NOW), JSON.stringify(value)).toBeUndefined();
    }
  });
});

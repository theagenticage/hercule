/**
 * Tests the key check through its service interface, with the provider's API
 * replaced at the `HttpClient` seam.
 */
import { describe, expect, it } from "vitest";
import { Duration, Effect, Layer, Redacted } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import type { AccountKind } from "@hercule/plugin-host";
import type { RegisteredProvider } from "../plugins";
import {
  ProviderKeyRequests,
  ProviderKeyRequestsLayer,
  ProviderKeyRequestTimeout,
} from "./provider-key-requests";
import { buildFakeProviderApi, type FakeProviderAnswer } from "./testing";

const PROVIDER = { id: "acme/acme", displayName: "Acme" } as RegisteredProvider;

const KIND: AccountKind = {
  id: "api-key",
  title: "API key",
  description: "A key for Acme.",
  setup: [{ kind: "credentials", fields: [{ name: "apiKey", label: "API key" }] }],
  keyCheck: {
    url: "https://api.acme.test/v1/models",
    headers: { authorization: "Bearer {apiKey}", "x-version": "1" },
  },
  harnesses: [],
};

/** Checks `key` against a fake provider that answers as `answer` says, and returns the outcome and the requests. */
const checkKey = async (
  key: string,
  answer: () => FakeProviderAnswer,
  timeout?: Duration.Duration,
) => {
  const api = buildFakeProviderApi(answer);
  const outcome = await Effect.runPromise(
    Effect.gen(function* () {
      const keyRequests = yield* ProviderKeyRequests;
      return yield* Effect.exit(keyRequests.check(PROVIDER, KIND, Redacted.make(key)));
    }).pipe(
      Effect.provide(
        ProviderKeyRequestsLayer.pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, api.client)),
        ),
      ),
      timeout === undefined
        ? (effect) => effect
        : Effect.provideService(ProviderKeyRequestTimeout, timeout),
    ),
  );
  return { outcome, requests: api.requests };
};

/** Returns the error a failed check ended with. */
const readFailure = (outcome: Awaited<ReturnType<typeof checkKey>>["outcome"]): unknown => {
  if (outcome._tag !== "Failure") throw new Error("the check was expected to fail");
  const failure = outcome.cause.reasons.find((reason) => reason._tag === "Fail");
  return failure?.error;
};

describe("ProviderKeyRequests.check", () => {
  it("accepts a key the provider answers with a 2xx status, sending the declared headers with the key in them", async () => {
    // A `$&` in a key must reach the provider as it is, not as a replacement pattern.
    const { outcome, requests } = await checkKey("sk-$&-1", () => new Response("{}"));

    expect(outcome._tag).toBe("Success");
    expect(requests).toEqual([
      {
        url: "https://api.acme.test/v1/models",
        headers: { authorization: "Bearer sk-$&-1", "x-version": "1" },
        redirect: "manual",
      },
    ]);
  });

  it("refuses 401/403 with bounded, control-char-stripped provider words or status text, even on endless streams", async () => {
    for (const { name, status, body, message } of [
      {
        name: "a 401",
        status: 401,
        body: { error: { type: "auth", message: "invalid  x-api-key\nsee docs" } },
        message: "invalid x-api-key see docs",
      },
      {
        name: "a 403",
        status: 403,
        body: { error: { type: "auth", message: "invalid  x-api-key\nsee docs" } },
        message: "invalid x-api-key see docs",
      },
      {
        name: "OpenCode's 403 for a key without Go",
        status: 403,
        body: {
          type: "error",
          error: { type: "EntitlementError", message: "OpenCode Go subscription required." },
        },
        message: "OpenCode Go subscription required.",
      },
      {
        name: "MiniMax's 401",
        status: 401,
        body: {
          type: "error",
          error: {
            type: "authorized_error",
            message:
              "login fail: Please carry the API secret key in the 'Authorization' field of the request header (1004)",
            http_code: "401",
          },
          request_id: "x",
        },
        message:
          "login fail: Please carry the API secret key in the 'Authorization' field of the request header (1004)",
      },
    ]) {
      const { outcome } = await checkKey(
        "sk-bad",
        () => new Response(JSON.stringify(body), { status }),
      );
      expect(readFailure(outcome), name).toMatchObject({ error: { code: "validation", message } });
    }

    const bounded = await checkKey(
      "sk-bad",
      () => new Response(JSON.stringify({ error: { message: "x".repeat(900) } }), { status: 401 }),
    );
    expect(
      (readFailure(bounded.outcome) as { error: { message: string } }).error.message,
    ).toHaveLength(500);

    const stripped = await checkKey(
      "sk-bad",
      () =>
        new Response(
          JSON.stringify({ error: { message: "bad\u001b[31m key\u0007\u007f\u0000!" } }),
          { status: 401 },
        ),
    );
    expect(readFailure(stripped.outcome)).toMatchObject({
      error: { code: "validation", message: "bad[31m key!" },
    });

    const chunk = new TextEncoder().encode("x".repeat(16 * 1024));
    const endless = await checkKey(
      "sk-bad",
      () =>
        new Response(new ReadableStream({ pull: (controller) => controller.enqueue(chunk) }), {
          status: 401,
        }),
      Duration.seconds(5),
    );
    expect(readFailure(endless.outcome)).toMatchObject({
      error: { code: "validation", message: "Unauthorized" },
    });

    const unauth = await checkKey("sk-bad", () => new Response("not json", { status: 401 }));
    const forbid = await checkKey("sk-bad", () => new Response("{}", { status: 403 }));
    expect(readFailure(unauth.outcome)).toMatchObject({ error: { message: "Unauthorized" } });
    expect(readFailure(forbid.outcome)).toMatchObject({ error: { message: "Forbidden" } });
  });

  it("handles unreachable, timeout, transient statuses, redirects, newline keys, and never leaks keys in errors", async () => {
    for (const [label, answer, timeout] of [
      ["unreachable", () => "unreachable" as const, undefined],
      ["timeout", () => "silent" as const, Duration.millis(30)],
    ] as const) {
      const { outcome } = await checkKey("sk-1", answer, timeout);
      expect(readFailure(outcome), label).toMatchObject({
        error: {
          code: "invalid_state",
          message: "Could not reach Acme to check the key. Try again.",
        },
      });
    }

    for (const status of [429, 500, 404]) {
      const { outcome } = await checkKey("sk-1", () => new Response("busy", { status }));
      expect(readFailure(outcome), String(status)).toMatchObject({
        error: {
          code: "invalid_state",
          message: `Acme could not check the key (HTTP ${status}). Try again.`,
        },
      });
    }

    const redirected = await checkKey(
      "sk-1",
      () => new Response(null, { status: 302, headers: { location: "https://evil.test/" } }),
    );
    expect(readFailure(redirected.outcome)).toMatchObject({
      error: { code: "invalid_state", message: expect.stringContaining("HTTP 302") as unknown },
    });
    expect(redirected.requests).toHaveLength(1);
    expect(redirected.requests[0]?.redirect).toBe("manual");

    const badHeader = await checkKey("sk-1\nx-evil: 1", () => new Response("{}"));
    expect(readFailure(badHeader.outcome)).toMatchObject({ error: { code: "validation" } });
    expect(badHeader.requests).toEqual([]);

    const failures = await Promise.all([
      checkKey("sk-very-secret", () => "unreachable"),
      checkKey("sk-very-secret", () => new Response("{}", { status: 500 })),
      checkKey("sk-very-secret", () => new Response("{}", { status: 401 })),
    ]);
    for (const { outcome } of failures) {
      expect(JSON.stringify(readFailure(outcome))).not.toContain("sk-very-secret");
    }
  });
});

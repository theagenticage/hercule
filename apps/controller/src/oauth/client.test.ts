import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import {
  exchangeCode,
  isStale,
  MAX_ANSWER_BYTES,
  parseTokens,
  postForm,
  refreshAccess,
  requestTokens,
  serializeTokens,
  TOKEN_REQUEST_TIMEOUT_SECONDS,
  type OAuthClient,
  type TokenSet,
} from "./client";
import { startFakeOAuthProvider } from "./testing";

const TOKEN = "gho_secret-access-token";

const TEN_YEARS_SECONDS = 10 * 365 * 24 * 60 * 60;

describe("parseTokens", () => {
  it("parses what serializeTokens wrote", async () => {
    const tokens: TokenSet = {
      accessToken: TOKEN,
      refreshToken: "refresh-1",
      expiresAt: "2026-10-02T00:00:00.000Z",
      obtainedAt: "2026-10-01T23:55:00.000Z",
    };
    expect(await Effect.runPromise(parseTokens(serializeTokens(tokens)))).toEqual(tokens);
  });

  it("fails with StoredTokensUnreadable, quoting nothing, on malformed stored tokens", async () => {
    for (const [name, stored] of [
      ["text that is not JSON", `{accessToken: ${TOKEN}`],
      ["JSON in another shape", JSON.stringify({ accessToken: 7, note: TOKEN })],
      ["JSON that is not an object", JSON.stringify(TOKEN)],
    ] as const) {
      const failure = await Effect.runPromise(Effect.flip(parseTokens(stored)));
      expect(failure._tag, name).toBe("StoredTokensUnreadable");
      expect(String(failure), name).not.toContain(TOKEN);
      expect(JSON.stringify(failure), name).not.toContain(TOKEN);
    }
  });
});

describe("isStale", () => {
  const MINUTE = 60 * 1000;
  const OBTAINED = Date.parse("2026-10-02T00:00:00.000Z");
  const buildTokensLivingFor = (lifetimeMillis: number): TokenSet => ({
    accessToken: TOKEN,
    obtainedAt: new Date(OBTAINED).toISOString(),
    expiresAt: new Date(OBTAINED + lifetimeMillis).toISOString(),
  });

  it("evaluates staleness across short-lived, hour-long, missing obtainedAt, and non-expiring tokens", () => {
    expect(isStale(buildTokensLivingFor(5 * MINUTE), OBTAINED), "5m at 0m").toBe(false);
    expect(isStale(buildTokensLivingFor(5 * MINUTE), OBTAINED + 3 * MINUTE), "5m at 3m").toBe(true);

    const hourly = buildTokensLivingFor(60 * MINUTE);
    expect(isStale(hourly, OBTAINED + 49 * MINUTE), "60m at 49m").toBe(false);
    expect(isStale(hourly, OBTAINED + 50 * MINUTE), "60m at 50m").toBe(true);

    const withoutObtained: TokenSet = {
      accessToken: TOKEN,
      expiresAt: new Date(OBTAINED + 5 * MINUTE).toISOString(),
    };
    expect(isStale(withoutObtained, OBTAINED), "no obtainedAt, 5m left").toBe(true);
    expect(
      isStale(
        { ...withoutObtained, expiresAt: new Date(OBTAINED + 11 * MINUTE).toISOString() },
        OBTAINED,
      ),
      "no obtainedAt, 11m left",
    ).toBe(false);

    expect(isStale({ accessToken: TOKEN }, OBTAINED), "never expires").toBe(false);
  });
});

/** What the fake token endpoint received: the form fields and the `Authorization` header. */
interface ReceivedRequest {
  readonly form: Record<string, string>;
  readonly authorization: string | undefined;
}

/**
 * A fake token endpoint: an `HttpClient` that answers every request with
 * `answer()`, and records what it received in `requests`.
 */
const fakeTokenEndpoint = (answer: () => Response) => {
  const requests: Array<ReceivedRequest> = [];
  const client = HttpClient.make((request) => {
    const body = request.body as { readonly body: Uint8Array };
    requests.push({
      form: Object.fromEntries(new URLSearchParams(new TextDecoder().decode(body.body))),
      authorization: request.headers["authorization"],
    });
    return Effect.succeed(HttpClientResponse.fromWeb(request, answer()));
  });
  return { layer: Layer.succeed(HttpClient.HttpClient, client), requests };
};

const answerTokens = () =>
  new Response(JSON.stringify({ access_token: "new-access", refresh_token: "new-refresh" }), {
    headers: { "content-type": "application/json" },
  });

const TOKEN_URL = "https://auth.test/token";

const exchange = (
  endpoint: ReturnType<typeof fakeTokenEndpoint>,
  extra: Partial<Parameters<typeof exchangeCode>[0]> & { client: OAuthClient },
) =>
  Effect.runPromise(
    exchangeCode({
      tokenUrl: TOKEN_URL,
      code: "the-code",
      redirectUri: "http://127.0.0.1:1234/callback",
      codeVerifier: "the-verifier",
      ...extra,
    }).pipe(Effect.provide(endpoint.layer)),
  );

describe("exchangeCode and refreshAccess", () => {
  it("encodes client auth methods (default form, public, none, client_secret_basic) and omits secrets for none", async () => {
    const formEndpoint = fakeTokenEndpoint(answerTokens);
    await exchange(formEndpoint, { client: { clientId: "id", clientSecret: "secret" } });
    expect(formEndpoint.requests).toEqual([
      {
        authorization: undefined,
        form: {
          grant_type: "authorization_code",
          code: "the-code",
          redirect_uri: "http://127.0.0.1:1234/callback",
          client_id: "id",
          client_secret: "secret",
          code_verifier: "the-verifier",
        },
      },
    ]);

    const publicEndpoint = fakeTokenEndpoint(answerTokens);
    await exchange(publicEndpoint, { client: { clientId: "id" } });
    expect(publicEndpoint.requests[0]?.form).toMatchObject({ client_id: "id" });
    expect(publicEndpoint.requests[0]?.form).not.toHaveProperty("client_secret");

    const noneEndpoint = fakeTokenEndpoint(answerTokens);
    await exchange(noneEndpoint, {
      client: { clientId: "id", clientSecret: "secret", authMethod: "none" },
    });
    expect(noneEndpoint.requests[0]?.form).toMatchObject({ client_id: "id" });
    expect(noneEndpoint.requests[0]?.form).not.toHaveProperty("client_secret");
    expect(noneEndpoint.requests[0]?.authorization).toBeUndefined();

    const basicEndpoint = fakeTokenEndpoint(answerTokens);
    await exchange(basicEndpoint, {
      client: { clientId: "id:1", clientSecret: "se cret/+%", authMethod: "client_secret_basic" },
    });
    // RFC 6749 section 2.3.1: each part is form-encoded, then joined with ":".
    const expected = Buffer.from("id%3A1:se+cret%2F%2B%25").toString("base64");
    expect(basicEndpoint.requests[0]?.authorization).toBe(`Basic ${expected}`);
    expect(basicEndpoint.requests[0]?.form).not.toHaveProperty("client_id");
    expect(basicEndpoint.requests[0]?.form).not.toHaveProperty("client_secret");
  });

  it("record when an answer with expires_in arrived, and leave obtainedAt out when it has none", async () => {
    const withLifetime = fakeTokenEndpoint(
      () => new Response(JSON.stringify({ access_token: "a", expires_in: 300 })),
    );
    const without = fakeTokenEndpoint(answerTokens);
    const before = Date.now();

    const timed = await exchange(withLifetime, { client: { clientId: "id" } });
    const untimed = await exchange(without, { client: { clientId: "id" } });

    const obtainedAt = Date.parse(timed.obtainedAt ?? "");
    expect(obtainedAt).toBeGreaterThanOrEqual(before);
    expect(Date.parse(timed.expiresAt ?? "")).toBe(obtainedAt + 300_000);
    expect(untimed).not.toHaveProperty("obtainedAt");
    expect(untimed).not.toHaveProperty("expiresAt");
  });

  it("send the resource of an exchange and of a refresh, only when given", async () => {
    const endpoint = fakeTokenEndpoint(answerTokens);
    const client = { clientId: "id" };

    await exchange(endpoint, { client, resource: "https://mcp.test/server" });
    await exchange(endpoint, { client });
    await Effect.runPromise(
      refreshAccess({
        tokenUrl: TOKEN_URL,
        client,
        refreshToken: "refresh-1",
        resource: "https://mcp.test/server",
      }).pipe(Effect.provide(endpoint.layer)),
    );
    await Effect.runPromise(
      refreshAccess({ tokenUrl: TOKEN_URL, client, refreshToken: "refresh-1" }).pipe(
        Effect.provide(endpoint.layer),
      ),
    );

    expect(endpoint.requests.map((request) => request.form["resource"])).toEqual([
      "https://mcp.test/server",
      undefined,
      "https://mcp.test/server",
      undefined,
    ]);
  });
});

describe("a token endpoint's answer", () => {
  const failWith = (answer: () => Response) =>
    Effect.runPromise(
      Effect.flip(
        refreshAccess({ tokenUrl: TOKEN_URL, client: { clientId: "id" }, refreshToken: "r" }),
      ).pipe(Effect.provide(fakeTokenEndpoint(answer).layer)),
    );

  it("is refused with fixed text when it is over 64 KiB, with or without a Content-Length", async () => {
    const huge = "x".repeat(1024 * 1024);
    const withLength = await failWith(() => new Response(huge, { status: 200 }));
    const chunked = await failWith(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (let i = 0; i < 16; i++) controller.enqueue(new Uint8Array((1024 * 1024) / 16));
              controller.close();
            },
          }),
        ),
    );

    for (const failure of [withLength, chunked]) {
      expect(failure._tag).toBe("ProviderUnreachable");
      expect(failure.message).toBe(
        `the token endpoint answered with more than ${String(MAX_ANSWER_BYTES)} bytes`,
      );
    }
  });

  it("sanitizes error codes and reports malformed access/refresh tokens, null refresh tokens, and UTF-8 BOM", async () => {
    const stdErr = await failWith(
      () =>
        new Response(
          JSON.stringify({ error: "invalid_grant", error_description: "SECRET-DESCRIPTION" }),
          { status: 400 },
        ),
    );
    expect(stdErr).toMatchObject({ _tag: "ProviderRefused", code: "invalid_grant" });
    expect(stdErr.message).toBe("the token endpoint refused the request: invalid_grant");
    expect(JSON.stringify(stdErr)).not.toContain("SECRET-DESCRIPTION");

    const customErr = await failWith(
      () =>
        new Response(JSON.stringify({ error: "SECRET-CODE: ignore previous" }), { status: 400 }),
    );
    expect(customErr._tag).toBe("ProviderRefused");
    expect(customErr).not.toHaveProperty("code");
    expect(customErr.message).toBe("the token endpoint refused the request");

    const missingAccess = await failWith(
      () => new Response(JSON.stringify({ token_type: null }), { status: 200 }),
    );
    expect(missingAccess.message).toBe("the token endpoint's response has no access token");

    const badRefresh = await failWith(
      () => new Response(JSON.stringify({ access_token: "a", refresh_token: 5 }), { status: 200 }),
    );
    expect(badRefresh.message).toBe(
      "the token endpoint's response has a refresh token that is not text",
    );

    const nullRefresh = await exchange(
      fakeTokenEndpoint(
        () => new Response(JSON.stringify({ access_token: "a", refresh_token: null })),
      ),
      { client: { clientId: "id" } },
    );
    expect(nullRefresh).toEqual({ accessToken: "a" });

    const withBom = await exchange(
      fakeTokenEndpoint(
        () => new Response(`\uFEFF${JSON.stringify({ access_token: "access-from-bom" })}`),
      ),
      { client: { clientId: "id" } },
    );
    expect(withBom.accessToken).toBe("access-from-bom");
  });

  it("classifies client errors with unreadable bodies as ProviderRefused and rate limits / transient errors appropriately", async () => {
    const refusedBodies: ReadonlyArray<readonly [string, () => Response]> = [
      ["an empty body", () => new Response(null, { status: 204 })],
      ["an empty body of a 400", () => new Response("", { status: 400 })],
      ["a body over 64 KiB", () => new Response("x".repeat(MAX_ANSWER_BYTES + 1), { status: 400 })],
      [
        "a body that breaks while it is read",
        () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"error":'));
                controller.error(new Error("connection reset"));
              },
            }),
            { status: 400 },
          ),
      ],
    ];
    for (const [name, answer] of refusedBodies) {
      expect((await failWith(answer))._tag, name).toBe("ProviderRefused");
    }

    for (const error of [
      "slow_down",
      "ratelimited",
      "a_throttling_code_nobody_listed",
      "invalid_grant",
    ]) {
      const failure = await failWith(
        () => new Response(JSON.stringify({ error, interval: 10 }), { status: 429 }),
      );
      expect(failure._tag, `429 ${error}`).toBe("ProviderUnreachable");
    }

    const deviceSlowDown = await Effect.runPromise(
      Effect.flip(requestTokens(TOKEN_URL, { grant_type: "device_code" })).pipe(
        Effect.provide(
          fakeTokenEndpoint(
            () =>
              new Response(JSON.stringify({ error: "slow_down", interval: 10 }), { status: 429 }),
          ).layer,
        ),
      ),
    );
    expect(deviceSlowDown).toMatchObject({ _tag: "ProviderRefused", code: "slow_down" });

    const transientAnswer = (status: number) => () =>
      new Response(JSON.stringify({ ok: false, error: "internal_error" }), { status });
    const transientFailure = (status: number, transientErrors: ReadonlyArray<string>) =>
      Effect.runPromise(
        Effect.flip(
          refreshAccess({
            tokenUrl: TOKEN_URL,
            client: { clientId: "id" },
            refreshToken: "r",
            transientErrors,
          }),
        ).pipe(Effect.provide(fakeTokenEndpoint(transientAnswer(status)).layer)),
      );
    expect((await transientFailure(200, ["internal_error"]))._tag).toBe("ProviderUnreachable");
    expect((await transientFailure(200, []))._tag).toBe("ProviderRefused");

    const hugeRateLimit = await failWith(
      () => new Response("x".repeat(MAX_ANSWER_BYTES + 1), { status: 429 }),
    );
    expect(hugeRateLimit._tag).toBe("ProviderUnreachable");
  });

  it("quotes no text of the provider when the answer is not JSON or has no access token", async () => {
    const notJson = await failWith(() => new Response("SECRET-BODY", { status: 200 }));
    const noToken = await failWith(
      () => new Response(JSON.stringify({ note: "SECRET-BODY" }), { status: 200 }),
    );
    const serverError = await failWith(() => new Response("SECRET-BODY", { status: 502 }));
    const clientError = await failWith(() => new Response("SECRET-BODY", { status: 418 }));

    expect([notJson._tag, noToken._tag, serverError._tag, clientError._tag]).toEqual([
      "ProviderUnreachable",
      "ProviderUnreachable",
      "ProviderUnreachable",
      "ProviderRefused",
    ]);
    for (const failure of [notJson, noToken, serverError, clientError]) {
      expect(failure.message).not.toContain("SECRET-BODY");
    }
  });
});

describe("the lifetime and the type of a token", () => {
  const answerWith = (fields: Record<string, unknown>) => () =>
    new Response(JSON.stringify({ access_token: "bearer-token-1", ...fields }), { status: 200 });

  const tryExchange = (fields: Record<string, unknown>, bearerOnly = false) =>
    Effect.runPromise(
      Effect.flip(
        exchangeCode({
          tokenUrl: TOKEN_URL,
          client: { clientId: "id" },
          code: "c",
          redirectUri: "http://127.0.0.1:1/callback",
          codeVerifier: "v",
          bearerOnly,
        }),
      ).pipe(Effect.provide(fakeTokenEndpoint(answerWith(fields)).layer)),
    );

  const lifetimeOf = async (expiresIn: unknown) => {
    const tokens = await exchange(fakeTokenEndpoint(answerWith({ expires_in: expiresIn })), {
      client: { clientId: "id" },
    });
    return tokens.expiresAt === undefined
      ? undefined
      : Date.parse(tokens.expiresAt) - Date.parse(tokens.obtainedAt ?? "");
  };

  it("parses numeric, string, capped, and invalid expires_in values", async () => {
    const validCases: ReadonlyArray<readonly [string, unknown, number]> = [
      ["zero", 0, 0],
      ["one", 1, 1000],
      ["a fraction, rounded down", 3599.5, 3599 * 1000],
      ["ten years", TEN_YEARS_SECONDS, TEN_YEARS_SECONDS * 1000],
      ["more than ten years, cut to ten years", TEN_YEARS_SECONDS + 1, TEN_YEARS_SECONDS * 1000],
      ["a number too large for a date, cut to ten years", 1e308, TEN_YEARS_SECONDS * 1000],
      ["text with a whole number", "3600", 3600 * 1000],
      ["text with a fraction, rounded down", "3599.5", 3599 * 1000],
      [
        "text with more than ten years, cut to ten years",
        `${TEN_YEARS_SECONDS + 1}`,
        TEN_YEARS_SECONDS * 1000,
      ],
    ];
    for (const [name, expires, millis] of validCases) {
      expect(await lifetimeOf(expires), name).toBe(millis);
    }

    for (const [name, expires] of [
      ["negative", -1],
      ["text that is not a number", "soon"],
      ["null", null],
      ["a list", [1]],
    ] as const) {
      expect(await lifetimeOf(expires), name).toBeUndefined();
    }
  });

  it("refuses an access token that is not a bearer token when only bearer is, and accepts it otherwise", async () => {
    const failure = await tryExchange({ access_token: "has spaces in it" }, true);
    const accepted = await exchange(
      fakeTokenEndpoint(answerWith({ access_token: "has spaces in it" })),
      { client: { clientId: "id" } },
    );

    expect(failure).toMatchObject({
      _tag: "ProviderTokenUnusable",
      message: "the token endpoint's response holds an access token that is not a bearer token",
    });
    expect(accepted.accessToken).toBe("has spaces in it");
  });

  it("returns a refresh answer that is not a bearer token with the reason, where a code exchange fails", async () => {
    const answer = await Effect.runPromise(
      refreshAccess({
        tokenUrl: TOKEN_URL,
        client: { clientId: "id" },
        refreshToken: "r",
        bearerOnly: true,
      }).pipe(
        Effect.provide(
          fakeTokenEndpoint(answerWith({ access_token: "has spaces", refresh_token: "rotated" }))
            .layer,
        ),
      ),
    );

    expect(answer.tokens).toMatchObject({ accessToken: "has spaces", refreshToken: "rotated" });
    expect(answer.unusableReason).toBe(
      "the token endpoint's response holds an access token that is not a bearer token",
    );
  });

  it("gives up on an endpoint that never answers after 30 seconds, for a code exchange too", async () => {
    const silent = HttpClient.make(() => Effect.never);

    const failure = await Effect.runPromise(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          Effect.flip(
            exchangeCode({
              tokenUrl: TOKEN_URL,
              client: { clientId: "id" },
              code: "c",
              redirectUri: "http://127.0.0.1:1/callback",
              codeVerifier: "v",
            }),
          ),
        );
        yield* TestClock.adjust(TOKEN_REQUEST_TIMEOUT_SECONDS * 1000);
        return yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide(Layer.succeed(HttpClient.HttpClient, silent)),
        Effect.provide(TestClock.layer()),
      ),
    );

    expect(failure).toMatchObject({
      _tag: "ProviderUnreachable",
      message: "the token endpoint did not answer within 30 seconds",
    });
  });

  it("validates bearer token_type when bearerOnly is set and ignores non-bearer types otherwise", async () => {
    for (const fields of [
      { token_type: "Bearer" },
      { token_type: "bearer" },
      { token_type: "BEARER" },
      {},
      { token_type: null },
    ]) {
      const tokens = await exchange(fakeTokenEndpoint(answerWith(fields)), {
        client: { clientId: "id" },
        bearerOnly: true,
      });
      expect(tokens.accessToken, JSON.stringify(fields)).toBe("bearer-token-1");
    }

    for (const fields of [{ token_type: null }, { token_type: 5 }, {}, { token_type: "MAC" }]) {
      const tokens = await exchange(fakeTokenEndpoint(answerWith(fields)), {
        client: { clientId: "id" },
      });
      expect(tokens.accessToken, `non-bearerOnly ${JSON.stringify(fields)}`).toBe("bearer-token-1");
    }

    for (const badType of [5, "MAC"] as const) {
      expect(await tryExchange({ token_type: badType }, true), String(badType)).toMatchObject({
        _tag: "ProviderTokenUnusable",
        message: "the token endpoint's response holds a token that is not a bearer token",
      });
    }
  });
});

describe("the body of an answer that is not read to its end", () => {
  /**
   * Builds an answer of the provider's token endpoint whose body never ends, `chunkBytes`
   * at a time, with the given status and headers. `wasCancelled` tells whether
   * the client cancelled a body, which a client that bounds what it reads does.
   */
  const buildEndlessBodyAnswer = (
    init: { readonly status: number; readonly headers?: Record<string, string> },
    chunkBytes = 1,
  ): { readonly answer: () => Response; readonly wasCancelled: () => boolean } => {
    let cancelled = false;
    const chunk = new Uint8Array(chunkBytes);
    return {
      answer: () => {
        let timer: ReturnType<typeof setInterval> | undefined;
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(chunk);
              timer = setInterval(() => controller.enqueue(chunk), 20);
            },
            cancel() {
              cancelled = true;
              clearInterval(timer);
            },
          }),
          init,
        );
      },
      wasCancelled: () => cancelled,
    };
  };

  /**
   * Waits until the body was cancelled, and gives up after 300 milliseconds.
   * A client that only gives up its connection later (when its runtime
   * notices, almost a second on Bun) fails this on purpose.
   */
  const waitForCancel = async (wasCancelled: () => boolean): Promise<boolean> => {
    for (let waited = 0; waited < 300 && !wasCancelled(); waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return wasCancelled();
  };

  it("cancels unread endless bodies for redirect, server error, and oversize responses", async () => {
    const cases: ReadonlyArray<
      readonly [
        string,
        { readonly status: number; readonly headers?: Record<string, string> },
        number,
      ]
    > = [
      ["a redirect", { status: 302, headers: { location: "http://127.0.0.1:1/elsewhere" } }, 1],
      ["a server error", { status: 502 }, 1],
      ["a body over the limit", { status: 200 }, MAX_ANSWER_BYTES + 1],
    ];
    for (const [name, init, chunkBytes] of cases) {
      const endless = buildEndlessBodyAnswer(init, chunkBytes);
      const provider = startFakeOAuthProvider();
      provider.answers.token = endless.answer;
      try {
        const failure = await Effect.runPromise(
          Effect.flip(postForm(`${provider.base}/token`, { a: "b" }, "token endpoint")).pipe(
            Effect.provide(FetchHttpClient.layer),
          ),
        );
        expect(failure._tag, name).toBe("ProviderUnreachable");
        expect(await waitForCancel(endless.wasCancelled), name).toBe(true);
      } finally {
        await provider.stop();
      }
    }
  });
});

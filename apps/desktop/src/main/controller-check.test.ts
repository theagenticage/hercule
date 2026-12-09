import { beforeEach, describe, expect, it } from "vitest";
import type { IncomingMessage } from "node:http";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import type { Method } from "@hercule/contract";
import { checkController, type ControllerCheckOutcome } from "./controller-check";
import {
  buildHttpAnswer,
  type FakeHttpServer,
  type HttpAnswer,
  type HttpHeaders,
  nodeFetchWithoutRedirects,
  startFakeHttpServer,
} from "./testing";

const ALLOWS_APP = { "access-control-allow-origin": "app://hercule" };

/** Returns an answer to the setup read with `body`, a JSON setup state or not. */
const setupRead = (body: string, headers: HttpHeaders = ALLOWS_APP): HttpAnswer =>
  buildHttpAnswer(200, { "content-type": "application/json", ...headers }, body);

const SET_UP = JSON.stringify({ complete: true });
const NOT_SET_UP = JSON.stringify({ complete: false });

/** The headers of the controller's answer to the preflight, as apps/controller sends them. */
const PREFLIGHT_HEADERS = {
  ...ALLOWS_APP,
  "access-control-allow-methods": "DELETE, GET, PATCH, POST, PUT",
  "access-control-allow-headers": "authorization, content-type",
  "access-control-max-age": "7200",
};

/** The controller's answer to the preflight. */
const PREFLIGHT = buildHttpAnswer(204, PREFLIGHT_HEADERS);

/** Every method the public API uses, sorted: the check sends a preflight for each. */
const API_METHODS: ReadonlyArray<Method> = ["DELETE", "GET", "PATCH", "POST", "PUT"];

/** The outcome when the preflight is refused for every method. */
const REFUSED_FOR_EVERY_METHOD: ControllerCheckOutcome = {
  _tag: "PreflightRefused",
  methods: API_METHODS,
};

/** Returns a setup state of exactly `length` bytes, padded with a key the schema ignores. */
const paddedSetUp = (length: number) => {
  const empty = JSON.stringify({ complete: true, padding: "" });
  return JSON.stringify({ complete: true, padding: "x".repeat(length - empty.length) });
};

let server: FakeHttpServer;
let origin: string;
/** Each request the fake controller received, in order. */
let requests: Array<IncomingMessage>;
/** The fake controller's answer to each method; a test sets them before the check runs. */
let answers: { GET: HttpAnswer; OPTIONS: HttpAnswer };

beforeEach(async () => {
  requests = [];
  answers = { GET: setupRead(SET_UP), OPTIONS: PREFLIGHT };
  server = await startFakeHttpServer((request, response) => {
    requests.push(request);
    answers[request.method as keyof typeof answers](response, request);
  });
  origin = server.origin;
  return server.close;
});

describe("checkController", () => {
  it("reads the setup state, then sends a preflight for each method the API uses, all with the desktop app's origin", async () => {
    await Effect.runPromise(checkController(origin, nodeFetchWithoutRedirects));
    const [setupReadRequest, ...preflights] = requests.map(({ method, url, headers }) => ({
      method,
      url,
      origin: headers.origin,
      requestMethod: headers["access-control-request-method"],
      requestHeaders: headers["access-control-request-headers"],
    }));
    expect(setupReadRequest).toEqual({
      method: "GET",
      url: "/api/v1/setup",
      origin: "app://hercule",
    });
    // The preflights are sent at once, so they arrive in any order.
    expect(preflights.sort((a, b) => a.requestMethod!.localeCompare(b.requestMethod!))).toEqual(
      API_METHODS.map((requestMethod) => ({
        method: "OPTIONS",
        url: "/api/v1/setup",
        origin: "app://hercule",
        requestMethod,
        requestHeaders: "authorization, content-type",
      })),
    );
  });

  it("classifies GET /api/v1/setup outcomes (Ready, SetupIncomplete, OriginNotAllowed, Redirected, NotController, 64kB limit)", async () => {
    const cases: ReadonlyArray<readonly [string, HttpAnswer, ControllerCheckOutcome]> = [
      ["set up", setupRead(SET_UP), { _tag: "Ready" }],
      [
        "wildcard ACAO",
        setupRead(SET_UP, { "access-control-allow-origin": "*" }),
        { _tag: "Ready" },
      ],
      ["not set up", setupRead(NOT_SET_UP), { _tag: "SetupIncomplete" }],
      ["missing ACAO", setupRead(SET_UP, {}), { _tag: "OriginNotAllowed" }],
      [
        "wrong ACAO",
        setupRead(SET_UP, { "access-control-allow-origin": "https://hercule.example" }),
        { _tag: "OriginNotAllowed" },
      ],
      [
        "duplicate ACAO",
        setupRead(SET_UP, { "access-control-allow-origin": ["app://hercule", "*"] }),
        { _tag: "OriginNotAllowed" },
      ],
      ["500", buildHttpAnswer(500, ALLOWS_APP, SET_UP), { _tag: "NotController" }],
      ["999", buildHttpAnswer(999, ALLOWS_APP, SET_UP), { _tag: "NotController" }],
      [
        "301 same path",
        buildHttpAnswer(301, { location: "https://hercule.example.com/api/v1/setup" }),
        { _tag: "Redirected", targetOrigin: "https://hercule.example.com" },
      ],
      [
        "308 scheme-relative",
        buildHttpAnswer(308, { location: "//hercule.example.com:8443/api/v1/setup" }),
        { _tag: "Redirected", targetOrigin: "http://hercule.example.com:8443" },
      ],
      [
        "302 login",
        buildHttpAnswer(302, { location: "https://sso.example.com/login?next=/api/v1/setup" }),
        { _tag: "NotController" },
      ],
      [
        "307 with query",
        buildHttpAnswer(307, { location: "https://hercule.example.com/api/v1/setup?from=http" }),
        { _tag: "NotController" },
      ],
      ["301 self", buildHttpAnswer(301, { location: "/api/v1/setup" }), { _tag: "NotController" }],
      ["302 no location", buildHttpAnswer(302), { _tag: "NotController" }],
      ["html", setupRead("<html></html>"), { _tag: "NotController" }],
      ["bad schema", setupRead(JSON.stringify({ complete: "yes" }), {}), { _tag: "NotController" }],
      ["64kB", setupRead(paddedSetUp(64 * 1024)), { _tag: "Ready" }],
      ["64kB+1", setupRead(paddedSetUp(64 * 1024 + 1)), { _tag: "NotController" }],
    ];
    for (const [label, answer, outcome] of cases) {
      answers.GET = answer;
      expect(
        await Effect.runPromise(checkController(origin, nodeFetchWithoutRedirects)),
        label,
      ).toEqual(outcome);
    }

    requests = [];
    answers.GET = buildHttpAnswer(301, { location: "/api/v1/setup" });
    await Effect.runPromise(checkController(origin, nodeFetchWithoutRedirects));
    expect(requests.map(({ method, url }) => [method, url])).toEqual([["GET", "/api/v1/setup"]]);
  });

  it("classifies CORS preflight outcomes (wildcards, simple methods, reflection, missing/lowercase methods, bad headers/origin, reset)", async () => {
    const cases: ReadonlyArray<readonly [string, HttpAnswer, ControllerCheckOutcome]> = [
      [
        "wildcard methods/headers",
        buildHttpAnswer(204, {
          ...ALLOWS_APP,
          "access-control-allow-methods": "*",
          "access-control-allow-headers": "Authorization, *",
        }),
        { _tag: "Ready" },
      ],
      [
        "wildcard ACAO",
        buildHttpAnswer(204, { ...PREFLIGHT_HEADERS, "access-control-allow-origin": "*" }),
        { _tag: "Ready" },
      ],
      [
        "omits GET/POST",
        buildHttpAnswer(204, {
          ...PREFLIGHT_HEADERS,
          "access-control-allow-methods": "DELETE, PATCH, PUT",
        }),
        { _tag: "Ready" },
      ],
      [
        "reflects requested method",
        (response, request) =>
          buildHttpAnswer(204, {
            ...PREFLIGHT_HEADERS,
            "access-control-allow-methods": request.headers["access-control-request-method"] ?? "",
          })(response, request),
        { _tag: "Ready" },
      ],
      ["404", buildHttpAnswer(404), REFUSED_FOR_EVERY_METHOD],
      ["405", buildHttpAnswer(405, PREFLIGHT_HEADERS), REFUSED_FOR_EVERY_METHOD],
      [
        "301",
        buildHttpAnswer(301, {
          ...PREFLIGHT_HEADERS,
          location: "https://hercule.example.com/api/v1/setup",
        }),
        REFUSED_FOR_EVERY_METHOD,
      ],
      [
        "only GET/POST",
        buildHttpAnswer(204, { ...PREFLIGHT_HEADERS, "access-control-allow-methods": "GET, POST" }),
        { _tag: "PreflightRefused", methods: ["DELETE", "PATCH", "PUT"] },
      ],
      [
        "no allow-methods",
        buildHttpAnswer(204, {
          ...ALLOWS_APP,
          "access-control-allow-headers": "authorization, content-type",
        }),
        { _tag: "PreflightRefused", methods: ["DELETE", "PATCH", "PUT"] },
      ],
      [
        "lowercase patch",
        buildHttpAnswer(204, {
          ...PREFLIGHT_HEADERS,
          "access-control-allow-methods": "DELETE, GET, patch, POST, PUT",
        }),
        { _tag: "PreflightRefused", methods: ["PATCH"] },
      ],
      [
        "wrong origin",
        buildHttpAnswer(204, {
          ...PREFLIGHT_HEADERS,
          "access-control-allow-origin": "https://hercule.example",
        }),
        REFUSED_FOR_EVERY_METHOD,
      ],
      [
        "duplicate origin",
        buildHttpAnswer(204, {
          ...PREFLIGHT_HEADERS,
          "access-control-allow-origin": ["app://hercule", "*"],
        }),
        REFUSED_FOR_EVERY_METHOD,
      ],
      [
        "wildcard headers without authorization",
        buildHttpAnswer(204, { ...PREFLIGHT_HEADERS, "access-control-allow-headers": "*" }),
        REFUSED_FOR_EVERY_METHOD,
      ],
      [
        "missing content-type",
        buildHttpAnswer(204, {
          ...PREFLIGHT_HEADERS,
          "access-control-allow-headers": "authorization",
        }),
        REFUSED_FOR_EVERY_METHOD,
      ],
      ["reset", (response) => response.socket?.destroy(), REFUSED_FOR_EVERY_METHOD],
    ];
    for (const [label, answer, outcome] of cases) {
      answers.OPTIONS = answer;
      expect(
        await Effect.runPromise(checkController(origin, nodeFetchWithoutRedirects)),
        label,
      ).toEqual(outcome);
    }
  });

  it("returns Unreachable when nothing listens or when GET/OPTIONS stalls past 5s", async () => {
    for (const method of ["GET", "OPTIONS"] as const) {
      answers = { GET: setupRead(SET_UP), OPTIONS: PREFLIGHT };
      let receiveRequest: () => void = () => {};
      const received = new Promise<void>((resolve) => (receiveRequest = resolve));
      answers[method] = () => receiveRequest();
      const outcome = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(checkController(origin, nodeFetchWithoutRedirects));
          yield* Effect.promise(() => received);
          yield* TestClock.adjust("4999 millis");
          expect(fiber.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("1 millis");
          return yield* Fiber.join(fiber);
        }).pipe(Effect.provide(TestClock.layer())),
      );
      expect(outcome, method).toEqual({ _tag: "Unreachable" });
    }

    await server.close();
    expect(await Effect.runPromise(checkController(origin, nodeFetchWithoutRedirects))).toEqual({
      _tag: "Unreachable",
    });
  });
});

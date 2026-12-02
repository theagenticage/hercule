/**
 * Test support for this plugin:
 *
 * - a stub `HttpClient`. Every function that calls GitHub requires an
 *   `HttpClient`, so a test provides the stub's layer, or runs the function
 *   with `runAgainstStub`, and reads back the requests it received;
 * - an ingest context that keeps its state in memory and records every event
 *   emitted, after checking it as the host would;
 * - the GitHub account the test Connection belongs to.
 */
import { Clock, Effect, Layer, Option, type Result, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import {
  checkEmittedEvent,
  type PluginError,
  type EmittedEvent,
  type IngestContext,
  type KeyValueStore,
  type LinkedResource,
  type OpenSignal,
} from "@hercule/plugin-host";
import { readJsonBody, TEST_TOKEN } from "./actions/testing";
import { governGithubRequests, sendGithub } from "./github-client";
import type { GithubIdentity } from "./identity";
import { GITHUB_EVENT_KINDS } from "./kinds";

/** The GitHub account of the test Connection: the user, in every ingest test. */
export const TEST_IDENTITY: GithubIdentity = { accountId: "583231", login: "octocat" };

/** The user's account as GitHub embeds it in an object, such as a comment's `user`. */
export const TEST_ACCOUNT = { login: TEST_IDENTITY.login, id: Number(TEST_IDENTITY.accountId) };

/** The stub's layer, and every request it received, in order. */
export interface GithubStub {
  readonly layer: Layer.Layer<HttpClient.HttpClient>;
  readonly requests: Array<HttpClientRequest.HttpClientRequest>;
}

/** One response the stub returns. A missing body is an empty body, as on a 304. */
export interface StubResponse {
  readonly status: number;
  /** Sent as JSON. */
  readonly body?: unknown;
  /** Sent as it is, in place of `body`, such as the HTML page of a gateway error. */
  readonly text?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Builds a stub client that answers each request with `answer`. Use it to
 * fail a request, or to answer by method and URL.
 */
export const stubHttpClient = (
  answer: (
    request: HttpClientRequest.HttpClientRequest,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse, HttpClientError.HttpClientError>,
): GithubStub => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const client = HttpClient.make((request) => {
    requests.push(request);
    return answer(request);
  });
  return { layer: Layer.succeed(HttpClient.HttpClient, client), requests };
};

/** Converts a `StubResponse` into the response the client returns for `request`. */
const buildStubResponse = (
  request: HttpClientRequest.HttpClientRequest,
  response: StubResponse,
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(
      response.text ?? (response.body === undefined ? null : JSON.stringify(response.body)),
      {
        status: response.status,
        headers: {
          "content-type": response.text === undefined ? "application/json" : "text/html",
          ...response.headers,
        },
      },
    ),
  );

/**
 * Builds a stub client that answers each request with what `route` returns
 * for it, so one stub can serve several endpoints.
 */
export const stubGithub = (
  route: (request: HttpClientRequest.HttpClientRequest) => StubResponse,
): GithubStub =>
  stubHttpClient((request) => Effect.succeed(buildStubResponse(request, route(request))));

/** Builds a stub client that answers every request with this status and body. */
export const stubAnswer = (status: number, body: unknown): GithubStub =>
  stubGithub(() => ({ status, body }));

/**
 * Checks the fragment rules of GraphQL that GitHub enforces and a stub does
 * not, on every GraphQL document the stub received. Throws an error naming
 * the first problem:
 *
 * - every spread fragment (`...Name`) is defined in the document;
 * - every defined fragment is reachable from the operation, through spreads,
 *   because GraphQL refuses a document with a fragment nothing uses
 *   ("Fragments Must Be Used").
 *
 * The documents of this plugin put the operation first and the fragments
 * after it, each starting with `fragment Name on`. The `graphql` package is
 * not a dependency of the repository, so this reads just that shape.
 */
export const expectValidGraphqlFragments = (stub: GithubStub): void => {
  for (const request of stub.requests) {
    const body = readJsonBody(request) as { readonly query?: string } | undefined;
    if (body?.query === undefined) continue;
    const definitions = [...body.query.matchAll(/^fragment (\w+) on /gm)];
    const operation = body.query.slice(0, definitions[0]?.index ?? body.query.length);
    const bodies = new Map<string, string>(
      definitions.map((definition, index) => [
        definition[1]!,
        body.query!.slice(definition.index, definitions[index + 1]?.index),
      ]),
    );
    const spreadsOf = (text: string): Array<string> =>
      [...text.matchAll(/\.\.\.(\w+)/g)].map((spread) => spread[1]!);
    const reachable = new Set<string>();
    const pending = spreadsOf(operation);
    while (pending.length > 0) {
      const name = pending.pop()!;
      if (reachable.has(name)) continue;
      if (!bodies.has(name)) throw new Error(`The fragment ${name} is spread but not defined.`);
      reachable.add(name);
      pending.push(...spreadsOf(bodies.get(name)!));
    }
    for (const name of bodies.keys()) {
      if (!reachable.has(name)) throw new Error(`The fragment ${name} is defined but never used.`);
    }
  }
};

/**
 * Runs an effect that calls GitHub against a stub client, and returns its
 * result: the value it succeeded with, or the error it failed with.
 */
export const runAgainstStub = <A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  stub: GithubStub,
): Promise<Result.Result<A, E>> =>
  Effect.runPromise(Effect.result(effect).pipe(Effect.provide(stub.layer)));

/** Returns a clock that always reads `millis`, so a test decides how much time passes. */
export const buildFixedClock = (millis: number): Clock.Clock => ({
  currentTimeMillisUnsafe: () => millis,
  currentTimeMillis: Effect.succeed(millis),
  currentTimeNanosUnsafe: () => BigInt(millis) * 1_000_000n,
  currentTimeNanos: Effect.succeed(BigInt(millis) * 1_000_000n),
  monotonicTimeNanosUnsafe: () => BigInt(millis) * 1_000_000n,
  monotonicTimeNanos: Effect.succeed(BigInt(millis) * 1_000_000n),
  // Time never passes, so a request never times out.
  sleep: () => Effect.never,
});

/**
 * Records `response` in the rate-limit governor of the Connection
 * `connectionId` with the test token, at `nowMs`, as the answer to an
 * interactive request to `path`, through the same calls the plugin makes.
 */
export const recordGithubAnswer = async (
  connectionId: string,
  path: string,
  response: StubResponse,
  nowMs: number = Date.now(),
): Promise<void> => {
  await runAgainstStub(
    sendGithub({ method: "GET", path, token: TEST_TOKEN }).pipe(
      governGithubRequests(connectionId, TEST_TOKEN, "interactive"),
      Effect.provideService(Clock.Clock, buildFixedClock(nowMs)),
    ),
    stubGithub(() => response),
  );
};

/**
 * The paths of the requests a feed sends about the user rather than about a
 * repository: the user's teams, and the search for the user's own open pull
 * requests.
 */
const USER_REQUEST_PATHS: ReadonlySet<string> = new Set(["/user/teams", "/search/issues"]);

/** Checks whether a request is about the user rather than about a repository. */
export const isUserRequest = (request: HttpClientRequest.HttpClientRequest): boolean =>
  USER_REQUEST_PATHS.has(new URL(request.url).pathname);

/**
 * Returns a route that answers the requests about the user as GitHub would
 * for a user on no team with no open pull requests, and passes every other
 * request to `route`.
 */
export const answerUserRequests =
  (route: (request: HttpClientRequest.HttpClientRequest) => StubResponse) =>
  (request: HttpClientRequest.HttpClientRequest): StubResponse => {
    const path = new URL(request.url).pathname;
    if (path === "/user/teams") return { status: 200, body: [] };
    if (path === "/search/issues") return { status: 200, body: { total_count: 0, items: [] } };
    return route(request);
  };

/** The path and query parameters of a request the stub received. */
export interface StubRequestTarget {
  /** The path below the API root, such as `/repos/owner/repo/issues`. */
  readonly path: string;
  readonly query: Readonly<Record<string, string>>;
}

/**
 * Returns the path and query parameters of a request, whether they were
 * passed as parameters or are part of the URL, as on a next-page URL.
 */
export const readStubRequestTarget = (
  request: HttpClientRequest.HttpClientRequest,
): StubRequestTarget => {
  // Appends the request's parameters, unwrapping any Redacted value, to the URL's own query.
  const url = Option.getOrThrow(HttpClientRequest.toUrl(request));
  return { path: url.pathname, query: Object.fromEntries(url.searchParams) };
};

/** An ingest context for tests, and what was done through it. */
export interface IngestHarness {
  readonly context: IngestContext;
  /** Every event emitted, in order. */
  readonly events: Array<EmittedEvent>;
  /** The Connection's state, by key. */
  readonly state: Map<string, Schema.Json>;
  /** The Resources linked to the Connection; a test may change them between polls. */
  readonly resources: Array<LinkedResource>;
  /** The open signals `openSignals` returns; a test may change them between polls. */
  readonly openSignals: Array<OpenSignal>;
}

/**
 * Builds an ingest context whose credentials hold `credentials`, whose state
 * lives in a `Map`, and whose `emit` records each event. Like the host's,
 * `emit` fails with a `PluginError` when the event fails the checks
 * `checkEmittedEvent` from `@hercule/plugin-host` describes.
 */
export const buildIngestHarness = (
  credentials: Readonly<Record<string, string>> = { pat: TEST_TOKEN },
): IngestHarness => {
  const events: Array<EmittedEvent> = [];
  const state = new Map<string, Schema.Json>();
  const resources: Array<LinkedResource> = [];
  const openSignals: Array<OpenSignal> = [];
  const store: KeyValueStore = {
    get: (key) => Effect.sync(() => Option.fromUndefinedOr(state.get(key))),
    set: (key, value) => Effect.sync(() => void state.set(key, value)),
    delete: (key) => Effect.sync(() => void state.delete(key)),
    list: () => Effect.sync(() => [...state.keys()]),
  };
  const emit = (event: EmittedEvent): Effect.Effect<void, PluginError> =>
    Effect.andThen(
      checkEmittedEvent(GITHUB_EVENT_KINDS, event),
      Effect.sync(() => void events.push(event)),
    );
  return {
    context: {
      emit,
      state: store,
      credentials: () => Effect.succeed({ ...credentials }),
      resources: { list: () => Effect.sync(() => [...resources]) },
      openSignals: () => Effect.sync(() => [...openSignals]),
    },
    events,
    state,
    resources,
    openSignals,
  };
};

/**
 * How the plugin calls GitHub: one REST request or one GraphQL query, sent
 * under the rate-limit governor of the Connection it is for, with GitHub's
 * answer turned into what the host acts on (`checkStatus`).
 *
 * GitHub counts a token's requests in three separate buckets, each with its
 * own window:
 *
 * - `core`: the REST API, 5,000 requests an hour;
 * - `search`: REST search, 30 requests a minute;
 * - `graphql`: the GraphQL API, 5,000 points an hour.
 *
 * Every response says how much of its bucket is left and when the window
 * resets. The governor of the Connection keeps that, and also any wait
 * GitHub asked for. Then:
 *
 * - a request that would hit a known wait is refused before it is sent, so a
 *   rate limit one feed met pauses every feed of the Connection;
 * - background work stops when 15% of a bucket is left, so the rest stays
 *   free for what the user does now (interactive work: the entity lookup and
 *   workflow actions);
 * - between 30% and 15% left, background feeds poll less and less often,
 *   up to 4 times their interval, so they slow down before they stop.
 *
 * A governor lives in memory, one per Connection and token, shared by
 * everything that runs under `governGithubRequests` with them: a restart
 * starts with nothing known, and the first responses fill it in again. A
 * request made outside `governGithubRequests` is not governed.
 */
import { createHash } from "node:crypto";
import { Clock, Context, Effect, Option, Schema } from "effect";
import type * as HttpClient from "effect/http/HttpClient";
import { AuthError, PluginError, type IngestContext } from "@hercule/plugin-host";
import {
  computeRateLimitWaitSeconds,
  describeRequestId,
  GATEWAY_STATUSES,
  readGithubExplanation,
  readRequestedWaitSeconds,
  readToken,
  requestGithub,
  type GithubRequest,
  type GithubResponse,
} from "./api";

/** GitHub asked the token to wait before its next request. */
export class GithubRateLimited extends Schema.TaggedError<GithubRateLimited>()(
  "GithubRateLimited",
  { retryAfterSeconds: Schema.Number },
) {}

/** Every way a feed's call to GitHub can fail. */
export type FeedError = AuthError | PluginError | GithubRateLimited;

/**
 * GitHub's gateway gave up on a request (a 502, 503 or 504 without a wait to
 * honour), which a smaller request may get past. It is a `PluginError` to
 * every caller but `fallBackOnGatewayFailure`.
 */
class GatewayFailure extends PluginError {
  /** The status and GitHub's request id, such as `status 502 (request id 0400:1A2B)`. */
  readonly detail: string;

  constructor(message: string, detail: string) {
    super({ message });
    this.detail = detail;
  }
}

// ---------------------------------------------------------------------------
// The governor of one Connection and token
// ---------------------------------------------------------------------------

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
const classifyGithubBucket = (path: string): GithubBucket => {
  const pathname = readRequestPath(path);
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

/** What the governor of one Connection and token knows. */
interface Governor {
  readonly buckets: Record<GithubBucket, BucketState>;
  /**
   * How many admitted requests of each bucket have not answered yet. Kept
   * apart from what GitHub says is left, so a response that spends nothing,
   * such as a 304, never makes the bucket look emptier than it is.
   */
  readonly inFlight: Record<GithubBucket, number>;
  /**
   * Until when GitHub asked the token to wait for a reason other than an
   * empty bucket, such as a secondary rate limit, in milliseconds since the
   * epoch. It pauses every bucket.
   */
  secondaryBlockedUntilMs: number;
}

/** Returns until when a bucket is paused by a wait GitHub asked for, or 0 when it is not. */
const readBlockedUntil = (governor: Governor, bucket: GithubBucket): number =>
  Math.max(governor.secondaryBlockedUntilMs, governor.buckets[bucket].blockedUntilMs ?? 0);

/**
 * Returns how many seconds a request to `bucket` must wait before it may be
 * sent, or undefined when it may be sent now. A request waits:
 *
 * - while GitHub's last asked-for wait lasts, for its bucket or for the
 *   whole token;
 * - for `background` work, while 15% or less of its bucket, rounded down to
 *   whole requests and counting what is in flight as spent, is left in the
 *   current window, until the window resets;
 * - for `interactive` work, only while nothing is left.
 */
const computeWait = (
  governor: Governor,
  bucket: GithubBucket,
  priority: GithubPriority,
  nowMs: number,
): number | undefined => {
  const blockedUntil = readBlockedUntil(governor, bucket);
  if (blockedUntil > nowMs) return secondsUntil(blockedUntil, nowMs);
  const { limit, remaining, resetAtMs } = governor.buckets[bucket];
  if (remaining === undefined || resetAtMs === undefined || resetAtMs <= nowMs) {
    return undefined;
  }
  const reserve =
    priority === "background" && limit !== undefined && limit > 0
      ? Math.floor(limit * INTERACTIVE_RESERVE)
      : 0;
  return remaining - governor.inFlight[bucket] <= reserve
    ? secondsUntil(resetAtMs, nowMs)
    : undefined;
};

/**
 * Records what a response to a request of `bucket` said, and pauses for
 * `waitSeconds` from `nowMs` when GitHub asked for a wait: only the bucket
 * when the response says nothing is left in it, else the whole token, as a
 * secondary rate limit does.
 *
 * A response without rate-limit headers, such as some 304s, changes nothing
 * that is known. Responses may arrive out of order: within one window the
 * lowest count left wins, and a newer window replaces the old one and ends a
 * wait for the empty bucket. A response of an older window is ignored, the
 * wait it asks for included, so a late refusal never pauses a newer window.
 */
const recordResponse = (
  governor: Governor,
  bucket: GithubBucket,
  response: GithubResponse,
  waitSeconds: number | undefined,
  nowMs: number,
): void => {
  const state = governor.buckets[bucket];
  if (response.rateLimitResetAt !== undefined) {
    const resetAtMs = response.rateLimitResetAt * 1000;
    if (state.resetAtMs !== undefined && resetAtMs < state.resetAtMs) return;
    const remaining = response.rateLimitRemaining;
    if (remaining !== undefined && (state.resetAtMs === undefined || resetAtMs > state.resetAtMs)) {
      governor.buckets[bucket] = {
        ...(response.rateLimitLimit === undefined ? {} : { limit: response.rateLimitLimit }),
        remaining,
        resetAtMs,
      };
    } else if (remaining !== undefined) {
      if (response.rateLimitLimit !== undefined) state.limit = response.rateLimitLimit;
      state.remaining = Math.min(state.remaining ?? Infinity, remaining);
    }
  }
  if (waitSeconds === undefined) return;
  const untilMs = nowMs + waitSeconds * 1000;
  if (response.rateLimitRemaining === 0) {
    const emptied = governor.buckets[bucket];
    emptied.blockedUntilMs = Math.max(emptied.blockedUntilMs ?? 0, untilMs);
  } else {
    governor.secondaryBlockedUntilMs = Math.max(governor.secondaryBlockedUntilMs, untilMs);
  }
};

/**
 * How long a governor is kept after its last use, in milliseconds. GitHub's
 * windows last an hour, so after that it knows nothing that still holds.
 */
const IDLE_GOVERNOR_MS = 60 * 60 * 1000;

/**
 * The governor of each Connection and token, by a SHA-256 digest of both, so
 * no token is kept in memory here. A Connection that signs in again gets a
 * governor of its own for the new token: a late rate limit of a request
 * still out with the old token can never hold the new one back.
 */
const governors = new Map<
  string,
  { readonly connectionId: string; readonly governor: Governor; lastUsedMs: number }
>();

/**
 * Returns the governor of the Connection `connectionId` with `token`, and
 * creates an empty one the first time. A governor unused for an hour is
 * dropped, so a Connection deleted without ever opening an ingest handle
 * leaves nothing behind.
 */
const readGovernor = (connectionId: string, token: string, nowMs: number): Governor => {
  for (const [key, entry] of governors) {
    if (nowMs - entry.lastUsedMs > IDLE_GOVERNOR_MS) governors.delete(key);
  }
  const key = createHash("sha256").update(`${connectionId}\0${token}`).digest("hex");
  const entry = governors.get(key) ?? {
    connectionId,
    governor: {
      buckets: { core: {}, search: {}, graphql: {} },
      inFlight: { core: 0, search: 0, graphql: 0 },
      secondaryBlockedUntilMs: 0,
    },
    lastUsedMs: nowMs,
  };
  entry.lastUsedMs = nowMs;
  governors.set(key, entry);
  return entry.governor;
};

/**
 * Forgets every governor of the Connection `connectionId`, when its ingest
 * handle closes. A handle opens again after the Connection's config changed,
 * and starts with nothing known.
 */
export const forgetConnectionGovernors = (connectionId: string): void => {
  for (const [key, entry] of governors) {
    if (entry.connectionId === connectionId) governors.delete(key);
  }
};

/**
 * The governor the requests of an effect go through, and who they are for.
 * Undefined outside `governGithubRequests`.
 */
const CurrentGovernor = Context.Reference<
  { readonly governor: Governor; readonly priority: GithubPriority } | undefined
>("hercule/plugins/github/CurrentGovernor", { defaultValue: () => undefined });

/**
 * Returns a function that runs an effect with every GitHub request in it
 * governed by the governor of the Connection `connectionId` with `token`,
 * as `priority` work. Everything run with the same Connection and token
 * shares one governor, so a rate limit a feed met holds the entity lookup
 * and workflow actions back too, and the other way round.
 */
export const governGithubRequests =
  (connectionId: string, token: string, priority: GithubPriority) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
      Effect.provideService(effect, CurrentGovernor, {
        governor: readGovernor(connectionId, token, nowMs),
        priority,
      }),
    );

/**
 * Fails with `GithubRateLimited` when background work may not send a
 * request to `path` now. Succeeds outside `governGithubRequests`. A feed
 * calls it before it takes work from the host that it would then not do,
 * such as refs `listWanted` marks as tried.
 */
export const checkBackgroundBudget = (path: string): Effect.Effect<void, GithubRateLimited> =>
  Effect.gen(function* () {
    const current = yield* CurrentGovernor;
    if (current === undefined) return;
    const nowMs = yield* Clock.currentTimeMillis;
    const wait = computeWait(current.governor, classifyGithubBucket(path), "background", nowMs);
    if (wait !== undefined) return yield* new GithubRateLimited({ retryAfterSeconds: wait });
  });

/**
 * Checks whether 30% or less of `bucket`, rounded down to whole requests, is
 * left in the current window, so optional background work on it should be
 * left out. False while that is not known, and outside `governGithubRequests`.
 */
export const isBucketTight = (bucket: GithubBucket): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    const current = yield* CurrentGovernor;
    if (current === undefined) return false;
    const nowMs = yield* Clock.currentTimeMillis;
    return readTightShare(current.governor.buckets[bucket], nowMs) !== undefined;
  });

/**
 * Returns how long a background feed that uses `feedBuckets` should wait
 * before its next poll, in seconds, or undefined when its usual interval of
 * `intervalSeconds` will do. For each bucket:
 *
 * - while a wait GitHub asked for lasts, the time until it ends;
 * - with 30% or less left, the interval stretched in step with what is
 *   left, from 1 times at 30% to 4 times at 15% and below, but never past
 *   the window's reset.
 *
 * The longest of these wins. Undefined outside `governGithubRequests`.
 */
export const computeFeedPaceDelay = (
  feedBuckets: ReadonlyArray<GithubBucket>,
  intervalSeconds: number,
): Effect.Effect<number | undefined> =>
  Effect.gen(function* () {
    const current = yield* CurrentGovernor;
    if (current === undefined) return undefined;
    const nowMs = yield* Clock.currentTimeMillis;
    let delay = 0;
    for (const bucket of feedBuckets) {
      const blockedUntil = readBlockedUntil(current.governor, bucket);
      if (blockedUntil > nowMs) delay = Math.max(delay, secondsUntil(blockedUntil, nowMs));
      const state = current.governor.buckets[bucket];
      const share = readTightShare(state, nowMs);
      if (share === undefined) continue;
      const depth = Math.min(
        1,
        Math.max(0, (SLOW_DOWN_FROM - share) / (SLOW_DOWN_FROM - INTERACTIVE_RESERVE)),
      );
      const stretched = Math.ceil(intervalSeconds * (1 + (MAX_SLOW_DOWN_FACTOR - 1) * depth));
      const untilReset = secondsUntil(state.resetAtMs!, nowMs);
      delay = Math.max(delay, Math.max(intervalSeconds, Math.min(stretched, untilReset)));
    }
    return delay > intervalSeconds ? delay : undefined;
  });

// ---------------------------------------------------------------------------
// Sending a request
// ---------------------------------------------------------------------------

/**
 * Reads the Connection's token from its credentials. Fails with an
 * `AuthError` when the credentials hold no token, because only the user can
 * fix that, and with a `PluginError` when the host could not read the
 * credentials at all.
 */
export const readConnectionToken = (
  context: Pick<IngestContext, "credentials">,
): Effect.Effect<string, AuthError | PluginError> =>
  Effect.gen(function* () {
    const credentials = yield* context
      .credentials()
      .pipe(Effect.mapError((error) => new PluginError({ message: error.message })));
    const token = readToken(credentials);
    if (token === undefined) {
      return yield* new AuthError({
        message: "The Connection has no GitHub token. Reconnect it to sign in to GitHub again.",
      });
    }
    return token;
  });

/**
 * Returns the path of a request without its query, such as `/notifications`.
 * A request that follows a `Link` header has a full URL as its path, whose
 * query may hold a cursor.
 */
const readRequestPath = (path: string): string =>
  URL.canParse(path) ? new URL(path).pathname : path.split("?")[0]!;

/** Returns how a request is named in an error message, such as `GET /notifications`. */
export const describeRequest = (request: GithubRequest): string =>
  `${request.method} ${readRequestPath(request.path)}`;

/**
 * Sends `request` under the current governor and runs `inspect` on the
 * response. Fails with `GithubRateLimited` at once, sending nothing, when
 * the governor says the request must wait, and with a `PluginError` when
 * GitHub could not be reached. Outside `governGithubRequests` the request is
 * sent ungoverned.
 *
 * An admitted request holds its slot until `inspect` has ended, however it
 * ends. Only the network call can be interrupted: once a response has
 * arrived, it is recorded and inspected whatever happens, so no other
 * request is admitted on counts this response is about to change, and an
 * interrupt can never release the slot before the governor knows what was
 * spent.
 */
const sendGoverned = <A, E>(
  request: GithubRequest,
  inspect: (response: GithubResponse, nowMs: number) => Effect.Effect<A, E>,
): Effect.Effect<A, E | PluginError | GithubRateLimited, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const current = yield* CurrentGovernor;
    const bucket = classifyGithubBucket(request.path);
    const send = Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const response = yield* restore(requestGithub(request)).pipe(
          Effect.mapError((error) => new PluginError({ message: error.message })),
        );
        const nowMs = yield* Clock.currentTimeMillis;
        if (current !== undefined) {
          const wait =
            bucket === "graphql" && isGraphqlRateLimited(response)
              ? computeRateLimitWaitSeconds(response, nowMs)
              : readRequestedWaitSeconds(response, nowMs);
          recordResponse(current.governor, bucket, response, wait, nowMs);
        }
        return yield* inspect(response, nowMs);
      }),
    );
    if (current === undefined) return yield* send;
    return yield* Effect.acquireUseRelease(
      Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
        const wait = computeWait(current.governor, bucket, current.priority, nowMs);
        if (wait !== undefined)
          return Effect.fail(new GithubRateLimited({ retryAfterSeconds: wait }));
        current.governor.inFlight[bucket] += 1;
        return Effect.void;
      }),
      () => send,
      () => Effect.sync(() => void (current.governor.inFlight[bucket] -= 1)),
    );
  });

/**
 * Sends one request to GitHub and returns the response, whatever its
 * status, for a caller that maps each status itself, such as a workflow
 * action. Fails as `sendGoverned` fails.
 */
export const sendGithub = (
  request: GithubRequest,
): Effect.Effect<GithubResponse, PluginError | GithubRateLimited, HttpClient.HttpClient> =>
  sendGoverned(request, Effect.succeed);

/**
 * Returns `response` when its status is 200 or 304, or one of
 * `acceptedStatuses`. A 304 means nothing changed since the ETag or
 * `Last-Modified` the request carried, and costs no quota. Fails with:
 *
 * - `AuthError` on a 401: the token was rejected, so retrying cannot help;
 * - `GithubRateLimited` on a rate limit (`isRateLimited`), and on a 502, 503
 *   or 504 that carries `Retry-After`. A feed stops its tick there, and the
 *   poll succeeds with `nextAfterSeconds` set to the wait. A rate limit is
 *   GitHub pacing the token, not a fault in the Connection, so it must not
 *   count toward the five failures that set the Connection to `error`;
 * - a `PluginError` that names the request, GitHub's request id and
 *   GitHub's message for any other status, which the host retries with
 *   backoff.
 */
const checkStatus = (
  request: GithubRequest,
  response: GithubResponse,
  acceptedStatuses: ReadonlyArray<number>,
  nowMs: number,
): Effect.Effect<GithubResponse, FeedError> => {
  if (response.status === 200 || response.status === 304) return Effect.succeed(response);
  const explanation = readGithubExplanation(response.body);
  const githubDetail = explanation === "" ? "" : `: ${explanation}`;
  if (response.status === 401) {
    return Effect.fail(
      new AuthError({ message: `GitHub rejected the Connection's token${githubDetail}` }),
    );
  }
  // A gateway failure that says how long to wait is GitHub pacing the
  // token as much as a rate limit is: the feed waits that long, and
  // splitting the request would only send more.
  const wait = readRequestedWaitSeconds(response, nowMs);
  if (wait !== undefined) return Effect.fail(new GithubRateLimited({ retryAfterSeconds: wait }));
  if (acceptedStatuses.includes(response.status)) return Effect.succeed(response);
  const requestId = describeRequestId(response.requestId);
  const message = `GitHub returned status ${String(response.status)} for ${describeRequest(request)}${requestId}${githubDetail}`;
  return Effect.fail(
    GATEWAY_STATUSES.has(response.status)
      ? new GatewayFailure(message, `status ${String(response.status)}${requestId}`)
      : new PluginError({ message }),
  );
};

/**
 * Sends one request and returns the response when its status is 200 or 304,
 * or one of `acceptedStatuses`. Fails as `checkStatus` and `sendGoverned`
 * fail.
 *
 * `acceptedStatuses` lets a caller act on an answer that is not an error for
 * it, such as a 404 for an item deleted since. A 403 that is a rate limit
 * still fails as `GithubRateLimited`.
 */
export const fetchFeedResponse = (
  request: GithubRequest,
  acceptedStatuses: ReadonlyArray<number> = [],
): Effect.Effect<GithubResponse, FeedError, HttpClient.HttpClient> =>
  sendGoverned(request, (response, nowMs) =>
    checkStatus(request, response, acceptedStatuses, nowMs),
  );

/**
 * Decodes a value GitHub returned against the schema of the fields a caller
 * reads. Fails with a `PluginError` naming `what` when the value does not
 * have them.
 */
export const decodeGithubValue = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: unknown,
  what: string,
): Effect.Effect<S["Type"], PluginError> =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(
      (error) =>
        new PluginError({
          message: `GitHub returned ${what} without the expected fields: ${error.message}`,
        }),
    ),
  );

/** The part of a GraphQL answer the plugin reads. `data` is decoded by the caller. */
const GraphqlAnswer = Schema.Struct({
  data: Schema.optionalKey(Schema.Unknown),
  errors: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        type: Schema.optionalKey(Schema.String),
        message: Schema.optionalKey(Schema.String),
      }),
    ),
  ),
});

/**
 * Checks whether a response is GitHub's GraphQL API refusing a query for a
 * rate limit, which it answers with a 200 and a `RATE_LIMITED` error rather
 * than a rate-limit status. A workflow action's GraphQL mutation gets the
 * same answer, so `sendGoverned` checks every response.
 */
const isGraphqlRateLimited = (response: GithubResponse): boolean =>
  response.status === 200 &&
  Option.exists(Schema.decodeUnknownOption(GraphqlAnswer)(response.body), (answer) =>
    (answer.errors ?? []).some((error) => error.type === "RATE_LIMITED"),
  );

/**
 * The error types GitHub gives for one thing it could not read, with `null`
 * in its place in `data`: it does not exist, or the token may not see it.
 */
const MISSING_ERROR_TYPES: ReadonlySet<string | undefined> = new Set(["NOT_FOUND", "FORBIDDEN"]);

/**
 * Sends one query to GitHub's GraphQL API and returns the `data` of the
 * answer, for the caller to decode. Fails as `fetchFeedResponse` fails, and:
 *
 * - with `GithubRateLimited` on a 200 with a `RATE_LIMITED` error, which is
 *   how GraphQL reports a rate limit, and which pauses the Connection's
 *   other requests too;
 * - with a `PluginError` that holds GitHub's messages for any other answer
 *   with `errors`, or with no `data`, because the data of such an answer may
 *   be missing parts.
 *
 * With `tolerateMissing`, an answer whose only errors say a thing was not
 * found, or not allowed, still succeeds: the thing is `null` in `data`. A
 * request that names many things by alias needs this, so that one lost
 * repository does not fail the others.
 */
export const fetchGraphql = (
  token: string,
  query: string,
  variables: Readonly<Record<string, string | number | null>>,
  options: { readonly tolerateMissing?: boolean } = {},
): Effect.Effect<unknown, FeedError, HttpClient.HttpClient> => {
  const request: GithubRequest = {
    method: "POST",
    path: "/graphql",
    token,
    body: { query, variables },
  };
  return sendGoverned(request, (response, nowMs) =>
    Effect.gen(function* () {
      yield* checkStatus(request, response, [], nowMs);
      const answer = yield* decodeGithubValue(GraphqlAnswer, response.body, "a GraphQL answer");
      const errors = answer.errors ?? [];
      if (isGraphqlRateLimited(response)) {
        return yield* new GithubRateLimited({
          retryAfterSeconds: computeRateLimitWaitSeconds(response, nowMs),
        });
      }
      const tolerated =
        options.tolerateMissing === true &&
        errors.every((error) => MISSING_ERROR_TYPES.has(error.type));
      if ((errors.length > 0 && !tolerated) || answer.data === undefined || answer.data === null) {
        const messages = errors.map((error) => error.message ?? error.type ?? "an unknown error");
        return yield* new PluginError({
          message: `GitHub's GraphQL API returned ${errors.length === 0 ? "no data" : "errors"}${
            messages.length === 0 ? "." : `: ${messages.join("; ")}`
          }`,
        });
      }
      return answer.data;
    }),
  );
};

/**
 * Runs `read`, and when GitHub's gateway gave up on one of its requests (a
 * 502, 503 or 504 without a wait to honour), runs `fallback` instead, with
 * the status and GitHub's request id, such as `status 502 (request id
 * 0400:1A2B)`. Fails as `read` fails otherwise, and as `fallback` fails.
 */
export const fallBackOnGatewayFailure = <A, R>(
  read: Effect.Effect<A, FeedError, R>,
  fallback: (detail: string) => Effect.Effect<A, FeedError, R>,
): Effect.Effect<A, FeedError, R> =>
  Effect.catchIf(
    read,
    (error): error is GatewayFailure => error instanceof GatewayFailure,
    (error) => fallback(error.detail),
  );

/**
 * How the feeds call GitHub: one request, or every page of a listing, with
 * GitHub's answer turned into what the host acts on.
 *
 * - 200 and 304 are answers. A 304 means nothing changed since the ETag or
 *   `Last-Modified` the request carried, and costs no quota.
 * - 401 is an `AuthError`: the token was rejected, so retrying cannot help.
 * - A rate limit (a 429, or a 403 that `isRateLimited` recognises), and a
 *   502, 503 or 504 that carries `Retry-After`, is `GithubRateLimited`. The
 *   feed stops its tick there, and the poll succeeds with
 *   `nextAfterSeconds` set to the wait GitHub asked for. A rate limit is
 *   GitHub pacing the token, not a fault in the Connection, so it must not
 *   count toward the five failures that set the Connection to `error`.
 * - Anything else, and a request that never reached GitHub, is a
 *   `PluginError`, which the host retries with backoff. A GraphQL request
 *   fails with `GithubHttpError` instead, so the reads that batch many
 *   things into one query can tell a gateway timeout from a refusal;
 *   `pollGithubFeed` turns it into a `PluginError` before the host sees it.
 */
import { Clock, Effect, Option, Schema } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import { AuthError, MAX_EMITTED_FIELD_BYTES, PluginError } from "@hercule/plugin-host";
import {
  computeRateLimitWaitSeconds,
  describeRequestId,
  GATEWAY_STATUSES,
  readGithubExplanation,
  readRequestedWaitSeconds,
  requestGithub,
  type GithubRequest,
  type GithubResponse,
} from "../api";
import { GithubRateLimiter, GithubRequestPriority } from "../rate-limit";
import { countJsonBytes } from "../text";

/** GitHub asked the token to wait before its next request. */
export class GithubRateLimited extends Schema.TaggedError<GithubRateLimited>()(
  "GithubRateLimited",
  { retryAfterSeconds: Schema.Number },
) {}

/**
 * GitHub answered a request with a status that is an error, other than a
 * rejected token or a rate limit. The message names the status, the request
 * and GitHub's request id, and never the response body, the query or the
 * token.
 */
export class GithubHttpError extends Schema.TaggedError<GithubHttpError>()("GithubHttpError", {
  status: Schema.Number,
  method: Schema.String,
  /** The path of the request, without its query, such as `/graphql`. */
  path: Schema.String,
  /** `X-GitHub-Request-Id`, when GitHub sent it. */
  requestId: Schema.optionalKey(Schema.String),
  message: Schema.String,
}) {}

/** Every way a feed's call to GitHub's REST API can fail. */
export type FeedError = AuthError | PluginError | GithubRateLimited;

/** Every way a call to GitHub's GraphQL API can fail. */
export type GraphqlError = FeedError | GithubHttpError;

/**
 * Checks whether a failure is GitHub's gateway giving up on a request (a 502,
 * 503 or 504), which a smaller request may get past.
 */
export const isGatewayFailure = (error: GraphqlError): error is GithubHttpError =>
  error._tag === "GithubHttpError" && GATEWAY_STATUSES.has(error.status);

/**
 * Converts a `GithubHttpError` into the `PluginError` the host understands,
 * with the same message, and passes every other failure on.
 */
export const convertHttpError = <A, R>(
  effect: Effect.Effect<A, GraphqlError, R>,
): Effect.Effect<A, FeedError, R> =>
  Effect.catchTag(effect, "GithubHttpError", (error) =>
    Effect.fail(new PluginError({ message: error.message })),
  );

/**
 * Returns the path of a request without its query, such as `/notifications`.
 * A request that follows a `Link` header has a full URL as its path, whose
 * query may hold a cursor.
 */
const readRequestPath = (request: GithubRequest): string =>
  URL.canParse(request.path) ? new URL(request.path).pathname : request.path.split("?")[0]!;

/** Returns how a request is named in an error message, such as `GET /notifications`. */
const describeRequest = (request: GithubRequest): string =>
  `${request.method} ${readRequestPath(request)}`;

/**
 * Fails with `GithubRateLimited` when the Connection's `GithubRateLimiter`
 * says a request to `path` must wait now, for the `GithubRequestPriority` it
 * runs with. Succeeds where no governor is provided. A feed calls it before
 * it takes work from the host that it would then not do, such as refs
 * `listWanted` marks as tried.
 */
export const checkRequestBudget = (path: string): Effect.Effect<void, GithubRateLimited> =>
  Effect.gen(function* () {
    const limiter = Option.getOrUndefined(yield* Effect.serviceOption(GithubRateLimiter));
    if (limiter === undefined) return;
    const priority = yield* GithubRequestPriority;
    const wait = limiter.checkBudget(path, priority, yield* Clock.currentTimeMillis);
    if (wait !== undefined) return yield* new GithubRateLimited({ retryAfterSeconds: wait });
  });

/**
 * Runs `send`, one request to `path`, as the Connection's `GithubRateLimiter`
 * admits it, for the `GithubRequestPriority` it runs with. A request the
 * governor says must wait is not sent and fails with `GithubRateLimited` at
 * once. An admitted one counts as in flight until `send` has ended, however
 * it ends, and `send` records what the response said before it ends. So no
 * other request is admitted on counts this response is about to change.
 * Where no governor is provided, `send` runs ungoverned.
 */
const sendAdmitted = <A, E, R>(
  path: string,
  send: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | GithubRateLimited, R> =>
  Effect.gen(function* () {
    const limiter = Option.getOrUndefined(yield* Effect.serviceOption(GithubRateLimiter));
    if (limiter === undefined) return yield* send;
    const priority = yield* GithubRequestPriority;
    return yield* Effect.acquireUseRelease(
      Effect.flatMap(Clock.currentTimeMillis, (nowMs) => {
        const wait = limiter.admitRequest(path, priority, nowMs);
        return wait === undefined
          ? Effect.void
          : Effect.fail(new GithubRateLimited({ retryAfterSeconds: wait }));
      }),
      () => send,
      () => Effect.sync(() => limiter.releaseRequest(path)),
    );
  });

/**
 * Sends one request and returns the response when its status is 200 or 304,
 * or one of `acceptedStatuses`. Fails with `AuthError` on a 401, with
 * `GithubRateLimited` on a rate limit, with a `GithubHttpError` for any other
 * status, and with a `PluginError` when GitHub could not be reached.
 *
 * Every response is recorded in the Connection's `GithubRateLimiter`, when
 * one is provided, so the rest of the Connection's work knows what this one
 * learned. Run it inside `sendAdmitted`, which admits the request first.
 *
 * Call it inside `Effect.uninterruptibleMask`, with its `restore`: only the
 * network call runs under `restore` and can be interrupted. Once a response
 * has arrived, it is recorded whatever happens, so an interrupt can never
 * release the request's slot before the governor knows what was spent.
 */
const sendAndRecord = (
  request: GithubRequest,
  acceptedStatuses: ReadonlyArray<number>,
  restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
): Effect.Effect<GithubResponse, GraphqlError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const limiter = Option.getOrUndefined(yield* Effect.serviceOption(GithubRateLimiter));
    const response = yield* restore(requestGithub(request)).pipe(
      Effect.mapError((error) => new PluginError({ message: error.message })),
    );
    const nowMs = yield* Clock.currentTimeMillis;
    limiter?.recordResponse(request.path, response, nowMs);
    if (response.status === 200 || response.status === 304) return response;
    const explanation = readGithubExplanation(response.body);
    const githubDetail = explanation === "" ? "" : `: ${explanation}`;
    if (response.status === 401) {
      return yield* new AuthError({
        message: `GitHub rejected the Connection's token${githubDetail}`,
      });
    }
    // A gateway failure that says how long to wait is GitHub pacing the
    // token as much as a rate limit is: the feed waits that long, and
    // splitting the request would only send more.
    const wait = readRequestedWaitSeconds(response, nowMs);
    if (wait !== undefined) return yield* new GithubRateLimited({ retryAfterSeconds: wait });
    if (acceptedStatuses.includes(response.status)) return response;
    return yield* new GithubHttpError({
      status: response.status,
      method: request.method,
      path: readRequestPath(request),
      ...(response.requestId === undefined ? {} : { requestId: response.requestId }),
      message: `GitHub returned status ${String(response.status)} for ${describeRequest(request)}${describeRequestId(response.requestId)}${githubDetail}`,
    });
  });

/**
 * Sends one request and returns the response when its status is 200 or 304,
 * or one of `acceptedStatuses`. Fails with `AuthError` on a 401, with
 * `GithubRateLimited` on a rate limit, and with a `PluginError` that names
 * the request, GitHub's request id and GitHub's message for any other status
 * or when GitHub could not be reached.
 *
 * `acceptedStatuses` lets a caller act on an answer that is not an error for
 * it, such as a 404 for an item deleted since. A 403 that is a rate limit
 * still fails as `GithubRateLimited`.
 */
export const fetchFeedResponse = (
  request: GithubRequest,
  acceptedStatuses: ReadonlyArray<number> = [],
): Effect.Effect<GithubResponse, FeedError, HttpClient.HttpClient> =>
  convertHttpError(
    sendAdmitted(
      request.path,
      Effect.uninterruptibleMask((restore) => sendAndRecord(request, acceptedStatuses, restore)),
    ),
  );

/** Every page of one listing, or the news that it has not changed. */
interface GithubListing {
  /** True when GitHub answered the first page with 304; `items` is then empty. */
  readonly unchanged: boolean;
  /**
   * The items of every page fetched, in GitHub's order. Empty when the first
   * page was answered with one of the `acceptedStatuses`, which
   * `firstPage.status` holds.
   */
  readonly items: ReadonlyArray<Schema.JsonObject>;
  /** The first page's response, whose `ETag`, `Last-Modified` and `X-Poll-Interval` pace the next request. */
  readonly firstPage: GithubResponse;
  /** True when the listing had more pages than `maxPages` and the rest were not fetched. */
  readonly truncated: boolean;
}

/** Checks that a JSON value is an object, rather than an array, a string, a number, a boolean or null. */
const isJsonObject = (value: Schema.Json): value is Schema.JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Returns a response body GitHub sent as one object, such as a pull request,
 * for the event's `raw`. Fails with a `PluginError` when the body is not a
 * JSON object. `what` names the body in the error, such as "a pull request".
 */
export const readGithubObject = (
  body: Schema.Json,
  what: string,
): Effect.Effect<Schema.JsonObject, PluginError> =>
  isJsonObject(body)
    ? Effect.succeed(body)
    : Effect.fail(
        new PluginError({ message: `GitHub returned something other than an object for ${what}.` }),
      );

/**
 * Returns the items of one page of a listing: the body itself when it is a
 * JSON array of objects, or, when `itemsField` is set, the array of objects
 * under that field of the body. Returns `undefined` when the body has
 * neither shape.
 */
const readPageItems = (
  body: Schema.Json,
  itemsField: string | undefined,
): ReadonlyArray<Schema.JsonObject> | undefined => {
  const items = itemsField === undefined ? body : isJsonObject(body) ? body[itemsField] : undefined;
  return Array.isArray(items) && items.every(isJsonObject) ? items : undefined;
};

/** How `fetchListing` reads a listing whose pages are not plain arrays. */
interface ListingOptions {
  /**
   * The field of each page's body that holds the page's items, for a listing
   * GitHub sends as an object, such as `check_suites` in
   * `{ total_count, check_suites }`. Absent when each page is an array.
   */
  readonly itemsField?: string;
  /** Statuses of the first page returned rather than failed on, as `fetchFeedResponse` takes them. */
  readonly acceptedStatuses?: ReadonlyArray<number>;
}

/**
 * Returns the items of one page of a listing. Fails with a `PluginError`
 * naming the listing when the page has neither shape `readPageItems` reads.
 */
const readListingPage = (
  page: GithubResponse,
  request: GithubRequest,
  itemsField: string | undefined,
): Effect.Effect<ReadonlyArray<Schema.JsonObject>, PluginError> => {
  const items = readPageItems(page.body, itemsField);
  if (items !== undefined) return Effect.succeed(items);
  const expected =
    itemsField === undefined
      ? "a list of objects"
      : `an object with a list of objects under \`${itemsField}\``;
  return Effect.fail(
    new PluginError({
      message: `GitHub returned something other than ${expected} for ${describeRequest(request)}.`,
    }),
  );
};

/**
 * Fetches a page of a listing other than the first, by the URL GitHub's
 * `Link` header gave. The request refuses a URL outside GitHub's API, and a
 * failure names the listing, because the URL alone does not tell the user
 * which one it was. Fails as `fetchFeedResponse` fails.
 */
const fetchLinkedPage = (
  url: string,
  request: GithubRequest,
): Effect.Effect<GithubResponse, FeedError, HttpClient.HttpClient> =>
  fetchFeedResponse({ method: "GET", path: url, token: request.token }).pipe(
    Effect.mapError((error) =>
      error instanceof PluginError
        ? new PluginError({
            message: `Reading another page of ${describeRequest(request)} failed. ${error.message}`,
          })
        : error,
    ),
  );

/**
 * Fetches a listing and follows its `Link` header for up to `maxPages`
 * pages. Only the first request carries the ETag or `Last-Modified`: a 304
 * on it means the whole listing is unchanged. A first page answered with one
 * of `options.acceptedStatuses` is returned with no items. Fails as
 * `fetchFeedResponse` fails, and with a `PluginError` when a page's body is
 * not a JSON array of objects (or, with `itemsField`, an object holding one
 * under that field) or the `Link` header points outside GitHub's API.
 */
export const fetchListing = (
  request: GithubRequest,
  maxPages: number,
  options: ListingOptions = {},
): Effect.Effect<GithubListing, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const firstPage = yield* fetchFeedResponse(request, options.acceptedStatuses);
    if (firstPage.status !== 200) {
      return { unchanged: firstPage.status === 304, items: [], firstPage, truncated: false };
    }
    const items: Array<Schema.JsonObject> = [];
    let page = firstPage;
    let pages = 1;
    for (;;) {
      items.push(...(yield* readListingPage(page, request, options.itemsField)));
      if (page.nextPageUrl === undefined) break;
      if (pages === maxPages) return { unchanged: false, items, firstPage, truncated: true };
      page = yield* fetchLinkedPage(page.nextPageUrl, request);
      pages += 1;
    }
    return { unchanged: false, items, firstPage, truncated: false };
  });

/** The newest items of a listing, as `fetchNewestItems` reads them. */
interface NewestItems {
  /** The items read, oldest first, as GitHub lists them. */
  readonly items: ReadonlyArray<Schema.JsonObject>;
  /** True when older items `needsOlder` asked for were left unread, because the page limit was reached. */
  readonly truncated: boolean;
  /** How many items the listing holds before the first one read. */
  readonly itemsBefore: number;
}

/**
 * Returns how many items come before the page a URL from a `Link` header
 * points at, from its `page` and `per_page` parameters: 0 for the first
 * page. GitHub's `Link` URLs carry both; a URL without them counts as the
 * first page.
 */
const countItemsBeforePage = (url: string): number => {
  if (!URL.canParse(url)) return 0;
  const parameters = new URL(url).searchParams;
  const page = Number(parameters.get("page") ?? "1");
  const perPage = Number(parameters.get("per_page") ?? "30");
  return Number.isInteger(page) && Number.isInteger(perPage) ? (page - 1) * perPage : 0;
};

/**
 * Fetches the newest items of a listing GitHub sorts oldest first and offers
 * no other order for, such as a pull request's reviews or history. Sends at
 * most `maxPages` requests:
 *
 * 1. the first page. When it is the only page, it is the whole listing.
 * 2. Otherwise the last page, then each page before it, while `needsOlder`
 *    returns true for the items read so far, oldest first. The first page,
 *    already read, ends the walk. A page's place in the listing comes from
 *    the `page` and `per_page` parameters of GitHub's `Link` URLs.
 *
 * So a long listing costs two requests when its newest page holds all that
 * is wanted. Fails as `fetchListing` fails, and with a `PluginError` when a
 * listing with more than one page has no link to its last page.
 */
export const fetchNewestItems = (
  request: GithubRequest,
  maxPages: number,
  needsOlder: (items: ReadonlyArray<Schema.JsonObject>) => boolean,
): Effect.Effect<NewestItems, FeedError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const firstPage = yield* fetchFeedResponse(request);
    const firstItems = yield* readListingPage(firstPage, request, undefined);
    if (firstPage.nextPageUrl !== undefined && firstPage.lastPageUrl === undefined) {
      // GitHub sends `last` with every page-numbered listing; one without it
      // cannot be read from its end.
      return yield* new PluginError({
        message: `GitHub sent no link to the last page of ${describeRequest(request)}, so its newest items cannot be read.`,
      });
    }
    let items: ReadonlyArray<Schema.JsonObject> = [];
    let url = firstPage.lastPageUrl;
    let pages = 1;
    // How many items come before the oldest page read; unknown, and unused, while none is.
    let itemsBefore = 0;
    while (url !== undefined && countItemsBeforePage(url) > 0) {
      if (pages === maxPages) return { items, truncated: true, itemsBefore };
      const page = yield* fetchLinkedPage(url, request);
      pages += 1;
      itemsBefore = countItemsBeforePage(url);
      items = [...(yield* readListingPage(page, request, undefined)), ...items];
      if (!needsOlder(items)) return { items, truncated: false, itemsBefore };
      url = page.previousPageUrl;
    }
    return { items: [...firstItems, ...items], truncated: false, itemsBefore: 0 };
  });

/**
 * Runs `use` with an HTTP client that counts every request it sends, next
 * pages included, and passes `use` a function that returns the count so far.
 * A feed compares the count with its budget to stop before a poll runs out
 * of time.
 */
export const countRequests = <A, E, R>(
  use: (sent: () => number) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | HttpClient.HttpClient> =>
  Effect.gen(function* () {
    let requests = 0;
    const client = HttpClient.tapRequest(yield* HttpClient.HttpClient, () =>
      Effect.sync(() => {
        requests += 1;
      }),
    );
    return yield* use(() => requests).pipe(Effect.provideService(HttpClient.HttpClient, client));
  });

/**
 * Decodes a value GitHub returned against the schema of the fields a feed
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
 * The error types GitHub gives for one thing it could not read, with `null`
 * in its place in `data`: it does not exist, or the token may not see it.
 */
const MISSING_ERROR_TYPES: ReadonlySet<string | undefined> = new Set(["NOT_FOUND", "FORBIDDEN"]);

/** How `fetchGraphql` treats the errors in an answer. */
interface GraphqlOptions {
  /**
   * When true, an answer whose only errors say a thing was not found, or
   * not allowed, still succeeds: the thing is `null` in `data`. A request
   * that names many things by alias needs this, so that one lost repository
   * does not fail the others.
   */
  readonly tolerateMissing?: boolean;
}

/**
 * Sends one query to GitHub's GraphQL API and returns the `data` of the
 * answer, for the caller to decode. A 401 is an `AuthError`, a rate limit is
 * `GithubRateLimited`, any other error status is a `GithubHttpError`, and a
 * request that never reached GitHub is a `PluginError`. GraphQL
 * also reports a rate limit as a 200 with a `RATE_LIMITED` error, which is
 * `GithubRateLimited` too. Any other answer with `errors`, or with no
 * `data`, fails with a `PluginError` that holds GitHub's messages, because
 * the data of such an answer may be missing parts.
 */
export const fetchGraphql = (
  token: string,
  query: string,
  variables: Readonly<Record<string, string | number | null>>,
  options: GraphqlOptions = {},
): Effect.Effect<unknown, GraphqlError, HttpClient.HttpClient> =>
  sendAdmitted(
    "/graphql",
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const response = yield* sendAndRecord(
          { method: "POST", path: "/graphql", token, body: { query, variables } },
          [],
          restore,
        );
        const answer = yield* decodeGithubValue(GraphqlAnswer, response.body, "a GraphQL answer");
        const errors = answer.errors ?? [];
        if (errors.some((error) => error.type === "RATE_LIMITED")) {
          const nowMs = yield* Clock.currentTimeMillis;
          // The status is 200, so the governor has not seen a rate limit yet.
          Option.getOrUndefined(yield* Effect.serviceOption(GithubRateLimiter))?.recordRateLimit(
            "/graphql",
            response,
            nowMs,
          );
          return yield* new GithubRateLimited({
            retryAfterSeconds: computeRateLimitWaitSeconds(response, nowMs),
          });
        }
        const tolerated =
          options.tolerateMissing === true &&
          errors.every((error) => MISSING_ERROR_TYPES.has(error.type));
        if (
          (errors.length > 0 && !tolerated) ||
          answer.data === undefined ||
          answer.data === null
        ) {
          const messages = errors.map((error) => error.message ?? error.type ?? "an unknown error");
          return yield* new PluginError({
            message: `GitHub's GraphQL API returned ${errors.length === 0 ? "no data" : "errors"}${
              messages.length === 0 ? "." : `: ${messages.join("; ")}`
            }`,
          });
        }
        return answer.data;
      }),
    ),
  );

/** The longest string kept in an event's `raw`, in UTF-16 code units. */
const MAX_RAW_STRING_LENGTH = 2000;

/**
 * The most items kept of one list in an event's `raw`. A page of GitHub's
 * check suites is a list of objects of about 9 KB each, so a page of 100
 * is far over the host's limit; 20 of them are about 180 KB.
 */
const MAX_RAW_LIST_ITEMS = 20;

/** What `raw` holds when even the shortened GitHub object is over the host's limit. */
const RAW_OMITTED: Schema.JsonObject = {
  omitted:
    "The GitHub object was too large to keep, even with its long text and long lists cut, so it is left out. The event's payload has the facts.",
};

/** Returns a copy of a JSON value with every long string and every long list cut, at any depth. */
const truncateJson = (value: Schema.Json): Schema.Json => {
  if (typeof value === "string") {
    return value.length > MAX_RAW_STRING_LENGTH ? value.slice(0, MAX_RAW_STRING_LENGTH) : value;
  }
  if (Array.isArray(value)) return value.slice(0, MAX_RAW_LIST_ITEMS).map(truncateJson);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Schema.JsonObject).map(([key, field]) => [key, truncateJson(field)]),
    );
  }
  return value;
};

/**
 * Returns a copy of a GitHub object that the host accepts as an event's
 * `raw`: every string longer than 2,000 characters cut to that length, and
 * every list cut to its first 20 items. An issue body or a comment may be
 * 65,536 characters long, and a page of check suites may hold 100 objects of
 * 9 KB, while `raw` is kept for every event and the host refuses one larger
 * than `MAX_EMITTED_FIELD_BYTES`, failing the whole poll with it. The
 * fields a reader needs are in the payload.
 *
 * When the copy is still over that limit, returns a short note saying the
 * object was left out, so an event is never lost to the size of its `raw`.
 */
export const truncateRaw = (value: Schema.JsonObject): Schema.JsonObject => {
  const shortened = truncateJson(value) as Schema.JsonObject;
  return countJsonBytes(shortened) <= MAX_EMITTED_FIELD_BYTES ? shortened : RAW_OMITTED;
};

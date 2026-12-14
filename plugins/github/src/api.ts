/**
 * GitHub's REST API, as every part of this plugin calls it: the token check,
 * the ingest feeds and the workflow actions. One function sends one request
 * and returns what the response held, so every caller reads the same headers
 * the same way.
 */
import { Clock, Duration, Effect, Option, Schema, Stream } from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";

/**
 * The root every REST path is appended to. It is also the only origin a
 * request is sent to, because every request carries the Connection's token.
 */
const GITHUB_API_URL = "https://api.github.com";

/** GitHub rejects a request without a user agent, so one is always sent. */
const USER_AGENT = "Hercule";

/** The REST API version this plugin was written against. */
const API_VERSION = "2022-11-28";

/**
 * How long one request may take, from sending it to reading the whole
 * response. Without a limit, a connection GitHub never answers would hold a
 * feed's poll or a workflow step forever.
 */
export const GITHUB_REQUEST_TIMEOUT = Duration.seconds(30);

/**
 * The most bytes of one response body the plugin reads. GitHub's largest
 * answers, a page of 100 files with their patches or a GraphQL page, are a
 * few MiB, so this is never reached in normal use; it keeps a runaway
 * response from filling the controller's memory.
 */
export const MAX_GITHUB_RESPONSE_BYTES = 32 * 1024 * 1024;

/**
 * Reads the body of `response` as text, at most `MAX_GITHUB_RESPONSE_BYTES`.
 * Fails with `GithubUnreachable`, naming `what`, as soon as the body passes
 * that, without reading the rest; and when the body cannot be read.
 */
const readBoundedText = (
  response: HttpClientResponse.HttpClientResponse,
  what: string,
): Effect.Effect<string, GithubUnreachable> =>
  Effect.gen(function* () {
    const tooLarge = () =>
      new GithubUnreachable({
        message: `GitHub's response to ${what} is larger than ${String(MAX_GITHUB_RESPONSE_BYTES / (1024 * 1024))} MiB, the most this plugin reads, so it was not read.`,
      });
    if (Number(response.headers["content-length"]) > MAX_GITHUB_RESPONSE_BYTES) {
      return yield* tooLarge();
    }
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    yield* response.stream.pipe(
      // A response with no body, such as a 204 or a 304, has no stream to read.
      Stream.catchIf(
        (error) => error.reason._tag === "EmptyBodyError",
        () => Stream.empty,
      ),
      Stream.mapError(
        (error) =>
          new GithubUnreachable({
            message: `GitHub's response could not be read: ${error.message}`,
          }),
      ),
      Stream.runForEach((chunk) => {
        size += chunk.byteLength;
        if (size > MAX_GITHUB_RESPONSE_BYTES) return Effect.fail(tooLarge());
        chunks.push(chunk);
        return Effect.void;
      }),
    );
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(bytes);
  });

/**
 * How long to wait after a rate limit when GitHub gives no time to wait for.
 * GitHub's documentation asks for at least one minute.
 */
const DEFAULT_RATE_LIMIT_WAIT_SECONDS = 60;

/** One request to GitHub's REST API. */
export interface GithubRequest {
  readonly method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  /** The path below the API root, such as `/repos/owner/repo/issues/42`. */
  readonly path: string;
  readonly token: string;
  readonly query?: Readonly<Record<string, string>>;
  /** Sent as JSON. */
  readonly body?: unknown;
  /** The `ETag` of an earlier response, sent as `If-None-Match`. */
  readonly etag?: string;
  /** The `Last-Modified` of an earlier response, sent as `If-Modified-Since`. */
  readonly lastModified?: string;
}

/** What one response held. */
export interface GithubResponse {
  readonly status: number;
  /**
   * The parsed JSON body, or null when there was none, as on a 304 or a 204.
   * Also null for an error status whose body is not JSON, such as the HTML
   * page a gateway sends with a 502.
   */
  readonly body: Schema.Json;
  /** `X-GitHub-Request-Id`: the id GitHub's support asks for when a request failed. */
  readonly requestId?: string;
  readonly etag?: string;
  readonly lastModified?: string;
  /** `Date`: when GitHub sent the response, in milliseconds since the epoch. Absent when the header is missing or not a date. */
  readonly servedAt?: number;
  /** `X-Poll-Interval`: the shortest wait GitHub allows before the next poll, in seconds. */
  readonly pollIntervalSeconds?: number;
  /** `Retry-After`, in seconds, sent with a rate limit or a server error. A date is turned into the seconds until it. */
  readonly retryAfterSeconds?: number;
  /** `X-RateLimit-Limit`: how many requests the token may make in one window. */
  readonly rateLimitLimit?: number;
  /** `X-RateLimit-Remaining`: how many requests the token has left in the current window. */
  readonly rateLimitRemaining?: number;
  /** `X-RateLimit-Reset`: when the current rate-limit window ends, in seconds since the epoch. */
  readonly rateLimitResetAt?: number;
  /** `Link: <...>; rel="next"`: the URL of the next page, when there is one. */
  readonly nextPageUrl?: string;
  /** `Link: <...>; rel="prev"`: the URL of the page before this one, when there is one. */
  readonly previousPageUrl?: string;
  /** `Link: <...>; rel="last"`: the URL of the last page, when this is not the last page. */
  readonly lastPageUrl?: string;
  /**
   * `X-OAuth-Scopes`: the scopes a classic token or an OAuth token was
   * granted. GitHub sends no such header for a fine-grained token.
   */
  readonly oauthScopes?: ReadonlyArray<string>;
}

/** GitHub could not be reached, or its response could not be read. */
export class GithubUnreachable extends Schema.TaggedError<GithubUnreachable>()(
  "GithubUnreachable",
  { message: Schema.String },
) {}

/**
 * Parses a header that holds a whole number, such as a count of seconds.
 * Returns undefined for anything else.
 */
const parseWholeNumber = (value: string | undefined): number | undefined => {
  if (value === undefined || !/^\d+$/.test(value.trim())) return undefined;
  const number = Number(value.trim());
  return Number.isSafeInteger(number) ? number : undefined;
};

const DAY_NAME = "(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)";
const MONTH_NAME = "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)";
const TIME_OF_DAY = "\\d{2}:\\d{2}:\\d{2}";

/**
 * The three forms of an HTTP date (RFC 9110 section 5.6.7):
 *
 * - the preferred one, `Sun, 06 Nov 1994 08:49:37 GMT`;
 * - the obsolete RFC 850 one, `Sunday, 06-Nov-94 08:49:37 GMT`;
 * - the obsolete asctime one, `Sun Nov  6 08:49:37 1994` or `Sun Nov 06 ...`, which is in GMT
 *   too, but says nothing, so " GMT" is added before it is parsed.
 */
const HTTP_DATE_FORMS: ReadonlyArray<{ readonly pattern: RegExp; readonly suffix: string }> = [
  {
    pattern: new RegExp(`^${DAY_NAME}, (?<day>\\d{2}) ${MONTH_NAME} \\d{4} ${TIME_OF_DAY} GMT$`),
    suffix: "",
  },
  {
    pattern: new RegExp(
      `^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?<day>\\d{2})-${MONTH_NAME}-\\d{2} ${TIME_OF_DAY} GMT$`,
    ),
    suffix: "",
  },
  {
    pattern: new RegExp(
      `^${DAY_NAME} ${MONTH_NAME} (?: (?<day>[1-9])|(?<day2>0[1-9]|[12]\\d|3[01])) ${TIME_OF_DAY} \\d{4}$`,
    ),
    suffix: " GMT",
  },
];

/**
 * Parses an HTTP date (`HTTP_DATE_FORMS`) into milliseconds since the epoch.
 * Returns undefined for any other text, and for a day the month does not
 * have: `Date.parse` alone takes texts such as "1.5" or "-1" as dates.
 */
const parseHttpDate = (value: string): number | undefined => {
  for (const { pattern, suffix } of HTTP_DATE_FORMS) {
    const groups = pattern.exec(value)?.groups;
    const day = groups?.["day"] ?? groups?.["day2"];
    if (day === undefined) continue;
    const millis = Date.parse(`${value}${suffix}`);
    // `Date.parse` rolls a day the month does not have, such as 31 Feb, into the next month.
    return Number.isNaN(millis) || new Date(millis).getUTCDate() !== Number(day)
      ? undefined
      : millis;
  }
  return undefined;
};

/**
 * Parses a `Retry-After` header into seconds to wait (RFC 9110 section
 * 10.2.3): a whole number of seconds, or an HTTP date, counted from
 * `nowMillis` and rounded up. A date already past is a wait of 0. Returns
 * undefined for a header that is neither.
 */
export const parseRetryAfter = (
  value: string | undefined,
  nowMillis: number,
): number | undefined => {
  const seconds = parseWholeNumber(value);
  if (seconds !== undefined || value === undefined) return seconds;
  const date = parseHttpDate(value.trim());
  return date === undefined ? undefined : Math.max(0, Math.ceil((date - nowMillis) / 1000));
};

/**
 * Returns the URL a `Link` header gives for one relation, such as `next` or
 * `last`, or undefined when the header has none.
 */
const parseLinkUrl = (link: string | undefined, relation: string): string | undefined =>
  link
    ?.split(",")
    .map((part) => new RegExp(`<([^>]+)>;\\s*rel="${relation}"`).exec(part)?.[1])
    .find((url) => url !== undefined);

/**
 * Parses a response body as JSON. Returns null for an empty body, as on a 304
 * or a 204, and undefined for a body that is not JSON.
 */
const parseJsonBody = (text: string): Schema.Json | undefined => {
  if (text.length === 0) return null;
  try {
    return JSON.parse(text) as Schema.Json;
  } catch {
    return undefined;
  }
};

/**
 * Returns how an error message names GitHub's request id, such as
 * ` (request id 0400:1A2B:3C4D)`, or an empty string when GitHub sent none.
 */
export const describeRequestId = (requestId: string | undefined): string =>
  requestId === undefined ? "" : ` (request id ${requestId})`;

/**
 * Returns the origin of a URL, such as `https://api.github.com`, or undefined
 * when the text is not a URL.
 */
const readOrigin = (url: string): string | undefined =>
  URL.canParse(url) ? new URL(url).origin : undefined;

/**
 * Sends one request to GitHub's REST API and returns its status, body and the
 * headers that pace the next request. Any status is returned as it is: the
 * caller decides what a 401 or a 404 means for it. Fails with
 * `GithubUnreachable` when:
 *
 * - the URL is not on GitHub's API, so the request is not sent at all;
 * - no response arrived, or the whole response did not arrive within
 *   `GITHUB_REQUEST_TIMEOUT`;
 * - a successful (2xx) response has a body that is not JSON. The message
 *   names the request's method and path and GitHub's request id, never the
 *   body, the query or the token.
 *
 * An error status with a body that is not JSON, such as the HTML page of a
 * 502 from GitHub's gateway, or whose body could not be read, is returned
 * with a null body, so the caller still sees the status and the request id.
 *
 * `path` may also be a full URL, which is how a caller follows `nextPageUrl`.
 * The origin is checked after the URL is built, because the request carries
 * the Connection's token, and a path such as `@example.com/x` would otherwise
 * send it to another host.
 *
 * The `HttpClient` stays a requirement: the plugin provides the fetch client
 * only where the host calls in, so a test can drive any function below that
 * point with a stub client (see `testing.ts`).
 */
export const requestGithub = (
  request: GithubRequest,
): Effect.Effect<GithubResponse, GithubUnreachable, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const url = request.path.startsWith("https://")
      ? request.path
      : `${GITHUB_API_URL}${request.path}`;
    const origin = readOrigin(url);
    if (origin !== GITHUB_API_URL) {
      return yield* new GithubUnreachable({
        message: `The request to ${origin ?? "an invalid URL"} was not sent, because it would carry the GitHub token and only ${GITHUB_API_URL} may receive it.`,
      });
    }
    let outgoing = HttpClientRequest.make(request.method)(url, {
      headers: {
        authorization: `Bearer ${request.token}`,
        accept: "application/vnd.github+json",
        "user-agent": USER_AGENT,
        "x-github-api-version": API_VERSION,
        ...(request.etag === undefined ? {} : { "if-none-match": request.etag }),
        ...(request.lastModified === undefined
          ? {}
          : { "if-modified-since": request.lastModified }),
      },
      ...(request.query === undefined ? {} : { urlParams: request.query }),
    });
    if (request.body !== undefined) {
      outgoing = HttpClientRequest.bodyJsonUnsafe(outgoing, request.body);
    }
    // One deadline covers sending the request and reading the whole response.
    const timedOut = () =>
      new GithubUnreachable({
        message: `GitHub did not answer ${request.method} ${new URL(url).pathname} within ${String(Duration.toSeconds(GITHUB_REQUEST_TIMEOUT))} seconds.`,
      });
    const startedAt = yield* Clock.currentTimeMillis;
    const response = yield* HttpClient.execute(outgoing).pipe(
      Effect.mapError(
        (error) =>
          new GithubUnreachable({ message: `GitHub could not be reached: ${error.message}` }),
      ),
      Effect.timeoutOrElse({
        duration: GITHUB_REQUEST_TIMEOUT,
        orElse: () => Effect.fail(timedOut()),
      }),
    );
    const timeLeft = Duration.millis(
      Math.max(
        0,
        Duration.toMillis(GITHUB_REQUEST_TIMEOUT) - ((yield* Clock.currentTimeMillis) - startedAt),
      ),
    );
    // The body of an error status is only GitHub's explanation: when it
    // cannot be read, or not in time, the status and headers still say what
    // happened.
    const described = `${request.method} ${new URL(url).pathname}`;
    const text = yield* response.status >= 200 && response.status < 300
      ? readBoundedText(response, described).pipe(
          Effect.timeoutOrElse({ duration: timeLeft, orElse: () => Effect.fail(timedOut()) }),
        )
      : readBoundedText(response, described).pipe(
          Effect.orElseSucceed(() => ""),
          Effect.timeoutOrElse({ duration: timeLeft, orElse: () => Effect.succeed("") }),
        );
    const header = (name: string): string | undefined => response.headers[name];
    const requestId = header("x-github-request-id");
    const etag = header("etag");
    const lastModified = header("last-modified");
    const servedAt = Date.parse(header("date") ?? "");
    const pollIntervalSeconds = parseWholeNumber(header("x-poll-interval"));
    const retryAfterSeconds = parseRetryAfter(
      header("retry-after"),
      yield* Clock.currentTimeMillis,
    );
    const rateLimitLimit = parseWholeNumber(header("x-ratelimit-limit"));
    const rateLimitRemaining = parseWholeNumber(header("x-ratelimit-remaining"));
    const rateLimitResetAt = parseWholeNumber(header("x-ratelimit-reset"));
    const nextPageUrl = parseLinkUrl(header("link"), "next");
    const previousPageUrl = parseLinkUrl(header("link"), "prev");
    const lastPageUrl = parseLinkUrl(header("link"), "last");
    const scopesHeader = header("x-oauth-scopes");
    const body = parseJsonBody(text);
    if (body === undefined && response.status >= 200 && response.status < 300) {
      return yield* new GithubUnreachable({
        message: `GitHub answered ${request.method} ${new URL(url).pathname} with status ${String(response.status)} and a body that is not JSON${describeRequestId(requestId)}.`,
      });
    }
    return {
      status: response.status,
      body: body ?? null,
      ...(requestId === undefined ? {} : { requestId }),
      ...(etag === undefined ? {} : { etag }),
      ...(lastModified === undefined ? {} : { lastModified }),
      ...(Number.isNaN(servedAt) ? {} : { servedAt }),
      ...(pollIntervalSeconds === undefined ? {} : { pollIntervalSeconds }),
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
      ...(rateLimitLimit === undefined ? {} : { rateLimitLimit }),
      ...(rateLimitRemaining === undefined ? {} : { rateLimitRemaining }),
      ...(rateLimitResetAt === undefined ? {} : { rateLimitResetAt }),
      ...(nextPageUrl === undefined ? {} : { nextPageUrl }),
      ...(previousPageUrl === undefined ? {} : { previousPageUrl }),
      ...(lastPageUrl === undefined ? {} : { lastPageUrl }),
      ...(scopesHeader === undefined
        ? {}
        : { oauthScopes: scopesHeader.split(",").map((scope) => scope.trim()) }),
    };
  });

/**
 * Checks whether a response is GitHub refusing the request because of a rate
 * limit. That is a 429, or a 403 that:
 *
 * - carries `Retry-After`;
 * - reports no requests left in the window (the primary rate limit);
 * - has a message about a rate limit. A secondary rate limit, which GitHub
 *   applies to bursts of requests, can come with requests still left and no
 *   `Retry-After`, and only its message tells it apart.
 *
 * Any other 403 means the account may not do what was asked.
 */
export const isRateLimited = (response: GithubResponse): boolean =>
  response.status === 429 ||
  (response.status === 403 &&
    (response.retryAfterSeconds !== undefined ||
      response.rateLimitRemaining === 0 ||
      /rate limit/i.test(readGithubExplanation(response.body))));

/**
 * Returns how many seconds to wait before the next request after a rate
 * limit, following GitHub's documentation:
 *
 * - `Retry-After`, when GitHub sent it;
 * - else, when no requests are left, the time until `X-RateLimit-Reset`, at
 *   least one second;
 * - else one minute.
 *
 * `X-RateLimit-Reset` is ignored while requests are left, because it is when
 * the primary window ends, and a secondary rate limit has nothing to do with
 * that window. `nowMillis` is the current time, in milliseconds since the
 * epoch.
 */
export const computeRateLimitWaitSeconds = (
  response: GithubResponse,
  nowMillis: number,
): number => {
  if (response.retryAfterSeconds !== undefined) return response.retryAfterSeconds;
  if (response.rateLimitRemaining === 0 && response.rateLimitResetAt !== undefined) {
    return Math.max(1, response.rateLimitResetAt - Math.floor(nowMillis / 1000));
  }
  return DEFAULT_RATE_LIMIT_WAIT_SECONDS;
};

/** The statuses GitHub's gateway answers with when a request took too long or a server was down. */
export const GATEWAY_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

/**
 * Returns how many seconds GitHub asked the token to wait before its next
 * request, or undefined when the response asks for no wait. GitHub asks for
 * a wait with:
 *
 * - a rate limit (`isRateLimited`), for as long as
 *   `computeRateLimitWaitSeconds` says;
 * - a 502, 503 or 504 that carries `Retry-After`, for that long. Such a
 *   gateway failure is GitHub pacing the token as much as a rate limit is.
 *
 * `nowMillis` is the current time, in milliseconds since the epoch.
 */
export const readRequestedWaitSeconds = (
  response: GithubResponse,
  nowMillis: number,
): number | undefined => {
  if (isRateLimited(response)) return computeRateLimitWaitSeconds(response, nowMillis);
  return GATEWAY_STATUSES.has(response.status) ? response.retryAfterSeconds : undefined;
};

/** The part of GitHub's error body the plugin reads. */
const GithubErrorBody = Schema.Struct({
  message: Schema.optionalKey(Schema.String),
  /** On a 422, what was wrong with each field. An entry is a string or an object. */
  errors: Schema.optionalKey(
    Schema.Array(
      Schema.Union([
        Schema.String,
        Schema.Struct({
          message: Schema.optionalKey(Schema.String),
          field: Schema.optionalKey(Schema.String),
          code: Schema.optionalKey(Schema.String),
        }),
      ]),
    ),
  ),
});

const decodeGithubErrorBody = Schema.decodeUnknownOption(GithubErrorBody);

/**
 * Returns GitHub's own explanation in an error body: its message, followed by
 * what was wrong with each field when GitHub lists that. Returns an empty
 * string when the body holds neither.
 */
export const readGithubExplanation = (body: Schema.Json): string => {
  const decoded = Option.getOrUndefined(decodeGithubErrorBody(body));
  if (decoded === undefined) return "";
  const details = (decoded.errors ?? []).map((entry) =>
    typeof entry === "string"
      ? entry
      : (entry.message ?? [entry.field, entry.code].filter((part) => part !== undefined).join(" ")),
  );
  return [decoded.message, ...details]
    .filter((part) => part !== undefined && part.length > 0)
    .join(": ");
};

/**
 * Returns the token in a GitHub Connection's credentials: the pasted `pat`
 * field, or the `accessToken` the device flow obtained. Returns undefined when
 * neither is there.
 */
export const readToken = (credentials: Readonly<Record<string, string>>): string | undefined =>
  credentials["pat"] ?? credentials["accessToken"];

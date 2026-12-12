/**
 * The Slack Web API calls the event source makes with the user's own token:
 * the Real-time Search API, which finds the messages that mention the user,
 * their direct messages and their own replies, and the two reads that name a
 * person and a channel. Every call only reads: the plugin never writes to
 * Slack.
 */
import { Duration, Effect, Schema, Stream } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { AuthError, PluginError } from "@hercule/plugin-host";

/** The address every Web API method lives under. */
const SLACK_API = "https://slack.com/api";

/** How long one request may take before the poll gives up on it. */
const REQUEST_TIMEOUT = Duration.seconds(30);

/**
 * The most bytes of an answer that Hercule reads. A search page holds at most
 * 20 messages with their context, well under this.
 */
const MAX_ANSWER_BYTES = 1024 * 1024;

/** How long to wait after a 429 that names no `Retry-After`, in seconds. */
const DEFAULT_RETRY_AFTER_SECONDS = 60;

/**
 * Slack's error codes that mean the sign-in no longer works, so retrying
 * cannot help and the user must connect again.
 */
const AUTH_ERROR_CODES = new Set([
  "invalid_auth",
  "not_authed",
  "token_expired",
  "token_revoked",
  "account_inactive",
  "missing_scope",
  "no_permission",
]);

/** Slack asked Hercule to wait before it asks again. */
export class SlackRateLimited extends Schema.TaggedError<SlackRateLimited>()("SlackRateLimited", {
  retryAfterSeconds: Schema.Number,
}) {}

/** The ways a call fails: the sign-in is refused, Slack asks to wait, or anything else. */
export type SlackCallError = AuthError | SlackRateLimited | PluginError;

/** Reads the body as JSON, refusing one that grows past `MAX_ANSWER_BYTES`. */
const readJson = (stream: Stream.Stream<Uint8Array, unknown>) =>
  Effect.gen(function* () {
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    yield* Stream.runForEach(stream, (chunk) => {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) {
        return Effect.fail(
          new PluginError({ message: "Slack's answer was far larger than expected." }),
        );
      }
      text += decoder.decode(chunk, { stream: true });
      return Effect.void;
    }).pipe(
      Effect.mapError((error) =>
        error instanceof PluginError
          ? error
          : new PluginError({ message: "Slack's answer could not be read." }),
      ),
    );
    return yield* Effect.try({
      try: () => JSON.parse(text + decoder.decode()) as unknown,
      catch: () => new PluginError({ message: "Slack's answer could not be read as JSON." }),
    });
  });

/**
 * One argument of a Web API method. Every method takes form-encoded
 * arguments, while only some take JSON, so the plugin sends a form: a list as
 * one comma-separated value, as Slack documents for `channel_types`.
 */
export type SlackArgument = string | number | boolean | ReadonlyArray<string>;

/** Encodes the arguments as an `application/x-www-form-urlencoded` body. */
const encodeArguments = (args: Readonly<Record<string, SlackArgument>>): string =>
  new URLSearchParams(
    Object.entries(args).map(([name, value]): [string, string] => [
      name,
      typeof value === "string" ? value : Array.isArray(value) ? value.join(",") : String(value),
    ]),
  ).toString();

/** The envelope of every Web API answer. */
const Envelope = Schema.Struct({ ok: Schema.Boolean, error: Schema.optionalKey(Schema.String) });

/**
 * Posts `args` to the Web API method `method` with the user's token,
 * and returns the answer decoded with `schema`. Fails with an `AuthError` when
 * Slack refuses the token, `SlackRateLimited` on HTTP 429 or `ratelimited`,
 * and a `PluginError` for anything else. A message never quotes Slack's
 * answer or the request, which hold messages and the token.
 */
export const callSlack = <S extends Schema.Decoder<unknown>>(
  method: string,
  token: string,
  args: Readonly<Record<string, SlackArgument>>,
  schema: S,
): Effect.Effect<S["Type"], SlackCallError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const request = HttpClientRequest.post(`${SLACK_API}/${method}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
    }).pipe(HttpClientRequest.bodyText(encodeArguments(args), "application/x-www-form-urlencoded"));
    // The token must go to Slack only, and `fetch` follows a redirect with the
    // Authorization header, so a redirect is refused instead.
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    const response = yield* client
      .execute(request)
      .pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }));
    if (response.status === 429) {
      const header = Number(response.headers["retry-after"]);
      return yield* new SlackRateLimited({
        retryAfterSeconds:
          Number.isFinite(header) && header > 0 ? header : DEFAULT_RETRY_AFTER_SECONDS,
      });
    }
    if (response.status < 200 || response.status >= 300) {
      return yield* new PluginError({
        message: `Slack answered ${method} with HTTP ${String(response.status)}.`,
      });
    }
    const json = yield* readJson(response.stream);
    const envelope = yield* Schema.decodeUnknownEffect(Envelope)(json).pipe(
      Effect.mapError(
        () => new PluginError({ message: `Slack's answer to ${method} had no "ok".` }),
      ),
    );
    if (!envelope.ok) {
      const code = envelope.error ?? "unknown";
      if (code === "ratelimited") {
        return yield* new SlackRateLimited({ retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS });
      }
      if (AUTH_ERROR_CODES.has(code)) {
        return yield* new AuthError({
          message: `Slack refused the sign-in (${code}). Reconnect Slack in Settings > Connections.`,
        });
      }
      // Slack's error codes are fixed words, never the user's data.
      return yield* new PluginError({ message: `Slack answered ${method} with "${code}".` });
    }
    return yield* Schema.decodeUnknownEffect(schema)(json).pipe(
      Effect.mapError(
        () =>
          new PluginError({
            message: `Slack's answer to ${method} did not have the expected shape.`,
          }),
      ),
    );
  }).pipe(
    Effect.scoped,
    Effect.catchTag("HttpClientError", () =>
      Effect.fail(new PluginError({ message: "Slack could not be reached." })),
    ),
    Effect.timeoutOrElse({
      duration: REQUEST_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new PluginError({
            message: `Slack did not answer ${method} within ${String(Duration.toSeconds(REQUEST_TIMEOUT))} seconds.`,
          }),
        ),
    }),
  );

/** One message around a search result, as `include_context_messages` returns it. */
const ContextMessage = Schema.Struct({
  ts: Schema.String,
  text: Schema.optionalKey(Schema.String),
  user_id: Schema.optionalKey(Schema.String),
});

export type ContextMessage = Schema.Schema.Type<typeof ContextMessage>;

/**
 * One message the search found. Only the fields the plugin reads: the rest,
 * such as blocks, is dropped by decoding and never stored.
 */
const FoundMessage = Schema.Struct({
  author_user_id: Schema.optionalKey(Schema.String),
  author_name: Schema.optionalKey(Schema.String),
  team_id: Schema.optionalKey(Schema.String),
  channel_id: Schema.String,
  channel_name: Schema.optionalKey(Schema.String),
  message_ts: Schema.String,
  content: Schema.optionalKey(Schema.String),
  is_author_bot: Schema.optionalKey(Schema.Boolean),
  permalink: Schema.optionalKey(Schema.String),
  context_messages: Schema.optionalKey(
    Schema.Struct({
      before: Schema.optionalKey(Schema.Array(ContextMessage)),
      after: Schema.optionalKey(Schema.Array(ContextMessage)),
    }),
  ),
});

export type FoundMessage = Schema.Schema.Type<typeof FoundMessage>;

const SearchAnswer = Schema.Struct({
  results: Schema.optionalKey(
    Schema.Struct({ messages: Schema.optionalKey(Schema.Array(FoundMessage)) }),
  ),
});

/** The most results one search page returns, and what the plugin asks for. */
export const SEARCH_PAGE_SIZE = 20;

/** What one search asks Slack for. */
export interface MessageSearch {
  /** Slack's search query, such as `<@U123>` or `is:dm`. */
  readonly query: string;
  readonly channelTypes: ReadonlyArray<"public_channel" | "private_channel" | "mpim" | "im">;
  /** UNIX seconds: only messages after it. */
  readonly after: number;
  /** Whether to ask for the messages around each result. */
  readonly withContext: boolean;
}

/**
 * Searches messages with `assistant.search.context`, oldest first, one page
 * of at most `SEARCH_PAGE_SIZE`. Keyword search, not semantic: sorting by
 * time turns semantic search off, so a query matches exactly.
 */
export const searchMessages = (
  token: string,
  search: MessageSearch,
): Effect.Effect<ReadonlyArray<FoundMessage>, SlackCallError, HttpClient.HttpClient> =>
  Effect.map(
    callSlack(
      "assistant.search.context",
      token,
      {
        query: search.query,
        channel_types: search.channelTypes,
        content_types: ["messages"],
        include_context_messages: search.withContext,
        include_bots: false,
        sort: "timestamp",
        sort_dir: "asc",
        after: search.after,
        limit: SEARCH_PAGE_SIZE,
        disable_semantic_search: true,
      },
      SearchAnswer,
    ),
    (answer) => answer.results?.messages ?? [],
  );

const UserAnswer = Schema.Struct({
  user: Schema.Struct({
    name: Schema.optionalKey(Schema.String),
    real_name: Schema.optionalKey(Schema.String),
    profile: Schema.optionalKey(
      Schema.Struct({
        display_name: Schema.optionalKey(Schema.String),
        real_name: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
});

/**
 * Returns the name Slack shows for a user: their display name, else their
 * full name, else their handle. Never their email.
 */
export const readUserName = (
  token: string,
  userId: string,
): Effect.Effect<string | undefined, SlackCallError, HttpClient.HttpClient> =>
  Effect.map(callSlack("users.info", token, { user: userId }, UserAnswer), ({ user }) =>
    [user.profile?.display_name, user.profile?.real_name, user.real_name, user.name].find(
      (name) => name !== undefined && name.trim() !== "",
    ),
  );

const ConversationAnswer = Schema.Struct({
  channel: Schema.Struct({ name: Schema.optionalKey(Schema.String) }),
});

/** Returns a channel's name, without the `#`. */
export const readChannelName = (
  token: string,
  channelId: string,
): Effect.Effect<string | undefined, SlackCallError, HttpClient.HttpClient> =>
  Effect.map(
    callSlack("conversations.info", token, { channel: channelId }, ConversationAnswer),
    ({ channel }) => channel.name,
  );

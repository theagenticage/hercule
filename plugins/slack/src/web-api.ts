/**
 * The Slack Web API calls the "Slack mentions and DMs" Connection makes: who
 * the user token belongs to and which scopes it has, the Socket Mode address
 * the app token opens, and the reads that name a person and a channel, link a
 * message, and fetch the thread or the latest messages of a conversation.
 * Every call only reads: the plugin never writes to Slack.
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
 * The most bytes of an answer that Hercule reads. A page of a thread holds at
 * most `THREAD_PAGE_SIZE` messages, well under this.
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
  "not_allowed_token_type",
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
 * arguments, while only some take JSON, so the plugin sends a form.
 */
export type SlackArgument = string | number | boolean;

/** Encodes the arguments as an `application/x-www-form-urlencoded` body. */
const encodeArguments = (args: Readonly<Record<string, SlackArgument>>): string =>
  new URLSearchParams(
    Object.entries(args).map(([name, value]): [string, string] => [name, String(value)]),
  ).toString();

/** The envelope of every Web API answer. */
const Envelope = Schema.Struct({ ok: Schema.Boolean, error: Schema.optionalKey(Schema.String) });

/**
 * Posts `args` to the Web API method `method` with `token`,
 * and returns the answer decoded with `schema`. Fails with an `AuthError` when
 * Slack refuses the token, `SlackRateLimited` on HTTP 429 or `ratelimited`,
 * and a `PluginError` for anything else. A message never quotes Slack's
 * answer or the request, which hold messages, tokens and the Socket Mode
 * address.
 */
export const callSlack = <S extends Schema.Decoder<unknown>>(
  method: string,
  token: string,
  args: Readonly<Record<string, SlackArgument>>,
  schema: S,
): Effect.Effect<S["Type"], SlackCallError, HttpClient.HttpClient> =>
  Effect.map(callSlackWithHeaders(method, token, args, schema), ({ answer }) => answer);

/** Calls the method as `callSlack` does, and returns the answer with the response's headers. */
const callSlackWithHeaders = <S extends Schema.Decoder<unknown>>(
  method: string,
  token: string,
  args: Readonly<Record<string, SlackArgument>>,
  schema: S,
): Effect.Effect<
  { readonly answer: S["Type"]; readonly headers: Readonly<Record<string, string>> },
  SlackCallError,
  HttpClient.HttpClient
> =>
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
    const answer = yield* Schema.decodeUnknownEffect(schema)(json).pipe(
      Effect.mapError(
        () =>
          new PluginError({
            message: `Slack's answer to ${method} did not have the expected shape.`,
          }),
      ),
    );
    return { answer, headers: response.headers };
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

const IdentityAnswer = Schema.Struct({
  team_id: Schema.String,
  user_id: Schema.String,
  team: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.String),
});

/**
 * Who a user token belongs to, as `auth.test` says, and the scopes it has, as
 * the `x-oauth-scopes` header of Slack's answer lists them: undefined when
 * the answer has no such header.
 */
export type SlackIdentity = Schema.Schema.Type<typeof IdentityAnswer> & {
  readonly scopes: ReadonlyArray<string> | undefined;
};

/** Returns the workspace and the user a user token belongs to, and its scopes. */
export const readIdentity = (
  token: string,
): Effect.Effect<SlackIdentity, SlackCallError, HttpClient.HttpClient> =>
  Effect.map(
    callSlackWithHeaders("auth.test", token, {}, IdentityAnswer),
    ({ answer, headers }) => {
      const scopes = headers["x-oauth-scopes"];
      return {
        ...answer,
        scopes:
          scopes === undefined
            ? undefined
            : scopes
                .split(",")
                .map((scope) => scope.trim())
                .filter((scope) => scope !== ""),
      };
    },
  );

const SocketAnswer = Schema.Struct({ url: Schema.String });

/**
 * Returns a fresh Socket Mode address for the app token. The address is a
 * secret of its own, good for one connection, so nothing logs it.
 */
export const openSocketAddress = (
  appToken: string,
): Effect.Effect<string, SlackCallError, HttpClient.HttpClient> =>
  Effect.map(callSlack("apps.connections.open", appToken, {}, SocketAnswer), ({ url }) => url);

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

/** The most messages of a thread one read asks for. */
export const THREAD_PAGE_SIZE = 200;

/**
 * One message of a thread or a conversation, as `conversations.replies` and
 * `conversations.history` return it. Only the fields the plugin reads: the
 * rest, such as blocks and files, is dropped by decoding and never stored.
 */
const ThreadMessage = Schema.Struct({
  ts: Schema.String,
  user: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  bot_id: Schema.optionalKey(Schema.String),
  subtype: Schema.optionalKey(Schema.String),
});

export type ThreadMessage = Schema.Schema.Type<typeof ThreadMessage>;

const RepliesAnswer = Schema.Struct({
  messages: Schema.Array(ThreadMessage),
  has_more: Schema.optionalKey(Schema.Boolean),
});

/**
 * Returns the thread whose first message is `threadTs`, oldest first, up to
 * and including the message `latest`: the first `THREAD_PAGE_SIZE` messages,
 * which always hold the thread's first message. `complete` is false when the
 * thread has more messages up to `latest` than that page holds, so the
 * messages just before `latest` may be missing.
 */
export const readThread = (
  token: string,
  thread: { readonly channel: string; readonly threadTs: string; readonly latest: string },
): Effect.Effect<
  { readonly messages: ReadonlyArray<ThreadMessage>; readonly complete: boolean },
  SlackCallError,
  HttpClient.HttpClient
> =>
  Effect.map(
    callSlack(
      "conversations.replies",
      token,
      {
        channel: thread.channel,
        ts: thread.threadTs,
        latest: thread.latest,
        inclusive: true,
        limit: THREAD_PAGE_SIZE,
      },
      RepliesAnswer,
    ),
    ({ messages, has_more }) => ({ messages, complete: has_more !== true }),
  );

const PermalinkAnswer = Schema.Struct({ permalink: Schema.String });

/** Returns the address that opens one message in Slack. */
export const readPermalink = (
  token: string,
  message: { readonly channel: string; readonly ts: string },
): Effect.Effect<string, SlackCallError, HttpClient.HttpClient> =>
  Effect.map(
    callSlack(
      "chat.getPermalink",
      token,
      { channel: message.channel, message_ts: message.ts },
      PermalinkAnswer,
    ),
    ({ permalink }) => permalink,
  );

/**
 * Returns the latest messages of a conversation up to and including the
 * message `latest`, newest first: at most `limit`, never thread replies that
 * stayed in their thread.
 */
export const readHistory = (
  token: string,
  conversation: { readonly channel: string; readonly latest: string; readonly limit: number },
): Effect.Effect<ReadonlyArray<ThreadMessage>, SlackCallError, HttpClient.HttpClient> =>
  Effect.map(
    callSlack(
      "conversations.history",
      token,
      {
        channel: conversation.channel,
        latest: conversation.latest,
        inclusive: true,
        limit: conversation.limit,
      },
      RepliesAnswer,
    ),
    ({ messages }) => messages,
  );

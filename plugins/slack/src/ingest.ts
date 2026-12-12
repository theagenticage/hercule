/**
 * The ingest handle of one "Slack mentions" Connection.
 *
 * `open` starts the Socket Mode loop (`socket.ts`). Slack pushes every message
 * of the channels the user is in, because it has no event for "a message
 * mentions you". Each one is looked at in memory as it arrives (`accept`):
 *
 * - a message from another workspace than the Connection's, or one not sent
 *   for this user, is dropped and counted, so the user learns that the two
 *   tokens do not match;
 * - a message that mentions the user, written by someone else, is kept;
 * - the user's own reply in a thread is kept as a place, without its text,
 *   because it may end a mention there;
 * - anything else is dropped at once, never stored and never logged.
 *
 * What is kept goes to the Connection's state, one key per message, before
 * Slack's event is acknowledged, so a mention survives a restart of the
 * controller. The `mentions` feed's poll, every few seconds, then turns each
 * kept message into the Inbox's thread and event: it reads the names, the
 * link and the thread from Slack, reports the thread as an External Entity,
 * emits the event, and removes the key. A reply ends a mention only when it
 * came after that mention.
 *
 * The poll is also where the user hears about what went wrong: a refused
 * token, a time the socket was down, mentions that could not be kept.
 */
import { Clock, Effect, Fiber, type Layer, Option, Ref, Schema } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import {
  AuthError,
  MAX_EVENT_TITLE_LENGTH,
  PluginError,
  type EntityObservation,
  type EventSourceContribution,
  type IngestConnection,
  type IngestContext,
  type IngestEntities,
  type IngestHandle,
  type PollResult,
} from "@hercule/plugin-host";
import {
  buildThreadRef,
  MENTIONED_KIND,
  REPLIED_KIND,
  THREAD_KIND,
  type EarlierMessage,
  type MentionPayload,
  type RepliedPayload,
} from "./kinds";
import { APP_TOKEN_FIELD, USER_TOKEN_FIELD } from "./mentions-connection-type";
import { runSocket, startWatch, type Gap, type SocketWatch } from "./socket";
import {
  collapseWhitespace,
  cutText,
  listMentionedUsers,
  renderSlackText,
  slackTsToIso,
} from "./text";
import {
  readChannelName,
  readPermalink,
  readThread,
  readUserName,
  type SlackCallError,
  type ThreadMessage,
} from "./web-api";

/** The one feed of the source. */
export const MENTIONS_FEED = "mentions";

/** The most messages kept and not yet on the Inbox. Past it, a mention is counted and reported. */
export const MAX_PENDING = 500;

/** How long the socket may be down before every poll says so, in milliseconds. */
const DOWN_REPORT_MS = 60_000;

/** The state key prefix of a kept message. */
const PENDING_PREFIX = "pending/";

/** The most messages of the thread kept before a mention, beside the thread's first. */
const MAX_EARLIER_MESSAGES = 8;

/** The most characters kept of one message's text. */
const MAX_TEXT_LENGTH = 4000;

/** The most characters of an entity's title. */
const MAX_THING_TITLE_LENGTH = 200;

/** The most people one poll looks up by id. Anyone past it is shown as "Someone". */
const MAX_NAME_LOOKUPS = 30;

/** The name shown for a person Slack does not name. */
const UNKNOWN_PERSON = "Someone";

/** The user's own ids, from the Connection's account id `<team id>:<user id>`. */
interface Me {
  readonly team: string;
  readonly user: string;
}

/** Reads the user's ids from the account id `validate` returned. */
const readMe = (connection: IngestConnection): Effect.Effect<Me, PluginError> => {
  const [team, user] = connection.accountId.split(":");
  return team === undefined || user === undefined || team === "" || user === ""
    ? Effect.fail(
        new PluginError({
          message:
            "The Slack mentions Connection's account is not a workspace and a user. Reconnect it.",
        }),
      )
    : Effect.succeed({ team, user });
};

/** A message that mentions the user, as `accept` keeps it. */
const PendingMention = Schema.Struct({
  kind: Schema.Literal("mention"),
  channel: Schema.String,
  private: Schema.Boolean,
  ts: Schema.String,
  threadTs: Schema.NullOr(Schema.String),
  user: Schema.String,
  text: Schema.String,
});

/** The user's own reply in a thread, as `accept` keeps it: a place, no text. */
const PendingReply = Schema.Struct({
  kind: Schema.Literal("reply"),
  channel: Schema.String,
  ts: Schema.String,
  threadTs: Schema.String,
});

const Pending = Schema.Union([PendingMention, PendingReply]);

type Pending = Schema.Schema.Type<typeof Pending>;

/** The fields of an Events API message event that `accept` reads. */
const EventCallback = Schema.Struct({
  team_id: Schema.String,
  authorizations: Schema.optionalKey(
    Schema.Array(Schema.Struct({ user_id: Schema.optionalKey(Schema.String) })),
  ),
  event: Schema.Struct({
    type: Schema.String,
    subtype: Schema.optionalKey(Schema.String),
    channel: Schema.optionalKey(Schema.String),
    channel_type: Schema.optionalKey(Schema.String),
    user: Schema.optionalKey(Schema.String),
    bot_id: Schema.optionalKey(Schema.String),
    text: Schema.optionalKey(Schema.String),
    ts: Schema.optionalKey(Schema.String),
    thread_ts: Schema.optionalKey(Schema.String),
  }),
});

const decodeEventCallback = Schema.decodeUnknownOption(EventCallback);

/**
 * Returns what to keep of one pushed event: a mention, a reply, `foreign` for
 * an event of another workspace or another user, or nothing.
 */
export const sortEvent = (me: Me, payload: unknown): Pending | "foreign" | undefined => {
  const decoded = Option.getOrUndefined(decodeEventCallback(payload));
  if (decoded === undefined) return undefined;
  if (decoded.team_id !== me.team) return "foreign";
  const authorizations = decoded.authorizations ?? [];
  if (authorizations.length > 0 && !authorizations.some(({ user_id }) => user_id === me.user)) {
    return "foreign";
  }
  const { event } = decoded;
  if (event.type !== "message" || event.bot_id !== undefined) return undefined;
  // A reply also sent to the channel is still a message; edits, joins and the like are not.
  if (event.subtype !== undefined && event.subtype !== "thread_broadcast") return undefined;
  if (event.channel_type !== "channel" && event.channel_type !== "group") return undefined;
  const { channel, user, ts } = event;
  if (channel === undefined || user === undefined || ts === undefined) return undefined;
  if (user === me.user) {
    return event.thread_ts === undefined
      ? undefined
      : { kind: "reply", channel, ts, threadTs: event.thread_ts };
  }
  const text = event.text ?? "";
  if (!listMentionedUsers(text).includes(me.user)) return undefined;
  return {
    kind: "mention",
    channel,
    private: event.channel_type === "group",
    ts,
    threadTs: event.thread_ts ?? null,
    user,
    text: cutText(text, MAX_TEXT_LENGTH),
  };
};

/** What the handle counts in memory between two polls. */
interface Dropped {
  /** Events from another workspace or for another user. */
  readonly foreign: number;
  /** Mentions acknowledged but not kept, because `MAX_PENDING` were waiting. */
  readonly overflow: number;
}

/**
 * The names one handle knows, by user id, looked up with `users.info`: at
 * most `MAX_NAME_LOOKUPS` per poll. A lookup that fails leaves the name
 * unknown: a name is never worth a mention that does not reach the Inbox.
 */
const createNameBook = (token: string) => {
  const names = new Map<string, string>();
  let lookups = 0;
  return {
    startPoll: () => {
      lookups = 0;
    },
    lookUp: (ids: ReadonlyArray<string>) =>
      Effect.forEach(
        [...new Set(ids)].filter((id) => !names.has(id)),
        (id) => {
          if (lookups >= MAX_NAME_LOOKUPS) return Effect.void;
          lookups += 1;
          return readUserName(token, id).pipe(
            Effect.tap((name) => Effect.sync(() => name !== undefined && names.set(id, name))),
            Effect.catchTag("PluginError", () => Effect.void),
          );
        },
        { discard: true },
      ),
    nameOf: (id: string): string | undefined => names.get(id),
  };
};

type NameBook = ReturnType<typeof createNameBook>;

/**
 * Returns what a read that may fail gives when it fails for a reason other
 * than the sign-in or Slack's limit: `fallback`. The sign-in and the limit
 * still fail the poll, so the mention waits for the next one.
 */
const orFallback = <A, B>(
  read: Effect.Effect<A, SlackCallError, HttpClient.HttpClient>,
  fallback: B,
) => read.pipe(Effect.catchTag("PluginError", () => Effect.succeed(fallback)));

/**
 * Returns the thread before a mention: its first message and the last
 * `MAX_EARLIER_MESSAGES` before the mention, without joins, edits and empty
 * messages. A mention that starts no thread has none.
 */
const readEarlier = (
  token: string,
  mention: Schema.Schema.Type<typeof PendingMention>,
): Effect.Effect<ReadonlyArray<ThreadMessage>, SlackCallError, HttpClient.HttpClient> => {
  const { threadTs } = mention;
  if (threadTs === null || threadTs === mention.ts) return Effect.succeed([]);
  return Effect.map(
    orFallback(readThread(token, { channel: mention.channel, threadTs, latest: mention.ts }), []),
    (messages) => {
      const readable = messages.filter(
        (message) =>
          (message.subtype === undefined || message.subtype === "thread_broadcast") &&
          (message.text ?? "").trim() !== "" &&
          Number(message.ts) < Number(mention.ts),
      );
      const first = readable.find((message) => message.ts === threadTs);
      const rest = readable.filter((message) => message.ts !== threadTs);
      return [...(first === undefined ? [] : [first]), ...rest.slice(-MAX_EARLIER_MESSAGES)];
    },
  );
};

/** Returns Slack's link that opens a channel, for a message whose permalink Slack did not give. */
const buildChannelUrl = (team: string, channel: string): string =>
  `https://slack.com/app_redirect?team=${encodeURIComponent(team)}&channel=${encodeURIComponent(channel)}`;

/**
 * Builds the payload of a mention: the message and the earlier messages of
 * its thread, every text made readable and every author named.
 */
const buildMentionPayload = (
  me: Me,
  token: string,
  mention: Schema.Schema.Type<typeof PendingMention>,
  names: NameBook,
  channelNames: Map<string, string | null>,
): Effect.Effect<MentionPayload, SlackCallError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const earlier = yield* readEarlier(token, mention);
    let channelName = channelNames.get(mention.channel);
    if (channelName === undefined) {
      channelName = (yield* orFallback(readChannelName(token, mention.channel), undefined)) ?? null;
      channelNames.set(mention.channel, channelName);
    }
    const permalink = yield* orFallback(
      readPermalink(token, { channel: mention.channel, ts: mention.ts }),
      null,
    );
    const texts = [mention.text, ...earlier.map((message) => message.text ?? "")];
    yield* names.lookUp([
      mention.user,
      ...earlier.flatMap((message) => (message.user === undefined ? [] : [message.user])),
      ...texts.flatMap(listMentionedUsers),
    ]);
    const render = (text: string) => renderSlackText(cutText(text, MAX_TEXT_LENGTH), names.nameOf);
    const person = (id: string | undefined) => ({
      id: id ?? "",
      name: (id === undefined ? undefined : names.nameOf(id)) ?? UNKNOWN_PERSON,
    });
    return {
      team: me.team,
      channel: { id: mention.channel, name: channelName, private: mention.private },
      message: {
        ts: mention.ts,
        threadTs: mention.threadTs,
        author: person(mention.user),
        text: render(mention.text),
        permalink,
      },
      earlier: earlier.map((message): EarlierMessage => ({
        ts: message.ts,
        author: person(message.user),
        text: render(message.text ?? ""),
      })),
    };
  });

/**
 * Builds what the poll reports of a mention's thread: titled by its first
 * message when the thread has one, else by the mention.
 */
const buildObservation = (payload: MentionPayload, ref: string, url: string): EntityObservation => {
  const { channel, message } = payload;
  const root = payload.earlier.find((earlier) => earlier.ts === message.threadTs) ?? message;
  return {
    ref,
    url,
    kind: THREAD_KIND,
    title:
      cutText(collapseWhitespace(root.text), MAX_THING_TITLE_LENGTH) ||
      `Message from ${root.author.name}`,
    lifecycle: "open",
    concerns: [],
    sourceCreatedAt: slackTsToIso(message.threadTs ?? message.ts),
    sourceUpdatedAt: slackTsToIso(message.ts),
    fields: { channel: channel.name ?? "channel", author: root.author.name },
  };
};

/** Returns the ts of the mention an open signal stands for, read from its event's dedup key. */
const readMentionTs = (dedupKey: string): string | undefined =>
  dedupKey.startsWith(`${MENTIONED_KIND}:`) ? dedupKey.split("/").at(-1) : undefined;

/** Writes a time as people read it in a message: `09:41 UTC`. */
const formatTime = (millis: number): string =>
  `${new Date(millis).toISOString().slice(11, 16)} UTC`;

/** Returns the sentence that reports one gap. */
const describeGap = ({ from, to }: Gap): string =>
  `Hercule was not connected to Slack from ${formatTime(from)} to ${formatTime(to)}, so mentions sent then are not on the Inbox.`;

/** The services one handle's poll uses. */
interface Handle {
  readonly me: Me;
  readonly token: string;
  readonly context: IngestContext;
  readonly entities: IngestEntities;
  readonly watch: Ref.Ref<SocketWatch>;
  readonly dropped: Ref.Ref<Dropped>;
  readonly names: NameBook;
  readonly channelNames: Map<string, string | null>;
}

/** Reads every kept message, oldest first. A key that no longer decodes is removed. */
const readPending = (context: IngestContext) =>
  Effect.gen(function* () {
    const keys = (yield* context.state.list()).filter((key) => key.startsWith(PENDING_PREFIX));
    const kept: Array<{ readonly key: string; readonly item: Pending }> = [];
    for (const key of keys) {
      const stored = yield* context.state.get(key);
      const item = Option.getOrUndefined(
        Option.flatMap(stored, Schema.decodeUnknownOption(Pending)),
      );
      if (item === undefined) yield* context.state.delete(key);
      else kept.push({ key, item });
    }
    return kept.sort((a, b) => Number(a.item.ts) - Number(b.item.ts));
  });

/**
 * Turns every kept message into the Inbox's thread and event, oldest first,
 * then reports what went wrong since the last poll.
 */
export const pollMentions = (
  handle: Handle,
): Effect.Effect<PollResult, AuthError | PluginError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const { me, token, context, entities, names } = handle;
    names.startPoll();
    const pending = yield* readPending(context);
    // The newest mention by thread, from the open signals and from this poll.
    const questions = new Map<string, string>();
    if (pending.some(({ item }) => item.kind === "reply")) {
      for (const signal of yield* context.openSignals()) {
        const ts = readMentionTs(signal.event.dedupKey);
        if (ts !== undefined) questions.set(signal.threadRef, ts);
      }
    }
    for (const { key, item } of pending) {
      const ref = buildThreadRef(me.team, item.channel, item.threadTs ?? item.ts);
      if (item.kind === "mention") {
        const payload = yield* buildMentionPayload(me, token, item, names, handle.channelNames);
        const url = payload.message.permalink ?? buildChannelUrl(me.team, item.channel);
        yield* entities.refresh([buildObservation(payload, ref, url)]);
        const who = payload.message.author.name;
        yield* context.emit({
          kind: MENTIONED_KIND,
          dedupKey: `${MENTIONED_KIND}:${me.team}/${item.channel}/${item.ts}`,
          occurredAt: slackTsToIso(item.ts),
          payload,
          refs: [ref],
          url,
          title: cutText(
            `${who} mentioned you in #${payload.channel.name ?? "a channel"}`,
            MAX_EVENT_TITLE_LENGTH,
          ),
          author: who,
        });
        const previous = questions.get(ref);
        if (previous === undefined || Number(item.ts) > Number(previous)) {
          questions.set(ref, item.ts);
        }
      } else {
        const question = questions.get(ref);
        // An old reply never ends a newer mention.
        if (question !== undefined && Number(item.ts) > Number(question)) {
          const payload: RepliedPayload = {
            team: me.team,
            channel: { id: item.channel },
            message: { ts: item.ts, threadTs: item.threadTs },
          };
          yield* context.emit({
            kind: REPLIED_KIND,
            dedupKey: `${REPLIED_KIND}:${me.team}/${item.channel}/${item.ts}`,
            occurredAt: slackTsToIso(item.ts),
            payload,
            refs: [ref],
            title: "You replied in a Slack thread",
            author: null,
          });
          questions.delete(ref);
        }
      }
      yield* context.state.delete(key);
    }
    return yield* reportTrouble(handle);
  }).pipe(
    Effect.catchTag("SlackRateLimited", (limit) =>
      Effect.succeed({ nextAfterSeconds: limit.retryAfterSeconds }),
    ),
  );

/**
 * Fails the poll with what the user must know, and clears what it reported:
 * a refused app token, events that do not belong to this Connection,
 * mentions that could not be kept, and the times the socket was down.
 */
const reportTrouble = (handle: Handle): Effect.Effect<PollResult, AuthError | PluginError> =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const watch = yield* Ref.getAndUpdate(handle.watch, (state) => ({
      ...state,
      gaps: [],
      acceptFailure: null,
    }));
    if (watch.refused !== null) return yield* watch.refused;
    const dropped = yield* Ref.getAndSet(handle.dropped, { foreign: 0, overflow: 0 });
    const lines = [
      ...(dropped.foreign > 0
        ? [
            `Slack sent ${String(dropped.foreign)} events for another workspace or person, and Hercule dropped them. The two tokens must come from the same app, installed by you: reconnect with both from the Hercule mentions app.`,
          ]
        : []),
      ...(dropped.overflow > 0
        ? [
            `${String(dropped.overflow)} mentions arrived while ${String(MAX_PENDING)} were waiting to reach the Inbox, so they are not on it.`,
          ]
        : []),
      ...(watch.acceptFailure === null
        ? []
        : [
            `A mention could not be kept, and Slack will send it again: ${watch.acceptFailure.message}`,
          ]),
      ...watch.gaps.map(describeGap),
      ...(!watch.connected && watch.downSince !== null && now - watch.downSince > DOWN_REPORT_MS
        ? [
            `Hercule has not been connected to Slack since ${formatTime(watch.downSince)}, so mentions sent since then are missing. It keeps trying.`,
          ]
        : []),
    ];
    return lines.length === 0
      ? {}
      : yield* Effect.fail(new PluginError({ message: lines.join(" ") }));
  });

/**
 * Keeps one pushed event when it is a mention or a reply (see `sortEvent`),
 * under its own key, before Slack's event is acknowledged.
 */
const acceptEvent = (
  me: Me,
  context: IngestContext,
  dropped: Ref.Ref<Dropped>,
  payload: unknown,
): Effect.Effect<void, PluginError> =>
  Effect.gen(function* () {
    const sorted = sortEvent(me, payload);
    if (sorted === undefined) return;
    if (sorted === "foreign") {
      yield* Ref.update(dropped, (now) => ({ ...now, foreign: now.foreign + 1 }));
      return;
    }
    const waiting = (yield* context.state.list()).filter((key) =>
      key.startsWith(PENDING_PREFIX),
    ).length;
    if (waiting >= MAX_PENDING) {
      if (sorted.kind === "mention") {
        yield* Ref.update(dropped, (now) => ({ ...now, overflow: now.overflow + 1 }));
      }
      return;
    }
    yield* context.state.set(`${PENDING_PREFIX}${sorted.channel}/${sorted.ts}`, sorted);
  });

/**
 * Opens the ingest handle for one Slack mentions Connection, calling Slack's
 * Web API through `httpClient`: starts the Socket Mode loop, and returns the
 * poll that puts what it kept on the Inbox. Fails with an `AuthError` when
 * the Connection holds no tokens.
 */
export const openWithClient = (
  connection: IngestConnection,
  context: IngestContext,
  httpClient: Layer.Layer<HttpClient.HttpClient>,
): Effect.Effect<IngestHandle, AuthError | PluginError> =>
  Effect.gen(function* () {
    const me = yield* readMe(connection);
    const entities = context.entities;
    if (entities === undefined) {
      return yield* new PluginError({
        message: "The host gave the Slack plugin no way to report entities.",
      });
    }
    const credentials = yield* context
      .credentials()
      .pipe(Effect.mapError((error) => new PluginError({ message: error.message })));
    const token = credentials[USER_TOKEN_FIELD];
    const appToken = credentials[APP_TOKEN_FIELD];
    if (token === undefined || token === "" || appToken === undefined || appToken === "") {
      return yield* new AuthError({
        message:
          "The Connection is missing a Slack token. Reconnect Slack mentions in Settings > Connections.",
      });
    }
    const watch = yield* Ref.make(startWatch(yield* Clock.currentTimeMillis));
    const dropped = yield* Ref.make<Dropped>({ foreign: 0, overflow: 0 });
    const socket = yield* Effect.forkDetach(
      runSocket(appToken, (payload) => acceptEvent(me, context, dropped, payload), watch).pipe(
        Effect.provide(httpClient),
      ),
    );
    const handle: Handle = {
      me,
      token,
      context,
      entities,
      watch,
      dropped,
      names: createNameBook(token),
      channelNames: new Map(),
    };
    return {
      poll: (feed) =>
        feed === MENTIONS_FEED
          ? pollMentions(handle).pipe(Effect.provide(httpClient))
          : Effect.fail(
              new PluginError({ message: `The Slack mentions source has no feed "${feed}".` }),
            ),
      close: Fiber.interrupt(socket).pipe(Effect.asVoid),
    };
  });

/** Opens the ingest handle for one Slack mentions Connection, with the real fetch client. */
export const openMentionsIngest: EventSourceContribution["open"] = (connection, context) =>
  openWithClient(connection, context, FetchHttpClient.layer);

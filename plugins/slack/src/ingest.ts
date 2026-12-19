/**
 * The ingest handle of one "Slack mentions and DMs" Connection.
 *
 * `open` starts the Socket Mode loop (`socket.ts`). Slack pushes every message
 * of the channels and direct message conversations the user is in, because it
 * has no event for "a message mentions you". Each one is looked at in memory
 * as it arrives (`accept`):
 *
 * - an event Slack does not deliver for the user's own installation in the
 *   Connection's workspace is dropped unread and counted, so the user learns
 *   that the tokens do not match or that someone else installed the app;
 * - a message in a channel that mentions the user, written by someone else,
 *   is kept;
 * - a direct message written by another person, one-to-one or in a group,
 *   is kept, mention or not;
 * - the user's own reply in a channel thread, and the user's own message in a
 *   direct message conversation, are kept as places, without their text,
 *   because they may end what is on the Inbox there;
 * - anything else is dropped at once, never stored and never logged.
 *
 * What is kept goes to the Connection's state, one key per message, before
 * Slack's event is acknowledged, so it survives a restart of the controller.
 * The `mentions` feed's poll, every few seconds, then turns each kept message
 * into the Inbox's thread and event: it reads the names, the link and the
 * messages before it from Slack, reports the thread or conversation as an
 * External Entity, emits the event, and removes the key. The ref of a channel
 * mention is its thread; the ref of a direct message is its conversation, so
 * one conversation is one item on the Inbox, whoever writes and however often.
 * The user's message ends what came before it only, which a small entry per
 * thread or conversation remembers across polls (see `ThreadEntry`).
 *
 * The poll is also where the user hears about what went wrong:
 *
 * - what is over goes to the Connection's warning (`sourceWarning`), which a
 *   failed poll could not carry: the times the socket was down for more than
 *   30 seconds, including while Hercule was not running, which a checkpoint
 *   in the state tells, and mentions dropped because the queue was full. The
 *   warning stays a day after the latest of them. Events that are not this
 *   Connection's go there too, for as long as the handle is open, because
 *   only connecting again with matching tokens fixes them;
 * - what is still wrong fails the poll, so the host sets the Connection to
 *   `error` once it lasts: a refused token, a socket down for over a minute,
 *   a mention Slack must send again.
 */
import { Clock, Duration, Effect, Fiber, type Layer, Option, Ref, Schema } from "effect";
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
  buildConversationRef,
  buildThreadRef,
  CONVERSATION_KIND,
  MENTIONED_KIND,
  MESSAGED_KIND,
  nameConversation,
  REPLIED_KIND,
  THREAD_KIND,
  type DirectMessagePayload,
  type EarlierMessage,
  type MentionPayload,
  type RepliedPayload,
} from "./kinds";
import { APP_TOKEN_FIELD, USER_TOKEN_FIELD } from "./mentions-connection-type";
import { runSocket, startWatch, type SocketWatch } from "./socket";
import {
  collapseWhitespace,
  cutText,
  listMentionedUsers,
  renderSlackText,
  slackTsToIso,
  stripFormatting,
} from "./text";
import {
  readChannelName,
  readHistory,
  readPermalink,
  readThread,
  readUserName,
  type SlackCallError,
  type ThreadMessage,
} from "./web-api";

/** The one feed of the source. */
export const MENTIONS_FEED = "mentions";

/** The most messages kept and not yet on the Inbox. Past it, a mention or direct message is counted and reported. */
export const MAX_PENDING = 500;

/** How long the socket may be down before every poll says so, in milliseconds. */
const DOWN_REPORT_MS = 60_000;

/** The state key prefix of a kept message. */
const PENDING_PREFIX = "pending/";

/** The state key prefix of a channel thread's entry (see `ThreadEntry`). */
const THREAD_PREFIX = "thread/";

/** The state key prefix of a direct message conversation's entry (see `ThreadEntry`). */
const CONVERSATION_PREFIX = "conversation/";

/** The state key of the last time the socket was known to be connected, in milliseconds since the epoch. */
const LIVE_KEY = "live";

/** The state key of the times mentions and direct messages may have been missed (see `Missed`). */
const MISSED_KEY = "missed";

/** How often the handle notes that the socket is connected, so a restart knows since when it was not. */
const CHECKPOINT_EVERY = Duration.seconds(15);

/** How long the Connection's warning stays after the latest time it names, in milliseconds: a day. */
export const WARNING_LIFETIME_MS = 24 * 60 * 60 * 1000;

/**
 * How long a thread's entry with no unanswered mention is kept, in
 * milliseconds: two hours, how late Slack may deliver an event it delayed.
 */
const REPLY_MEMORY_MS = 2 * 60 * 60 * 1000;

/** How old an unanswered mention may get before its entry goes, once its signal is closed: a day. */
const QUESTION_MEMORY_MS = 24 * 60 * 60 * 1000;

/** How often the thread entries are pruned, in milliseconds. */
const PRUNE_EVERY_MS = 10 * 60 * 1000;

/**
 * The most messages kept before a mention, beside its thread's first, and
 * before a direct message.
 */
const MAX_EARLIER_MESSAGES = 8;

/**
 * How many of a conversation's latest messages are read for a direct
 * message's burst: room for `MAX_EARLIER_MESSAGES` from people among bots,
 * joins and the like.
 */
const HISTORY_READ_LIMIT = 20;

/** How far back before a direct message the others' messages are kept with it, in milliseconds: a day. */
const BURST_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Slackbot's user id. Its messages are Slack's own, not a person's, so they never count. */
const SLACKBOT = "USLACKBOT";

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
            "The Slack mentions and DMs Connection's account is not a workspace and a user. Reconnect it.",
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

/** A direct message from another person, as `accept` keeps it. */
const PendingDirect = Schema.Struct({
  kind: Schema.Literal("direct"),
  channel: Schema.String,
  /** True in a group direct message. */
  group: Schema.Boolean,
  ts: Schema.String,
  threadTs: Schema.NullOr(Schema.String),
  user: Schema.String,
  text: Schema.String,
});

/** The user's own reply in a channel thread, as `accept` keeps it: a place, no text. */
const PendingReply = Schema.Struct({
  kind: Schema.Literal("reply"),
  channel: Schema.String,
  ts: Schema.String,
  threadTs: Schema.String,
});

/** The user's own message in a direct message conversation, as `accept` keeps it: a place, no text. */
const PendingDirectReply = Schema.Struct({
  kind: Schema.Literal("direct-reply"),
  channel: Schema.String,
  ts: Schema.String,
});

const Pending = Schema.Union([PendingMention, PendingDirect, PendingReply, PendingDirectReply]);

type Pending = Schema.Schema.Type<typeof Pending>;

/**
 * The envelope of an Events API event: the workspace it came from, and the
 * installation it is delivered for. Slack names one installer who can see the
 * event in `authorizations`; when several people installed the same app, it
 * may name another of them.
 */
const EventEnvelope = Schema.Struct({
  team_id: Schema.String,
  authorizations: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        team_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
        user_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
        is_bot: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
});

/** The fields of an Events API message event that `accept` reads. */
const MessageEvent = Schema.Struct({
  type: Schema.String,
  subtype: Schema.optionalKey(Schema.String),
  channel: Schema.optionalKey(Schema.String),
  channel_type: Schema.optionalKey(Schema.String),
  user: Schema.optionalKey(Schema.String),
  bot_id: Schema.optionalKey(Schema.String),
  text: Schema.optionalKey(Schema.String),
  ts: Schema.optionalKey(Schema.String),
  thread_ts: Schema.optionalKey(Schema.String),
});

const decodeEventEnvelope = Schema.decodeUnknownOption(EventEnvelope);

const decodeMessageEvent = Schema.decodeUnknownOption(Schema.Struct({ event: MessageEvent }));

/**
 * Whether a message of this subtype is one a person wrote: a plain message, a
 * thread reply also sent to the channel, or a message that shares a file,
 * whose text counts and whose file is never read. Edits, deletions, joins and
 * the like are not.
 */
const isPersonMessage = (subtype: string | undefined): boolean =>
  subtype === undefined || subtype === "thread_broadcast" || subtype === "file_share";

/**
 * Returns what to keep of one pushed event: a mention, a direct message, the
 * user's own reply, `foreign` for
 * an event that is not plainly this user's, or nothing.
 *
 * An event is the user's only when it comes from the Connection's workspace
 * and Slack delivers it for the user's own installation: a person, not a bot,
 * in that workspace. Anything else is `foreign`, read no further, so a direct
 * message between two other people on a shared installation never reaches
 * the user's Inbox.
 */
export const sortEvent = (me: Me, payload: unknown): Pending | "foreign" | undefined => {
  const envelope = Option.getOrUndefined(decodeEventEnvelope(payload));
  if (envelope === undefined) return undefined;
  const mine =
    envelope.team_id === me.team &&
    (envelope.authorizations ?? []).some(
      ({ team_id, user_id, is_bot }) =>
        team_id === me.team && user_id === me.user && is_bot !== true,
    );
  if (!mine) return "foreign";
  const decoded = Option.getOrUndefined(decodeMessageEvent(payload));
  if (decoded === undefined) return undefined;
  const { event } = decoded;
  if (event.type !== "message" || event.bot_id !== undefined) return undefined;
  if (!isPersonMessage(event.subtype)) return undefined;
  const direct = event.channel_type === "im" || event.channel_type === "mpim";
  if (!direct && event.channel_type !== "channel" && event.channel_type !== "group") {
    return undefined;
  }
  const { channel, user, ts } = event;
  if (channel === undefined || user === undefined || ts === undefined || user === SLACKBOT) {
    return undefined;
  }
  const text = event.text ?? "";
  if (direct) {
    return user === me.user
      ? { kind: "direct-reply", channel, ts }
      : {
          kind: "direct",
          channel,
          group: event.channel_type === "mpim",
          ts,
          threadTs: event.thread_ts ?? null,
          user,
          text: cutText(text, MAX_TEXT_LENGTH),
        };
  }
  if (user === me.user) {
    return event.thread_ts === undefined
      ? undefined
      : { kind: "reply", channel, ts, threadTs: event.thread_ts };
  }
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

/** What the handle counts in memory. */
interface Dropped {
  /**
   * When the first event from another workspace or for another user came, or
   * null when none did. It stays for the life of the handle: such events mean
   * the two tokens do not match, which only connecting again fixes.
   */
  readonly foreignSince: number | null;
  /** Mentions and direct messages acknowledged but not kept, because `MAX_PENDING` were waiting. */
  readonly overflow: number;
  /** When the first and the last of those arrived, in milliseconds since the epoch, or null when none did. */
  readonly overflowFrom: number | null;
  readonly overflowUntil: number | null;
}

const NOTHING_DROPPED: Dropped = {
  foreignSince: null,
  overflow: 0,
  overflowFrom: null,
  overflowUntil: null,
};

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
    orFallback(
      Effect.map(
        readThread(token, { channel: mention.channel, threadTs, latest: mention.ts }),
        ({ messages }) => messages,
      ),
      [],
    ),
    (messages) => {
      const readable = messages.filter(
        (message) =>
          isPersonMessage(message.subtype) &&
          (message.text ?? "").trim() !== "" &&
          Number(message.ts) < Number(mention.ts),
      );
      const first = readable.find((message) => message.ts === threadTs);
      const rest = readable.filter((message) => message.ts !== threadTs);
      return [...(first === undefined ? [] : [first]), ...rest.slice(-MAX_EARLIER_MESSAGES)];
    },
  );
};

/**
 * Returns the burst a direct message belongs to: the messages other people
 * sent just before it, oldest first, read from its thread when it is in one,
 * else from the conversation. It stops at the user's own last message, which
 * is the later of the one in what Slack returns and `repliedAt`, the last one
 * the source saw anywhere in the conversation: a reply in a thread is not in
 * the conversation's history, nor a top-level one in a thread. It also stops
 * at the first message more than `BURST_WINDOW_MS` older than the direct
 * message, and after `MAX_EARLIER_MESSAGES`, so it holds none of the user's
 * words and no older history. Bots, Slackbot, joins and empty messages are
 * left out. A thread longer than one page gives none: its page holds the
 * oldest messages, not the ones before the direct message.
 */
const readBurst = (
  me: Me,
  token: string,
  direct: Schema.Schema.Type<typeof PendingDirect>,
  repliedAt: string | null,
): Effect.Effect<ReadonlyArray<ThreadMessage>, SlackCallError, HttpClient.HttpClient> => {
  const { channel, threadTs, ts } = direct;
  const read =
    threadTs !== null && threadTs !== ts
      ? Effect.map(
          readThread(token, { channel, threadTs, latest: ts }),
          ({ messages, complete }) => (complete ? messages : []),
        )
      : readHistory(token, { channel, latest: ts, limit: HISTORY_READ_LIMIT });
  return Effect.map(orFallback(read, []), (messages) => {
    const newestFirst = messages
      .filter((message) => Number(message.ts) < Number(ts))
      .sort((a, b) => Number(b.ts) - Number(a.ts));
    const burst: Array<ThreadMessage> = [];
    for (const message of newestFirst) {
      if (message.user === me.user) break;
      if (repliedAt !== null && Number(message.ts) <= Number(repliedAt)) break;
      if ((Number(ts) - Number(message.ts)) * 1000 > BURST_WINDOW_MS) break;
      const fromPerson =
        message.user !== undefined &&
        message.user !== SLACKBOT &&
        message.bot_id === undefined &&
        isPersonMessage(message.subtype);
      if (!fromPerson || (message.text ?? "").trim() === "") continue;
      burst.unshift(message);
      if (burst.length === MAX_EARLIER_MESSAGES) break;
    }
    return burst;
  });
};

/** Returns Slack's link that opens a channel, for a message whose permalink Slack did not give. */
const buildChannelUrl = (team: string, channel: string): string =>
  `https://slack.com/app_redirect?team=${encodeURIComponent(team)}&channel=${encodeURIComponent(channel)}`;

/**
 * Returns how a payload shows a text, readable and cut, and a person, named,
 * from the names the poll looked up.
 */
const readWith = (names: NameBook) => ({
  render: (text: string) => renderSlackText(cutText(text, MAX_TEXT_LENGTH), names.nameOf),
  person: (id: string | undefined) => ({
    id: id ?? "",
    name: (id === undefined ? undefined : names.nameOf(id)) ?? UNKNOWN_PERSON,
  }),
});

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
    const { render, person } = readWith(names);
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
      cutText(collapseWhitespace(stripFormatting(root.text)), MAX_THING_TITLE_LENGTH) ||
      `Message from ${root.author.name}`,
    lifecycle: "open",
    concerns: [],
    sourceCreatedAt: slackTsToIso(message.threadTs ?? message.ts),
    sourceUpdatedAt: slackTsToIso(message.ts),
    fields: { channel: channel.name ?? "channel", author: root.author.name },
  };
};

/**
 * Builds the payload of a direct message: the message and the burst before
 * it, every text made readable and every author named.
 */
const buildDirectPayload = (
  me: Me,
  token: string,
  direct: Schema.Schema.Type<typeof PendingDirect>,
  repliedAt: string | null,
  names: NameBook,
): Effect.Effect<DirectMessagePayload, SlackCallError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const earlier = yield* readBurst(me, token, direct, repliedAt);
    const permalink = yield* orFallback(
      readPermalink(token, { channel: direct.channel, ts: direct.ts }),
      null,
    );
    const texts = [direct.text, ...earlier.map((message) => message.text ?? "")];
    yield* names.lookUp([
      direct.user,
      ...earlier.flatMap((message) => (message.user === undefined ? [] : [message.user])),
      ...texts.flatMap(listMentionedUsers),
    ]);
    const { render, person } = readWith(names);
    return {
      team: me.team,
      conversation: { id: direct.channel, group: direct.group },
      message: {
        ts: direct.ts,
        threadTs: direct.threadTs,
        author: person(direct.user),
        text: render(direct.text),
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
 * Builds what the poll reports of a direct message's conversation: titled by
 * who wrote in the burst, newest last.
 */
const buildDirectObservation = (
  payload: DirectMessagePayload,
  ref: string,
  url: string,
): EntityObservation => {
  const { conversation, message } = payload;
  const writers = [
    ...new Set([...payload.earlier.map(({ author }) => author.name), message.author.name]),
  ];
  const place = nameConversation(conversation.group);
  return {
    ref,
    url,
    kind: CONVERSATION_KIND,
    title: cutText(`${place} with ${writers.join(", ")}`, MAX_THING_TITLE_LENGTH),
    lifecycle: "open",
    concerns: [],
    sourceUpdatedAt: slackTsToIso(message.ts),
    fields: { place, author: message.author.name },
  };
};

/** The months as a warning names them. */
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Writes a time as people read it in a message: `09:41 UTC`. */
const formatTime = (millis: number): string =>
  `${new Date(millis).toISOString().slice(11, 16)} UTC`;

/** Writes a day as people read it in a message: `12 Dec`. */
const formatDay = (millis: number): string => {
  const date = new Date(millis);
  return `${String(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]!}`;
};

/** Writes a span of time: `from 09:12 to 10:05 UTC on 12 Dec`, naming both days when they differ. */
const formatSpan = (from: number, until: number): string =>
  formatDay(from) === formatDay(until)
    ? `from ${formatTime(from).replace(" UTC", "")} to ${formatTime(until)} on ${formatDay(until)}`
    : `from ${formatTime(from)} on ${formatDay(from)} to ${formatTime(until)} on ${formatDay(until)}`;

/**
 * What the Connection's warning says: the times mentions and DMs may have been
 * missed, kept in the Connection's state so a restart does not forget them.
 * Several are summed up into one span, so the warning stays one sentence.
 */
const Missed = Schema.Struct({
  /** The start of the earliest time, in milliseconds since the epoch. */
  from: Schema.Number,
  /** The end of the latest time. */
  until: Schema.Number,
  /** How many times Hercule was not connected to Slack for longer than `GAP_THRESHOLD_MS`. */
  offline: Schema.Number,
  /** How many mentions and direct messages were dropped because `MAX_PENDING` were waiting. */
  dropped: Schema.Number,
});

type Missed = Schema.Schema.Type<typeof Missed>;

/**
 * Returns the warning for `missed`. It says what Hercule knows and no more:
 * messages may be missing while it was not connected, and were dropped when
 * the queue was full, which it counted.
 */
export const describeMissed = ({ from, until, offline, dropped }: Missed): string => {
  const span = formatSpan(from, until);
  const check = "Check Slack for mentions and DMs from then.";
  if (offline === 1 && dropped === 0) {
    return `Hercule was not connected to Slack ${span}. ${check}`;
  }
  if (offline === 0) {
    return `Hercule dropped ${String(dropped)} ${dropped === 1 ? "message" : "messages"} that arrived ${span}, as ${String(MAX_PENDING)} were already waiting. ${check}`;
  }
  const times = offline === 1 ? "once" : `${String(offline)} times`;
  const alsoDropped =
    dropped === 0
      ? ""
      : `, and dropped ${String(dropped)} ${dropped === 1 ? "message" : "messages"} as ${String(MAX_PENDING)} were already waiting`;
  return `Some mentions and DMs sent ${span} may be missing: Hercule was not connected to Slack ${times} in that time${alsoDropped}. ${check}`;
};

/** Returns the Connection's warning about events from another workspace or for another user. */
export const describeForeign = (since: number): string =>
  `Since ${formatTime(since)} on ${formatDay(since)}, Slack has sent events for another workspace or person, which Hercule dropped unread, so your mentions and DMs may not arrive. Use a Slack app that only you installed, and connect again with both of its tokens.`;

/** Adds one more time to `missed`. */
const addMissed = (missed: Missed | undefined, more: Missed): Missed =>
  missed === undefined
    ? more
    : {
        from: Math.min(missed.from, more.from),
        until: Math.max(missed.until, more.until),
        offline: missed.offline + more.offline,
        dropped: missed.dropped + more.dropped,
      };

/**
 * What the ingest remembers of one channel thread, under
 * `thread/<channel>/<thread ts>`, or of one direct message conversation,
 * under `conversation/<channel>`: the newest message put on the Inbox and not
 * yet answered, and the user's newest message there. Only ids and times,
 * never text.
 */
const ThreadEntry = Schema.Struct({
  question: Schema.NullOr(Schema.String),
  replied: Schema.NullOr(Schema.String),
  /** When the entry last changed, in milliseconds since the epoch. */
  touchedAt: Schema.Number,
});

type ThreadEntry = Schema.Schema.Type<typeof ThreadEntry>;

/** Returns the later of two Slack timestamps, either of which may be absent. */
const laterTs = (a: string | null | undefined, b: string): string =>
  a === null || a === undefined || Number(b) > Number(a) ? b : a;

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
  /** The warning the last successful poll returned, or undefined before the first one. */
  readonly lastWarning: Ref.Ref<string | null | undefined>;
  /** When the thread entries were last pruned, in milliseconds since the epoch. */
  readonly lastPrune: Ref.Ref<number>;
}

/** Reads one JSON value of the state, or undefined when it is missing or does not decode. */
const readState = <A>(context: IngestContext, key: string, schema: Schema.Codec<A>) =>
  Effect.map(context.state.get(key), (stored) =>
    Option.getOrUndefined(Option.flatMap(stored, Schema.decodeUnknownOption(schema))),
  );

/** Reads every kept message, oldest first. A key that no longer decodes is removed. */
const readPending = (context: IngestContext) =>
  Effect.gen(function* () {
    const keys = (yield* context.state.list()).filter((key) => key.startsWith(PENDING_PREFIX));
    const kept: Array<{ readonly key: string; readonly item: Pending }> = [];
    for (const key of keys) {
      const item = yield* readState(context, key, Pending);
      if (item === undefined) yield* context.state.delete(key);
      else kept.push({ key, item });
    }
    return kept.sort((a, b) => Number(a.item.ts) - Number(b.item.ts));
  });

/** Where a kept message belongs: the ref of its Inbox item, and the state key of the entry that orders it. */
const placeOf = (me: Me, item: Pending): { readonly ref: string; readonly entryKey: string } => {
  if (item.kind === "direct" || item.kind === "direct-reply") {
    return {
      ref: buildConversationRef(me.team, item.channel),
      entryKey: `${CONVERSATION_PREFIX}${item.channel}`,
    };
  }
  const threadTs = item.threadTs ?? item.ts;
  return {
    ref: buildThreadRef(me.team, item.channel, threadTs),
    entryKey: `${THREAD_PREFIX}${item.channel}/${threadTs}`,
  };
};

/** Puts one mention on the Inbox: reports its thread and emits its event. */
const raiseMention = (
  handle: Handle,
  mention: Schema.Schema.Type<typeof PendingMention>,
  ref: string,
): Effect.Effect<void, SlackCallError | PluginError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const { me, token, context, entities, names } = handle;
    const payload = yield* buildMentionPayload(me, token, mention, names, handle.channelNames);
    const url = payload.message.permalink ?? buildChannelUrl(me.team, mention.channel);
    yield* entities.refresh([buildObservation(payload, ref, url)]);
    const who = payload.message.author.name;
    yield* context.emit({
      kind: MENTIONED_KIND,
      dedupKey: `${MENTIONED_KIND}:${me.team}/${mention.channel}/${mention.ts}`,
      occurredAt: slackTsToIso(mention.ts),
      payload,
      refs: [ref],
      url,
      title: cutText(
        `${who} mentioned you in #${payload.channel.name ?? "a channel"}`,
        MAX_EVENT_TITLE_LENGTH,
      ),
      author: who,
    });
  });

/**
 * Puts one direct message on the Inbox: reports its conversation and emits
 * its event. `repliedAt` is the user's last message the source saw in the
 * conversation, where its context stops.
 */
const raiseDirect = (
  handle: Handle,
  direct: Schema.Schema.Type<typeof PendingDirect>,
  ref: string,
  repliedAt: string | null,
): Effect.Effect<void, SlackCallError | PluginError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const { me, token, context, entities, names } = handle;
    const payload = yield* buildDirectPayload(me, token, direct, repliedAt, names);
    const url = payload.message.permalink ?? buildChannelUrl(me.team, direct.channel);
    yield* entities.refresh([buildDirectObservation(payload, ref, url)]);
    const who = payload.message.author.name;
    yield* context.emit({
      kind: MESSAGED_KIND,
      dedupKey: `${MESSAGED_KIND}:${me.team}/${direct.channel}/${direct.ts}`,
      occurredAt: slackTsToIso(direct.ts),
      payload,
      refs: [ref],
      url,
      title: cutText(
        direct.group ? `${who} wrote in a group DM` : `${who} sent you a direct message`,
        MAX_EVENT_TITLE_LENGTH,
      ),
      author: who,
    });
  });

/**
 * Turns every kept message into the Inbox's thread and event, oldest first,
 * then sets the Connection's warning and fails for what is still wrong.
 *
 * An entry per thread or conversation orders the messages that raise an item
 * and the user's own messages across polls, whatever the core has done with
 * the item yet:
 *
 * - the user's message ends an item only when it came after it;
 * - a message that arrives after the user already wrote below it, or after a
 *   newer one on the same item, is not put on the Inbox, because the core
 *   replaces an item by the newest event it got, not the newest message;
 * - of several direct messages kept for the same conversation in one poll,
 *   only the newest is put there: the core would replace the older ones at
 *   once, and the newest carries them as context. Each mention in a channel
 *   thread still gets its own event, which a workflow may start on.
 */
export const pollMentions = (
  handle: Handle,
): Effect.Effect<PollResult, AuthError | PluginError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const { me, context, names } = handle;
    names.startPoll();
    const kept = yield* readPending(context);
    const newestDirect = new Map<string, number>();
    for (const { item } of kept) {
      if (item.kind !== "direct") continue;
      const { ref } = placeOf(me, item);
      newestDirect.set(ref, Math.max(newestDirect.get(ref) ?? 0, Number(item.ts)));
    }
    for (const { key, item } of kept) {
      const { ref, entryKey } = placeOf(me, item);
      const entry = yield* readState(context, entryKey, ThreadEntry);
      const now = yield* Clock.currentTimeMillis;
      if (item.kind === "mention" || item.kind === "direct") {
        const answered =
          entry?.replied !== null &&
          entry?.replied !== undefined &&
          Number(entry.replied) > Number(item.ts);
        const superseded =
          (entry?.question !== null &&
            entry?.question !== undefined &&
            Number(entry.question) > Number(item.ts)) ||
          (item.kind === "direct" && (newestDirect.get(ref) ?? 0) > Number(item.ts));
        if (!answered && !superseded) {
          yield* item.kind === "mention"
            ? raiseMention(handle, item, ref)
            : raiseDirect(handle, item, ref, entry?.replied ?? null);
          const next: ThreadEntry = {
            question: laterTs(entry?.question, item.ts),
            replied: entry?.replied ?? null,
            touchedAt: now,
          };
          yield* context.state.set(entryKey, next);
        }
      } else {
        // An old reply never ends a newer mention or direct message.
        const ends =
          entry?.question !== null &&
          entry?.question !== undefined &&
          Number(item.ts) > Number(entry.question);
        if (ends) {
          const payload: RepliedPayload = {
            team: me.team,
            channel: { id: item.channel },
            message: { ts: item.ts, threadTs: item.kind === "reply" ? item.threadTs : null },
          };
          yield* context.emit({
            kind: REPLIED_KIND,
            dedupKey: `${REPLIED_KIND}:${me.team}/${item.channel}/${item.ts}`,
            occurredAt: slackTsToIso(item.ts),
            payload,
            refs: [ref],
            title:
              item.kind === "reply" ? "You replied in a Slack thread" : "You replied in a Slack DM",
            author: null,
          });
        }
        const next: ThreadEntry = {
          question: ends ? null : (entry?.question ?? null),
          replied: laterTs(entry?.replied, item.ts),
          touchedAt: now,
        };
        yield* context.state.set(entryKey, next);
      }
      yield* context.state.delete(key);
    }
    yield* pruneThreads(handle);
    const { foreignSince } = yield* Ref.get(handle.dropped);
    const warnings = [
      ...(foreignSince === null ? [] : [describeForeign(foreignSince)]),
      ...[yield* recordMissed(handle)].filter((line) => line !== null),
    ];
    const warning = warnings.length === 0 ? null : warnings.join(" ");
    yield* failForTrouble(handle);
    const last = yield* Ref.getAndSet(handle.lastWarning, warning);
    return last === warning ? {} : { sourceWarning: warning };
  }).pipe(
    Effect.catchTag("SlackRateLimited", (limit) =>
      Effect.succeed({ nextAfterSeconds: limit.retryAfterSeconds }),
    ),
  );

/** Returns the ref of the thread or conversation an entry's state key orders, or undefined for any other key. */
const refOfEntry = (me: Me, key: string): string | undefined => {
  if (key.startsWith(CONVERSATION_PREFIX)) {
    return buildConversationRef(me.team, key.slice(CONVERSATION_PREFIX.length));
  }
  if (!key.startsWith(THREAD_PREFIX)) return undefined;
  const [channel = "", threadTs = ""] = key.slice(THREAD_PREFIX.length).split("/");
  return buildThreadRef(me.team, channel, threadTs);
};

/**
 * Removes the thread and conversation entries that can no longer matter, at
 * most once every `PRUNE_EVERY_MS`:
 *
 * - a thread's entry with nothing unanswered, `REPLY_MEMORY_MS` after it last
 *   changed. Its reply only stops a message Slack delivers late, and Slack
 *   delivers a delayed event within two hours;
 * - a conversation's entry with nothing unanswered, `BURST_WINDOW_MS` after
 *   it last changed, because its reply also bounds the context of the next
 *   direct message, which reaches back that far;
 * - an entry whose unanswered message is older than `QUESTION_MEMORY_MS` and
 *   has no open signal: the user is done with it, or it was never raised. The
 *   day is far longer than the core takes to raise a signal, so a message
 *   whose signal is still on its way keeps its entry.
 */
const pruneThreads = (handle: Handle): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { context, me } = handle;
    const now = yield* Clock.currentTimeMillis;
    if (now - (yield* Ref.get(handle.lastPrune)) < PRUNE_EVERY_MS) return;
    yield* Ref.set(handle.lastPrune, now);
    let openRefs: ReadonlySet<string> | undefined;
    for (const key of yield* context.state.list()) {
      const ref = refOfEntry(me, key);
      if (ref === undefined) continue;
      const entry = yield* readState(context, key, ThreadEntry);
      if (entry === undefined) {
        yield* context.state.delete(key);
        continue;
      }
      if (entry.question === null) {
        const memory = key.startsWith(CONVERSATION_PREFIX) ? BURST_WINDOW_MS : REPLY_MEMORY_MS;
        if (now - entry.touchedAt > memory) yield* context.state.delete(key);
        continue;
      }
      if (now - Number(entry.question) * 1000 <= QUESTION_MEMORY_MS) continue;
      openRefs ??= new Set((yield* context.openSignals()).map((signal) => signal.threadRef));
      if (!openRefs.has(ref)) yield* context.state.delete(key);
    }
  });

/**
 * Moves the times the socket was down, and the mentions dropped because the
 * queue was full, into the Connection's state, and returns the warning they
 * make: null when there is none, or when the latest is more than
 * `WARNING_LIFETIME_MS` old.
 */
const recordMissed = (handle: Handle): Effect.Effect<string | null> =>
  Effect.gen(function* () {
    const { context } = handle;
    const now = yield* Clock.currentTimeMillis;
    const { gaps } = yield* Ref.get(handle.watch);
    const dropped = yield* Ref.get(handle.dropped);
    let missed = yield* readState(context, MISSED_KEY, Missed);
    const before = missed;
    for (const gap of gaps) {
      missed = addMissed(missed, { from: gap.from, until: gap.to, offline: 1, dropped: 0 });
    }
    if (dropped.overflow > 0 && dropped.overflowFrom !== null) {
      missed = addMissed(missed, {
        from: dropped.overflowFrom,
        until: dropped.overflowUntil ?? dropped.overflowFrom,
        offline: 0,
        dropped: dropped.overflow,
      });
    }
    if (missed !== undefined && now - missed.until > WARNING_LIFETIME_MS) {
      yield* context.state.delete(MISSED_KEY);
      missed = undefined;
    } else if (missed !== before && missed !== undefined) {
      yield* context.state.set(MISSED_KEY, missed);
    }
    // Only what was recorded is removed: the socket may have added more meanwhile.
    yield* Ref.update(handle.watch, (state) => ({ ...state, gaps: state.gaps.slice(gaps.length) }));
    yield* Ref.update(handle.dropped, (state) => {
      const overflow = state.overflow - dropped.overflow;
      return {
        ...state,
        overflow,
        overflowFrom: overflow === 0 ? null : state.overflowFrom,
        overflowUntil: overflow === 0 ? null : state.overflowUntil,
      };
    });
    return missed === undefined ? null : describeMissed(missed);
  });

/**
 * Fails the poll for what is wrong now, so the host shows it once it lasts:
 * a refused app token, a mention Slack must send again, and a socket that
 * has been down for a while. What is over is the warning's, not a
 * failure's, and so are events that do not belong to this Connection: they
 * may come once a day, so a failure among successful polls would never show.
 */
const failForTrouble = (handle: Handle): Effect.Effect<void, AuthError | PluginError> =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const watch = yield* Ref.getAndUpdate(handle.watch, (state) => ({
      ...state,
      acceptFailure: null,
    }));
    if (watch.refused !== null) return yield* watch.refused;
    const lines = [
      ...(watch.acceptFailure === null
        ? []
        : [
            `A message could not be kept, and Slack will send it again: ${watch.acceptFailure.message}`,
          ]),
      ...(!watch.connected && watch.downSince !== null && now - watch.downSince > DOWN_REPORT_MS
        ? [
            `Hercule has not been connected to Slack since ${formatTime(watch.downSince)} on ${formatDay(watch.downSince)}, so mentions and DMs sent since then may be missing. It keeps trying.`,
          ]
        : []),
    ];
    if (lines.length > 0) yield* Effect.fail(new PluginError({ message: lines.join(" ") }));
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
      const at = yield* Clock.currentTimeMillis;
      yield* Ref.update(dropped, (now) => ({ ...now, foreignSince: now.foreignSince ?? at }));
      return;
    }
    // The user's own message is always kept: it may end an item on the Inbox,
    // and the user writes by hand, so it cannot fill the queue.
    if (sorted.kind === "mention" || sorted.kind === "direct") {
      const waiting = (yield* context.state.list()).filter((key) =>
        key.startsWith(PENDING_PREFIX),
      ).length;
      if (waiting >= MAX_PENDING) {
        const at = yield* Clock.currentTimeMillis;
        yield* Ref.update(dropped, (now) => ({
          ...now,
          overflow: now.overflow + 1,
          overflowFrom: now.overflowFrom ?? at,
          overflowUntil: at,
        }));
        return;
      }
    }
    yield* context.state.set(`${PENDING_PREFIX}${sorted.channel}/${sorted.ts}`, sorted);
  });

/**
 * Opens the ingest handle for one Slack mentions and DMs Connection, calling Slack's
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
          "The Connection is missing a Slack token. Reconnect Slack mentions and DMs in Settings > Connections.",
      });
    }
    const lastLive = yield* readState(context, LIVE_KEY, Schema.Number);
    const watch = yield* Ref.make(startWatch(yield* Clock.currentTimeMillis, lastLive));
    const dropped = yield* Ref.make<Dropped>(NOTHING_DROPPED);
    const socket = yield* Effect.forkDetach(
      runSocket(appToken, (payload) => acceptEvent(me, context, dropped, payload), watch).pipe(
        Effect.provide(httpClient),
      ),
    );
    const noteLive = Effect.gen(function* () {
      if ((yield* Ref.get(watch)).connected) {
        yield* context.state.set(LIVE_KEY, yield* Clock.currentTimeMillis);
      }
    });
    const checkpoints = yield* Effect.forkDetach(
      Effect.forever(Effect.andThen(Effect.sleep(CHECKPOINT_EVERY), noteLive)),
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
      lastWarning: yield* Ref.make<string | null | undefined>(undefined),
      lastPrune: yield* Ref.make(0),
    };
    return {
      poll: (feed) =>
        feed === MENTIONS_FEED
          ? pollMentions(handle).pipe(Effect.provide(httpClient))
          : Effect.fail(
              new PluginError({
                message: `The Slack mentions and DMs source has no feed "${feed}".`,
              }),
            ),
      // The last checkpoint is written before the socket closes, so the next
      // open counts the time Hercule was stopped from now. The host refuses
      // that write once the Connection is disabled, deleted or signed out, and
      // the socket must close then above all, so it closes whatever the write did.
      close: Effect.exit(noteLive).pipe(
        Effect.ensuring(Fiber.interruptAll([socket, checkpoints])),
        Effect.asVoid,
      ),
    };
  });

/** Opens the ingest handle for one Slack mentions and DMs Connection, with the real fetch client. */
export const openMentionsIngest: EventSourceContribution["open"] = (connection, context) =>
  openWithClient(connection, context, FetchHttpClient.layer);

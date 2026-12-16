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
 * came after that mention, which a small entry per thread remembers across
 * polls (see `ThreadEntry`).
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
  buildThreadRef,
  MENTIONED_KIND,
  REPLIED_KIND,
  THREAD_KIND,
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

/** The state key prefix of a thread's entry (see `ThreadEntry`). */
const THREAD_PREFIX = "thread/";

/** The state key of the last time the socket was known to be connected, in milliseconds since the epoch. */
const LIVE_KEY = "live";

/** The state key of the times mentions may have been missed (see `Missed`). */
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
 * Returns what to keep of one pushed event: a mention, a reply, `foreign` for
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

/** What the handle counts in memory. */
interface Dropped {
  /**
   * When the first event from another workspace or for another user came, or
   * null when none did. It stays for the life of the handle: such events mean
   * the two tokens do not match, which only connecting again fixes.
   */
  readonly foreignSince: number | null;
  /** Mentions acknowledged but not kept, because `MAX_PENDING` were waiting. */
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
      cutText(collapseWhitespace(stripFormatting(root.text)), MAX_THING_TITLE_LENGTH) ||
      `Message from ${root.author.name}`,
    lifecycle: "open",
    concerns: [],
    sourceCreatedAt: slackTsToIso(message.threadTs ?? message.ts),
    sourceUpdatedAt: slackTsToIso(message.ts),
    fields: { channel: channel.name ?? "channel", author: root.author.name },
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
 * What the Connection's warning says: the times mentions may have been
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
  /** How many mentions were dropped because `MAX_PENDING` were waiting. */
  dropped: Schema.Number,
});

type Missed = Schema.Schema.Type<typeof Missed>;

/**
 * Returns the warning for `missed`. It says what Hercule knows and no more:
 * mentions may be missing while it was not connected, and were dropped when
 * the queue was full, which it counted.
 */
export const describeMissed = ({ from, until, offline, dropped }: Missed): string => {
  const span = formatSpan(from, until);
  const check = "Check Slack for mentions from then.";
  if (offline === 1 && dropped === 0) {
    return `Hercule was not connected to Slack ${span}. ${check}`;
  }
  if (offline === 0) {
    return `Hercule dropped ${String(dropped)} ${dropped === 1 ? "mention" : "mentions"} that arrived ${span}, as ${String(MAX_PENDING)} were already waiting. ${check}`;
  }
  const times = offline === 1 ? "once" : `${String(offline)} times`;
  const alsoDropped =
    dropped === 0
      ? ""
      : `, and dropped ${String(dropped)} ${dropped === 1 ? "mention" : "mentions"} as ${String(MAX_PENDING)} were already waiting`;
  return `Some mentions sent ${span} may be missing: Hercule was not connected to Slack ${times} in that time${alsoDropped}. ${check}`;
};

/** Returns the Connection's warning about events from another workspace or for another user. */
export const describeForeign = (since: number): string =>
  `Since ${formatTime(since)} on ${formatDay(since)}, Slack has sent events for another workspace or person, which Hercule dropped unread, so your mentions may not arrive. Connect again with both tokens from the Hercule mentions app you installed.`;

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
 * What the ingest remembers of one thread, under `thread/<channel>/<thread
 * ts>`: the newest mention put on the Inbox and not yet answered, and the
 * user's newest reply. Only ids and times, never text.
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

/**
 * Turns every kept message into the Inbox's thread and event, oldest first,
 * then sets the Connection's warning and fails for what is still wrong.
 *
 * A thread's entry orders a mention and the user's replies across polls,
 * whatever the core has done with the mention yet: a reply ends a mention
 * only when it came after it, and a mention that arrives after the user
 * already replied below it, or after a newer mention there, is not put on
 * the Inbox.
 */
export const pollMentions = (
  handle: Handle,
): Effect.Effect<PollResult, AuthError | PluginError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const { me, token, context, entities, names } = handle;
    names.startPoll();
    for (const { key, item } of yield* readPending(context)) {
      const threadTs = item.threadTs ?? item.ts;
      const ref = buildThreadRef(me.team, item.channel, threadTs);
      const entryKey = `${THREAD_PREFIX}${item.channel}/${threadTs}`;
      const entry = yield* readState(context, entryKey, ThreadEntry);
      const now = yield* Clock.currentTimeMillis;
      if (item.kind === "mention") {
        const answered =
          entry?.replied !== null &&
          entry?.replied !== undefined &&
          Number(entry.replied) > Number(item.ts);
        // The core replaces a thread's signal by the newest event it got, not the
        // newest mention, so an older mention Slack delivers late is not emitted.
        const superseded =
          entry?.question !== null &&
          entry?.question !== undefined &&
          Number(entry.question) > Number(item.ts);
        if (!answered && !superseded) {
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
          const next: ThreadEntry = {
            question: laterTs(entry?.question, item.ts),
            replied: entry?.replied ?? null,
            touchedAt: now,
          };
          yield* context.state.set(entryKey, next);
        }
      } else {
        // An old reply never ends a newer mention.
        const ends =
          entry?.question !== null &&
          entry?.question !== undefined &&
          Number(item.ts) > Number(entry.question);
        if (ends) {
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

/**
 * Removes the thread entries that can no longer matter, at most once every
 * `PRUNE_EVERY_MS`:
 *
 * - an entry with no unanswered mention, `REPLY_MEMORY_MS` after it last
 *   changed. Its reply only stops a mention Slack delivers late, and Slack
 *   delivers a delayed event within two hours;
 * - an entry whose mention is older than `QUESTION_MEMORY_MS` and has no open
 *   signal: the user is done with it, or it was never raised. The day is far
 *   longer than the core takes to raise a signal, so a mention whose signal
 *   is still on its way keeps its entry.
 */
const pruneThreads = (handle: Handle): Effect.Effect<void> =>
  Effect.gen(function* () {
    const { context, me } = handle;
    const now = yield* Clock.currentTimeMillis;
    if (now - (yield* Ref.get(handle.lastPrune)) < PRUNE_EVERY_MS) return;
    yield* Ref.set(handle.lastPrune, now);
    let openRefs: ReadonlySet<string> | undefined;
    for (const key of yield* context.state.list()) {
      if (!key.startsWith(THREAD_PREFIX)) continue;
      const entry = yield* readState(context, key, ThreadEntry);
      if (entry === undefined) {
        yield* context.state.delete(key);
        continue;
      }
      if (entry.question === null) {
        if (now - entry.touchedAt > REPLY_MEMORY_MS) yield* context.state.delete(key);
        continue;
      }
      if (now - Number(entry.question) * 1000 <= QUESTION_MEMORY_MS) continue;
      openRefs ??= new Set((yield* context.openSignals()).map((signal) => signal.threadRef));
      const [channel = "", threadTs = ""] = key.slice(THREAD_PREFIX.length).split("/");
      if (!openRefs.has(buildThreadRef(me.team, channel, threadTs))) {
        yield* context.state.delete(key);
      }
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
            `A mention could not be kept, and Slack will send it again: ${watch.acceptFailure.message}`,
          ]),
      ...(!watch.connected && watch.downSince !== null && now - watch.downSince > DOWN_REPORT_MS
        ? [
            `Hercule has not been connected to Slack since ${formatTime(watch.downSince)} on ${formatDay(watch.downSince)}, so mentions sent since then may be missing. It keeps trying.`,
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
    // A reply is always kept: it may end a mention on the Inbox, and the user
    // writes replies by hand, so they cannot fill the queue.
    if (sorted.kind === "mention") {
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
              new PluginError({ message: `The Slack mentions source has no feed "${feed}".` }),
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

/** Opens the ingest handle for one Slack mentions Connection, with the real fetch client. */
export const openMentionsIngest: EventSourceContribution["open"] = (connection, context) =>
  openWithClient(connection, context, FetchHttpClient.layer);

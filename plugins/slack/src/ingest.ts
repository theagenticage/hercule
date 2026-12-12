/**
 * The ingest handle of one Slack Connection: the `messages` feed, which finds
 * the messages that mention the user and their direct messages, and the
 * user's own answers to them.
 *
 * Slack pushes events only to a public https address or over Socket Mode,
 * and a self-hosted controller has neither, so the feed polls Slack's
 * Real-time Search API with the user's own token. It asks for no scope the
 * Connection does not have already. One poll makes at most three searches:
 *
 * - `mentions`: `<@me>` in public and private channels;
 * - `dms`: every message in direct and group direct messages, the user's own
 *   included, which end what a message there raised;
 * - `replies`: the user's own messages in channels, only while a mention in a
 *   channel is open, because only those can end one.
 *
 * Each search keeps its own cursor in the Connection's state: the UNIX second
 * its next search starts after. After a poll it is a little before the time
 * of the poll (`OVERLAP_SECONDS`), because Slack indexes a message a moment
 * after it was sent; the event log's dedup key drops what was seen already.
 * After a full page it is the page's last message instead, so the next poll
 * reads on from there.
 *
 * For each message that asks something of the user, the poll first reports
 * its thread or conversation as an External Entity, then emits the event, so
 * the signal it raises lands on a card that exists. The user's own messages
 * are emitted only where a signal is open, so the log holds where the user
 * answered, never what they wrote.
 */
import { Clock, Effect, Option, Schema } from "effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as HttpClient from "effect/http/HttpClient";
import {
  AuthError,
  MAX_EVENT_TITLE_LENGTH,
  PluginError,
  type EmittedEvent,
  type EntityObservation,
  type EventSourceContribution,
  type IngestConnection,
  type IngestContext,
  type PollResult,
} from "@hercule/plugin-host";
import {
  buildThingRef,
  CONVERSATION_KIND,
  DIRECT_MESSAGE_KIND,
  MENTIONED_KIND,
  REPLIED_KIND,
  THREAD_KIND,
  THREAD_REF_PREFIX,
  type ChannelKind,
  type MessagePayload,
  type NearbyMessage,
  type RepliedPayload,
} from "./kinds";
import {
  collapseWhitespace,
  cutText,
  listMentionedUsers,
  renderSlackText,
  slackTsToIso,
} from "./text";
import {
  readChannelName,
  readUserName,
  SEARCH_PAGE_SIZE,
  searchMessages,
  type FoundMessage,
  type MessageSearch,
} from "./web-api";

/** The one feed of the source. */
export const MESSAGES_FEED = "messages";

/** How far before its cursor a search starts, in seconds, for messages Slack indexed late. */
const OVERLAP_SECONDS = 10 * 60;

/** The most people one poll looks up by id. Anyone past it is shown by the name Slack wrote, or "someone". */
const MAX_NAME_LOOKUPS = 30;

/** The most messages kept from before and from after a message. */
const MAX_NEARBY_MESSAGES = 8;

/** The most characters kept of one message's text. */
const MAX_TEXT_LENGTH = 4000;

/** The most characters of an entity's title. */
const MAX_THING_TITLE_LENGTH = 200;

/** The name shown for a person Slack does not name. */
const UNKNOWN_PERSON = "Someone";

/** The three searches, by the name of their cursor. */
type SearchName = "mentions" | "dms" | "replies";

/** The state key of a search's cursor. */
const cursorKey = (search: SearchName): string => `after.${search}`;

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
          message: "The Slack Connection's account is not a workspace and a user. Reconnect it.",
        }),
      )
    : Effect.succeed({ team, user });
};

/** Returns the thread a message is in, read from its permalink's `thread_ts`, or null. */
const readThreadTs = (permalink: string | undefined): string | null => {
  if (permalink === undefined) return null;
  try {
    return new URL(permalink).searchParams.get("thread_ts");
  } catch {
    return null;
  }
};

/**
 * Returns a group direct message's name as people read it: Slack names one
 * `mpdm-marta--jun--ada-1`, which becomes `marta, jun, ada`.
 */
const readGroupName = (name: string | undefined): string | null => {
  if (name === undefined || name === "") return null;
  const match = /^mpdm-(.+)-\d+$/.exec(name);
  return match === null ? name : match[1]!.split("--").join(", ");
};

/**
 * The names one poll knows, by user id: the names the search wrote beside its
 * results, and at most `MAX_NAME_LOOKUPS` looked up with `users.info`. A
 * lookup that fails leaves the name unknown: a name is never worth a failed
 * poll.
 */
const createNameBook = (token: string) => {
  const names = new Map<string, string>();
  const tried = new Set<string>();
  return {
    remember: (id: string | undefined, name: string | undefined) => {
      if (id !== undefined && name !== undefined && name.trim() !== "") names.set(id, name);
    },
    lookUp: (ids: ReadonlyArray<string>) =>
      Effect.forEach(
        ids.filter((id) => !names.has(id) && !tried.has(id)),
        (id) => {
          if (tried.size >= MAX_NAME_LOOKUPS) return Effect.void;
          tried.add(id);
          return readUserName(token, id).pipe(
            Effect.tap((name) => Effect.sync(() => name !== undefined && names.set(id, name))),
            Effect.ignore,
          );
        },
        { discard: true },
      ),
    nameOf: (id: string): string | undefined => names.get(id),
  };
};

type NameBook = ReturnType<typeof createNameBook>;

/** One message a search found, with the search that found it. */
interface Found {
  readonly search: SearchName;
  readonly message: FoundMessage;
}

/** Returns the kind of conversation a found message is in. */
const decideChannelKind = ({ search, message }: Found): ChannelKind =>
  search !== "dms" ? "channel" : message.channel_id.startsWith("D") ? "dm" : "group-dm";

/** Returns a message's address on Slack: its permalink, else Slack's link that opens the conversation. */
const buildUrl = (me: Me, message: FoundMessage): string =>
  message.permalink ??
  `https://slack.com/app_redirect?team=${encodeURIComponent(message.team_id ?? me.team)}&channel=${encodeURIComponent(message.channel_id)}`;

/** Keeps at most `MAX_NEARBY_MESSAGES` nearby messages, the ones closest to the message. */
const keepNearest = <A>(list: ReadonlyArray<A>, side: "before" | "after"): ReadonlyArray<A> =>
  side === "before" ? list.slice(-MAX_NEARBY_MESSAGES) : list.slice(0, MAX_NEARBY_MESSAGES);

/**
 * Builds the payload of a mention or a direct message: the message and the
 * messages around it, every text made readable and every author named.
 */
const buildMessagePayload = (
  me: Me,
  found: Found,
  channelName: string | null,
  names: NameBook,
): Effect.Effect<MessagePayload, never, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const { message } = found;
    const before = keepNearest(message.context_messages?.before ?? [], "before");
    const after = keepNearest(message.context_messages?.after ?? [], "after");
    const texts = [message.content ?? "", ...[...before, ...after].map((m) => m.text ?? "")];
    yield* names.lookUp([
      ...(message.author_user_id === undefined ? [] : [message.author_user_id]),
      ...[...before, ...after].flatMap((m) => (m.user_id === undefined ? [] : [m.user_id])),
      ...texts.flatMap(listMentionedUsers),
    ]);
    const render = (text: string | undefined) =>
      renderSlackText(cutText(text ?? "", MAX_TEXT_LENGTH), names.nameOf);
    const person = (id: string | undefined) => ({
      id: id ?? "",
      name: (id === undefined ? undefined : names.nameOf(id)) ?? UNKNOWN_PERSON,
    });
    const nearby = (list: typeof before): Array<NearbyMessage> =>
      list
        .filter((m) => (m.text ?? "").trim() !== "")
        .map((m) => ({ ts: m.ts, author: person(m.user_id), text: render(m.text) }));
    return {
      team: message.team_id ?? me.team,
      channel: { id: message.channel_id, name: channelName, kind: decideChannelKind(found) },
      message: {
        ts: message.message_ts,
        threadTs: readThreadTs(message.permalink),
        author: {
          id: message.author_user_id ?? "",
          name: names.nameOf(message.author_user_id ?? "") ?? message.author_name ?? UNKNOWN_PERSON,
        },
        text: render(message.content),
        permalink: message.permalink ?? null,
      },
      before: nearby(before),
      after: nearby(after),
    };
  });

/**
 * Builds what the poll reports of the thing a message belongs to:
 *
 * - a channel thread is titled by its first message when the context holds
 *   it, else by the message that mentions the user;
 * - a conversation is titled by its newest message, and named by the other
 *   person, or by the group.
 */
const buildObservation = (payload: MessagePayload, ref: string, url: string): EntityObservation => {
  const { channel, message } = payload;
  const root =
    message.threadTs === null || message.threadTs === message.ts
      ? message
      : (payload.before.find((m) => m.ts === message.threadTs) ?? message);
  const titleOf = (text: string) =>
    cutText(collapseWhitespace(text), MAX_THING_TITLE_LENGTH) ||
    `Message from ${message.author.name}`;
  const common = {
    ref,
    url,
    lifecycle: "open" as const,
    concerns: [],
    sourceUpdatedAt: slackTsToIso(message.ts),
  };
  return channel.kind === "channel"
    ? {
        ...common,
        kind: THREAD_KIND,
        title: titleOf(root.text),
        sourceCreatedAt: slackTsToIso(message.threadTs ?? message.ts),
        fields: { channel: channel.name ?? "channel", author: root.author.name },
      }
    : {
        ...common,
        kind: CONVERSATION_KIND,
        title: titleOf(message.text),
        fields: {
          with: cutText(
            channel.kind === "dm" ? message.author.name : (channel.name ?? message.author.name),
            60,
          ),
          author: message.author.name,
        },
      };
};

/** Builds the event of a mention or a direct message. */
const buildMessageEvent = (payload: MessagePayload, ref: string, url: string): EmittedEvent => {
  const { team, channel, message } = payload;
  const kind = channel.kind === "channel" ? MENTIONED_KIND : DIRECT_MESSAGE_KIND;
  const who = message.author.name;
  return {
    kind,
    dedupKey: `${kind}:${team}/${channel.id}/${message.ts}`,
    occurredAt: slackTsToIso(message.ts),
    payload,
    refs: [ref],
    url,
    title: cutText(
      channel.kind === "channel"
        ? `${who} mentioned you in #${channel.name ?? "a channel"}`
        : `${who} sent you a message`,
      MAX_EVENT_TITLE_LENGTH,
    ),
    author: who,
  };
};

/** Builds the event of the user's own message. */
const buildRepliedEvent = (payload: RepliedPayload, ref: string): EmittedEvent => ({
  kind: REPLIED_KIND,
  dedupKey: `${REPLIED_KIND}:${payload.team}/${payload.channel.id}/${payload.message.ts}`,
  occurredAt: slackTsToIso(payload.message.ts),
  payload,
  refs: [ref],
  title:
    payload.channel.kind === "channel"
      ? "You wrote in a Slack thread"
      : "You wrote in a direct message",
  author: null,
});

/**
 * The searches of one poll, by name. `mentions` and `dms` run on every poll;
 * `replies` runs only when a channel thread may have an open signal.
 */
const buildSearch = (me: Me, search: SearchName, after: number): MessageSearch => {
  switch (search) {
    case "mentions":
      return {
        query: `<@${me.user}>`,
        channelTypes: ["public_channel", "private_channel"],
        after,
        withContext: true,
      };
    case "dms":
      return { query: "is:dm", channelTypes: ["im", "mpim"], after, withContext: true };
    case "replies":
      return {
        query: `from:<@${me.user}>`,
        channelTypes: ["public_channel", "private_channel"],
        after,
        withContext: false,
      };
  }
};

/**
 * Returns the cursor a search moves to from `after`: a full page's last
 * second, else a little before now. A full page within one second still moves
 * on by a second, so a poll never reads the same page forever.
 */
const decideNextCursor = (
  found: ReadonlyArray<FoundMessage>,
  after: number,
  now: number,
): number => {
  const last = found.at(-1);
  return found.length >= SEARCH_PAGE_SIZE && last !== undefined
    ? Math.max(Math.floor(Number(last.message_ts)), after + 1)
    : now - OVERLAP_SECONDS;
};

const Cursor = Schema.Int;

/** Reads a search's cursor. A cursor that is missing or not a whole number is treated as missing. */
const readCursor = (context: IngestContext, search: SearchName) =>
  Effect.map(context.state.get(cursorKey(search)), (stored) =>
    Option.filter(stored, Schema.is(Cursor)),
  );

/**
 * Polls the `messages` feed once. The first poll only records where each
 * search stands and emits nothing, so a new Connection never brings history
 * onto the Inbox.
 */
export const pollMessages = (
  token: string,
  connection: IngestConnection,
  context: IngestContext,
): Effect.Effect<PollResult, AuthError | PluginError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const me = yield* readMe(connection);
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const entities = context.entities;
    if (entities === undefined) {
      return yield* new PluginError({
        message: "The host gave the Slack plugin no way to report entities, so it cannot poll.",
      });
    }
    const mentionsCursor = yield* readCursor(context, "mentions");
    if (Option.isNone(mentionsCursor)) {
      for (const search of ["mentions", "dms", "replies"] as const) {
        yield* context.state.set(cursorKey(search), now);
      }
      return {};
    }
    const cursors = {
      mentions: mentionsCursor.value,
      dms: Option.getOrElse(yield* readCursor(context, "dms"), () => now),
      replies: Option.getOrElse(yield* readCursor(context, "replies"), () => now),
    };
    const run = (search: SearchName) =>
      searchMessages(token, buildSearch(me, search, cursors[search]));

    const mentions = yield* run("mentions");
    const dms = yield* run("dms");
    const open = new Set((yield* context.openSignals()).map((signal) => signal.threadRef));
    const channelMentionOpen =
      mentions.length > 0 || [...open].some((ref) => ref.startsWith(THREAD_REF_PREFIX));
    const replies = channelMentionOpen ? yield* run("replies") : [];

    const found: Array<Found> = [
      ...mentions.map((message) => ({ search: "mentions" as const, message })),
      ...dms.map((message) => ({ search: "dms" as const, message })),
      ...replies.map((message) => ({ search: "replies" as const, message })),
    ].sort((a, b) => Number(a.message.message_ts) - Number(b.message.message_ts));

    const names = createNameBook(token);
    for (const { message } of found) names.remember(message.author_user_id, message.author_name);
    const channelNames = new Map<string, string | null>();
    const nameChannel = (message: FoundMessage) =>
      Effect.gen(function* () {
        const known = message.channel_name;
        if (known !== undefined && known !== "") return known;
        const cached = channelNames.get(message.channel_id);
        if (cached !== undefined) return cached;
        const looked = yield* readChannelName(token, message.channel_id).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        channelNames.set(message.channel_id, looked ?? null);
        return looked ?? null;
      });

    for (const item of found) {
      const { message } = item;
      const mine = message.author_user_id === me.user;
      const kind = decideChannelKind(item);
      const place = {
        team: message.team_id ?? me.team,
        channel: { id: message.channel_id, kind },
        message: { ts: message.message_ts, threadTs: readThreadTs(message.permalink) },
      };
      const ref = buildThingRef(place);
      if (mine) {
        if (open.has(ref)) yield* context.emit(buildRepliedEvent(place, ref));
        continue;
      }
      // A search for the user's own messages finds only theirs; anything else is skipped.
      if (item.search === "replies") continue;
      const channelName =
        kind === "channel"
          ? yield* nameChannel(message)
          : kind === "group-dm"
            ? readGroupName(message.channel_name)
            : null;
      const payload = yield* buildMessagePayload(me, item, channelName, names);
      const url = buildUrl(me, message);
      yield* entities.refresh([buildObservation(payload, ref, url)]);
      yield* context.emit(buildMessageEvent(payload, ref, url));
      open.add(ref);
    }

    yield* context.state.set(
      cursorKey("mentions"),
      decideNextCursor(mentions, cursors.mentions, now),
    );
    yield* context.state.set(cursorKey("dms"), decideNextCursor(dms, cursors.dms, now));
    yield* context.state.set(cursorKey("replies"), decideNextCursor(replies, cursors.replies, now));
    return {};
  }).pipe(
    Effect.catchTag("SlackRateLimited", (limit) =>
      Effect.succeed({ nextAfterSeconds: limit.retryAfterSeconds }),
    ),
  );

/**
 * Polls one feed with the Connection's current credentials, so a refreshed
 * token is used from the next poll on. Fails with an `AuthError` when the
 * credentials hold no token or Slack refuses it.
 */
export const pollWithConnection = (
  feed: string,
  connection: IngestConnection,
  context: IngestContext,
): Effect.Effect<PollResult, AuthError | PluginError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    if (feed !== MESSAGES_FEED) {
      return yield* new PluginError({ message: `The Slack event source has no feed "${feed}".` });
    }
    const credentials = yield* context
      .credentials()
      .pipe(Effect.mapError((error) => new PluginError({ message: error.message })));
    const token = credentials["accessToken"];
    if (token === undefined || token === "") {
      return yield* new AuthError({
        message: "The Connection has no Slack sign-in. Reconnect Slack in Settings > Connections.",
      });
    }
    return yield* pollMessages(token, connection, context);
  });

/**
 * Opens the ingest handle for one Slack Connection. The fetch client is
 * provided here, where the host calls in, so everything below can be tested
 * with a fake Slack.
 */
export const openSlackIngest: EventSourceContribution["open"] = (connection, context) =>
  Effect.succeed({
    poll: (feed) =>
      pollWithConnection(feed, connection, context).pipe(Effect.provide(FetchHttpClient.layer)),
    close: Effect.void,
  });

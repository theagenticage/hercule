/**
 * The kinds of Signal Slack's events raise: a mention of the user in a
 * channel, and a direct message to the user.
 *
 * Their rule answers `yes`: the source emits only what is addressed to the
 * user, so no Slack event goes to the Screener. The thread is the event's
 * first ref: a channel thread for a mention (see `buildThreadRef`), the whole
 * conversation for a direct message (see `buildConversationRef`). So a newer
 * mention in the same thread, or a newer direct message in the same
 * conversation, replaces the open signal, and the user's own message there
 * ends it. Once the user is done with a signal, a newer one raises a new one.
 *
 * `build` reads nothing from Slack: the event carries the message and the
 * messages before it, and the signal lays them out. There are no answers:
 * the plugin never writes to Slack, so the user replies in Slack, where the
 * signal's link opens the message.
 */
import { Effect, Schema } from "effect";
import {
  MAX_BLOCK_NAME_LENGTH,
  MAX_BLOCK_URL_LENGTH,
  MAX_MESSAGE_TEXT_LENGTH,
  PluginError,
  type SignalDraft,
  type SignalEndDeclaration,
  type SignalKindDeclaration,
  type StoredEvent,
} from "@hercule/plugin-host";
import {
  DirectMessagePayload,
  MENTIONED_KIND,
  MentionPayload,
  MESSAGED_KIND,
  nameConversation,
  REPLIED_KIND,
} from "./kinds";
import { collapseWhitespace, cutText, slackTsToIso } from "./text";

/** The thread of a mention, by its External Ref. */
const THREAD_REF = "event.refs[0]";

/**
 * The most characters of a signal's title. The title is the message itself,
 * and a row shows one line of it.
 */
const MAX_TITLE_LENGTH = 200;

/** How a mention or a direct message ends: the user replied in its thread or conversation. */
const REPLIED_END: SignalEndDeclaration = {
  eventKind: REPLIED_KIND,
  resolution: "decided",
  outcome: '"Answered in Slack"',
};

/** Returns one message of the `messages` block, its text cut to the block's limit and marked when cut. */
const buildMessage = (
  message: {
    readonly ts: string;
    readonly author: { readonly name: string };
    readonly text: string;
  },
  extra: { readonly url?: string; readonly mentionsYou?: true },
) => ({
  author: { name: cutText(message.author.name, MAX_BLOCK_NAME_LENGTH) },
  at: slackTsToIso(message.ts),
  text: cutText(message.text, MAX_MESSAGE_TEXT_LENGTH),
  ...(message.text.length > MAX_MESSAGE_TEXT_LENGTH ? { truncated: true as const } : {}),
  ...extra,
});

/**
 * Builds the signal of a mention: the message as its title, asked by its
 * author, and a `messages` block with the earlier messages of its thread and
 * the mention itself. Fails with a `PluginError` when the payload is not the
 * one the plugin emits.
 */
const buildMentionSignal = (event: StoredEvent): Effect.Effect<SignalDraft, PluginError> =>
  Effect.map(decodePayload(MentionPayload, event), (payload) =>
    buildSignal(payload, `#${payload.channel.name ?? "channel"}`, { mentionsYou: true }),
  );

/**
 * Builds the signal of a direct message: the message as its title, asked by
 * its author in the DM, and a `messages` block with the burst before it and
 * the message itself.
 */
const buildDirectSignal = (event: StoredEvent): Effect.Effect<SignalDraft, PluginError> =>
  Effect.map(decodePayload(DirectMessagePayload, event), (payload) =>
    buildSignal(payload, nameConversation(payload.conversation.group), {}),
  );

/** Decodes an event's payload, failing with a `PluginError` when it is not the one the plugin emits. */
const decodePayload = <S extends Schema.Decoder<unknown>>(schema: S, event: StoredEvent) =>
  Schema.decodeUnknownEffect(schema)(event.payload).pipe(
    Effect.mapError(
      (error) =>
        new PluginError({
          message: `The Slack event ${String(event.id)} has an unexpected payload: ${error.message}`,
        }),
    ),
  );

/** Lays out a message and the messages before it as a signal in `place`. */
const buildSignal = (
  payload: {
    readonly message: MentionPayload["message"];
    readonly earlier: MentionPayload["earlier"];
  },
  place: string,
  mark: { readonly mentionsYou?: true },
): SignalDraft => {
  const { message } = payload;
  const line = collapseWhitespace(message.text);
  const url =
    message.permalink !== null && message.permalink.length <= MAX_BLOCK_URL_LENGTH
      ? { url: message.permalink }
      : {};
  return {
    title: line === "" ? `Message from ${message.author.name}` : cutText(line, MAX_TITLE_LENGTH),
    asker: message.author.name,
    place,
    priority: "normal",
    blocks: [
      {
        type: "messages",
        messages: [
          ...payload.earlier.map((earlier) => buildMessage(earlier, {})),
          buildMessage(message, { ...url, ...mark }),
        ],
        omitted: 0,
      },
    ],
    actions: [],
  };
};

/** The signal kinds of the "Slack mentions and DMs" event source. */
export const SLACK_SIGNAL_KINDS: ReadonlyArray<SignalKindDeclaration> = [
  {
    word: "mention",
    label: "Mention",
    description: "Someone mentioned you in a Slack channel.",
    noun: "mention",
    asks: true,
    from: [MENTIONED_KIND],
    rule: '"yes"',
    guidance: "Someone mentioned the user in a Slack channel. It is always a signal.",
    threadRef: THREAD_REF,
    namesYou: true,
    priority: "normal",
    matchFields: [
      { name: "channel", label: "Channel", path: "event.payload.channel.name" },
      { name: "author", label: "From", path: "event.author" },
    ],
    ends: [REPLIED_END],
    build: buildMentionSignal,
  },
  {
    word: "direct-message",
    label: "Direct message",
    description: "Someone sent you a direct message in Slack, one-to-one or in a group.",
    noun: "direct message",
    asks: true,
    from: [MESSAGED_KIND],
    rule: '"yes"',
    guidance:
      "Someone sent the user a direct message in Slack, one-to-one or in a group. It is always a signal.",
    threadRef: THREAD_REF,
    namesYou: true,
    priority: "normal",
    matchFields: [{ name: "author", label: "From", path: "event.author" }],
    ends: [REPLIED_END],
    build: buildDirectSignal,
  },
];

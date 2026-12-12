/**
 * The kinds of Signal Slack's events raise: a mention of the user in a
 * channel, and a direct message to the user.
 *
 * Both rules answer `yes`: the source emits only what names the user, so no
 * Slack event goes to the Screener. The thread is the event's first ref (see
 * `buildThingRef`), so a newer message in the same thread or conversation
 * replaces the open signal, and the user's own message there ends it.
 *
 * `build` reads nothing from Slack: the event carries the message and the
 * messages around it, and the signal lays them out. There are no answers:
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
import { DIRECT_MESSAGE_KIND, MENTIONED_KIND, MessagePayload, REPLIED_KIND } from "./kinds";
import { collapseWhitespace, cutText, slackTsToIso } from "./text";

/** The thread of both kinds: the thread or conversation, by its External Ref. */
const THREAD_REF = "event.refs[0]";

/**
 * The most characters of a signal's title. The title is the message itself,
 * and a row shows one line of it.
 */
const MAX_TITLE_LENGTH = 200;

/** The end both kinds have: the user wrote in the thread or conversation. */
const REPLIED_END: SignalEndDeclaration = {
  eventKind: REPLIED_KIND,
  resolution: "decided",
  outcome: '"Answered in Slack"',
};

/** Returns where the message was written, as a row says it: `#design`, "Direct message". */
const buildPlace = ({ channel }: MessagePayload): string => {
  switch (channel.kind) {
    case "channel":
      return `#${channel.name ?? "channel"}`;
    case "dm":
      return "Direct message";
    case "group-dm":
      return "Group message";
  }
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
 * Builds the signal of a mention or a direct message: the message as its
 * title, asked by its author, and a `messages` block with the messages before
 * it, the message itself, and the messages after it. Fails with a
 * `PluginError` when the payload is not the one the plugin emits.
 */
const buildMessageSignal = (event: StoredEvent): Effect.Effect<SignalDraft, PluginError> =>
  Effect.map(
    Schema.decodeUnknownEffect(MessagePayload)(event.payload).pipe(
      Effect.mapError(
        (error) =>
          new PluginError({
            message: `The Slack event ${String(event.id)} has an unexpected payload: ${error.message}`,
          }),
      ),
    ),
    (payload) => {
      const { message } = payload;
      const line = collapseWhitespace(message.text);
      const url =
        message.permalink !== null && message.permalink.length <= MAX_BLOCK_URL_LENGTH
          ? { url: message.permalink }
          : {};
      return {
        title:
          line === "" ? `Message from ${message.author.name}` : cutText(line, MAX_TITLE_LENGTH),
        asker: message.author.name,
        place: buildPlace(payload),
        priority: "normal",
        blocks: [
          {
            type: "messages",
            messages: [
              ...payload.before.map((nearby) => buildMessage(nearby, {})),
              buildMessage(message, {
                ...url,
                ...(event.kind === MENTIONED_KIND ? { mentionsYou: true as const } : {}),
              }),
              ...payload.after.map((nearby) => buildMessage(nearby, {})),
            ],
            omitted: 0,
          },
        ],
        actions: [],
      };
    },
  );

/** The signal kinds of the Slack event source. */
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
    build: buildMessageSignal,
  },
  {
    word: "direct-message",
    label: "Direct message",
    description: "Someone sent you a direct message in Slack.",
    noun: "direct message",
    asks: true,
    from: [DIRECT_MESSAGE_KIND],
    rule: '"yes"',
    guidance: "Someone sent the user a Slack direct message. It is always a signal.",
    threadRef: THREAD_REF,
    namesYou: true,
    priority: "normal",
    matchFields: [{ name: "author", label: "From", path: "event.author" }],
    ends: [REPLIED_END],
    build: buildMessageSignal,
  },
];

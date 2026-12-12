/**
 * The kind of Signal Slack's events raise: a mention of the user in a channel.
 *
 * Its rule answers `yes`: the source emits only what names the user, so no
 * Slack event goes to the Screener. The thread is the event's first ref (see
 * `buildThreadRef`), so a newer mention in the same thread replaces the open
 * signal, and the user's own reply there ends it.
 *
 * `build` reads nothing from Slack: the event carries the mention and the
 * earlier messages of its thread, and the signal lays them out. There are no answers:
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
import { MENTIONED_KIND, MentionPayload, REPLIED_KIND } from "./kinds";
import { collapseWhitespace, cutText, slackTsToIso } from "./text";

/** The thread of a mention, by its External Ref. */
const THREAD_REF = "event.refs[0]";

/**
 * The most characters of a signal's title. The title is the message itself,
 * and a row shows one line of it.
 */
const MAX_TITLE_LENGTH = 200;

/** How a mention ends: the user replied in its thread. */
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
  Effect.map(
    Schema.decodeUnknownEffect(MentionPayload)(event.payload).pipe(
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
        place: `#${payload.channel.name ?? "channel"}`,
        priority: "normal",
        blocks: [
          {
            type: "messages",
            messages: [
              ...payload.earlier.map((earlier) => buildMessage(earlier, {})),
              buildMessage(message, { ...url, mentionsYou: true }),
            ],
            omitted: 0,
          },
        ],
        actions: [],
      };
    },
  );

/** The signal kinds of the "Slack mentions" event source. */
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
];

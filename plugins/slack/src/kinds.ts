/**
 * The event kinds of the Slack event source, and the refs of the things they
 * are about.
 *
 * The source watches a narrow set, never every message (ADR 0023): a message
 * that mentions the user, a direct message to the user, and the user's own
 * messages, which only end what the first two raised. A payload carries what
 * the Inbox shows of a message (who wrote it, its text and the messages
 * around it) and nothing else: no email, no files, no reactions, and no text
 * of the user's own replies.
 */
import { Schema } from "effect";
import type { EventKindDeclaration } from "@hercule/plugin-host";

/** A message that mentions the user, in a channel. */
export const MENTIONED_KIND = "slack.mentioned";

/** A message to the user in a direct message or a group direct message. */
export const DIRECT_MESSAGE_KIND = "slack.direct-message";

/** A message the user wrote, which ends what a mention or a direct message raised. */
export const REPLIED_KIND = "slack.replied";

/** Where a message was written: a channel, a direct message, or a group direct message. */
export const ChannelKind = Schema.Literals(["channel", "dm", "group-dm"]);

export type ChannelKind = Schema.Schema.Type<typeof ChannelKind>;

/** A Slack user, by id and the name Slack shows. */
const SlackPerson = Schema.Struct({ id: Schema.String, name: Schema.String });

/** A message around the one that raised the event. Its text is already readable (see `text.ts`). */
export const NearbyMessage = Schema.Struct({
  ts: Schema.String,
  author: SlackPerson,
  text: Schema.String,
});

export type NearbyMessage = Schema.Schema.Type<typeof NearbyMessage>;

/** The payload of a mention and of a direct message. */
export const MessagePayload = Schema.Struct({
  team: Schema.String,
  channel: Schema.Struct({
    id: Schema.String,
    /** The channel's name without `#`, or a group direct message's handles. Null when Slack named none. */
    name: Schema.NullOr(Schema.String),
    kind: ChannelKind,
  }),
  message: Schema.Struct({
    ts: Schema.String,
    /** The thread the message is in, or null when it is not in a thread. */
    threadTs: Schema.NullOr(Schema.String),
    author: SlackPerson,
    text: Schema.String,
    permalink: Schema.NullOr(Schema.String),
  }),
  /** The messages just before it, oldest first: in its thread when it is in one. */
  before: Schema.Array(NearbyMessage),
  /** The messages just after it, oldest first. */
  after: Schema.Array(NearbyMessage),
});

export type MessagePayload = Schema.Schema.Type<typeof MessagePayload>;

/** The payload of the user's own message: where it was written, never what it says. */
export const RepliedPayload = Schema.Struct({
  team: Schema.String,
  channel: Schema.Struct({ id: Schema.String, kind: ChannelKind }),
  message: Schema.Struct({ ts: Schema.String, threadTs: Schema.NullOr(Schema.String) }),
});

export type RepliedPayload = Schema.Schema.Type<typeof RepliedPayload>;

export const SLACK_EVENT_KINDS: Record<string, EventKindDeclaration> = {
  [MENTIONED_KIND]: {
    description: "Someone mentioned you in a Slack channel.",
    schema: MessagePayload,
    availableToTriage: true,
  },
  [DIRECT_MESSAGE_KIND]: {
    description: "Someone sent you a direct message in Slack, alone or in a group.",
    schema: MessagePayload,
    availableToTriage: true,
  },
  [REPLIED_KIND]: {
    description:
      "You wrote in a Slack thread or direct message. It only ends the mention or message there.",
    schema: RepliedPayload,
    availableToTriage: false,
  },
};

/** The word of the entity kind of a channel thread. */
export const THREAD_KIND = "thread";

/** The word of the entity kind of a direct message conversation. */
export const CONVERSATION_KIND = "conversation";

/** Every thread's ref starts with it. */
export const THREAD_REF_PREFIX = "slack:thread:";

/** Every conversation's ref starts with it. */
export const CONVERSATION_REF_PREFIX = "slack:conversation:";

/** Where a message was written, as the ref of the thing its event is about needs it. */
export interface MessagePlace {
  readonly team: string;
  readonly channel: { readonly id: string; readonly kind: ChannelKind };
  readonly message: { readonly ts: string; readonly threadTs: string | null };
}

/**
 * Returns the ref of the thing a message belongs to, which is also the thread
 * of its signal:
 *
 * - in a direct message, the whole conversation: `slack:conversation:<team>/<channel>`, so
 *   every message from one person is one card;
 * - in a channel, the thread: `slack:thread:<team>/<channel>/<thread ts>`, where a message
 *   that is in no thread starts its own.
 */
export const buildThingRef = ({ team, channel, message }: MessagePlace): string =>
  channel.kind === "channel"
    ? `${THREAD_REF_PREFIX}${team}/${channel.id}/${message.threadTs ?? message.ts}`
    : `${CONVERSATION_REF_PREFIX}${team}/${channel.id}`;

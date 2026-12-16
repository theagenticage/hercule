/**
 * The event kinds of the "Slack mentions and DMs" event source, and the refs
 * of the threads and direct message conversations they are about.
 *
 * The source keeps a narrow set, never every message (ADR 0023): a message
 * that mentions the user in a channel, a direct message someone sends the
 * user, and the user's own messages, which only end what those raised. A
 * payload carries what the Inbox shows (who wrote it, its text, and a few
 * messages before it) and nothing else: no email, no files, no reactions, and
 * no text of a reply the user writes after it.
 *
 * - A mention's earlier messages are its thread's: the first message and the
 *   last few before the mention, the user's own among them.
 * - A direct message's earlier messages are only the ones the others sent
 *   since the user last wrote there, from the day before it: the burst it
 *   belongs to, never the user's own words or older history.
 */
import { Schema } from "effect";
import type { EventKindDeclaration } from "@hercule/plugin-host";

/** A message that mentions the user, in a channel. */
export const MENTIONED_KIND = "slack.mentioned";

/** A direct message to the user: in a one-to-one conversation, or a group one. */
export const MESSAGED_KIND = "slack.messaged";

/**
 * A message the user wrote in a thread, which ends the mention there, or in a
 * direct message conversation, which ends the direct messages there.
 */
export const REPLIED_KIND = "slack.replied";

/** A Slack user, by id and the name Slack shows. */
const SlackPerson = Schema.Struct({ id: Schema.String, name: Schema.String });

/** A message before the one the event is about. Its text is already readable (see `text.ts`). */
export const EarlierMessage = Schema.Struct({
  ts: Schema.String,
  author: SlackPerson,
  text: Schema.String,
});

export type EarlierMessage = Schema.Schema.Type<typeof EarlierMessage>;

/** The payload of a mention. */
export const MentionPayload = Schema.Struct({
  team: Schema.String,
  channel: Schema.Struct({
    id: Schema.String,
    /** The channel's name without `#`, or null when Slack named none. */
    name: Schema.NullOr(Schema.String),
    private: Schema.Boolean,
  }),
  message: Schema.Struct({
    ts: Schema.String,
    /** The thread the message is in, or null when it is not in a thread. */
    threadTs: Schema.NullOr(Schema.String),
    author: SlackPerson,
    text: Schema.String,
    permalink: Schema.NullOr(Schema.String),
  }),
  /**
   * The thread before the mention, oldest first: its first message and the
   * last few before the mention. Empty for a mention that starts no thread.
   */
  earlier: Schema.Array(EarlierMessage),
});

export type MentionPayload = Schema.Schema.Type<typeof MentionPayload>;

/** The payload of a direct message. */
export const DirectMessagePayload = Schema.Struct({
  team: Schema.String,
  conversation: Schema.Struct({
    id: Schema.String,
    /** True for a group direct message, false for a one-to-one one. */
    group: Schema.Boolean,
  }),
  message: Schema.Struct({
    ts: Schema.String,
    /** The thread the message is in, or null when it is not in a thread. */
    threadTs: Schema.NullOr(Schema.String),
    author: SlackPerson,
    /** The text, readable. Empty for a message that only shares a file, which the source never reads. */
    text: Schema.String,
    permalink: Schema.NullOr(Schema.String),
  }),
  /**
   * The messages the others sent before it, oldest first: at most a few,
   * since the user last wrote in the conversation (or its thread), from the
   * day before it.
   */
  earlier: Schema.Array(EarlierMessage),
});

export type DirectMessagePayload = Schema.Schema.Type<typeof DirectMessagePayload>;

/**
 * The payload of the user's own message: where it was written, never what it
 * says. `threadTs` is null for a message in a direct message conversation,
 * which ends the conversation's direct messages wherever in it it was written.
 */
export const RepliedPayload = Schema.Struct({
  team: Schema.String,
  channel: Schema.Struct({ id: Schema.String }),
  message: Schema.Struct({ ts: Schema.String, threadTs: Schema.NullOr(Schema.String) }),
});

export type RepliedPayload = Schema.Schema.Type<typeof RepliedPayload>;

export const SLACK_EVENT_KINDS: Record<string, EventKindDeclaration> = {
  [MENTIONED_KIND]: {
    description: "Someone mentioned you in a Slack channel.",
    schema: MentionPayload,
    availableToTriage: true,
  },
  [MESSAGED_KIND]: {
    description: "Someone sent you a direct message in Slack, one-to-one or in a group.",
    schema: DirectMessagePayload,
    availableToTriage: true,
  },
  [REPLIED_KIND]: {
    description:
      "You replied in a Slack thread where you were mentioned, or in a direct message conversation. It only ends the mention or the direct messages.",
    schema: RepliedPayload,
    availableToTriage: false,
  },
};

/** The word of the entity kind of a channel thread. */
export const THREAD_KIND = "thread";

/** Every thread's ref starts with it. */
export const THREAD_REF_PREFIX = "slack:thread:";

/**
 * Returns the ref of a thread, which is also the thread of its signal:
 * `slack:thread:<team>/<channel>/<thread ts>`. A message in no thread starts
 * its own, so a reply to it lands on the same ref.
 */
export const buildThreadRef = (team: string, channel: string, threadTs: string): string =>
  `${THREAD_REF_PREFIX}${team}/${channel}/${threadTs}`;

/** The word of the entity kind of a direct message conversation. */
export const CONVERSATION_KIND = "conversation";

/** Every direct message conversation's ref starts with it. */
export const CONVERSATION_REF_PREFIX = "slack:conversation:";

/**
 * Returns the ref of a direct message conversation, which is also the thread
 * of its signal: `slack:conversation:<team>/<channel>`. Every direct message
 * in it, threaded or not and from anyone, lands on this one ref, so the Inbox
 * holds one item per conversation.
 */
export const buildConversationRef = (team: string, channel: string): string =>
  `${CONVERSATION_REF_PREFIX}${team}/${channel}`;

/** Returns what a direct message conversation is called: `DM` or `Group DM`. */
export const nameConversation = (group: boolean): string => (group ? "Group DM" : "DM");

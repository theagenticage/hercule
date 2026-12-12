/**
 * The event kinds of the "Slack mentions" event source, and the refs of the
 * threads they are about.
 *
 * The source keeps a narrow set, never every message (ADR 0023): a message
 * that mentions the user in a channel, and the user's own messages, which only
 * end what a mention raised. A payload carries what the Inbox shows of a
 * mention (who wrote it, its text and the earlier messages of its thread,
 * the user's own among them) and nothing else: no email, no files, no
 * reactions, no neighbouring messages outside the thread, and no text of a
 * reply the user writes after it.
 */
import { Schema } from "effect";
import type { EventKindDeclaration } from "@hercule/plugin-host";

/** A message that mentions the user, in a channel. */
export const MENTIONED_KIND = "slack.mentioned";

/** A message the user wrote in a thread, which ends the mention there. */
export const REPLIED_KIND = "slack.replied";

/** A Slack user, by id and the name Slack shows. */
const SlackPerson = Schema.Struct({ id: Schema.String, name: Schema.String });

/** A message of the thread before the mention. Its text is already readable (see `text.ts`). */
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

/** The payload of the user's own message: where it was written, never what it says. */
export const RepliedPayload = Schema.Struct({
  team: Schema.String,
  channel: Schema.Struct({ id: Schema.String }),
  message: Schema.Struct({ ts: Schema.String, threadTs: Schema.String }),
});

export type RepliedPayload = Schema.Schema.Type<typeof RepliedPayload>;

export const SLACK_EVENT_KINDS: Record<string, EventKindDeclaration> = {
  [MENTIONED_KIND]: {
    description: "Someone mentioned you in a Slack channel.",
    schema: MentionPayload,
    availableToTriage: true,
  },
  [REPLIED_KIND]: {
    description:
      "You replied in a Slack thread where you were mentioned. It only ends the mention.",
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

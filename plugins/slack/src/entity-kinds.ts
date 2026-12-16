/**
 * The kinds of External Entity the "Slack mentions and DMs" event source
 * reports: a channel thread where someone mentioned the user, and a direct
 * message conversation where someone wrote to the user.
 *
 * Neither is ever "concerned": the source reports them with `refresh` only,
 * so a card stays on the Inbox while its signal is open and leaves when the
 * user is done with it or answers in Slack. They have no status, because
 * Slack has none for a thread or a conversation.
 */
import type { EntityKindDeclaration } from "@hercule/plugin-host";
import {
  CONVERSATION_KIND,
  CONVERSATION_REF_PREFIX,
  THREAD_KIND,
  THREAD_REF_PREFIX,
} from "./kinds";

/**
 * How many hours a Slack message may wait before the Inbox calls it due. A
 * chat message expects an answer within a working day.
 */
const PATIENCE_HOURS = 8;

const THREAD: EntityKindDeclaration = {
  word: THREAD_KIND,
  connect: "Threads where someone mentions you",
  card: "compact",
  noun: "Slack thread",
  plural: "Slack threads",
  lasting: 0,
  refPrefix: THREAD_REF_PREFIX,
  pace: "fast",
  patience: PATIENCE_HOURS,
  identifier: "#{channel}",
  person: "author",
  owner: null,
  status: null,
  fields: [
    { key: "channel", label: "Channel", type: "text", facet: { plural: "Channels" } },
    { key: "author", label: "From", type: "person" },
  ],
  facts: [],
  reasons: { mention: { say: "{person} mentioned you", tone: "attention" } },
};

const CONVERSATION: EntityKindDeclaration = {
  word: CONVERSATION_KIND,
  connect: "Direct messages to you, one-to-one and in groups",
  card: "compact",
  noun: "Slack DM",
  plural: "Slack DMs",
  lasting: 0,
  refPrefix: CONVERSATION_REF_PREFIX,
  pace: "fast",
  patience: PATIENCE_HOURS,
  identifier: "{place}",
  person: "author",
  owner: null,
  status: null,
  fields: [
    { key: "place", label: "Where", type: "text" },
    { key: "author", label: "From", type: "person" },
  ],
  facts: [],
  reasons: { "direct-message": { say: "{person} sent you a message", tone: "attention" } },
};

export const SLACK_ENTITY_KINDS: ReadonlyArray<EntityKindDeclaration> = [THREAD, CONVERSATION];

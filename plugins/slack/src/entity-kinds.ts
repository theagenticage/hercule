/**
 * The kinds of External Entity the Slack event source reports: a channel
 * thread where someone mentioned the user, and a direct message conversation.
 *
 * Neither is ever "concerned": the source reports them with `refresh` only, so
 * a card stays on the Inbox while its signal is open and leaves when the user
 * is done with it or answers in Slack. Neither has a status, because Slack has
 * none for a thread.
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

/** The sentences a card says for each signal kind, by the kind's word. */
const REASONS: EntityKindDeclaration["reasons"] = {
  mention: { say: "{person} mentioned you", tone: "attention" },
  "direct-message": { say: "{person} sent you a message", tone: "attention" },
};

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
  reasons: REASONS,
};

const CONVERSATION: EntityKindDeclaration = {
  word: CONVERSATION_KIND,
  connect: "Your direct messages",
  card: "compact",
  noun: "Direct message",
  plural: "Direct messages",
  lasting: 0,
  refPrefix: CONVERSATION_REF_PREFIX,
  pace: "fast",
  patience: PATIENCE_HOURS,
  identifier: "@{with}",
  person: "author",
  owner: null,
  status: null,
  fields: [
    { key: "with", label: "With", type: "text" },
    { key: "author", label: "From", type: "person" },
  ],
  facts: [],
  reasons: REASONS,
};

export const SLACK_ENTITY_KINDS: ReadonlyArray<EntityKindDeclaration> = [THREAD, CONVERSATION];

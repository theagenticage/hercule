/**
 * The kind of External Entity the "Slack mentions" event source reports: a
 * channel thread where someone mentioned the user.
 *
 * It is never "concerned": the source reports it with `refresh` only, so a
 * card stays on the Inbox while its signal is open and leaves when the user is
 * done with it or answers in Slack. It has no status, because Slack has none
 * for a thread.
 */
import type { EntityKindDeclaration } from "@hercule/plugin-host";
import { THREAD_KIND, THREAD_REF_PREFIX } from "./kinds";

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

export const SLACK_ENTITY_KINDS: ReadonlyArray<EntityKindDeclaration> = [THREAD];

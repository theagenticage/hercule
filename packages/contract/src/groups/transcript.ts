/**
 * Transcripts: the normalized stream a session left behind, read back in order.
 *
 * The transcript is a separate entity from the session record ([11-public-api
 * section 2]): the record holds a session's current state, and the transcript
 * holds what it did. The transcript is append-only and keyed by a per-session
 * position, so reading it is a keyset walk over that position. Each agent of
 * a session has a transcript of its own: the session's own agent's, and one
 * per subagent. Reading one has no other filter; besides the agent, the only
 * choices a caller has are which end to start from and which position to read
 * after.
 *
 * `transcript.query` is the full-text search over every session's messages.
 * It returns passages: the text of one message that matched, with where it
 * came from. An assistant recalls its own conversations with `agentId: "me"`.
 * Without a `sort` the best of the newest 2,000 matches that pass the filters
 * comes first; with one, every match comes in time order.
 *
 * A row carries the normalized `HarnessEvent`, which is the same document the
 * runner reported with two exceptions:
 *
 * - for `content.delta`, the controller coalesces a run of deltas into one row
 *   ([04-state-store, Streaming deltas are coalesced]);
 * - the event's `raw`, the vendor's untouched payload, is left out unless the
 *   read asks for it with `includeRaw`. It is for debugging, no client draws
 *   it, and it is most of a transcript's bytes. An `unknown` event's `payload`
 *   is the event this build could not read, and it is always sent whole.
 *
 * Nothing else is folded, rewritten or dropped.
 */
import { Schema } from "effect";
import { HarnessEvent, StructuredResult, SubagentId } from "@hercule/protocol";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { Forbidden, Internal, NotFound, Unauthenticated, Validation } from "../errors";
import { Id, IdOrMe, OWN_SESSION_ALIAS, Timestamp } from "../ids";
import { page, pageParams } from "../pagination";
import { Authenticated } from "../security";
import { SearchText } from "../strings";
import { SessionFilter } from "./session";

/**
 * A position in a session's stream that a read can start after: an integer of
 * 0 or more. 0 means "after nothing", so the read returns the whole stream.
 * A position past the newest row is valid and returns an empty page.
 */
export const TranscriptPosition = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * One row of a session's stream. `position` is the session's own monotonic
 * counter, which a cursor refers to and the rows are ordered by;
 * `at` is the instant the runner read off its own clock when the event
 * happened, which is why it is not necessarily monotonic across machines.
 */
export const TranscriptRow = Schema.Struct({
  position: Schema.Int,
  at: Schema.String,
  event: HarnessEvent,
});

export type TranscriptRow = Schema.Schema.Type<typeof TranscriptRow>;

/**
 * What a turn returned under its session's output schema, as the protocol
 * defines it. It is re-exported rather than defined again here: a reader of
 * transcript rows is the only consumer of this result outside the runner, and
 * two definitions of it could drift apart.
 */
export { StructuredResult };

/** The only order a transcript has. A cursor is only valid for the listing it came from. */
export const TRANSCRIPT_SORT_FIELDS = ["position"] as const;

/**
 * One message that matched a transcript search. `position` is the message's
 * position in its session's stream, which is where to open the transcript.
 * `sessionTitle` is the session's title now. `excerpt` is a short window of
 * the message's text around the hit, as plain text: nothing marks the words
 * that matched. `subagentId` is present when the message is from one of the
 * session's subagents.
 */
export const Passage = Schema.Struct({
  sessionId: Id,
  sessionTitle: Schema.String,
  subagentId: Schema.optionalKey(SubagentId),
  position: Schema.Int,
  turnId: Schema.String,
  at: Timestamp,
  excerpt: Schema.String,
});

export type Passage = Schema.Schema.Type<typeof Passage>;

/**
 * The only field a transcript search can be sorted by: when the message was
 * written. Without a sort, the order is relevance, which is not a field.
 */
export const PASSAGE_SORT_FIELDS = ["at"] as const;

/** The filters of `transcript.query`, beside the search text. All of them narrow the search. */
export const PassageFilter = Schema.Struct({
  text: SearchText,
  sessionId: Schema.optionalKey(Id),
  /** The Agent whose sessions to search. `me` is the Agent the calling session runs as. */
  agentId: Schema.optionalKey(IdOrMe),
  /** `me` keeps the sessions the calling session spawned. */
  actor: Schema.optionalKey(Schema.Literal(OWN_SESSION_ALIAS)),
  since: Schema.optionalKey(Timestamp),
  until: Schema.optionalKey(Timestamp),
  /** Only the messages of sessions of these kinds. Means what it means on `session.query`. */
  kind: SessionFilter.fields.kind,
  /** Only the messages of archived sessions, or only those of sessions that are not. */
  archived: SessionFilter.fields.archived,
  /**
   * `true` returns only the best passage of each session, subagents' included,
   * so a session with many matches takes one place in the page instead of
   * crowding out the others. It picks among the ranked matches: the newest
   * 2,000 that pass the filters, newest by the order the controller stored
   * the messages in, and not among all of the history. One session can take
   * all 2,000 places, and then it is the only one listed. A search without
   * `bestPerSession` ends at those 2,000 too, so a short last page does not
   * mean that no older message matches; a `sort` of `at` reaches them. It
   * picks by relevance, so it cannot come with a `sort`. Absent or `false`
   * returns every ranked passage.
   */
  bestPerSession: Schema.optionalKey(Schema.Boolean),
});

export const transcript = HttpApiGroup.make("transcript")
  .add(
    HttpApiEndpoint.get("read", "/sessions/:id/transcript", {
      params: { id: Id },
      query: Schema.Struct({
        /**
         * The subagent whose transcript to read. Without it, the session's
         * own agent's transcript is read; a subagent's events are never
         * part of it.
         */
        subagentId: Schema.optionalKey(SubagentId),
        /**
         * Only the rows whose position is greater than this. A client that
         * holds the rows up to a position reads the newer ones with it. A
         * position beyond the newest row returns an empty page. A cursor is
         * only valid for the listing with the same `after`.
         */
        after: Schema.optionalKey(TranscriptPosition),
        /**
         * `true` sends each event's `raw`, the vendor's untouched payload,
         * for debugging an adapter. Absent or `false` leaves it out.
         */
        includeRaw: Schema.optionalKey(Schema.Boolean),
        ...pageParams(TRANSCRIPT_SORT_FIELDS).fields,
      }),
      success: page(TranscriptRow),
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.get("query", "/transcripts", {
      query: Schema.Struct({
        ...PassageFilter.fields,
        ...pageParams(PASSAGE_SORT_FIELDS).fields,
      }),
      success: page(Passage),
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
  )
  .middleware(Authenticated);

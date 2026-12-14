/**
 * External Entities: durable records of outside things, such as a pull
 * request, a ticket or an error, and the Inbox that lists the ones that
 * concern the user.
 *
 * An External Entity is never a copy of the thing. It holds what a card
 * needs to draw, copied from the plugin's kind table when the entity is
 * observed, so a card reads well after its plugin is gone. A record of a kind
 * with no card, such as a repository, is a place (`EntityPlace`): it has no
 * Inbox card and no moves, and it travels in a reply by ref.
 *
 * This file holds the operations and the schemas they carry. The status, the
 * place and the edge are in `entity-context.ts`, which the Work board shares.
 */
import {
  ENTITY_CONCERNS,
  EntityRepository,
  HttpUrl,
  MAX_CHANGED_FILES_PER_PAGE,
  MAX_CHANGES_CURSOR_LENGTH,
  MAX_REVIEW_THREADS,
  MAX_REVIEW_THREAD_COMMENTS,
  MAX_ENTITY_EVIDENCE_KEY_LENGTH,
  MAX_ENTITY_FACTS,
  MAX_ENTITY_FIELD_TEXT_LENGTH,
  MAX_ENTITY_KIND_FIELDS,
  MAX_INBOX_CLAUSE_KEY_LENGTH,
  InboxClause as PluginInboxClause,
  PluginId,
  splitClauseWord,
} from "@hercule/plugin-host";
import { CommitSha, DiffPath, FileDiff } from "@hercule/protocol";
import { Schema, SchemaGetter } from "effect";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import {
  CapExceeded,
  Conflict,
  Forbidden,
  Internal,
  InvalidState,
  NotFound,
  Unauthenticated,
  Validation,
} from "../errors";
import { Actor, ExternalRef, Id, Timestamp } from "../ids";
import { closedStruct } from "../closed";
import { Authenticated } from "../security";
import { markRepeatedShorthand, markShorthand } from "../shorthand";
import { MAX_SEARCH_TEXT_LENGTH, atMost, bounded } from "../strings";
import { MAX_CONNECTION_LABEL_LENGTH } from "./connection";
import {
  EntityChange,
  EntityEdge,
  EntityLifecycle,
  EntityPlace,
  EntityReason,
  EntityStatus,
  MAX_CARD_CONTEXTS,
  MAX_GRAPH_EDGES,
} from "./entity-context";
import {
  Block,
  MAX_SIGNAL_ASKER_LENGTH,
  MAX_SIGNAL_OUTCOME_LENGTH,
  MAX_SIGNAL_TITLE_LENGTH,
  SignalKind,
  SignalStatus,
} from "./signal";
import { RunStarted } from "./run";
import { MAX_CONTEXT_REFERENCES, MAX_THREAD_THINGS } from "./session";
import { MAX_TASK_TITLE_LENGTH, TaskPriority, TaskStage } from "./task";
import { MAX_INPUT_ANSWERED_SIGNAL_KINDS, MAX_WORKFLOW_NAME_LENGTH } from "./workflow-definition";

export { ENTITY_CONCERNS, EntityRepository, MAX_ENTITY_FACTS };

/**
 * One condition of an Inbox query, as the clients send it: a plugin's clause
 * (see `InboxClause` in the plugin API) with the account as an `Id`.
 */
export const InboxClause = Schema.Struct({
  ...PluginInboxClause.fields,
  connectionId: Schema.optionalKey(Id),
});

export type InboxClause = Schema.Schema.Type<typeof InboxClause>;

/** The most results one search reply holds. */
export const MAX_ENTITY_SEARCH_RESULTS = 20;

/**
 * The most levels the walk up `part of` goes. A thing reached at the limit
 * has more above it that the reply does not carry, and `contextComplete` says
 * so.
 */
export const MAX_CONTEXT_DEPTH = 8;

/** The most parents read for one thing when keeping context true. */
export const MAX_CONTEXT_PARENTS = 32;

/**
 * The most ancestors one entity lists, each once. It equals
 * `MAX_CONTEXT_PARENTS`: more than that many parents are never read for one
 * thing, so the list cannot honestly be longer. Past it, `contextComplete` is
 * false. Every card carries its list, so a small bound keeps an Inbox of
 * 1,000 cards small.
 */
export const MAX_ENTITY_ANCESTORS = MAX_CONTEXT_PARENTS;

/**
 * The most relationships one entity read lists, and the most refused claims.
 * A person links a few things; 100 is far past real use and keeps one read
 * small.
 */
export const MAX_ENTITY_LINKS = 100;

/** The most hints one entity read lists. Hints are bounded apart from links, so a flood of mentions never hides a link. */
export const MAX_ENTITY_HINTS = MAX_ENTITY_LINKS;

/** The most signal lines one entity read carries. Open signals come first, so open work is never cut for resolved work. */
export const MAX_ENTITY_SIGNALS = 50;

/** The most changes one entity read carries. The oldest change of a thing is dropped first. */
export const MAX_ENTITY_TIMELINE = 50;

/** The most suggestions `listSuggestions` returns. The reply says when there were more. */
export const MAX_ENTITY_SUGGESTIONS = 100;

/** The most other contexts a suggestion names ("Also in Pricing rules"). */
export const MAX_SUGGESTION_CONTEXTS = 8;

/**
 * The most workflows one offer set lists. A person writes a few workflows
 * that take one kind of thing; 100 is far past real use and keeps the reply
 * small.
 */
export const MAX_ENTITY_OFFERS = 100;

/**
 * The most Connections one card lists as able to act on it. A person connects
 * a few accounts of one source.
 */
export const MAX_ACTING_CONNECTIONS = 16;

/** The most live workflows one card lists. A person has a few workflows running on one Task at once. */
export const MAX_LIVE_WORKFLOWS = 8;

/** The longest id of an offer set. The server makes the ids, and the client only compares them. */
export const MAX_OFFER_SET_ID_LENGTH = 64;

/** The longest sentence that explains why a workflow cannot be offered. */
export const MAX_OFFER_MESSAGE_LENGTH = 512;

/**
 * Why a thing concerns the user. A thing concerns the user while at least one
 * Connection reports a concern for it, or a live Task follows it.
 *
 * - `assigned`, `opened`, `review-requested`, `mentioned`: reported by a
 *   plugin, per Connection.
 * - `following`: never reported. It is worked out on read, from a live Task
 *   whose link to the thing was made by `addToWork`.
 */
export const EntityConcern = Schema.Literals(ENTITY_CONCERNS);

export type EntityConcern = Schema.Schema.Type<typeof EntityConcern>;

/**
 * A person a card names, in words. It carries no avatar: people are drawn as
 * letters taken from the name.
 */
export const EntityPerson = Schema.Struct({ name: bounded(1, 120) });

export type EntityPerson = Schema.Schema.Type<typeof EntityPerson>;

/**
 * One fact on a card, already in one of the six fixed forms, so a client
 * draws it with no knowledge of the kind that produced it.
 *
 * - `delta`: lines added and removed, drawn "+120 -30".
 * - `count`: a number with its unit in the singular ("file"). A client makes
 *   the plural.
 * - `word`: a short text.
 * - `date`: a day, drawn as "Due 12 Mar".
 * - `money`: an amount, as the source wrote it, currency included.
 * - `bars`: a level from 1 to 3, drawn as three bars of which `level` are lit.
 */
export const EntityFact = Schema.Union([
  Schema.Struct({
    form: Schema.Literal("delta"),
    added: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    removed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  }),
  Schema.Struct({
    form: Schema.Literal("count"),
    value: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    unit: bounded(1, 40),
  }),
  Schema.Struct({ form: Schema.Literal("word"), text: bounded(1, 80) }),
  Schema.Struct({ form: Schema.Literal("date"), on: Timestamp }),
  Schema.Struct({ form: Schema.Literal("money"), text: bounded(1, 40) }),
  Schema.Struct({
    form: Schema.Literal("bars"),
    level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 })),
  }),
]);

export type EntityFact = Schema.Schema.Type<typeof EntityFact>;

/**
 * A claim the graph refused, with why. A `part of` claim that would close a
 * loop is stored as evidence and shown here, never drawn.
 */
export const EntityConflict = Schema.Struct({
  fromRef: ExternalRef,
  relation: Schema.Literals(["part-of", "linked"]),
  toRef: ExternalRef,
  reason: bounded(1, 512),
});

export type EntityConflict = Schema.Schema.Type<typeof EntityConflict>;

/**
 * One link between peers: a pair that a source reports, a person made or an
 * agent made, once, under its firmest claim (`source`, then `person`, then
 * `agent`). A pair that only text mentions is no link; it is an `EntityHint`.
 */
export const EntityLink = Schema.Struct({
  fromRef: ExternalRef,
  toRef: ExternalRef,
  /**
   * The firmest claim, for the hover. It names only a plugin or an actor,
   * never a Connection. An `agent` claim's actor is the session that made it,
   * and `agentName` the name of the Agent that session ran as, such as
   * "Triage", when it ran as one that still exists.
   */
  claim: Schema.Struct({
    type: Schema.Literals(["source", "person", "agent"]),
    plugin: Schema.optionalKey(PluginId),
    actor: Schema.optionalKey(Actor),
    agentName: Schema.optionalKey(bounded(1, 128)),
  }),
  /**
   * True when a person also claims this pair (`externalEntity.link`), whatever
   * the firmest claim is. A source's claim hides the person's one in `claim`,
   * but the person can still remove theirs, and a client offers it from this.
   */
  hasPersonClaim: Schema.Boolean,
});

export type EntityLink = Schema.Schema.Type<typeof EntityLink>;

/**
 * A pair of peers that only text holds together: a reference found in the
 * text of one of them. It joins nothing until a person links the two. A pair
 * that a source or a person also claims is an `EntityLink`, never a hint.
 */
export const EntityHint = Schema.Struct({
  /** The thing whose text holds the reference. */
  fromRef: ExternalRef,
  /** The thing the reference points at. */
  toRef: ExternalRef,
  /**
   * Which text the reference was found in, such as "description", so a client
   * can say "The description of #6263". Absent when the claim has no evidence key.
   */
  evidenceKey: Schema.optionalKey(bounded(1, MAX_ENTITY_EVIDENCE_KEY_LENGTH)),
});

export type EntityHint = Schema.Schema.Type<typeof EntityHint>;

/**
 * One signal as a card draws it. Every field comes from the `Signal` record,
 * except `outcome`. A line holds no blocks and no answers: opening one reads
 * `signal.read`, which returns both.
 */
export const EntitySignalLine = Schema.Struct({
  id: Id,
  kind: SignalKind,
  title: bounded(1, MAX_SIGNAL_TITLE_LENGTH),
  asker: Schema.optionalKey(bounded(1, MAX_SIGNAL_ASKER_LENGTH)),
  priority: TaskPriority,
  status: SignalStatus,
  createdAt: Timestamp,
  /**
   * The sentence the card says for this line, finished: the kind's own words
   * for the signal with the asker put in, else the title.
   */
  say: EntityReason,
  /** `resolution.outcome`, when the signal has ended. */
  outcome: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_SIGNAL_OUTCOME_LENGTH))),
  /** True when the signal's kind asks the user for a move (`listAskingKinds`). */
  asks: Schema.Boolean,
});

export type EntitySignalLine = Schema.Schema.Type<typeof EntitySignalLine>;

/**
 * A record at the far end of a link that has no card of its own: it is not on
 * the Inbox, and a card shows it as a quiet row. A `restricted` peer, one no
 * Connection can read, holds only `ref`, `kind` and `noun`, with `restricted`
 * true and `yours` false: no title, identifier, URL, status or change.
 */
export const EntityPeer = Schema.Struct({
  /**
   * The record's id when it is a full record of a work kind, so its quiet row
   * can open through `externalEntity.read`. Absent when `restricted` and for a place.
   */
  id: Schema.optionalKey(Id),
  ref: ExternalRef,
  kind: Schema.String,
  noun: bounded(1, 40),
  identifier: Schema.optionalKey(bounded(1, 64)),
  title: Schema.optionalKey(bounded(1, 512)),
  /** Where the source shows it, which the apps open in the browser. Absent when the source reports none. */
  url: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(EntityStatus),
  /** True when any observing Connection reported the thing as owned by the user. Always false when `restricted`. */
  yours: Schema.Boolean,
  /**
   * Present only for a full record of a work kind that no Connection can read
   * now (`inaccessible` or `deleted`). It is not restricted: it keeps its last
   * known facts, and its row says they are last known.
   */
  access: Schema.optionalKey(Schema.Literals(["inaccessible", "deleted"])),
  restricted: Schema.Boolean,
  /** The latest change at the source, when there is one. Absent when `restricted`. */
  latestChange: Schema.optionalKey(EntityChange),
});

export type EntityPeer = Schema.Schema.Type<typeof EntityPeer>;

/**
 * One workflow a card can hand its thing to, or could if something changed.
 * The workflow is available when it is enabled and valid, takes this kind
 * through an `entity` input, can fill every other required input, fits the
 * thing's repository, and an account can act. Otherwise `unavailable` says
 * why, when the user can do something about it.
 */
export const WorkflowOffer = Schema.Struct({
  workflowId: Id,
  name: bounded(1, MAX_WORKFLOW_NAME_LENGTH),
  /** The signal kinds this handoff would end, for the Describe Line. */
  answers: atMost(SignalKind, MAX_INPUT_ANSWERED_SIGNAL_KINDS),
  /** The `connection` input the core fills with the acting account. Absent when the workflow has none. */
  connectionInputName: Schema.optionalKey(Schema.String),
  /**
   * When the user last handed a thing of this kind to this workflow, from the
   * hand-off history. Absent when never. The menu ranks by fit, then by this,
   * then by name.
   */
  lastHandedAt: Schema.optionalKey(Timestamp),
  /** Set when the workflow cannot be handed this thing. Absent when it is available. */
  unavailable: Schema.optionalKey(
    Schema.Struct({
      /**
       * - `needs-input`: a required input the core cannot fill.
       * - `repository`: the workflow works on another repository only.
       * - `no-account`: no connected account can act on this thing.
       * - `needs-workflow-change`: the workflow takes a `signal` input and no
       *   `entity` input, so it cannot take a card.
       */
      reason: Schema.Literals(["needs-input", "repository", "no-account", "needs-workflow-change"]),
      /** The sentence the menu shows. */
      message: bounded(1, MAX_OFFER_MESSAGE_LENGTH),
    }),
  ),
});

export type WorkflowOffer = Schema.Schema.Type<typeof WorkflowOffer>;

/** A workflow with a live run on a thing's active Task: its id, and its name for "<name> running". */
export const LiveWorkflow = Schema.Struct({
  workflowId: Id,
  name: bounded(1, MAX_WORKFLOW_NAME_LENGTH),
});

export type LiveWorkflow = Schema.Schema.Type<typeof LiveWorkflow>;

/** A Connection that can act on a thing: its id, and its label for the menu ("as northwind-bot"). */
export const ActingConnection = Schema.Struct({
  id: Id,
  label: bounded(1, MAX_CONNECTION_LABEL_LENGTH),
});

export type ActingConnection = Schema.Schema.Type<typeof ActingConnection>;

/**
 * What every read of an entity holds. The slot names (`identifier`,
 * `person`, `facts` and the rest) come from the kind table, and the core
 * renders them from the plugin's raw fields before storing the row.
 */
const entityFields = {
  id: Id,
  ref: ExternalRef,
  /** The qualified kind word, such as `github/pull-request`. */
  kind: Schema.String,
  /** Copied from the kind at observation, so a card reads well after its plugin is gone. */
  noun: bounded(1, 40),
  /** Copied from the kind. */
  card: Schema.Literals(["rich", "compact"]),
  /** Copied from the kind: the qualified kind of place it is usually grouped under, such as `linear/project`. */
  home: Schema.optionalKey(Schema.String),
  /** Copied from the kind: the qualified kind of the level a row shows below its home. */
  section: Schema.optionalKey(Schema.String),
  /** Copied from the kind. `fast` has a clock, `slow` has none. */
  pace: Schema.Literals(["fast", "slow"]),
  /** Copied from the kind: the hours before a wait counts as due. */
  patience: Schema.Int,
  /** How the source names it, such as `#87` or `SHOP-123`. */
  identifier: bounded(1, 64),
  title: bounded(1, 512),
  url: Schema.String,
  /** Absent for a kind with no status. */
  status: Schema.optionalKey(EntityStatus),
  lifecycle: EntityLifecycle,
  person: Schema.optionalKey(EntityPerson),
  /**
   * True when any observing Connection reported the thing as owned by its
   * user, whichever Connection presents the shared fields.
   */
  yours: Schema.Boolean,
  /** At most `MAX_ENTITY_FACTS`, each in a fixed form. */
  facts: atMost(EntityFact, MAX_ENTITY_FACTS),
  /** Where the work lands, and where it comes from. Absent for a kind with no repository. */
  repository: Schema.optionalKey(EntityRepository),
  concerns: Schema.Array(EntityConcern),
  /**
   * Whether any Connection can read the thing: `ok` if any can, else
   * `deleted` if a source said so for certain, else `inaccessible`. An entity
   * that is `inaccessible` keeps its last known facts, and a client says so
   * beside them. Only a place carries `restricted`, for a thing that was
   * never readable.
   */
  access: Schema.Literals(["ok", "inaccessible", "deleted"]),
  /**
   * When its facts were last known true. They are as fresh as the last change
   * a client was told about: a poll that changes nothing announces nothing,
   * so on an open screen `observedAt` can lag a poll that succeeded and found
   * nothing new. A client shows the age only when `stale` is true.
   */
  observedAt: Timestamp,
  /** True when no Connection with `access: ok` can poll now. */
  stale: Schema.Boolean,
  sourceUpdatedAt: Timestamp,
  firstObservedAt: Timestamp,
  /** The sentence for the card when no signal gives one, from the kind's `reasons`. */
  reason: Schema.optionalKey(EntityReason),
  /** When the wait a fast kind shows began: `waitingSince`, else when the current concern first appeared. */
  waitingSince: Schema.optionalKey(Timestamp),
  /** The active Task, when there is one: the oldest live Task that links this ref. */
  taskId: Schema.optionalKey(Id),
  /** The refs above this one, each once, nearest first. Their records are in `places`, and the paths are in `edges`. */
  ancestors: atMost(ExternalRef, MAX_ENTITY_ANCESTORS),
  /** False when part of what is above this thing could not be read. */
  contextComplete: Schema.Boolean,
  /** The latest change at the source, from the thing's timeline. Absent when nothing has changed since it was first seen. */
  latestChange: Schema.optionalKey(EntityChange),
};

/** One full record of a work kind: what every read of an entity holds. An Inbox card is one, with its side. */
export const EntityRecord = Schema.Struct(entityFields);

export type EntityRecord = Schema.Schema.Type<typeof EntityRecord>;

const fieldValueIdentity = {
  key: bounded(1, 64),
  /** The label the kind declares, such as "Team". */
  label: bounded(1, 40),
};

/**
 * The value of one field a kind declares, read from what the source last
 * reported. `type` is the declared type of the field.
 *
 * - `text`, `person`: a string. A `text` field whose facet lists the records
 *   of a context kind also has `ref`, the ref of that record, and `text` is
 *   the record's title.
 * - `enum`: `value` is one of the declared values, and `text` is its label, or
 *   the value itself when it has none.
 * - `number`, `money` (`amount` in major units of `currency`), `bool`: as
 *   reported.
 * - `age`: `since` is the moment the age counts from. The client draws the age.
 */
export const EntityFieldValue = Schema.Union([
  Schema.Struct({
    ...fieldValueIdentity,
    type: Schema.Literal("text"),
    text: bounded(0, MAX_ENTITY_FIELD_TEXT_LENGTH),
    ref: Schema.optionalKey(ExternalRef),
  }),
  Schema.Struct({
    ...fieldValueIdentity,
    type: Schema.Literal("person"),
    text: bounded(0, MAX_ENTITY_FIELD_TEXT_LENGTH),
  }),
  Schema.Struct({
    ...fieldValueIdentity,
    type: Schema.Literal("enum"),
    value: bounded(1, 64),
    text: bounded(1, 64),
  }),
  Schema.Struct({ ...fieldValueIdentity, type: Schema.Literal("number"), number: Schema.Finite }),
  Schema.Struct({
    ...fieldValueIdentity,
    type: Schema.Literal("money"),
    amount: Schema.Finite,
    currency: bounded(3, 3),
  }),
  Schema.Struct({ ...fieldValueIdentity, type: Schema.Literal("age"), since: Timestamp }),
  Schema.Struct({ ...fieldValueIdentity, type: Schema.Literal("bool"), value: Schema.Boolean }),
]);

export type EntityFieldValue = Schema.Schema.Type<typeof EntityFieldValue>;

/**
 * What a card of a kind shows beyond the generic card, with the values filled
 * in. A slot whose field has no value is left out.
 *
 * - `place`: the faint "where" at the end of the row, beside the identifier.
 * - `context`: what a quiet row says after its status.
 * - `fact`: a number or an amount a quiet row says.
 */
export const CardFace = Schema.Struct({
  place: Schema.optionalKey(EntityFieldValue),
  context: Schema.optionalKey(EntityFieldValue),
  fact: Schema.optionalKey(EntityFieldValue),
});

export type CardFace = Schema.Schema.Type<typeof CardFace>;

/** The most clauses a search sends beside the list's own. */
export const MAX_INBOX_QUERY_CLAUSES = 12;

/** The longest free text of a search. */
export const MAX_INBOX_TEXT_LENGTH = 200;

/**
 * The most open asks one row lists, newest first. `askCount` still counts all
 * of them. A row draws only the newest ask and how many there are; the pane
 * reads every ask from `externalEntity.read`.
 */
export const MAX_INBOX_ASKS = 3;

/** The most values one facet lists on a page. `more` counts the rest. */
export const MAX_INBOX_PAGE_FACET_VALUES = 30;

/** The most values one facet lists in the rail's counts. `more` counts the rest. */
export const MAX_INBOX_RAIL_FACET_VALUES = 100;

/** The most values a suggestion read returns. */
export const MAX_INBOX_SUGGESTIONS = 8;

/** The most things one `dismiss` or `restore` call takes. */
export const MAX_INBOX_MOVED_THINGS = 1000;

/** The longest saved query id: a plugin id, a slash and a word. */
const MAX_SAVED_QUERY_ID_LENGTH = 130;

/** The most Connections one thing lists as observing it. */
export const MAX_INBOX_ACCOUNTS = 32;

/** The most sources, accounts, facets and saved queries the Inbox's counts list. */
const MAX_INBOX_RAIL_ROWS = 500;

/**
 * The ids of the core's saved queries, the ones that exist whatever plugins
 * are loaded. A plugin's saved query has a qualified id (`github/review-requests`).
 */
export const CORE_SAVED_QUERY_IDS = {
  waits: "waits",
  mine: "mine",
  updates: "updates",
  held: "with-hercule",
  everything: "everything",
} as const;

export type CoreSavedQueryId = (typeof CORE_SAVED_QUERY_IDS)[keyof typeof CORE_SAVED_QUERY_IDS];

/**
 * One value of one Facet, of one source, in one account when the source has
 * several: what Browse lists, what the user pins, and what a list or a search
 * tie names. `key` is the field's key and `value` the stored value (a record's
 * ref for a facet of records).
 */
export const InboxBrowseValue = Schema.Struct({
  source: PluginId,
  connectionId: Schema.optionalKey(Id),
  key: bounded(1, MAX_INBOX_CLAUSE_KEY_LENGTH),
  value: bounded(1, MAX_ENTITY_FIELD_TEXT_LENGTH),
});

export type InboxBrowseValue = Schema.Schema.Type<typeof InboxBrowseValue>;

/**
 * Which list the Inbox reads: a saved query by its id (`waits`,
 * `github/review-requests`), or Browse, one value of one Facet.
 *
 * The CLI types the saved query's id as one word, for `--list`.
 */
const InboxListValue = Schema.Union([
  Schema.Struct({ savedQuery: bounded(1, MAX_SAVED_QUERY_ID_LENGTH) }),
  Schema.Struct({ browse: InboxBrowseValue }),
]);

export const InboxList = markShorthand(
  InboxListValue,
  Schema.String.pipe(
    Schema.decodeTo(InboxListValue, {
      decode: SchemaGetter.transform((word: string) => ({ savedQuery: word })),
      encode: SchemaGetter.transform((list) =>
        "savedQuery" in list ? list.savedQuery : JSON.stringify(list),
      ),
    }),
  ),
);

export type InboxList = Schema.Schema.Type<typeof InboxList>;

/** How a list is ordered: `waiting` puts the oldest open ask first, `newest` the latest change. */
export const InboxOrder = Schema.Literals(["waiting", "newest"]);

export type InboxOrder = Schema.Schema.Type<typeof InboxOrder>;

/**
 * Parses one typed clause, `key=value` (is), `key>value` (over) or
 * `key<value` (under). The value stays the raw text: it is the controller that
 * reads it for the type of the field the key names (the clause value grammar
 * of plugin-host), so `team=2d` names a team and `waiting>2d` is a duration.
 */
const parseClauseWord = (word: string): InboxClause | undefined => {
  const raw = splitClauseWord(word);
  return raw === undefined ? undefined : { key: raw.key, op: raw.op, value: raw.raw };
};

/** The one-word form of a clause: what `--clause` takes. */
const InboxClauseFromWord = Schema.String.check(
  Schema.makeFilter((word: string) =>
    parseClauseWord(word) === undefined
      ? `${word} is not a clause. Write key=value, key>value or key<value, such as team=Checkout or waiting>2d.`
      : undefined,
  ),
).pipe(
  Schema.decodeTo(InboxClause, {
    // The check above has already rejected every word this cannot parse.
    decode: SchemaGetter.transform((word: string) => parseClauseWord(word) as InboxClause),
    encode: SchemaGetter.transform(
      (clause: InboxClause) =>
        `${clause.key}${clause.op === "is" ? "=" : clause.op === "over" ? ">" : "<"}${String(clause.value)}`,
    ),
  }),
);

/** The most things one page of the Inbox holds. */
export const MAX_INBOX_PAGE = 200;

/** The most refs a client holds and sends in a `refresh` or a `rows` read. */
export const MAX_INBOX_HELD_REFS = 400;

/**
 * What every `queryInbox` mode selects: the list, and the search inside it.
 * `clauses` and `text` narrow the list, and nothing more. A Browse list is
 * ordered `waiting`.
 */
const InboxSelectionFields = {
  list: InboxList,
  clauses: Schema.optionalKey(
    markRepeatedShorthand(atMost(InboxClause, MAX_INBOX_QUERY_CLAUSES), InboxClauseFromWord),
  ),
  text: Schema.optionalKey(bounded(0, MAX_INBOX_TEXT_LENGTH)),
};

const InboxHeldRefs = atMost(ExternalRef, MAX_INBOX_HELD_REFS);

/** The most things a `first` or a `find` read holds, when its client asks for fewer than a page. */
const InboxLimitField = {
  limit: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_INBOX_PAGE })),
  ),
};

/**
 * The query of `queryInbox`: one selection, read in one of six modes.
 *
 * - `first` reads the first page of the selection, with the total and the
 *   facets of the whole result. `limit` (1 to `MAX_INBOX_PAGE`, default
 *   `MAX_INBOX_PAGE`) is the most things the page holds, so a client that only
 *   needs a few results, such as a search box, reads a small page. A group is
 *   still read whole when it fits in `limit`; a first group larger than
 *   `limit` is cut to it. Nothing else in the reply changes.
 * - `next` reads the page after `after`, the `nextCursor` of an earlier page
 *   of the same selection. A cursor of another selection, or one that does not
 *   decode, fails with `validation`.
 * - `refresh` reads the first page, and the rows the client `held` that are
 *   not on it, in one read at one moment. It is how a client that shows a list
 *   keeps its rows current.
 * - `rows` reads the `held` rows alone, at one moment, in the list's order.
 * - `find` reads the things that answer the selection and nothing else, for
 *   a client that looks for a few of them, such as a search box. They are
 *   flat: no groups, no total, no facets and no cursor. `limit` (1 to
 *   `MAX_INBOX_PAGE`, default `MAX_INBOX_PAGE`) is the most things it holds,
 *   and the reply does not say whether more answered.
 *
 * - `arrivals` reads the things that answer the selection in the order they
 *   arrived on the Inbox, oldest first, flat, from after the position
 *   `after` (`InboxArrivalPosition`) or from the first. `limit` is as for
 *   `find`, and `more` says whether more answered after the last one. It is
 *   how an agent reads what arrived since it last read, whatever the
 *   thing's own change time says. A controller that predates the mode
 *   refuses it, so a reader never gets another order in its place.
 *
 * A field that does not belong to the mode is refused, so `after` with `first`
 * fails instead of silently reading the first page. A held ref that is missing
 * from the reply of `refresh` or `rows` is no longer on the list. A client that shows a list uses the two held modes; the
 * CLI uses `first` and `next`.
 */
/**
 * A place in the arrival order of the Inbox: a thing's `arrival` and its
 * `ref`, joined by a colon, such as `513:github:pull-request:acme/web#6244`.
 * A thing that arrived before arrivals were counted has arrival 0, so the
 * ref keeps the order whole among those.
 */
export const InboxArrivalPosition = bounded(3, 600).check(
  Schema.isPattern(/^\d+:\S+$/, {
    message: "write a position as a thing's arrival and its ref, joined by a colon",
  }),
);

export const InboxQuery = Schema.Union([
  closedStruct({ mode: Schema.Literal("first"), ...InboxSelectionFields, ...InboxLimitField }),
  closedStruct({ mode: Schema.Literal("next"), ...InboxSelectionFields, after: bounded(1, 512) }),
  closedStruct({
    mode: Schema.Literal("refresh"),
    ...InboxSelectionFields,
    held: InboxHeldRefs,
  }),
  closedStruct({ mode: Schema.Literal("rows"), ...InboxSelectionFields, held: InboxHeldRefs }),
  closedStruct({ mode: Schema.Literal("find"), ...InboxSelectionFields, ...InboxLimitField }),
  closedStruct({
    mode: Schema.Literal("arrivals"),
    ...InboxSelectionFields,
    after: Schema.optionalKey(InboxArrivalPosition),
    ...InboxLimitField,
  }),
]);

export type InboxQuery = Schema.Schema.Type<typeof InboxQuery>;

/**
 * One open ask on a thing: an open signal, not taken, of a
 * kind that asks the user for a move. `say` is the finished sentence, such as
 * "Mei asked for your review", and `noun` names the kind ("review request").
 */
export const InboxAsk = Schema.Struct({
  id: Id,
  kind: SignalKind,
  noun: bounded(1, 40),
  asker: Schema.optionalKey(bounded(1, MAX_SIGNAL_ASKER_LENGTH)),
  say: EntityReason,
  createdAt: Timestamp,
});

export type InboxAsk = Schema.Schema.Type<typeof InboxAsk>;

/**
 * The active Task of a thing on the Inbox: the oldest live Task that links the
 * thing. A row names it without reading the Task.
 *
 * - `workingThreadCount` is how many Threads of the Task are working now:
 *   running a turn, or about to (`WORKING_SESSION_STATUSES`). The workflows
 *   running on the Task are the thing's `liveWorkflows`.
 */
export const InboxActiveTask = Schema.Struct({
  id: Id,
  title: bounded(1, MAX_TASK_TITLE_LENGTH),
  workingThreadCount: Schema.Int,
});

export type InboxActiveTask = Schema.Schema.Type<typeof InboxActiveTask>;

/**
 * One row of the Inbox. It is lean: it holds only what a row draws, and the
 * pane reads the rest (such as the lifecycle and every ask) from
 * `externalEntity.read` when a thing is opened. A page holds 200 rows, so each
 * field costs 200 times its size.
 *
 * - `source` is the plugin that reports the thing.
 * - `face` is the card face of the thing's kind, or null for the generic row.
 * - `asks` are the open asks, newest first, at most `MAX_INBOX_ASKS`;
 *   `askCount` counts all of them, `askKinds` lists their distinct kinds, and
 *   `waitingSince` is when the oldest one began.
 * - `task` is the thing's active Task, when it has one (`InboxActiveTask`).
 * - `liveWorkflows` are the workflows with a live run on the active Task,
 *   newest first. It is a field of the thing, not of `task`, because a client
 *   that has just handed the thing to a workflow draws that workflow at once,
 *   before it knows which Task the hand-off made.
 * - `openKinds` are the distinct kinds of every open signal: what a hand-off
 *   ends is read from it.
 * - `dismissedAt` is set only when the thing came back after a dismissal.
 * - `arrival` is the thing's place in the controller's arrival sequence: the
 *   number it took when it last arrived on the Inbox (new, back after a
 *   dismissal, or began to ask). It is opaque and only ordered: a larger number
 *   arrived later. 0 when the thing never arrived. A client that holds a list
 *   uses it to tell a genuine arrival from a row that only slid into the first
 *   page because another row left.
 * - `accounts` are the Connections that observe the thing.
 */
export const InboxThing = Schema.Struct({
  id: Id,
  ref: ExternalRef,
  kind: Schema.String,
  noun: bounded(1, 40),
  source: PluginId,
  identifier: bounded(1, 64),
  title: bounded(1, 512),
  url: Schema.String,
  status: Schema.optionalKey(EntityStatus),
  access: Schema.Literals(["ok", "inaccessible", "deleted"]),
  stale: Schema.Boolean,
  observedAt: Timestamp,
  sourceUpdatedAt: Timestamp,
  /** Copied from the kind: the hours before a wait counts as due. */
  patience: Schema.Int,
  face: Schema.NullOr(CardFace),
  asks: atMost(InboxAsk, MAX_INBOX_ASKS),
  askCount: Schema.Int,
  askKinds: atMost(SignalKind, MAX_ENTITY_SIGNALS),
  openKinds: atMost(SignalKind, MAX_ENTITY_SIGNALS),
  waitingSince: Schema.optionalKey(Timestamp),
  task: Schema.optionalKey(InboxActiveTask),
  liveWorkflows: atMost(LiveWorkflow, MAX_LIVE_WORKFLOWS),
  dismissedAt: Schema.optionalKey(Timestamp),
  arrival: Schema.Int,
  /**
   * The key of this thing's offers in the `offerSets` of a reply. Things that share
   * a kind, a target repository and an acting-account state share one set.
   */
  offerSetId: bounded(1, MAX_OFFER_SET_ID_LENGTH),
  /** The Connections that can act on the thing, oldest first. The first is the default. */
  actingConnections: atMost(ActingConnection, MAX_ACTING_CONNECTIONS),
  accounts: atMost(Id, MAX_INBOX_ACCOUNTS),
});

export type InboxThing = Schema.Schema.Type<typeof InboxThing>;

/**
 * One member of an `InboxGroup`. `id` is the thing's id, so a move that takes
 * ids needs no other read, even for a member that is not on the page.
 * `matches` is true when the member answers the list's query; the others are
 * in the group but drawn quieter.
 */
export const InboxGroupMember = Schema.Struct({
  id: Id,
  ref: ExternalRef,
  matches: Schema.Boolean,
});

export type InboxGroupMember = Schema.Schema.Type<typeof InboxGroupMember>;

/**
 * A group of linked things in one reply of `queryInbox`: things on the Inbox
 * that are linked to each other, directly or through other members, by a
 * source or by a person. A thing that is not on the Inbox joins nothing, so it
 * never bridges two groups. A group has at least two members.
 *
 * A group stands in the list where its first member that answers the list's
 * query stands.
 *
 * - `labelRef` is the member the group is named after: the one whose kind lasts
 *   longest, then the oldest, then the lowest ref. It names the group in one
 *   reply only, and it changes when the members change.
 * - `label` is the title of `labelRef`, so a reply can draw the group's row
 *   without that member.
 * - `members` are the members that answer the list's query first, then the
 *   others, each part in the list's order. The first member is the one that
 *   places the group in the list. At most `MAX_INBOX_MOVED_THINGS` are listed,
 *   plus, in a `rows` or `refresh` reply, every held member beyond that cut
 *   (at most `MAX_INBOX_HELD_REFS`), so a held thing is always listed in its
 *   group.
 *   The `things` of a `first` or `next` reply hold the members that fit in the
 *   page; a `rows` or `refresh` reply holds only the held members that are
 *   still on the list, so the client reads the rows of the other members when
 *   it needs them.
 * - `size` is how many members the group has. It is above `members.length`
 *   only when the group has more than `MAX_INBOX_MOVED_THINGS` (a client then
 *   refuses Dismiss and Take on together for it).
 */
export const InboxGroup = Schema.Struct({
  labelRef: ExternalRef,
  label: bounded(1, 512),
  members: atMost(InboxGroupMember, MAX_INBOX_MOVED_THINGS + MAX_INBOX_HELD_REFS).check(
    Schema.isMinLength(2),
  ),
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
});

export type InboxGroup = Schema.Schema.Type<typeof InboxGroup>;

/** The input of `readInboxGroup`: any thing of the group. */
export const InboxGroupQuery = Schema.Struct({ ref: ExternalRef });

export type InboxGroupQuery = Schema.Schema.Type<typeof InboxGroupQuery>;

/**
 * What `readInboxGroup` returns: the group a thing is in among the things on
 * the Inbox, in full, for the pane that shows it. The group is the one
 * `queryInbox` draws (same members, same label), read apart from any list's
 * query. A thing that is linked to nothing on the Inbox is a group of one.
 *
 * - `labelRef` and `label` are as in `InboxGroup`.
 * - `members` are drawn as peers: the label thing first, the others sorted by
 *   ref. At most `MAX_INBOX_MOVED_THINGS` are listed.
 * - `links` are the links between two members, each pair once under its
 *   firmest claim, in the order the claims were made. A client offers Unlink
 *   on a link whose `hasPersonClaim` is true. At most `MAX_GRAPH_EDGES` are
 *   listed.
 * - `complete` is false when `members` or `links` were cut by those bounds.
 */
export const InboxGroupDetail = Schema.Struct({
  labelRef: ExternalRef,
  label: bounded(1, 512),
  members: atMost(EntityPeer, MAX_INBOX_MOVED_THINGS),
  links: atMost(EntityLink, MAX_GRAPH_EDGES),
  complete: Schema.Boolean,
});

export type InboxGroupDetail = Schema.Schema.Type<typeof InboxGroupDetail>;

/**
 * The input of `readCards`: the things whose cards to draw, as entity ids, in
 * the order the cards are wanted. A message holds at most
 * `MAX_CONTEXT_REFERENCES` things, so that is the most one read takes.
 */
export const EntityCardsQuery = Schema.Struct({
  ids: atMost(Id, MAX_CONTEXT_REFERENCES).check(
    Schema.isMinLength(1),
    Schema.isUnique({
      message: "Each thing can be listed once in ids; remove the repeated entity id.",
    }),
  ),
});

export type EntityCardsQuery = Schema.Schema.Type<typeof EntityCardsQuery>;

/**
 * One thing as a small card draws it: what the record holds, with none of the
 * signals, offers, links or Inbox membership that `read` adds. Its fields are
 * those of `EntityRecord` and `ExternalEntityDetail`.
 *
 * A `restricted` card is a place no Connection can read now (spec 20 section
 * 1.3): it holds only `id`, `ref`, `kind`, `noun` and `restricted` true, with
 * a null `face` and no `card`, identifier, title, status or `access`. A full
 * record that lost access is not restricted: it keeps its last known facts, as
 * `EntityRecord` does, and its `access` says so (`inaccessible` or `deleted`),
 * so a client shows those facts as last known rather than current. A record that Hercule holds only in part (seen through
 * a signal) gives what its rows hold, so its `title` and `card` may be absent.
 * `card` says whether the kind draws a rich or a compact card, for the rule
 * that a compact card hides a status of the `norm` tone. `face` is null for a
 * kind with no declared face, and when its plugin is not active. The fields
 * that `EntityRecord` also has keep its schemas and bounds.
 */
export const EntityCard = Schema.Struct({
  id: entityFields.id,
  ref: entityFields.ref,
  kind: entityFields.kind,
  noun: entityFields.noun,
  card: Schema.optionalKey(entityFields.card),
  identifier: Schema.optionalKey(entityFields.identifier),
  title: Schema.optionalKey(entityFields.title),
  status: entityFields.status,
  /** Absent on a restricted card, which holds no facts to qualify. */
  access: Schema.optionalKey(entityFields.access),
  face: Schema.NullOr(CardFace),
  restricted: Schema.Boolean,
});

export type EntityCard = Schema.Schema.Type<typeof EntityCard>;

/**
 * What `readCards` returns: a card for each id that names a thing, in the
 * order asked. An id that names nothing (unknown, or pruned) is left out, so a
 * client draws what it already knows for that thing.
 */
export const EntityCards = Schema.Struct({ cards: atMost(EntityCard, MAX_CONTEXT_REFERENCES) });

export type EntityCards = Schema.Schema.Type<typeof EntityCards>;

/**
 * One thing a Task links that a client can open beside a thread: a full work
 * record, with the entity fields `read` and `readCards` give it, and two
 * facts of its kind. `lasting` is the kind's, absent when the kind's plugin
 * is not active. `hasChangeReview` is true exactly when the kind declares
 * `changeReview` and its plugin is active, so a client opens a pull request
 * with its files and review threads and an issue with its blocks, and never
 * branches on a plugin or kind name.
 */
export const TaskLinkedEntity = Schema.Struct({
  id: entityFields.id,
  ref: entityFields.ref,
  kind: entityFields.kind,
  noun: entityFields.noun,
  identifier: entityFields.identifier,
  title: entityFields.title,
  url: entityFields.url,
  status: entityFields.status,
  facts: entityFields.facts,
  pace: entityFields.pace,
  repository: entityFields.repository,
  access: entityFields.access,
  lasting: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 }))),
  hasChangeReview: Schema.Boolean,
});

export type TaskLinkedEntity = Schema.Schema.Type<typeof TaskLinkedEntity>;

/**
 * What `listForTask` returns: the full work records the Task links, in link
 * order (`linked_at`, then ref), at most `MAX_CARD_CONTEXTS`. A linked place,
 * a partial record and a restricted thing are left out.
 */
export const TaskLinkedEntities = Schema.Struct({
  items: atMost(TaskLinkedEntity, MAX_CARD_CONTEXTS),
});

export type TaskLinkedEntities = Schema.Schema.Type<typeof TaskLinkedEntities>;

/**
 * One value of a facet, with how many things in the result hold it. `value`
 * is what a clause sends: the stored text, or the ref of a context record.
 * `label` is what the row shows: the record's title when the value is a
 * ref and some Connection can read that record, else the text. `health` is the
 * record's status, when it has one.
 */
export const InboxFacetValue = Schema.Struct({
  value: bounded(1, MAX_ENTITY_FIELD_TEXT_LENGTH),
  label: bounded(1, 512),
  count: Schema.Int,
  health: Schema.optionalKey(EntityStatus),
});

export type InboxFacetValue = Schema.Schema.Type<typeof InboxFacetValue>;

/**
 * The values of one facet field of one source, most common first. `values` is
 * cut and `more` counts the values left out. `connectionId` is set when the
 * source has several accounts, and then the counts are that account's.
 */
export const InboxFacet = Schema.Struct({
  source: PluginId,
  connectionId: Schema.optionalKey(Id),
  key: bounded(1, 64),
  label: bounded(1, 40),
  plural: bounded(1, 40),
  values: atMost(InboxFacetValue, MAX_INBOX_RAIL_FACET_VALUES),
  more: Schema.Int,
});

export type InboxFacet = Schema.Schema.Type<typeof InboxFacet>;

/**
 * The workflows each thing of a read can be handed to, by
 * `InboxThing.offerSetId`. A presentation list: the hand-off checks its
 * workflow itself.
 */
const InboxOfferSets = Schema.Record(
  bounded(1, MAX_OFFER_SET_ID_LENGTH),
  atMost(WorkflowOffer, MAX_ENTITY_OFFERS),
).check(Schema.isMaxProperties(MAX_INBOX_HELD_REFS));

/**
 * The reply to `first`: the first page of a list. `total` counts the whole
 * result of the selection, not the page, and `facets` describe the whole
 * result.
 *
 * Order `waiting`: things with an open ask come first, the oldest ask first,
 * then the rest, the latest change first. Order `newest`: the latest change
 * first. Ties break by ref.
 */
export const InboxFirstPage = Schema.Struct({
  mode: Schema.Literal("first"),
  things: atMost(InboxThing, MAX_INBOX_PAGE),
  /** The groups whose members are in `things`, in order. A thing that is in no group's `members` stands alone. */
  groups: atMost(InboxGroup, MAX_INBOX_PAGE),
  nextCursor: Schema.optionalKey(bounded(1, 512)),
  total: Schema.Int,
  order: InboxOrder,
  facets: atMost(InboxFacet, MAX_INBOX_RAIL_ROWS),
  offerSets: InboxOfferSets,
});

export type InboxFirstPage = Schema.Schema.Type<typeof InboxFirstPage>;

/** The reply to `next`: one more page, in the order of the first. It has no total and no facets. */
export const InboxNextPage = Schema.Struct({
  mode: Schema.Literal("next"),
  things: atMost(InboxThing, MAX_INBOX_PAGE),
  /** The groups whose members are in `things`, in order. A thing that is in no group's `members` stands alone. */
  groups: atMost(InboxGroup, MAX_INBOX_PAGE),
  nextCursor: Schema.optionalKey(bounded(1, 512)),
  offerSets: InboxOfferSets,
});

export type InboxNextPage = Schema.Schema.Type<typeof InboxNextPage>;

/**
 * The held rows of `refresh` and `rows` that are still on the list, in the
 * list's order. A held thing is on the list when it answers the query, or
 * when it is a member of a group that has a member that answers (it is then
 * drawn quieter). `groups` describe the groups that those things belong to. A
 * held ref that is not in `things` has left the list.
 */
const InboxHeldRows = {
  things: atMost(InboxThing, MAX_INBOX_HELD_REFS),
  /** The groups whose members are in `things`, in order. A thing that is in no group's `members` stands alone. */
  groups: atMost(InboxGroup, MAX_INBOX_HELD_REFS),
  offerSets: InboxOfferSets,
};

/**
 * The reply to `refresh`: the first page, and the held rows that are still on
 * the list but not on that page, both read at one moment. A held ref that is
 * on neither has left the list. Both halves are read in one snapshot, so a
 * group that is in `first.groups` and in `held.groups` has identical members
 * and the same label in both.
 */
export const InboxRefresh = Schema.Struct({
  mode: Schema.Literal("refresh"),
  first: InboxFirstPage,
  held: Schema.Struct(InboxHeldRows),
});

export type InboxRefresh = Schema.Schema.Type<typeof InboxRefresh>;

/** The reply to `rows`: the held rows that are still on the list, in the list's order. */
export const InboxRows = Schema.Struct({ mode: Schema.Literal("rows"), ...InboxHeldRows });

export type InboxRows = Schema.Schema.Type<typeof InboxRows>;

/**
 * The reply to `find`: the things that answer the selection, in the list's
 * order, with the offers they name. Whether more answered is not told.
 */
export const InboxFound = Schema.Struct({
  mode: Schema.Literal("find"),
  things: atMost(InboxThing, MAX_INBOX_PAGE),
  offerSets: InboxOfferSets,
});

export type InboxFound = Schema.Schema.Type<typeof InboxFound>;

/**
 * The reply to `arrivals`: the things that answer the selection and arrived
 * after the position asked, oldest arrival first, with the offers they name.
 * `more` is true when more arrived after the last of them.
 */
export const InboxArrivals = Schema.Struct({
  mode: Schema.Literal("arrivals"),
  things: atMost(InboxThing, MAX_INBOX_PAGE),
  offerSets: InboxOfferSets,
  more: Schema.Boolean,
});

export type InboxArrivals = Schema.Schema.Type<typeof InboxArrivals>;

/** The reply to `queryInbox`: the reply of the mode that was asked. */
export const InboxReply = Schema.Union([
  InboxFirstPage,
  InboxNextPage,
  InboxRefresh,
  InboxRows,
  InboxFound,
  InboxArrivals,
]);

export type InboxReply = Schema.Schema.Type<typeof InboxReply>;

/** The types a query field has. */
const InboxFieldType = Schema.Literals([
  "text",
  "person",
  "enum",
  "number",
  "money",
  "age",
  "bool",
]);

/** The most signal kinds one saved query reports in the outline. */
export const MAX_SAVED_QUERY_SIGNAL_KINDS = 8;

/**
 * The numbers the sidebar draws, in one small read that every screen holds.
 *
 * - `waiting` is how many things are in "Someone waits on me".
 * - `newestArrival` is the highest arrival sequence among them. It comes from
 *   a durable counter the writer raises, never from a time, and the counter
 *   never goes backwards, even after pruning. Opaque and ordered: a client
 *   compares it with the value it stored, and never displays it.
 */
export const InboxCounts = Schema.Struct({
  waiting: Schema.Int,
  newestArrival: Schema.Int,
});

/**
 * What the Inbox's rail draws, in one read that only the Inbox screen makes.
 * Counts are of distinct things, never of rows. The controller reads the
 * user's own `inbox.pins` and `inbox.browseFolded`, so the reply holds exactly
 * what the rail draws. It names accounts, so it needs `connection.query`.
 */
export const InboxOutline = Schema.Struct({
  /** Every saved query, the core's first and then the plugins', with its count. */
  savedQueries: atMost(
    Schema.Struct({
      id: bounded(1, MAX_SAVED_QUERY_ID_LENGTH),
      name: bounded(1, 40),
      order: InboxOrder,
      /** The plugin that declared it. Absent for a core query. */
      source: Schema.optionalKey(PluginId),
      /**
       * The qualified signal kinds the query's `signal is` clause names, at
       * most 8. Empty when it has none. The Inbox pane unfolds the ask of one
       * of these first.
       */
      signalKinds: atMost(SignalKind, MAX_SAVED_QUERY_SIGNAL_KINDS),
      count: Schema.Int,
    }),
    MAX_INBOX_RAIL_ROWS,
  ),
  /**
   * Browse: one entry per source that holds things. `accounts` are listed when
   * more than one account holds things. `facets` come only for a source that
   * is not folded, and list known values that hold nothing with count 0.
   */
  sources: atMost(
    Schema.Struct({
      source: PluginId,
      count: Schema.Int,
      folded: Schema.Boolean,
      accounts: atMost(
        Schema.Struct({
          connectionId: Id,
          label: bounded(1, MAX_CONNECTION_LABEL_LENGTH),
          count: Schema.Int,
        }),
        MAX_INBOX_RAIL_ROWS,
      ),
      facets: Schema.optionalKey(atMost(InboxFacet, MAX_INBOX_RAIL_ROWS)),
    }),
    MAX_INBOX_RAIL_ROWS,
  ),
  /** Each pin with its current label and count. A value that no longer exists keeps its stored text as label, with count 0. */
  pins: atMost(
    Schema.Struct({
      ...InboxBrowseValue.fields,
      label: bounded(1, 512),
      count: Schema.Int,
    }),
    MAX_INBOX_RAIL_ROWS,
  ),
  /** The query fields: one per source and key, and the core's own with no `source`. */
  fields: atMost(
    Schema.Struct({
      key: bounded(1, 64),
      label: bounded(1, 40),
      type: InboxFieldType,
      source: Schema.optionalKey(PluginId),
      /** The values of an `enum` field, with their labels. */
      values: Schema.optionalKey(
        atMost(Schema.Struct({ value: bounded(1, 64), label: bounded(1, 64) }), 64),
      ),
      /** The currency of a `money` field. */
      currency: Schema.optionalKey(bounded(3, 3)),
    }),
    MAX_INBOX_RAIL_ROWS * 16,
  ),
  /**
   * The sources that cannot be read now. `updatedAt` is when a failing
   * Connection of the source was last changed, which is the latest sign of
   * the failure the controller keeps. It is not when the failure began.
   */
  failing: atMost(Schema.Struct({ source: PluginId, updatedAt: Timestamp }), MAX_INBOX_RAIL_ROWS),
});

export type InboxCounts = Schema.Schema.Type<typeof InboxCounts>;

export type InboxOutline = Schema.Schema.Type<typeof InboxOutline>;

/**
 * The input of `suggestInboxValues`: the values of the field `key` among the
 * things of the list `list` (before any search), whose text starts with
 * `prefix` without regard to case. `source` and `connectionId` limit it to one
 * source or one account.
 */
export const InboxValueQuery = Schema.Struct({
  list: InboxList,
  key: bounded(1, 64),
  prefix: bounded(0, 100),
  source: Schema.optionalKey(PluginId),
  connectionId: Schema.optionalKey(Id),
});

export type InboxValueQuery = Schema.Schema.Type<typeof InboxValueQuery>;

/** What `suggestInboxValues` returns: at most `MAX_INBOX_SUGGESTIONS` values, most common first. */
export const InboxValues = Schema.Struct({
  values: atMost(
    Schema.Struct({
      value: bounded(1, MAX_ENTITY_FIELD_TEXT_LENGTH),
      label: bounded(1, 512),
      count: Schema.Int,
      source: PluginId,
    }),
    MAX_INBOX_SUGGESTIONS,
  ),
});

export type InboxValues = Schema.Schema.Type<typeof InboxValues>;

/** The input of `dismiss` and `restore`: the things to move, all or none. */
export const InboxMove = Schema.Struct({
  ids: atMost(Id, MAX_INBOX_MOVED_THINGS).check(Schema.isMinLength(1)),
});

export type InboxMove = Schema.Schema.Type<typeof InboxMove>;

/**
 * What a screen the user is looking at shows: one External Entity, one Task
 * or one Thread, by its id. A Task may be finished and a Thread archived.
 */
export const AttentionTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("entity"), id: Id }),
  Schema.Struct({ kind: Schema.Literal("task"), id: Id }),
  Schema.Struct({ kind: Schema.Literal("thread"), id: Id }),
]);

export type AttentionTarget = Schema.Schema.Type<typeof AttentionTarget>;

/** The input of `reportAttention`. */
export const EntityAttentionInput = Schema.Struct({ target: AttentionTarget });

export type EntityAttentionInput = Schema.Schema.Type<typeof EntityAttentionInput>;

/**
 * How often a client reports attention again while the screen stays in view,
 * in milliseconds. The controller reads a thing again at most every 30
 * seconds, so a report every 45 seconds keeps it fresh without waste.
 */
export const ATTENTION_RENEW_INTERVAL_MS = 45_000;

/** The input of `matchProject`: the things the user is about to start a thread on. */
export const EntityProjectMatchInput = Schema.Struct({
  ids: atMost(Id, MAX_THREAD_THINGS).check(Schema.isMinLength(1)),
});

export type EntityProjectMatchInput = Schema.Schema.Type<typeof EntityProjectMatchInput>;

/**
 * A thing named as evidence: its id, the identifier its Inbox row shows, and
 * its title. The title is left out when no Connection can read the record, as
 * the title of another record always is (spec 20 section 1.3).
 */
export const EvidenceEntity = Schema.Struct({
  id: Id,
  identifier: Schema.optionalKey(bounded(1, 64)),
  title: Schema.optionalKey(bounded(1, 512)),
});

export type EvidenceEntity = Schema.Schema.Type<typeof EvidenceEntity>;

/**
 * What `matchProject` finds. `matched` names the Project, the Resource whose
 * canonical remote matched, the selected `thing` the evidence is about, and,
 * when the repository is a linked thing's, that `via` thing one link away.
 * `none` means nothing points at a repository of a Project that is not
 * deleted. `ambiguous` means the evidence points at more than one Project.
 */
export const ProjectMatch = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("matched"),
    projectId: Id,
    resourceId: Id,
    thing: EvidenceEntity,
    via: Schema.optionalKey(EvidenceEntity),
  }),
  Schema.Struct({ kind: Schema.Literal("none") }),
  Schema.Struct({ kind: Schema.Literal("ambiguous") }),
]);

export type ProjectMatch = Schema.Schema.Type<typeof ProjectMatch>;

/**
 * What `read` returns: one full record of a work kind. `kindAvailable` is
 * false when the catalog no longer has an active kind: the card draws, its
 * actions are off, and it shows why.
 */
export const ExternalEntityDetail = Schema.Struct({
  ...entityFields,
  kindAvailable: Schema.Boolean,
  /**
   * The fields the thing's kind declares that have a value, in declaration
   * order. Empty when the kind's plugin is not active.
   */
  fields: atMost(EntityFieldValue, MAX_ENTITY_KIND_FIELDS),
  /** The card face of the thing's kind, or null for the generic card (no face declared, or its plugin is not active). */
  face: Schema.NullOr(CardFace),
  /**
   * The records above this one and the targets of its links and hints, each
   * once. Its bound is the most ancestors plus the most links and hints, so no
   * record the entity reaches is left out.
   */
  places: atMost(EntityPlace, MAX_ENTITY_ANCESTORS + MAX_ENTITY_LINKS + MAX_ENTITY_HINTS),
  edges: atMost(EntityEdge, MAX_GRAPH_EDGES),
  links: atMost(EntityLink, MAX_ENTITY_LINKS),
  hints: atMost(EntityHint, MAX_ENTITY_HINTS),
  /** Claims the graph refused, such as a loop, with why. */
  conflicts: atMost(EntityConflict, MAX_ENTITY_LINKS),
  /**
   * The signals about this thing, in time order, oldest first. Open ones are
   * selected first, up to `MAX_ENTITY_SIGNALS`, and resolved ones fill the room
   * left.
   */
  signals: atMost(EntitySignalLine, MAX_ENTITY_SIGNALS),
  /** How many open signals the thing has. */
  openCount: Schema.Int,
  /** How many signals the thing has in all, open and resolved. */
  signalCount: Schema.Int,
  /** What changed at the source, in time order, oldest first. */
  timeline: atMost(EntityChange, MAX_ENTITY_TIMELINE),
  /** The records at the far end of this thing's links and hints that have no card of their own. */
  peers: atMost(EntityPeer, MAX_ENTITY_LINKS + MAX_ENTITY_HINTS),
  /**
   * The workflows this thing can be handed to, as `Inbox.offerSets` holds
   * them for a card: available ones first, then unavailable ones, each by
   * name, cut to the first `MAX_ENTITY_OFFERS`. A presentation list: the
   * handoff checks its workflow itself.
   */
  offers: atMost(WorkflowOffer, MAX_ENTITY_OFFERS),
  /**
   * The Connections that can act on this thing, oldest first, cut to the
   * first `MAX_ACTING_CONNECTIONS`. The first is the default. A presentation
   * list: the handoff checks the account it uses itself.
   */
  actingConnections: atMost(ActingConnection, MAX_ACTING_CONNECTIONS),
});

export type ExternalEntityDetail = Schema.Schema.Type<typeof ExternalEntityDetail>;

/** The most blocks one read of an entity's blocks returns. */
export const MAX_ENTITY_BLOCKS = 8;

/** What `externalEntity.readBlocks` returns: the blocks the Inbox pane draws, in order. */
export const EntityBlocks = Schema.Struct({
  blocks: atMost(Block, MAX_ENTITY_BLOCKS),
});

export type EntityBlocks = Schema.Schema.Type<typeof EntityBlocks>;

/** The query of `externalEntity.readChanges`: the page to read, the first when `cursor` is left out. */
export const EntityChangesQuery = Schema.Struct({
  cursor: Schema.optionalKey(bounded(1, MAX_CHANGES_CURSOR_LENGTH)),
});

export type EntityChangesQuery = Schema.Schema.Type<typeof EntityChangesQuery>;

/**
 * What `externalEntity.readChanges` returns: one page of a change's files,
 * read from its source, such as a pull request's.
 *
 * - `base` and `head` are the commits the change compares, and `additions`
 *   and `deletions` count the whole change. Every page carries them, so a
 *   client that sees `head` move between two pages reads again from the
 *   first.
 * - `files` holds at most 100, each with a complete unified patch, or with
 *   `patch: null` and `patchOmitted` (`binary`, or `tooLarge` when the
 *   source sent none or it is over 1 MiB of UTF-8).
 * - `nextCursor` names the next page and is absent on the last.
 * - `truncated` is true only on the last page, when the source stopped
 *   listing before the change's end (GitHub lists at most 3,000 files).
 */
export const EntityChanges = Schema.Struct({
  base: CommitSha,
  head: CommitSha,
  additions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  deletions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  files: atMost(FileDiff, MAX_CHANGED_FILES_PER_PAGE),
  nextCursor: Schema.optionalKey(bounded(1, MAX_CHANGES_CURSOR_LENGTH)),
  truncated: Schema.Boolean,
});

export type EntityChanges = Schema.Schema.Type<typeof EntityChanges>;

/**
 * The most bytes of UTF-8 a review thread's `diffHunk`, and one of its
 * comments' `body`, hold. The controller cuts a longer one at a character
 * boundary, with `…` where it cut.
 */
export const MAX_REVIEW_THREAD_TEXT_BYTES = 64 * 1024;

/** A text of a review thread. Bytes of UTF-8 are never fewer than UTF-16 units, so this bound holds. */
const ReviewThreadText = Schema.String.check(Schema.isMaxLength(MAX_REVIEW_THREAD_TEXT_BYTES));

/** One comment of a review thread, written at the source by `author`. */
export const ReviewThreadComment = Schema.Struct({
  author: EntityPerson,
  body: ReviewThreadText,
  createdAt: Timestamp,
  url: HttpUrl,
});

export type ReviewThreadComment = Schema.Schema.Type<typeof ReviewThreadComment>;

/** A line of a diff, numbered from 1, or null when there is none. */
const LineNumberOrNull = Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)));

/**
 * One review thread of a change, written at its source: comments on lines of
 * one file. `side` is `old` for the file before the change and `new` for
 * after it. `line` is the last line it is about, numbered on `side`, and
 * null when the source marks it outdated or it is about the whole file;
 * `originalLine` is the line it was written on. `startLine` is the first
 * line of a thread about several lines, numbered as `line` is, or as
 * `originalLine` is when `line` is null.
 * `diffHunk` is the hunk the first comment was written on, from its header
 * to the commented line; a long one keeps its end. `comments` are oldest
 * first, 1 to 20.
 */
export const ReviewThread = Schema.Struct({
  id: bounded(1, 256),
  path: DiffPath,
  side: Schema.Literals(["old", "new"]),
  startLine: LineNumberOrNull,
  line: LineNumberOrNull,
  originalLine: LineNumberOrNull,
  resolved: Schema.Boolean,
  outdated: Schema.Boolean,
  diffHunk: ReviewThreadText,
  comments: Schema.Array(ReviewThreadComment).check(
    Schema.isBetweenLength(1, MAX_REVIEW_THREAD_COMMENTS),
  ),
});

export type ReviewThread = Schema.Schema.Type<typeof ReviewThread>;

/**
 * What `externalEntity.readReviewThreads` returns: the newest review threads
 * of a change, at most 100, the open ones first, then the resolved ones,
 * newest first in each. `truncated` is true when the source holds more, or
 * the reply was cut to fit 4 MiB.
 */
export const EntityReviewThreads = Schema.Struct({
  threads: atMost(ReviewThread, MAX_REVIEW_THREADS),
  truncated: Schema.Boolean,
});

export type EntityReviewThreads = Schema.Schema.Type<typeof EntityReviewThreads>;

/** What `takeOn` returns: the active Task, and whether this call made it. */
export const EntityTakeOnResult = Schema.Struct({ taskId: Id, created: Schema.Boolean });

export type EntityTakeOnResult = Schema.Schema.Type<typeof EntityTakeOnResult>;

/**
 * What `undoTakeOn` takes besides the entity's id. The Task is named, so the
 * undo can only delete the Task that the Take or the Add created.
 */
export const EntityUndoTakeOnInput = Schema.Struct({ taskId: Id });

export type EntityUndoTakeOnInput = Schema.Schema.Type<typeof EntityUndoTakeOnInput>;

/**
 * What `undoTakeOn` returns. `undone` is false when the Task is no longer
 * untouched since it was created (a Thread, a run, another link or an edit
 * appeared), or is not live. Then nothing changed, and `reason`
 * says why in a sentence the undo line shows.
 */
export const EntityUndoTakeOnResult = Schema.Struct({
  undone: Schema.Boolean,
  reason: Schema.optionalKey(bounded(1, 200)),
});

export type EntityUndoTakeOnResult = Schema.Schema.Type<typeof EntityUndoTakeOnResult>;

/**
 * The input of `takeOnTogether`: the things to take on as one piece of work,
 * and the title of the Task when one is made. The client puts the thing that
 * names the group first, because the new Task takes its stage and its Project
 * from the first thing.
 */
export const EntityTakeOnTogetherInput = Schema.Struct({
  ids: atMost(Id, MAX_INBOX_MOVED_THINGS).check(Schema.isMinLength(2)),
  title: bounded(1, MAX_TASK_TITLE_LENGTH),
});

export type EntityTakeOnTogetherInput = Schema.Schema.Type<typeof EntityTakeOnTogetherInput>;

/**
 * What `takeOnTogether` returns: the one Task that now holds all the things,
 * whether this call made it, and the record of what the call wrote:
 *
 * - `recordId`: pass it to `undoTakeOnTogether` to take the call back. The
 *   controller keeps the record, so nothing else needs to be remembered.
 * - `added`: how many things it linked to the Task. When it joined an
 *   existing Task, this leaves out the things the Task already linked.
 * - `taken`: how many links it marked as taken on by the user. It counts
 *   `added` and every thing the Task already linked that was not taken yet.
 *
 * A call that wrote nothing (`created` false, `added` and `taken` 0) still
 * has a record, and its undo changes nothing.
 */
export const EntityTakeOnTogetherResult = Schema.Struct({
  taskId: Id,
  created: Schema.Boolean,
  recordId: Id,
  added: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_INBOX_MOVED_THINGS })),
  taken: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_INBOX_MOVED_THINGS })),
});

export type EntityTakeOnTogetherResult = Schema.Schema.Type<typeof EntityTakeOnTogetherResult>;

/** The input of `undoTakeOnTogether`: the record of the `takeOnTogether` call to take back. */
export const EntityUndoTakeOnTogetherInput = Schema.Struct({ recordId: Id });

export type EntityUndoTakeOnTogetherInput = Schema.Schema.Type<
  typeof EntityUndoTakeOnTogetherInput
>;

/**
 * The input of `handOff`, beside the entity's id in the path: the workflow to
 * hand the thing to, and the account that acts. Without `connectionId` the
 * first of the thing's acting Connections acts.
 */
export const EntityHandOffInput = Schema.Struct({
  workflowId: Id,
  connectionId: Schema.optionalKey(Id),
});

export type EntityHandOffInput = Schema.Schema.Type<typeof EntityHandOffInput>;

/** What `handOff` returns: the run it started, and the Task that run works on (new or continued). */
export const EntityHandOffResult = Schema.Struct({ ...RunStarted.fields, taskId: Id });

export type EntityHandOffResult = Schema.Schema.Type<typeof EntityHandOffResult>;

/**
 * What `undoHandOff` returns. A repeat of the call returns the first answer
 * again. The undo line never claims more than happened.
 *
 * - `undone`: nothing had started, so the run is cancelled and the Task is
 *   deleted or back at its earlier stage.
 * - `stopped`: the run was asked to stop, but it had gone too far to take
 *   back. The Task and its stage stay, and anything the run did stays.
 * - `too-late`: the run had already ended. Nothing changed.
 *
 * Signals the handoff ended stay ended in every case.
 */
export const HandOffUndo = Schema.Struct({
  outcome: Schema.Literals(["undone", "stopped", "too-late"]),
  /** True when a stop was asked for. It does not mean execution has stopped: the run's sessions report that. */
  stopRequested: Schema.Boolean,
  taskRemoved: Schema.Boolean,
  stageRestored: Schema.Boolean,
  failureRestored: Schema.Boolean,
  /** Why the Task or its stage stayed, in words for the undo line. */
  reason: Schema.optionalKey(Schema.String),
});

export type HandOffUndo = Schema.Schema.Type<typeof HandOffUndo>;

/**
 * The query of `search`.
 *
 * - `source` is a plugin id: the source the sheet's tab is on.
 * - `text` is words, an identifier, or one pasted URL. A URL that another
 *   plugin recognizes changes the source, and the reply says so.
 * - `scopeRef` narrows the search to one context of the source, such as one
 *   Linear team. A source that cannot search by that scope fails the call
 *   rather than searching wider.
 */
export const EntitySearchQuery = Schema.Struct({
  source: PluginId,
  text: bounded(1, MAX_SEARCH_TEXT_LENGTH),
  scopeRef: Schema.optionalKey(ExternalRef),
});

export type EntitySearchQuery = Schema.Schema.Type<typeof EntitySearchQuery>;

/**
 * What Hercule holds of a search result.
 *
 * - `new`: no record. Adding it creates the entity and follows it.
 * - `known`: a record, and no live Task.
 * - `on-work`: a live Task has it. The result names it in `taskId`.
 */
export const EntitySearchStanding = Schema.Literals(["new", "known", "on-work"]);

export type EntitySearchStanding = Schema.Schema.Type<typeof EntitySearchStanding>;

/**
 * One search result, as the source answered live. Nothing of it is stored by
 * the search. A link to something no Connection can read has no `title`,
 * `identifier` or `url`, because none was read.
 */
export const EntitySearchResult = Schema.Struct({
  ref: ExternalRef,
  kind: Schema.String,
  noun: bounded(1, 40),
  identifier: Schema.optionalKey(bounded(1, 64)),
  title: Schema.optionalKey(bounded(1, 512)),
  url: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(EntityStatus),
  /** Where it sits, in words, such as "Pricing rules". */
  location: Schema.optionalKey(bounded(1, 200)),
  standing: EntitySearchStanding,
  /** The active Task, when `standing` is `on-work`. */
  taskId: Schema.optionalKey(Id),
});

export type EntitySearchResult = Schema.Schema.Type<typeof EntitySearchResult>;

/**
 * The outcomes of a search:
 *
 * - `results`: one or more things found.
 * - `no-match`: the source answered and nothing matched.
 * - `inaccessible`, `not-found`, `unknown`: a link or identifier was resolved
 *   and the source could say that much. `unknown` is what a source that
 *   cannot tell a missing thing from a forbidden one answers, as GitHub does.
 * - `ambiguous`: an identifier named different things in different
 *   workspaces. It stays unresolved.
 * - `incomplete`: a Connection failed or was skipped, so the answer may be
 *   short.
 * - `unknown-link`: a URL that no plugin recognizes.
 * - `source-unavailable`: the source has no eligible Connection, or its
 *   plugin is not active.
 */
export const ENTITY_SEARCH_OUTCOMES = [
  "results",
  "no-match",
  "inaccessible",
  "not-found",
  "unknown",
  "ambiguous",
  "incomplete",
  "unknown-link",
  "source-unavailable",
] as const;

/** What `search` returns. */
export const EntitySearchReply = Schema.Struct({
  /** The source that was read. It differs from the query's when a pasted link belongs to another plugin. */
  source: PluginId,
  outcome: Schema.Literals(ENTITY_SEARCH_OUTCOMES),
  results: atMost(EntitySearchResult, MAX_ENTITY_SEARCH_RESULTS),
  /** True when a Connection failed, or eligible ones were left out by the limit, so the list may be short. */
  incomplete: Schema.Boolean,
  /** Plugins that can read links, for "a link from elsewhere". */
  linkSources: Schema.Array(PluginId),
});

export type EntitySearchReply = Schema.Schema.Type<typeof EntitySearchReply>;

/** The query of `listSuggestions`: the context to list under, when the sheet has one chosen. */
export const EntitySuggestionsQuery = Schema.Struct({
  contextRef: Schema.optionalKey(ExternalRef),
});

export type EntitySuggestionsQuery = Schema.Schema.Type<typeof EntitySuggestionsQuery>;

/**
 * One thing the sheet lists before the user types: it concerns the user and
 * has no live Task. A thing in two contexts is listed once, and `alsoIn`
 * names the other contexts, whose records are in the reply's `places`.
 */
export const EntitySuggestion = Schema.Struct({
  ref: ExternalRef,
  kind: Schema.String,
  noun: bounded(1, 40),
  identifier: bounded(1, 64),
  title: bounded(1, 512),
  url: Schema.String,
  status: Schema.optionalKey(EntityStatus),
  /** The contexts besides the chosen one that hold it ("Also in Pricing rules"). */
  alsoIn: atMost(ExternalRef, MAX_SUGGESTION_CONTEXTS),
});

export type EntitySuggestion = Schema.Schema.Type<typeof EntitySuggestion>;

/**
 * What `listSuggestions` returns. Context records are never listed as
 * suggestions, and choosing a context never creates Tasks for its children.
 */
export const EntitySuggestions = Schema.Struct({
  suggestions: atMost(EntitySuggestion, MAX_ENTITY_SUGGESTIONS),
  /** The contexts named by `alsoIn`, each once. */
  places: atMost(EntityPlace, MAX_ENTITY_SUGGESTIONS * MAX_SUGGESTION_CONTEXTS),
  /** True when more things qualify than `MAX_ENTITY_SUGGESTIONS`. */
  truncated: Schema.Boolean,
});

export type EntitySuggestions = Schema.Schema.Type<typeof EntitySuggestions>;

/** The input of `addToWork`: the thing, and the Project for its Task when the user picked one. */
export const EntityAddToWorkInput = Schema.Struct({
  ref: ExternalRef,
  projectId: Schema.optionalKey(Id),
});

export type EntityAddToWorkInput = Schema.Schema.Type<typeof EntityAddToWorkInput>;

/**
 * What `addToWork` returns.
 *
 * - `id` is the entity's id, created when the thing was new to Hercule. Absent
 *   when the Task links the ref but Hercule holds no record of it.
 * - `taskId` is the active Task, and `created` says whether this call made it.
 * - `stage` is the stage that Task is at.
 * - `followed` is true when the thing has no concern of its own, so the Task
 *   makes Hercule follow it.
 */
export const EntityAddToWorkResult = Schema.Struct({
  id: Schema.optionalKey(Id),
  taskId: Id,
  created: Schema.Boolean,
  stage: TaskStage,
  followed: Schema.Boolean,
});

export type EntityAddToWorkResult = Schema.Schema.Type<typeof EntityAddToWorkResult>;

/**
 * The input of `link` and `unlink`: one thing, and the things to link it to
 * or to unlink it from, so a group is one call. At least one and at most
 * `MAX_INBOX_MOVED_THINGS` targets, each once, none the same as `fromRef`.
 */
export const EntityLinkInput = Schema.Struct({
  fromRef: ExternalRef,
  toRefs: atMost(ExternalRef, MAX_INBOX_MOVED_THINGS).check(Schema.isMinLength(1)),
});

export type EntityLinkInput = Schema.Schema.Type<typeof EntityLinkInput>;

/**
 * The input of `unlink`: that of `link`, and `undoesLink`, true when the call
 * undoes the user's `link` for the targets in its `created`. Then the user's
 * own claim is taken back and an agent's claim stays current, whichever was
 * made first: undoing a link is not "Not related". A target with no claim of
 * the user's had its agent claim restored by that link, and it is refused
 * again. A session takes back agent claims either way.
 */
export const EntityUnlinkInput = Schema.Struct({
  ...EntityLinkInput.fields,
  undoesLink: Schema.optionalKey(Schema.Boolean),
});

export type EntityUnlinkInput = Schema.Schema.Type<typeof EntityUnlinkInput>;

/**
 * What `link` returns. `created` lists the targets whose claim this call
 * wrote, in the order of `toRefs`. A target the caller had already linked to
 * `fromRef`, in either direction, is left out: nothing changed for it. A
 * caller that wants to undo the call unlinks only the targets in `created`.
 * When the user links a pair they called "Not related" after an agent linked
 * it, the agent's claim is restored rather than a claim of the user's written,
 * and the target is in `created`.
 *
 * `refused` lists, for a session, the targets the user called "Not related"
 * to `fromRef` after an agent linked them. An agent never links such a pair
 * again, so nothing was written for them. It is absent when there are none,
 * so it is always absent for the user, and a client still reads the answer
 * of a controller from before agents could link.
 */
export const EntityLinkResult = Schema.Struct({
  created: atMost(ExternalRef, MAX_INBOX_MOVED_THINGS),
  refused: Schema.optionalKey(atMost(ExternalRef, MAX_INBOX_MOVED_THINGS)),
});

export type EntityLinkResult = Schema.Schema.Type<typeof EntityLinkResult>;

/**
 * What `unlink` returns for one target. `removed` is false when the caller
 * had no claim it may take back between the two: the user takes back their
 * own claims and every agent's, a session only an agent's. `remaining` is the
 * firmest claim still joining them, when one is left.
 */
export const EntityUnlinkedPair = Schema.Struct({
  toRef: ExternalRef,
  removed: Schema.Boolean,
  remaining: Schema.optionalKey(Schema.Literals(["source", "person", "agent", "text"])),
});

export type EntityUnlinkedPair = Schema.Schema.Type<typeof EntityUnlinkedPair>;

/** What `unlink` returns: one entry per target of the input, in its order. */
export const EntityUnlinkResult = Schema.Struct({
  results: atMost(EntityUnlinkedPair, MAX_INBOX_MOVED_THINGS),
});

export type EntityUnlinkResult = Schema.Schema.Type<typeof EntityUnlinkResult>;

/**
 * The External Entity operations: read the Inbox and its counts, read one
 * entity, take one on as a Task, dismiss and restore things, and the three
 * that let the user add a thing to Work: search the source, list suggestions,
 * and add.
 */
export const externalEntity = HttpApiGroup.make("externalEntity")
  .add(
    /**
     * Reads an Inbox list in one of five modes (see `InboxQuery`): the first
     * page with the total and the facets of the whole result, the page after a
     * cursor, a refresh (the first page and the held things beyond it, in one
     * snapshot), the held things alone, or the things that answer the search
     * and nothing else. A page holds at most 200 things in the list's order.
     * The reply carries the mode it answers.
     */
    // A POST that reads and stores nothing, as `workflow.validate` is: the
    // query is a nested value (a list, an array of clauses) that a flat query
    // string cannot carry. Static paths beside `/external-entities/:id`: the
    // router prefers them, and "inbox", "search" and "suggestions" are not ids.
    HttpApiEndpoint.post("queryInbox", "/external-entities/inbox/query", {
      payload: InboxQuery,
      success: InboxReply,
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    /** Returns the Inbox's counts alone, for the sidebar, which reads them on every screen. */
    HttpApiEndpoint.get("countInbox", "/external-entities/inbox/count", {
      success: InboxCounts,
      error: [Unauthenticated, Forbidden, Internal],
    }),
    /**
     * Returns what the Inbox's rail draws: every saved query with its count,
     * the sources, accounts and facet values, the pins, the query fields and
     * the sources that cannot be read. Only the Inbox screen reads it.
     */
    HttpApiEndpoint.get("readInboxOutline", "/external-entities/inbox/outline", {
      success: InboxOutline,
      error: [Unauthenticated, Forbidden, Internal],
    }),
    /**
     * Returns the values of one field among the things of a list, for the
     * search's suggestions. A POST that reads and stores nothing, for the
     * reason `queryInbox` is one.
     */
    HttpApiEndpoint.post("suggestInboxValues", "/external-entities/inbox/values", {
      payload: InboxValueQuery,
      success: InboxValues,
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    /**
     * Finds the Project a set of things points at: the evidence behind the
     * default Project of the start-thread dialog. A POST that reads and stores
     * nothing, for the reason `queryInbox` is one. Fails `NotFound`, naming the
     * ids, for an unknown id.
     */
    HttpApiEndpoint.post("matchProject", "/external-entities/match-project", {
      payload: EntityProjectMatchInput,
      success: ProjectMatch,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    /**
     * Returns the group of one thing among the things on the Inbox, in full:
     * its members and the links between them. Fails with `NotFound` when the
     * thing is not on the Inbox. A POST that reads and stores nothing, for the
     * reason `queryInbox` is one: the ref is not an id, and is read from a body.
     */
    HttpApiEndpoint.post("readInboxGroup", "/external-entities/inbox/group", {
      payload: InboxGroupQuery,
      success: InboxGroupDetail,
      error: [Unauthenticated, Forbidden, NotFound, Internal],
    }),
    /**
     * Returns the small card of each thing of `ids`, in the order asked, for
     * the cards a message draws: see `EntityCards`. Reads stored rows only, in
     * a fixed number of statements however many ids there are. An id that names
     * nothing is left out of the reply, not an error. A POST that reads and
     * stores nothing, for the reason `queryInbox` is one: the ids are a list,
     * which a flat query string cannot carry.
     */
    HttpApiEndpoint.post("readCards", "/external-entities/cards", {
      payload: EntityCardsQuery,
      success: EntityCards,
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    /**
     * Returns the full work records the Task links, for a thread's card: see
     * `TaskLinkedEntities`. Reads stored rows only, never a source. Fails
     * `NotFound` for an unknown Task.
     */
    HttpApiEndpoint.get("listForTask", "/tasks/:taskId/external-entities", {
      params: { taskId: Id },
      success: TaskLinkedEntities,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.get("search", "/external-entities/search", {
      query: EntitySearchQuery,
      success: EntitySearchReply,
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
    HttpApiEndpoint.get("listSuggestions", "/external-entities/suggestions", {
      query: EntitySuggestionsQuery,
      success: EntitySuggestions,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    /**
     * Returns the entity of the id. Only a full record of a work kind can be
     * read: a partial record, or a record of a kind with no card (a place),
     * fails with `NotFound`. Places travel as `EntityPlace` by ref in other
     * replies.
     */
    HttpApiEndpoint.get("read", "/external-entities/:id", {
      params: { id: Id },
      success: ExternalEntityDetail,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    /**
     * Reads, from the source, the blocks the Inbox pane draws for the entity,
     * at most 8, in order. They are read when asked and never stored. A plugin
     * that offers none answers an empty list. Fails `NotFound` for an unknown
     * id, and `InvalidState` with the reason `source-unreadable` when the
     * source could not be read or answered something the contract does not
     * accept.
     */
    HttpApiEndpoint.get("readBlocks", "/external-entities/:id/blocks", {
      params: { id: Id },
      success: EntityBlocks,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    /**
     * Reads, from the source, one page of the files of a change, such as a
     * pull request, with their patches: see `EntityChanges`. Read when asked
     * and never stored. Fails `NotFound` for an unknown id, a partial record
     * or a place, and `InvalidState` with the reason `no-change-review` for a
     * thing whose kind is no change to review, `rate-limited` when the source
     * asked to wait, or `source-unreadable` when the source could not be read
     * or answered something the contract does not accept.
     */
    HttpApiEndpoint.get("readChanges", "/external-entities/:id/changes", {
      params: { id: Id },
      query: EntityChangesQuery,
      success: EntityChanges,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    /**
     * Reads, from the source, the review threads of a change: see
     * `EntityReviewThreads`. Read when asked and never stored. Fails as
     * `readChanges` fails.
     */
    HttpApiEndpoint.get("readReviewThreads", "/external-entities/:id/review-threads", {
      params: { id: Id },
      success: EntityReviewThreads,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    /**
     * Returns the entity's active Task, or makes one. Fails `NotFound` for an
     * unknown id and `InvalidState` for a kind that cannot be taken on or a
     * thing that could not be read. Fails `Conflict` when the entity changed
     * while the Task was being made and the call should be repeated.
     */
    HttpApiEndpoint.post("takeOn", "/external-entities/:id/take-on", {
      params: { id: Id },
      success: EntityTakeOnResult,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Conflict, Internal],
    }),
    HttpApiEndpoint.post("undoTakeOn", "/external-entities/:id/take-on/undo", {
      params: { id: Id },
      payload: EntityUndoTakeOnInput,
      success: EntityUndoTakeOnResult,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    /**
     * Takes several things on as one piece of work. None of them has an
     * active Task: one Task is made, linked to all of them, with the given
     * title, and the stage and Project of the first thing. All of them
     * already on the same Task: the others are linked to it. They are all
     * marked as taken on by the user. Things on two or more different Tasks
     * fail `InvalidState`, naming the Tasks, as does a place or a thing that
     * could not be read. Fails `NotFound` for an unknown id, and `Conflict`
     * when a thing changed while the Task was being made and the call should
     * be repeated. User only. Nothing is written on the sources.
     */
    HttpApiEndpoint.post("takeOnTogether", "/external-entities/take-on", {
      payload: EntityTakeOnTogetherInput,
      success: EntityTakeOnTogetherResult,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Conflict, Internal],
    }),
    /**
     * Takes back the `takeOnTogether` call that wrote the record, as far as
     * is safe. A Task the call made is deleted only when nothing was added to
     * it since, as for `undoTakeOn`. A Task the call joined loses the links
     * the call added and the taken mark it set on links that already
     * existed, each only while the link still holds the time the record has.
     * Otherwise nothing changes and `reason` says why. Once it succeeded, a
     * repeat returns `{ undone: true }` and changes nothing. Fails `NotFound`
     * for a record id the controller does not hold. User only.
     */
    HttpApiEndpoint.post("undoTakeOnTogether", "/external-entities/take-on/undo", {
      payload: EntityUndoTakeOnTogetherInput,
      success: EntityUndoTakeOnResult,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    /**
     * Hands the thing to a workflow: starts a run on the thing's active Task
     * (new or continued) and ends the open signals of the kinds the workflow
     * answers. Returns the run and the Task. Only the user hands off. Fails
     * `NotFound` for an unknown entity or workflow, and `InvalidState` when
     * the workflow is not available on the thing, the same workflow already
     * works on its Task, or a reply to one of the signals is still running.
     */
    HttpApiEndpoint.post("handOff", "/external-entities/:id/hand-off", {
      params: { id: Id },
      payload: EntityHandOffInput,
      success: EntityHandOffResult,
      error: [
        Unauthenticated,
        Forbidden,
        Validation,
        NotFound,
        InvalidState,
        CapExceeded,
        Conflict,
        Internal,
      ],
    }),
    /**
     * Takes back a handoff as far as is safe: cancels its run, and deletes
     * the Task or restores its stage only when nothing had started and
     * nothing has changed the Task since. Only the user undoes. Fails
     * `NotFound` when the run is not a handoff of an entity.
     */
    // A static first segment: `/external-entities/:id/hand-off` and the other
    // `:id` routes end in a word that is not `undo`, so the router never takes
    // this path for one of them, and "handoffs" is not an id.
    HttpApiEndpoint.post("undoHandOff", "/external-entities/handoffs/:runId/undo", {
      params: { runId: Id },
      success: HandOffUndo,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    /**
     * Takes things off the Inbox, all or none, in one transaction. `restore`
     * brings them back, and so does a new ask on a thing after the dismissal.
     * Fails `NotFound` when an id is unknown, and then none is dismissed.
     */
    // Static paths: "dismiss" and "restore" are not ids.
    HttpApiEndpoint.post("dismiss", "/external-entities/dismiss", {
      payload: InboxMove,
      success: Schema.Struct({}),
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    HttpApiEndpoint.post("restore", "/external-entities/restore", {
      payload: InboxMove,
      success: Schema.Struct({}),
      error: [Unauthenticated, Forbidden, Validation, NotFound, Internal],
    }),
    // The same errors as `takeOn`, and `NotFound` also for an unknown Project.
    HttpApiEndpoint.post("addToWork", "/external-entities/add-to-work", {
      payload: EntityAddToWorkInput,
      success: EntityAddToWorkResult,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Conflict, Internal],
    }),
    /**
     * Links one thing to each of several, as the user's own claims
     * (`person`), in one transaction. A target may be a ref nobody has read
     * yet; it is read on the next refresh. The source is never told. Answers
     * the targets whose claim this call wrote. The whole input is checked
     * first, so one bad target (the thing itself, a repeated target, a ref
     * that is not a ref) fails `InvalidState`, and an unknown `fromRef`
     * fails `NotFound`, with nothing written. User only: a session cannot
     * link.
     */
    HttpApiEndpoint.post("link", "/external-entities/links", {
      payload: EntityLinkInput,
      success: EntityLinkResult,
      error: [Unauthenticated, Forbidden, Validation, NotFound, InvalidState, Internal],
    }),
    /**
     * Takes back the links between one thing and each of several, in either
     * direction, in one transaction, and says per target whether one was
     * removed and what is left. The user removes their own claims and calls
     * every agent's Not related, unless `undoesLink` says the call undoes a
     * link; a session with `entity.link` removes only agents' claims. A claim
     * a source made stays. A target given twice fails `InvalidState`.
     * The refs travel in a body because they hold `:`, `/` and `#`.
     */
    HttpApiEndpoint.post("unlink", "/external-entities/links/remove", {
      payload: EntityUnlinkInput,
      success: EntityUnlinkResult,
      error: [Unauthenticated, Forbidden, Validation, InvalidState, Internal],
    }),
    /**
     * Says the user is looking at a screen of one External Entity, Task or
     * Thread now. The controller reads the things on it again at their source
     * in the background, and the changes reach the screen live: the things
     * it links, and the pull requests of its Threads' branches. A finished
     * Task and an archived Thread are read too, which background polls skip.
     * A thing read less than 30 seconds ago is not read again. Answers at
     * once, before anything is read. An unknown id reads nothing and is not
     * an error. A client reports again every `ATTENTION_RENEW_INTERVAL_MS`
     * while the screen is in view, and stops when it is not. User only.
     */
    HttpApiEndpoint.post("reportAttention", "/external-entities/attention", {
      payload: EntityAttentionInput,
      success: Schema.Struct({}),
      error: [Unauthenticated, Forbidden, Validation, Internal],
    }),
  )
  .middleware(Authenticated);

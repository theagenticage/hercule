/**
 * The rows of External Entities and their observations, and the pure rules
 * that turn them into what the API returns: the access, freshness and
 * concerns of a thing, worked out from the observation of each Connection,
 * and the place a record draws as above the cards.
 *
 * Nothing here reads the database. The repository reads rows, and these
 * functions decide what they mean, so a card, a detail and a place agree.
 */
import type {
  EntityChange,
  EntityConcern,
  EntityPlace,
  EntityRecord,
  EntityStatus,
  TaskStage,
} from "@hercule/contract";
import { ENTITY_CONCERNS } from "@hercule/contract";
import type {
  CardFaceDeclaration,
  ConnectionStatus,
  QualifiedEntityFieldDeclaration,
} from "@hercule/plugin-host";
import { canConnectionPoll } from "../connections";
import { uuidToString } from "../db";
import type { EntityKindSource } from "./workflow-offers";

/**
 * The columns of an entity row that hold what the thing is, written by an
 * observation. A full observation sets all of them. A partial one sets only
 * the ones it carries.
 */
export const SHARED_COLUMNS = [
  "kind",
  "noun",
  "card",
  "home",
  "section",
  "pace",
  "patience",
  "caption",
  "completeness",
  "identifier",
  "title",
  "url",
  "status",
  "status_key",
  "lifecycle",
  "person",
  "owner",
  "facts",
  "repository",
  "reason",
  "concern_reasons",
  "reason_templates",
  "progress",
  "target_date",
  "waiting_since",
  "source_updated_at",
  "source_created_at",
  "source_revision",
] as const;

export type SharedColumn = (typeof SHARED_COLUMNS)[number];

/** The values of the shared columns. JSON columns hold text. */
export type SharedValues = { readonly [Column in SharedColumn]: string | number | null };

/**
 * The shared columns a card or a place shows. A change to `source_revision`
 * or `source_created_at` alone changes nothing on screen, so they are not here.
 */
export const VISIBLE_COLUMNS: ReadonlyArray<SharedColumn> = SHARED_COLUMNS.filter(
  (column) => column !== "source_revision" && column !== "source_created_at",
);

/** One row of `external_entities`. */
export interface EntityRow extends SharedValues {
  readonly id: Uint8Array;
  readonly ref: string;
  readonly concerned_since: string | null;
  readonly first_observed_at: string;
  readonly updated_at: string;
  readonly presented_by: Uint8Array | null;
  readonly dismissed_at: string | null;
  readonly dismissed_by: string | null;
  readonly arrival_sequence: number | null;
}

/** An entity row with whether its presenter can still keep it fresh, for the write path. */
export interface PresentedEntityRow extends EntityRow {
  readonly presenter_usable: number;
}

export type EntityAccess = "ok" | "inaccessible" | "deleted";

/**
 * One row of `external_entity_observations`, with the status and plugin of
 * its Connection and the time that Connection last read the kind completely.
 */
export interface ObservationRow {
  readonly ref: string;
  readonly connection_id: Uint8Array;
  readonly concerns: string;
  /** 1 when the latest inventory of this Connection lists the ref, whether or not it concerns the user. */
  readonly listed: number;
  readonly owned_by_you: number;
  readonly access: EntityAccess;
  readonly last_refreshed_at: string | null;
  readonly next_attempt_at: string | null;
  readonly attempt_count: number;
  readonly connection_status: ConnectionStatus;
  readonly plugin_id: string;
  readonly last_complete_at: string | null;
}

/** What decides whether a Connection can poll now. Plain data, passed in by the service. */
export interface EntityEnvironment {
  /** The one time of this operation, a normalized UTC ISO string. */
  readonly now: string;
  /** The plugins that are active in this process right now. */
  readonly activePluginIds: ReadonlyArray<string>;
  /**
   * The entity kinds of those plugins. A read uses them to name a linked
   * thing that has no record, by the `refPrefix` its ref starts with. Reads
   * that name no such thing do not need them; absent means none.
   */
  readonly activeEntityKinds?: ReadonlyArray<ActiveEntityKind>;
  /**
   * What the offers need of the plugin of each entity kind that is active
   * (see `listEntityKindSources`). Reads that build no offers do not need them;
   * absent means none, so no Connection acts on any thing.
   */
  readonly kindSources?: ReadonlyArray<EntityKindSource>;
}

/** What a read needs to know of an active entity kind: which refs it owns and what to call one. */
export interface ActiveEntityKind {
  /** The qualified kind, such as `acme-tracker/ticket`. */
  readonly kind: string;
  /** The singular noun, such as "Pull request". */
  readonly noun: string;
  readonly refPrefix: string;
  /** How long a thing of this kind lasts, from 0 to 3. Left out means 0. A group of linked things is named after its most lasting member. */
  readonly lasting?: number;
  /** The fields the kind declares, in display order. Left out when it declares none. */
  readonly fields?: ReadonlyArray<QualifiedEntityFieldDeclaration>;
  /** What the kind's card shows beyond the generic card. Left out for the generic card. */
  readonly face?: CardFaceDeclaration;
  /** Set when a thing of the kind is a change someone reviews, such as a pull request. */
  readonly changeReview?: true;
}

/** Builds the active kind of a plugin's declaration of an entity kind. */
export const buildActiveEntityKind = (declaration: {
  readonly word: string;
  readonly noun: string;
  readonly refPrefix: string;
  readonly lasting?: number;
  readonly fields?: ReadonlyArray<QualifiedEntityFieldDeclaration>;
  readonly face?: CardFaceDeclaration;
  readonly changeReview?: true;
}): ActiveEntityKind => ({
  kind: declaration.word,
  noun: declaration.noun,
  refPrefix: declaration.refPrefix,
  ...(declaration.lasting === undefined ? {} : { lasting: declaration.lasting }),
  ...(declaration.fields === undefined ? {} : { fields: declaration.fields }),
  ...(declaration.face === undefined ? {} : { face: declaration.face }),
  ...(declaration.changeReview === undefined ? {} : { changeReview: declaration.changeReview }),
});

/** Returns the active kind that owns `ref`, or undefined when no active kind's `refPrefix` starts it. */
export const findActiveKind = (
  kinds: ReadonlyArray<ActiveEntityKind> | undefined,
  ref: string,
): ActiveEntityKind | undefined => kinds?.find((entry) => ref.startsWith(entry.refPrefix));

/** Checks that the Connection of an observation can poll now. */
export const canPoll = (
  observation: ObservationRow,
  activePluginIds: ReadonlySet<string>,
): boolean =>
  canConnectionPoll(observation.connection_status, activePluginIds.has(observation.plugin_id));

/** Parses the concerns the Connection of one observation reports. */
export const parseConcerns = (observation: ObservationRow): ReadonlyArray<EntityConcern> =>
  JSON.parse(observation.concerns) as ReadonlyArray<EntityConcern>;

/**
 * Returns the concerns that any Connection reports, each once, in the order
 * of `ENTITY_CONCERNS`. This is the inventory's answer. `following` is not
 * here, because it comes from a live Task.
 */
export const unionConcerns = (
  observations: ReadonlyArray<ObservationRow>,
): ReadonlyArray<EntityConcern> => {
  const reported = new Set(observations.flatMap(parseConcerns));
  return ENTITY_CONCERNS.filter((concern) => reported.has(concern));
};

/**
 * Returns `ok` if any Connection reads the thing, else `deleted` if any was
 * told so, else `inaccessible`. One account's refusal never hides another
 * account's good read.
 */
export const deriveAccess = (
  observations: ReadonlyArray<Pick<ObservationRow, "access">>,
): EntityAccess => {
  if (observations.some((observation) => observation.access === "ok")) return "ok";
  if (observations.some((observation) => observation.access === "deleted")) return "deleted";
  return "inaccessible";
};

/**
 * Builds the SQL condition that some Connection reads the thing of the row
 * `entityAlias` now: an observation of its ref has `access = 'ok'`. It is the
 * SQL form of `deriveAccess(observations) === "ok"`. The subquery names its
 * observation `readable_observation`, so `entityAlias` must not be that name.
 *
 * Other conditions on observations look similar and stay separate on purpose,
 * because they mean something else:
 * - `OBSERVING_SQL` also counts a Connection that only reports a concern.
 * - `presenter_usable` (repository) asks about one Connection, the presenter,
 *   and also needs its status and its active plugin.
 * - The acting filter of the workflow offers asks about the Connections that
 *   can run something, so it also excludes disabled ones.
 */
export const buildReadableCondition = (entityAlias: string): string =>
  `EXISTS (SELECT 1 FROM external_entity_observations readable_observation WHERE readable_observation.ref = ${entityAlias}.ref AND readable_observation.access = 'ok')`;

/**
 * Checks that a record is a restricted place (spec 20 section 1.3): not a
 * full work record, and no Connection can read it now. Such a record shows no
 * title, identifier or URL anywhere, only its kind and noun. A full work
 * record that lost access is not restricted: it keeps its last known facts and
 * shows its `access`.
 *
 * Every place that draws a thing outside the Inbox's own queries uses this
 * rule: the context block of a prompt (`buildPromptContextThing`), the label
 * of a linked group (`buildPromptContextOrigin`), the cards
 * (`buildEntityCard`), and the places and peers of the Linked rows
 * (`buildPlace`, `buildPeer`). The words for a restricted place are
 * `describeRestrictedThing` of the contract.
 *
 * `buildReadableCondition` is the SQL form of the access half of this rule
 * ("some Connection can read it"), for the Inbox's facet values and pins,
 * which are always places.
 */
export const isRestrictedPlace = (record: {
  readonly isWorkRecord: boolean;
  readonly access: EntityAccess;
}): boolean => !record.isWorkRecord && record.access !== "ok";

/** Checks that any Connection reports the thing as the user's own. */
export const deriveYours = (
  observations: ReadonlyArray<Pick<ObservationRow, "owned_by_you">>,
): boolean => observations.some((observation) => observation.owned_by_you === 1);

/** Checks that no Connection with a good read of the thing can poll now. */
export const deriveStale = (
  observations: ReadonlyArray<ObservationRow>,
  activePluginIds: ReadonlySet<string>,
): boolean =>
  !observations.some(
    (observation) => observation.access === "ok" && canPoll(observation, activePluginIds),
  );

/**
 * Returns when the facts were last known true: the newest successful read of
 * any Connection, and the newest complete scan of each Connection whose
 * inventory still lists the thing, whether or not the thing concerns the
 * user. A scan of unrelated items does not make an item that left the
 * inventory look fresh. A thing the Connection can no longer read keeps the
 * time it was last known true. Falls back to `fallback` when nothing was read.
 */
export const deriveObservedAt = (
  observations: ReadonlyArray<ObservationRow>,
  fallback: string,
): string => {
  const times = observations.flatMap((observation) => [
    ...(observation.last_refreshed_at === null ? [] : [observation.last_refreshed_at]),
    ...(observation.last_complete_at !== null && observation.listed === 1
      ? [observation.last_complete_at]
      : []),
  ]);
  return times.reduce((newest, time) => (time > newest ? time : newest), fallback);
};

/** Checks that a Connection read the thing and may be asked again now. */
export const isReadableNow = (
  observation: ObservationRow,
  activePluginIds: ReadonlySet<string>,
  now: string,
): boolean =>
  observation.access === "ok" &&
  canPoll(observation, activePluginIds) &&
  (observation.next_attempt_at === null || observation.next_attempt_at <= now);

/**
 * Decides whether everything above a thing could be read: every ancestor has
 * a record and some Connection reads it now (it is not stale and not backing
 * off), no limit cut the walk, and the ancestors fit the reply.
 */
export const decideContextComplete = (input: {
  readonly cut: boolean;
  readonly ancestors: ReadonlyArray<string>;
  readonly maxAncestors: number;
  readonly records: ReadonlyMap<string, EntityRow>;
  readonly observations: ReadonlyMap<string, ReadonlyArray<ObservationRow>>;
  readonly activePluginIds: ReadonlySet<string>;
  readonly now: string;
}): boolean =>
  !input.cut &&
  input.ancestors.length <= input.maxAncestors &&
  input.ancestors.every(
    (ancestor) =>
      input.records.has(ancestor) &&
      (input.observations.get(ancestor) ?? []).some((observation) =>
        isReadableNow(observation, input.activePluginIds, input.now),
      ),
  );

const readJson = <T>(text: string | number | null): T | undefined =>
  text === null ? undefined : (JSON.parse(String(text)) as T);

/**
 * Parses the `status` column. Returns the status as the public API shows it,
 * and the Task stage that was stored beside it, which the API never shows.
 * Both are undefined for a row with no status.
 */
export const parseStoredStatus = (
  text: string | null,
): { readonly status: EntityStatus | undefined; readonly stage: TaskStage | undefined } => {
  const stored = readJson<EntityStatus & { readonly stage?: TaskStage }>(text);
  if (stored === undefined) return { status: undefined, stage: undefined };
  const { stage, ...status } = stored;
  return { status, stage };
};

/**
 * What a Task's summary reads about a thing the Task links. Only these facts
 * mark the summary out of date when they change, so a poll that changes a
 * thing's other facts (its concerns, its progress) costs no model call.
 */
export interface LinkedEntityFacts {
  readonly ref: string;
  readonly kind: string;
  readonly identifier?: string;
  readonly title: string;
  /** The label of the thing's status, such as "In review". */
  readonly status?: string;
  readonly lifecycle?: string;
}

/** Returns the facts of `row` that a Task's summary reads. */
export const readLinkedEntityFacts = (row: EntityRow): LinkedEntityFacts => {
  const status = parseStoredStatus(row.status as string | null).status;
  return {
    ref: row.ref,
    kind: row.kind as string,
    ...(row.identifier === null ? {} : { identifier: row.identifier as string }),
    title: row.title as string,
    ...(status === undefined ? {} : { status: status.label }),
    ...(row.lifecycle === null ? {} : { lifecycle: row.lifecycle as string }),
  };
};

/**
 * Builds the place a record draws as above the cards. A restricted place
 * (`isRestrictedPlace`) keeps its kind and noun, and shows no title, URL,
 * status, progress or date. A full work record that lost access is not
 * restricted: it keeps its last known facts and carries its `access`, so a row
 * can say they are last known.
 */
export const buildPlace = (
  row: EntityRow,
  observations: ReadonlyArray<ObservationRow>,
): EntityPlace => {
  const access = deriveAccess(observations);
  const restricted = isRestrictedPlace({ isWorkRecord: isWorkRecord(row), access });
  const status = restricted ? undefined : parseStoredStatus(row.status as string | null).status;
  const progress = restricted
    ? undefined
    : readJson<NonNullable<EntityPlace["progress"]>>(row.progress);
  return {
    ref: row.ref,
    kind: row.kind as string,
    noun: row.noun as string,
    ...(row.caption === null ? {} : { caption: row.caption as string }),
    ...(restricted ? {} : { title: row.title as string }),
    ...(restricted || row.identifier === null ? {} : { identifier: row.identifier as string }),
    ...(restricted || row.url === null ? {} : { url: row.url as string }),
    ...(status === undefined ? {} : { status }),
    ...(progress === undefined ? {} : { progress }),
    ...(restricted || row.target_date === null ? {} : { targetDate: row.target_date as string }),
    ...(restricted || access === "ok" ? {} : { access }),
    restricted,
  };
};

/** The paces of a work kind. A `context` pace is a place, which never has a card. */
const WORK_PACES = ["fast", "slow"];

/** Checks that a record is a full record of a work kind: the only kind of record a card is made from. */
export const isWorkRecord = (row: EntityRow): boolean =>
  row.completeness === "full" && WORK_PACES.includes(row.pace as string);

/**
 * Builds the SQL condition that the row `entityAlias` of `external_entities` is
 * a work record. It is the SQL form of `isWorkRecord`, built from the same
 * paces, so the two cannot disagree.
 */
export const buildWorkRecordCondition = (entityAlias: string): string =>
  `${entityAlias}.completeness = 'full' AND ${entityAlias}.pace IN (${WORK_PACES.map((pace) => `'${pace}'`).join(", ")})`;

/** What a card or a detail adds to the row it draws. */
export interface EntityReadInputs {
  readonly row: EntityRow;
  readonly observations: ReadonlyArray<ObservationRow>;
  readonly activePluginIds: ReadonlySet<string>;
  /** The active Task of the ref, when there is one. */
  readonly taskId: string | undefined;
  /** True when a live Task follows the ref (its link was made by `addToWork`). */
  readonly following: boolean;
  readonly ancestors: ReadonlyArray<string>;
  readonly contextComplete: boolean;
  /** The latest change at the source, in words, when the thing has one. */
  readonly latestChange: EntityChange | undefined;
}

/**
 * Builds what every read of an entity holds, from the row of a work record
 * and the observations of every Connection. A work record always has a card,
 * an identifier, a URL and a lifecycle: the service refuses an observation of
 * a work kind that lacks one, so the casts below only name what is stored.
 */
export const buildEntityFields = (input: EntityReadInputs): EntityRecord => {
  const { row, observations } = input;
  const concerns = unionConcerns(observations);
  const status = parseStoredStatus(row.status as string | null).status;
  const person = readJson<NonNullable<EntityRecord["person"]>>(row.person);
  const repository = readJson<NonNullable<EntityRecord["repository"]>>(row.repository);
  // The sentence the source named, else the one the kind declares for the
  // first concern that has one.
  const concernReasons = readJson<Record<string, NonNullable<EntityRecord["reason"]>>>(
    row.concern_reasons,
  );
  const reason =
    readJson<NonNullable<EntityRecord["reason"]>>(row.reason) ??
    concerns.map((concern) => concernReasons?.[concern]).find((found) => found !== undefined);
  const waitingSince = (row.waiting_since as string | null) ?? row.concerned_since;
  return {
    id: uuidToString(row.id),
    ref: row.ref,
    kind: row.kind as string,
    noun: row.noun as string,
    card: row.card as "rich" | "compact",
    ...(row.home === null ? {} : { home: row.home as string }),
    ...(row.section === null ? {} : { section: row.section as string }),
    pace: row.pace as "fast" | "slow",
    patience: row.patience as number,
    identifier: row.identifier as string,
    title: row.title as string,
    url: row.url as string,
    ...(status === undefined ? {} : { status }),
    lifecycle: row.lifecycle as "open" | "completed" | "abandoned",
    ...(person === undefined ? {} : { person }),
    yours: deriveYours(observations),
    facts: readJson<EntityRecord["facts"]>(row.facts) ?? [],
    ...(repository === undefined ? {} : { repository }),
    concerns: input.following ? [...concerns, "following"] : concerns,
    access: deriveAccess(observations),
    observedAt: deriveObservedAt(observations, row.first_observed_at),
    stale: deriveStale(observations, input.activePluginIds),
    sourceUpdatedAt: row.source_updated_at as string,
    firstObservedAt: row.first_observed_at,
    ...(reason === undefined ? {} : { reason }),
    ...(waitingSince === null ? {} : { waitingSince }),
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    ancestors: input.ancestors,
    contextComplete: input.contextComplete,
    ...(input.latestChange === undefined ? {} : { latestChange: input.latestChange }),
  };
};

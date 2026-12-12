/**
 * Triage: a scheduled agent run that reads what arrived in the Inbox and
 * links the things that belong together (#1184, ADR 0061).
 *
 * A triage is a view over records that exist: a workflow with a schedule and
 * one agent step, the Agent that step runs, and that Agent's permission
 * profile. The Agent's system prompt is the user's **Playbook**, which
 * Hercule never overwrites. The step's prompt is Hercule's instructions,
 * which setting up again brings to the current release's text.
 *
 * Only the user sets triage up and changes it. Starting a run now is
 * `run.start` on the workflow; switching the schedule on and off is
 * `triage.update`.
 */
import { Schema } from "effect";
import * as HttpApiEndpoint from "effect/http-api/HttpApiEndpoint";
import * as HttpApiGroup from "effect/http-api/HttpApiGroup";
import { closedStruct } from "../closed";
import {
  Conflict,
  Forbidden,
  Internal,
  InvalidState,
  NotFound,
  Unauthenticated,
  Validation,
} from "../errors";
import { Id, Timestamp } from "../ids";
import { Authenticated } from "../security";
import { atMost, bounded, Timezone } from "../strings";
import { DisallowedTool, MAX_SYSTEM_PROMPT_LENGTH, TOOL_FAMILIES } from "./agent";
import { ProfileGrants } from "./profile";
import { ModelSlug } from "./settings";
import { InboxArrivalPosition } from "./external-entity";
import { FailureReason } from "./run";
import { RunStatus } from "./run-status";

/** The most things one decision names. A group of more than about eight is one the run asks about. */
export const MAX_TRIAGE_DECISION_REFS = 8;

/** The most decisions one run records. A run judges at most `MAX_TRIAGE_THINGS_PER_RUN` things, so it never needs more. */
export const MAX_TRIAGE_DECISIONS = 200;

/** The most things one run judges. The rest wait, in arrival order, for the next run. */
export const MAX_TRIAGE_THINGS_PER_RUN = 40;

/** The longest reason of a decision. The run is asked for one line; the bound only refuses a record that is not one. */
export const MAX_TRIAGE_REASON_LENGTH = 2000;

/** The longest summary of a run. */
export const MAX_TRIAGE_SUMMARY_LENGTH = 4000;

/** The longest cron schedule. */
export const MAX_TRIAGE_SCHEDULE_LENGTH = 128;

/**
 * What a run did with a piece of work: `linked` the things, `left` them as
 * they are, or `noted` a link it was not sure of, for the user to make.
 */
export const TriageMove = Schema.Literals(["linked", "left", "noted"]);

export type TriageMove = Schema.Schema.Type<typeof TriageMove>;

/** The longest ref a decision names. */
const MAX_TRIAGE_REF_LENGTH = 512;

/**
 * One decision of a run, with the reason the run gave for it. Its refs are
 * the External Refs the run wrote, kept as text: a run's record reports what
 * the run said, and a mistyped ref must not hide the rest of the record.
 */
export const TriageDecision = Schema.Struct({
  refs: atMost(bounded(1, MAX_TRIAGE_REF_LENGTH), MAX_TRIAGE_DECISION_REFS).check(
    Schema.isMinLength(1),
  ),
  move: TriageMove,
  reason: bounded(1, MAX_TRIAGE_REASON_LENGTH),
});

export type TriageDecision = Schema.Schema.Type<typeof TriageDecision>;

/**
 * The record a run leaves as its output: a summary, one line per decision,
 * and how far it read in the Inbox's arrival order, so the next run starts
 * there.
 */
export const TriageRunRecord = Schema.Struct({
  summary: bounded(1, MAX_TRIAGE_SUMMARY_LENGTH),
  /**
   * The arrival position of the last thing the run judged, or null when it
   * judged none. The next run reads what arrived after it.
   */
  judgedThrough: Schema.NullOr(InboxArrivalPosition),
  decisions: atMost(TriageDecision, MAX_TRIAGE_DECISIONS),
});

export type TriageRunRecord = Schema.Schema.Type<typeof TriageRunRecord>;

/** The newest run of the triage workflow. */
export const TriageLastRun = Schema.Struct({
  runId: Id,
  status: RunStatus,
  createdAt: Timestamp,
  /** The run's record, once it completed with one. */
  record: Schema.optionalKey(TriageRunRecord),
  /**
   * Why a run that completed has no record: what in its output is not a
   * record. The next run starts where the last record it can read stopped.
   */
  rejected: Schema.optionalKey(Schema.String),
  /** Why a failed run failed, such as `schema-failure` for an output its step refused. */
  failure: Schema.optionalKey(
    Schema.Struct({ reason: FailureReason, message: Schema.optionalKey(Schema.String) }),
  ),
});

export type TriageLastRun = Schema.Schema.Type<typeof TriageLastRun>;

/**
 * What setting up again may make anew: the workflow's `schedule` trigger,
 * its agent `step`, the `agent` (with the starting Playbook) and its
 * `profile` (with linking off).
 */
export const TriagePart = Schema.Literals(["schedule", "step", "agent", "profile"]);

export type TriagePart = Schema.Schema.Type<typeof TriagePart>;

/** A cron schedule, such as `0 8-18/2 * * 1-5`, read in the user's time zone. */
export const TriageSchedule = bounded(1, MAX_TRIAGE_SCHEDULE_LENGTH);

/** The user's Playbook: their own rules for triage, the Agent's system prompt. */
export const TriagePlaybook = bounded(1, MAX_SYSTEM_PROMPT_LENGTH);

/**
 * The triage, read from its records:
 *
 * - `not-set-up`: there is none, or nothing setting up made is left.
 * - `set-up`: the workflow, the Agent and the profile are as setting up made them.
 * - `changed`: some of what setting up made is gone or changed: the workflow,
 *   its schedule, its agent step, the Agent or its profile. `rebuilds` names
 *   what setting up again makes anew; everything else is kept. `workflowId`
 *   is absent when the workflow is gone, and `agent` says what the kept
 *   Agent runs on.
 */

/**
 * What someone changed in a triage's Agent or profile after setting up made
 * them, which Settings > Triage shows in place of what setting up promised:
 * the tools setting up took from the Agent that it no longer goes without,
 * and the grants its profile holds beyond triage's reads and `entity.link`.
 * Both are empty as setting up made them.
 */
const TriageEdits = {
  missingDisallowedTools: atMost(DisallowedTool, TOOL_FAMILIES.length),
  extraGrants: ProfileGrants,
};

export const Triage = Schema.Union([
  Schema.Struct({ state: Schema.Literal("not-set-up") }),
  Schema.Struct({
    state: Schema.Literal("changed"),
    workflowId: Schema.optionalKey(Id),
    rebuilds: atMost(TriagePart, 4),
    agent: Schema.optionalKey(
      Schema.Struct({
        providerAccountId: Id,
        harnessId: Schema.NullOr(Schema.String),
        model: Schema.NullOr(Schema.String),
      }),
    ),
    /** Present for the part that survived: tools for a kept Agent, grants for a kept profile. */
    missingDisallowedTools: Schema.optionalKey(TriageEdits.missingDisallowedTools),
    extraGrants: Schema.optionalKey(TriageEdits.extraGrants),
  }),
  Schema.Struct({
    state: Schema.Literal("set-up"),
    workflowId: Id,
    agentId: Id,
    profileId: Id,
    /** The provider account the Agent runs on, which setting up took from new Threads. */
    providerAccountId: Id,
    /** The harness the Agent runs in, or null for the account's default. */
    harnessId: Schema.NullOr(Schema.String),
    /** The model the Agent runs on, or null for the account's default. */
    model: Schema.NullOr(Schema.String),
    /** Whether the schedule starts runs. Setting up leaves it off. */
    enabled: Schema.Boolean,
    schedule: TriageSchedule,
    /** The schedule's own time zone when the workflow names one, else null for the user's. */
    timezone: Schema.NullOr(Timezone),
    playbook: TriagePlaybook,
    /** Whether the profile holds `entity.link`, so a run may link things. */
    linking: Schema.Boolean,
    /** Whether the step runs this release's instructions. False after an upgrade until set up again. */
    instructionsCurrent: Schema.Boolean,
    ...TriageEdits,
    lastRun: Schema.optionalKey(TriageLastRun),
  }),
]);

export type Triage = Schema.Schema.Type<typeof Triage>;

/**
 * What `triage.update` changes. A field left out stays as it is, and at
 * least one is set.
 */
export const TriageUpdateInput = closedStruct({
  enabled: Schema.optionalKey(Schema.Boolean),
  schedule: Schema.optionalKey(TriageSchedule),
  playbook: Schema.optionalKey(TriagePlaybook),
  linking: Schema.optionalKey(Schema.Boolean),
});

export type TriageUpdateInput = Schema.Schema.Type<typeof TriageUpdateInput>;

/**
 * What `triage.setUp` makes a new Agent on: the account, the harness (null
 * for the account's default) and the model (null for the account's default),
 * as new Threads would start. Needed only when there is no Agent to keep.
 */
export const TriageSetUpInput = closedStruct({
  providerAccountId: Schema.optionalKey(Id),
  harnessId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(ModelSlug)),
});

export type TriageSetUpInput = Schema.Schema.Type<typeof TriageSetUpInput>;

export const triage = HttpApiGroup.make("triage")
  .add(
    HttpApiEndpoint.get("read", "/triage", {
      success: Triage,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Conflict, InvalidState, Internal],
    }),
    /**
     * Sets triage up, or repairs it and brings its instructions to this
     * release's text. Returns the triage.
     */
    HttpApiEndpoint.post("setUp", "/triage/set-up", {
      payload: TriageSetUpInput,
      success: Triage,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Conflict, InvalidState, Internal],
    }),
    HttpApiEndpoint.patch("update", "/triage", {
      payload: TriageUpdateInput,
      success: Triage,
      error: [Unauthenticated, Forbidden, Validation, NotFound, Conflict, InvalidState, Internal],
    }),
  )
  .middleware(Authenticated);

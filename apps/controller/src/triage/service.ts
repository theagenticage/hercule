/**
 * Triage: the user's scheduled agent run that links what belongs together in
 * the Inbox (ADR 0061). It owns no table. It is read from the records that
 * setting it up makes, each named by a user setting: the workflow
 * (`triage.workflowId`), the Agent its one agent step runs
 * (`triage.agentId`), and that Agent's permission profile
 * (`triage.profileId`). Because each is found by its own id, setting up again
 * keeps whichever survived an edit or a deletion of another.
 *
 * Every operation is the user's. Setting up makes a profile that holds
 * `entity.link`, a grant only the user gives, and the Playbook is the user's
 * own text.
 */
import {
  Conflict,
  createDecodeValidationError,
  createValidationError,
  NotFound,
  parseWorkflowSource,
  listDecodeIssues,
  TriageRunRecord,
  TriageSetUpInput,
  TriageUpdateInput,
  type Agent,
  type Grant,
  type Triage,
  type TriageLastRun,
  type TriagePart,
  type WorkflowDefinition,
} from "@hercule/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { requireUserActor } from "../actor";
import { withTransaction } from "../db";
import { AgentService } from "../agents";
import { Profiles } from "../permissions";
import { RunService } from "../runs";
import { Settings } from "../settings";
import { WorkflowService } from "../workflows";
import {
  buildTriageDefinition,
  DEFAULT_TRIAGE_SCHEDULE,
  STARTING_PLAYBOOK,
  TRIAGE_DISALLOWED_TOOLS,
  TRIAGE_INSTRUCTIONS,
  TRIAGE_LINK_GRANT,
  TRIAGE_NAME,
  TRIAGE_READ_GRANTS,
  TRIAGE_STEP_ID,
  TRIAGE_TRIGGER_ID,
  type TriageScheduleTrigger,
} from "./instructions";

const decodeUpdate = Schema.decodeUnknownEffect(TriageUpdateInput);

const decodeSetUp = Schema.decodeUnknownEffect(TriageSetUpInput);

const decodeRunRecord = Schema.decodeUnknownExit(TriageRunRecord);

/** How many names setting up tries for its profile before it gives up. */
const MAX_NAME_TRIES = 9;

const NO_ACCOUNT =
  "Setting up makes an Agent, which needs an account to run on: name one with providerAccountId (`--account`).";

const NOT_SET_UP =
  "Triage is not set up, or its workflow, Agent or profile changed. Set it up first: `hercule triage set-up` or Settings > Triage.";

/**
 * What a stored triage workflow still holds of what setting up wrote: its
 * schedule trigger and its agent step, each absent when it is gone or no
 * longer the kind setting up wrote.
 */
interface TriageShape {
  readonly definition: WorkflowDefinition;
  readonly schedule: TriageScheduleTrigger | undefined;
  readonly step: { readonly agentId: string; readonly prompt: string } | undefined;
}

/** Reads the schedule trigger and the agent step out of a triage workflow's source. */
const readTriageShape = (source: string): TriageShape | undefined => {
  const parsed = parseWorkflowSource(source);
  if (Result.isFailure(parsed)) return undefined;
  const definition = parsed.success;
  const step = definition.steps.find((each) => each.id === TRIAGE_STEP_ID);
  const trigger = definition.triggers?.find((each) => each.id === TRIAGE_TRIGGER_ID);
  return {
    definition,
    schedule:
      trigger?.kind === "start" && "schedule" in trigger.on
        ? {
            cron: trigger.on.schedule,
            ...(trigger.on.timezone === undefined ? {} : { timezone: trigger.on.timezone }),
          }
        : undefined,
    step: step?.kind === "agent" ? { agentId: step.agent, prompt: step.prompt } : undefined,
  };
};

/** Says what is wrong with an output that is not a run record, in one line. */
const describeRejectedRecord = (error: Schema.SchemaError): string =>
  listDecodeIssues(error)
    .slice(0, 3)
    .map((issue) =>
      issue.path.length === 0 ? issue.message : `${issue.path.join(".")}: ${issue.message}`,
    )
    .join("; ");

/** Returns the tools setting up took from the triage Agent that it no longer goes without. */
const listMissingDisallowedTools = (agent: { readonly disallowedTools: ReadonlyArray<string> }) =>
  TRIAGE_DISALLOWED_TOOLS.filter((tool) => !agent.disallowedTools.includes(tool));

/** Returns the grants the triage profile holds beyond triage's reads and `entity.link`. */
const listExtraGrants = (profile: { readonly grants: ReadonlyArray<Grant> }) =>
  profile.grants.filter(
    (grant) => grant !== TRIAGE_LINK_GRANT && !TRIAGE_READ_GRANTS.includes(grant),
  );

/** Returns the grants of the triage profile with linking on or off. */
const buildTriageGrants = (
  grants: ReadonlyArray<Grant>,
  linking: boolean,
): ReadonlyArray<Grant> => {
  const without = grants.filter((grant) => grant !== TRIAGE_LINK_GRANT);
  return linking ? [...without, TRIAGE_LINK_GRANT] : without;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* Settings;
  const agents = yield* AgentService;
  const profiles = yield* Profiles;
  const workflows = yield* WorkflowService;
  const runs = yield* RunService;

  type Workflow = Effect.Success<ReturnType<typeof workflows.read>>;
  type Profile = Effect.Success<ReturnType<typeof profiles.read>>;

  /** Returns `effect`'s value, or none when it fails with `NotFound`. */
  const findOrNone = <A, E>(
    effect: Effect.Effect<A, E | NotFound>,
  ): Effect.Effect<Option.Option<A>, E> =>
    effect.pipe(
      Effect.map(Option.some),
      Effect.catch((error) =>
        error instanceof NotFound ? Effect.succeed(Option.none<A>()) : Effect.fail(error),
      ),
    );

  /**
   * The triage and the records it was read from, as far as they exist, so a
   * write can change them. `firstSetUp` is true when no Agent or profile was
   * ever made, so nothing of the user's can be lost.
   */
  interface FoundTriage {
    readonly triage: Triage;
    readonly firstSetUp: boolean;
    readonly workflow?: Workflow;
    readonly shape?: TriageShape;
    readonly agent?: Agent;
    readonly profile?: Profile;
  }

  /**
   * Reads the newest run of the triage workflow: with its record once it has
   * completed with one, why its output is not a record when it is not, and
   * why it failed when it failed.
   */
  const readLastRun = (workflowId: string) =>
    Effect.gen(function* () {
      const listed = yield* runs.query({ workflowId, limit: 1 });
      const newest = listed.items[0];
      if (newest === undefined) return Option.none<TriageLastRun>();
      const run = yield* runs.read(newest.id);
      const base = { runId: newest.id, status: newest.status, createdAt: newest.createdAt };
      if (run.status === "failed") {
        const failed = run.steps.findLast((each) => each.status === "failed");
        const message = failed?.status === "failed" ? failed.error.message : undefined;
        return Option.some<TriageLastRun>({
          ...base,
          failure: {
            reason: run.failureReason,
            ...(message === undefined ? {} : { message }),
          },
        });
      }
      if (run.status !== "completed") return Option.some<TriageLastRun>(base);
      // The record is the agent step's output: the step is the run's only one.
      const step = run.steps.findLast(
        (each) => each.stepId === TRIAGE_STEP_ID && each.status === "completed",
      );
      const decoded = decodeRunRecord(step?.status === "completed" ? step.output : undefined);
      return Option.some<TriageLastRun>(
        Exit.isSuccess(decoded)
          ? { ...base, record: decoded.value }
          : {
              ...base,
              rejected: Exit.findErrorOption(decoded).pipe(
                Option.map(describeRejectedRecord),
                Option.getOrElse(() => "its output could not be read"),
              ),
            },
      );
    });

  /**
   * Reads the triage of `userId` from its records, with the records it was
   * read from, so a write can change them. Each record is found by the id
   * setting up stored, so one that is gone or changed leaves the others
   * found.
   */
  const readTriageOf = (userId: string) =>
    Effect.gen(function* () {
      const stored = yield* settings.allForUser(userId);
      const agentId = stored["triage.agentId"];
      const profileId = stored["triage.profileId"];
      const agent =
        agentId === undefined
          ? undefined
          : Option.getOrUndefined(yield* findOrNone(agents.read(agentId)));
      const profile =
        profileId === undefined
          ? undefined
          : Option.getOrUndefined(yield* findOrNone(profiles.read({ id: profileId })));
      const kept = {
        firstSetUp: agentId === undefined && profileId === undefined,
        ...(agent === undefined ? {} : { agent }),
        ...(profile === undefined ? {} : { profile }),
      };
      const workflowId = stored["triage.workflowId"];
      const workflow =
        workflowId === undefined
          ? undefined
          : Option.getOrUndefined(yield* findOrNone(workflows.read(workflowId)));
      if (workflow === undefined && agent === undefined && profile === undefined) {
        const found: FoundTriage = { triage: { state: "not-set-up" }, firstSetUp: kept.firstSetUp };
        return found;
      }
      const shape = workflow === undefined ? undefined : readTriageShape(workflow.source);
      const rebuilds: TriagePart[] = [
        ...(shape?.schedule === undefined ? (["schedule"] as const) : []),
        ...(shape?.step === undefined ? (["step"] as const) : []),
        ...(agent === undefined ? (["agent"] as const) : []),
        ...(profile === undefined ? (["profile"] as const) : []),
      ];
      if (
        workflow === undefined ||
        shape?.schedule === undefined ||
        shape.step === undefined ||
        agent === undefined ||
        profile === undefined ||
        shape.step.agentId !== agent.id ||
        agent.permissionProfileId !== profile.id
      ) {
        const found: FoundTriage = {
          triage: {
            state: "changed",
            ...(workflow === undefined ? {} : { workflowId: workflow.id }),
            rebuilds,
            ...(agent === undefined
              ? {}
              : {
                  agent: {
                    providerAccountId: agent.providerAccountId,
                    harnessId: agent.harnessId,
                    model: agent.model?.model ?? null,
                  },
                  missingDisallowedTools: listMissingDisallowedTools(agent),
                }),
            ...(profile === undefined ? {} : { extraGrants: listExtraGrants(profile) }),
          },
          ...(workflow === undefined ? {} : { workflow }),
          ...(shape === undefined ? {} : { shape }),
          ...kept,
        };
        return found;
      }
      const lastRun = yield* readLastRun(workflow.id);
      const found: FoundTriage = {
        triage: {
          state: "set-up",
          workflowId: workflow.id,
          agentId: agent.id,
          profileId: profile.id,
          providerAccountId: agent.providerAccountId,
          harnessId: agent.harnessId,
          model: agent.model?.model ?? null,
          enabled: workflow.enabled,
          schedule: shape.schedule.cron,
          timezone: shape.schedule.timezone ?? null,
          playbook: agent.systemPrompt,
          linking: profile.grants.includes(TRIAGE_LINK_GRANT),
          instructionsCurrent: shape.step.prompt === TRIAGE_INSTRUCTIONS,
          missingDisallowedTools: listMissingDisallowedTools(agent),
          extraGrants: listExtraGrants(profile),
          ...(Option.isSome(lastRun) ? { lastRun: lastRun.value } : {}),
        },
        workflow,
        shape,
        agent,
        profile,
        firstSetUp: false,
      };
      return found;
    });

  /** Creates the triage profile under the first free name: Triage, then Triage 2 and on. */
  const createProfile = (
    linking: boolean,
    attempt = 1,
  ): Effect.Effect<
    Effect.Success<ReturnType<typeof profiles.create>>,
    Effect.Error<ReturnType<typeof profiles.create>>
  > => {
    const name = attempt === 1 ? TRIAGE_NAME : `${TRIAGE_NAME} ${String(attempt)}`;
    return profiles.create({ name, grants: buildTriageGrants(TRIAGE_READ_GRANTS, linking) }).pipe(
      Effect.catchIf(
        (error): error is Conflict => error instanceof Conflict && attempt < MAX_NAME_TRIES,
        () => createProfile(linking, attempt + 1),
      ),
    );
  };

  /**
   * Creates the triage Agent with the starting Playbook, on the account,
   * harness and model `choice` names, which the Agent's own checks validate.
   */
  const createAgent = (choice: TriageSetUpInput, permissionProfileId: string) =>
    Effect.gen(function* () {
      if (choice.providerAccountId === undefined) {
        return yield* Effect.fail(
          createValidationError([{ path: ["providerAccountId"], message: NO_ACCOUNT }]),
        );
      }
      return yield* agents.create({
        name: TRIAGE_NAME,
        systemPrompt: STARTING_PLAYBOOK,
        providerAccountId: choice.providerAccountId,
        ...(choice.harnessId === undefined || choice.harnessId === null
          ? {}
          : { harnessId: choice.harnessId }),
        permissionProfileId,
        // A scheduled run has nobody to approve a tool call. The profile, not
        // the access mode, bounds what it may do in Hercule.
        accessMode: "auto",
        // A run reads and links through the `hercule` CLI, so it needs the
        // shell and nothing else. A harness that does not enforce this list
        // says so in the Agent's `unenforced`, which Settings shows.
        disallowedTools: TRIAGE_DISALLOWED_TOOLS,
        ...(choice.model === undefined || choice.model === null ? {} : { model: choice.model }),
      });
    });

  return {
    /** Returns the user's triage. */
    read: () =>
      Effect.gen(function* () {
        const actor = yield* requireUserActor("triage.read");
        return (yield* readTriageOf(actor.userId)).triage;
      }),

    /**
     * Sets triage up, or repairs it, in one transaction. It keeps every
     * record that survived: the Agent with its Playbook, the profile with
     * the user's linking choice, and the workflow's schedule. What is gone
     * is made anew: an Agent with the starting Playbook on `choice` (which
     * is needed only then), a profile with linking off, the schedule
     * trigger with the default schedule, the agent step. The first set-up
     * makes a profile with linking on, since nothing of the user's exists
     * yet.
     *
     * Nothing runs until the user says so: a new workflow starts off, and
     * repairing a changed triage turns its schedule off, since what it would
     * run is not what the user last saw. Bringing the instructions of a
     * whole triage to this release keeps the schedule as it is.
     */
    setUp: (choice: TriageSetUpInput) =>
      Effect.gen(function* () {
        const actor = yield* requireUserActor("triage.setUp");
        const decoded = yield* Effect.mapError(decodeSetUp(choice), createDecodeValidationError);
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const found = yield* readTriageOf(actor.userId);
            const profile = found.profile ?? (yield* createProfile(found.firstSetUp));
            const agent = found.agent ?? (yield* createAgent(decoded, profile.id));
            if (agent.permissionProfileId !== profile.id) {
              yield* agents.update({ id: agent.id, permissionProfileId: profile.id });
            }
            const definition = buildTriageDefinition(
              agent.id,
              found.shape?.schedule ?? { cron: DEFAULT_TRIAGE_SCHEDULE },
            );
            if (found.workflow === undefined) {
              const created = yield* workflows.create({ definition });
              yield* settings.setForUser(actor.userId, "triage.workflowId", created.workflow.id);
            } else {
              yield* workflows.update({
                id: found.workflow.id,
                definition,
                ...(found.triage.state === "changed" ? { enabled: false } : {}),
              });
            }
            yield* settings.setForUser(actor.userId, "triage.agentId", agent.id);
            yield* settings.setForUser(actor.userId, "triage.profileId", profile.id);
          }),
        );
        return (yield* readTriageOf(actor.userId)).triage;
      }),

    /**
     * Changes the triage: the schedule and whether it runs (the workflow),
     * the Playbook (the Agent's system prompt), and whether a run may link
     * (`entity.link` on the profile). Fails with `Validation` when no field
     * is set, or when triage is not set up or changed.
     */
    update: (input: TriageUpdateInput) =>
      Effect.gen(function* () {
        const actor = yield* requireUserActor("triage.update");
        const decoded = yield* Effect.mapError(decodeUpdate(input), createDecodeValidationError);
        if (Object.keys(decoded).length === 0) {
          return yield* Effect.fail(
            createValidationError([{ path: [], message: "name a field to change" }]),
          );
        }
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const { triage, workflow, shape, agent, profile } = yield* readTriageOf(actor.userId);
            if (
              triage.state !== "set-up" ||
              workflow === undefined ||
              shape === undefined ||
              agent === undefined ||
              profile === undefined
            ) {
              return yield* Effect.fail(createValidationError([{ path: [], message: NOT_SET_UP }]));
            }
            const schedule = decoded.schedule;
            if (schedule !== undefined || decoded.enabled !== undefined) {
              yield* workflows.update({
                id: workflow.id,
                ...(schedule === undefined
                  ? {}
                  : {
                      definition: {
                        ...shape.definition,
                        triggers: (shape.definition.triggers ?? []).map((trigger) =>
                          trigger.id === TRIAGE_TRIGGER_ID &&
                          trigger.kind === "start" &&
                          "schedule" in trigger.on
                            ? // A time zone the user wrote on the workflow stays.
                              { ...trigger, on: { ...trigger.on, schedule } }
                            : trigger,
                        ),
                      },
                    }),
                ...(decoded.enabled === undefined ? {} : { enabled: decoded.enabled }),
              });
            }
            if (decoded.playbook !== undefined) {
              yield* agents.update({ id: agent.id, systemPrompt: decoded.playbook });
            }
            if (decoded.linking !== undefined) {
              yield* profiles.update({
                id: profile.id,
                grants: buildTriageGrants(profile.grants, decoded.linking),
              });
            }
          }),
        );
        return (yield* readTriageOf(actor.userId)).triage;
      }),
  };
});

export class TriageService extends Context.Service<TriageService, Effect.Success<typeof make>>()(
  "hercule/controller/triage/TriageService",
) {}

export const TriageServiceLayer: Layer.Layer<
  TriageService,
  never,
  SqlClient.SqlClient | Settings | AgentService | Profiles | WorkflowService | RunService
> = Layer.effect(TriageService)(make);

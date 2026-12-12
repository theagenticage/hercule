/**
 * Triage: the user's scheduled agent run that links what belongs together in
 * the Inbox (ADR 0061). It owns no table. It is read from the records that
 * setting it up makes: a workflow (the user setting `triage.workflowId`), the
 * Agent its one agent step runs, and that Agent's permission profile.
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
  TriageRunRecord,
  TriageUpdateInput,
  type Agent,
  type Grant,
  type Triage,
  type TriageLastRun,
  type WorkflowDefinition,
} from "@hercule/contract";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
} from "./instructions";

const decodeUpdate = Schema.decodeUnknownEffect(TriageUpdateInput);

const decodeRunRecord = Schema.decodeUnknownOption(TriageRunRecord);

/** How many names setting up tries for its profile before it gives up. */
const MAX_NAME_TRIES = 9;

const NO_THREAD_ACCOUNT =
  "Triage runs on the account new Threads use, and none is chosen. Choose one in Settings > Providers, then set triage up again.";

const NOT_SET_UP =
  "Triage is not set up, or its workflow, Agent or profile changed. Set it up first: `hercule triage set-up` or Settings > Triage.";

/** What a stored triage workflow holds, when it holds the shape setting up wrote. */
interface TriageShape {
  readonly definition: WorkflowDefinition;
  readonly agentId: string;
  readonly schedule: string;
  readonly prompt: string;
}

/** Reads the schedule trigger and the agent step out of a triage workflow's source. */
const readTriageShape = (source: string): Option.Option<TriageShape> => {
  const parsed = parseWorkflowSource(source);
  if (Result.isFailure(parsed)) return Option.none();
  const definition = parsed.success;
  const step = definition.steps.find((each) => each.id === TRIAGE_STEP_ID);
  const trigger = definition.triggers?.find((each) => each.id === TRIAGE_TRIGGER_ID);
  if (step?.kind !== "agent" || trigger?.kind !== "start" || !("schedule" in trigger.on)) {
    return Option.none();
  }
  return Option.some({
    definition,
    agentId: step.agent,
    schedule: trigger.on.schedule,
    prompt: step.prompt,
  });
};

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
   * write can change them.
   */
  interface FoundTriage {
    readonly triage: Triage;
    readonly workflow?: Workflow;
    readonly shape?: TriageShape;
    readonly agent?: Agent;
    readonly profile?: Profile;
  }

  /** Reads the newest run of the triage workflow, with its record once it has completed. */
  const readLastRun = (workflowId: string) =>
    Effect.gen(function* () {
      const listed = yield* runs.query({ workflowId, limit: 1 });
      const newest = listed.items[0];
      if (newest === undefined) return Option.none<TriageLastRun>();
      const run = yield* runs.read(newest.id);
      // The record is the agent step's output: the step is the run's only one, and not terminal.
      const step = run.steps.findLast(
        (each) => each.stepId === TRIAGE_STEP_ID && each.status === "completed",
      );
      const record =
        run.status === "completed" && step?.status === "completed"
          ? decodeRunRecord(step.output)
          : Option.none();
      return Option.some<TriageLastRun>({
        runId: newest.id,
        status: newest.status,
        createdAt: newest.createdAt,
        ...(Option.isSome(record) ? { record: record.value } : {}),
      });
    });

  /**
   * Reads the triage of `userId` from its records, with the records it was
   * read from, so a write can change them.
   */
  const readTriageOf = (userId: string) =>
    Effect.gen(function* () {
      const stored = yield* settings.allForUser(userId);
      const workflowId = stored["triage.workflowId"];
      const notSetUp: FoundTriage = { triage: { state: "not-set-up" } };
      if (workflowId === undefined) return notSetUp;
      const workflow = yield* findOrNone(workflows.read(workflowId));
      if (Option.isNone(workflow)) return notSetUp;
      const changed: FoundTriage = {
        triage: { state: "changed", workflowId },
        workflow: workflow.value,
      };
      const shape = readTriageShape(workflow.value.source);
      if (Option.isNone(shape)) return changed;
      const agent = yield* findOrNone(agents.read(shape.value.agentId));
      if (Option.isNone(agent)) return { ...changed, shape: shape.value };
      const profile = yield* findOrNone(profiles.read({ id: agent.value.permissionProfileId }));
      if (Option.isNone(profile)) return { ...changed, shape: shape.value, agent: agent.value };
      const lastRun = yield* readLastRun(workflowId);
      const triage: Triage = {
        state: "set-up",
        workflowId,
        agentId: agent.value.id,
        profileId: profile.value.id,
        providerAccountId: agent.value.providerAccountId,
        harnessId: agent.value.harnessId,
        model: agent.value.model?.model ?? null,
        enabled: workflow.value.enabled,
        schedule: shape.value.schedule,
        playbook: agent.value.systemPrompt,
        linking: profile.value.grants.includes(TRIAGE_LINK_GRANT),
        instructionsCurrent: shape.value.prompt === TRIAGE_INSTRUCTIONS,
        ...(Option.isSome(lastRun) ? { lastRun: lastRun.value } : {}),
      };
      const found: FoundTriage = {
        triage,
        workflow: workflow.value,
        shape: shape.value,
        agent: agent.value,
        profile: profile.value,
      };
      return found;
    });

  /** Creates the triage profile under the first free name: Triage, then Triage 2 and on. */
  const createProfile = (
    attempt = 1,
  ): Effect.Effect<
    Effect.Success<ReturnType<typeof profiles.create>>,
    Effect.Error<ReturnType<typeof profiles.create>>
  > => {
    const name = attempt === 1 ? TRIAGE_NAME : `${TRIAGE_NAME} ${String(attempt)}`;
    return profiles.create({ name, grants: buildTriageGrants(TRIAGE_READ_GRANTS, true) }).pipe(
      Effect.catchIf(
        (error): error is Conflict => error instanceof Conflict && attempt < MAX_NAME_TRIES,
        () => createProfile(attempt + 1),
      ),
    );
  };

  /** Creates the triage Agent on the account, harness and model new Threads use. */
  const createAgent = (userId: string) =>
    Effect.gen(function* () {
      const stored = yield* settings.allForUser(userId);
      const providerAccountId = stored["thread.providerAccountId"];
      if (providerAccountId === undefined) {
        return yield* Effect.fail(
          createValidationError([{ path: [], message: NO_THREAD_ACCOUNT }]),
        );
      }
      const profile = yield* createProfile();
      const harnessId = stored["thread.harnessId"];
      const model = stored["thread.model"];
      return yield* agents.create({
        name: TRIAGE_NAME,
        systemPrompt: STARTING_PLAYBOOK,
        providerAccountId,
        ...(harnessId === undefined || harnessId === null ? {} : { harnessId }),
        permissionProfileId: profile.id,
        // A scheduled run has nobody to approve a tool call. The profile, not
        // the access mode, bounds what it may do in Hercule.
        accessMode: "auto",
        // A run reads and links through the `hercule` CLI, so it needs the
        // shell and nothing else. Without the web, a text that tries to steer
        // it cannot have it fetch or send anything.
        disallowedTools: TRIAGE_DISALLOWED_TOOLS,
        ...(model === undefined ? {} : { model }),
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
     * Sets triage up, or repairs it. In one transaction: makes the profile
     * and the Agent unless the workflow's Agent still exists, and writes the
     * workflow with this release's instructions, keeping its schedule and
     * whether it is enabled. A new workflow starts disabled, so nothing runs
     * until the user turns the schedule on or starts a run.
     */
    setUp: () =>
      Effect.gen(function* () {
        const actor = yield* requireUserActor("triage.setUp");
        yield* withTransaction(
          sql,
          Effect.gen(function* () {
            const found = yield* readTriageOf(actor.userId);
            const agentId = found.agent?.id ?? (yield* createAgent(actor.userId)).id;
            const schedule = found.shape?.schedule ?? DEFAULT_TRIAGE_SCHEDULE;
            const definition = buildTriageDefinition(agentId, schedule);
            if (found.workflow !== undefined) {
              yield* workflows.update({ id: found.workflow.id, definition });
              return;
            }
            const created = yield* workflows.create({ definition });
            yield* settings.setForUser(actor.userId, "triage.workflowId", created.workflow.id);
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
                          trigger.id === TRIAGE_TRIGGER_ID && trigger.kind === "start"
                            ? { ...trigger, on: { schedule } }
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

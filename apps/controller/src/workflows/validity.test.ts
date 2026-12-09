/**
 * Tests `revalidateStoredWorkflows` and the notification body it writes. The
 * HTTP tests break a workflow by disabling a plugin or deleting an Agent;
 * these tests break it by writing its stored definition directly, so they
 * check the method alone: when it marks, when it clears, and what it writes.
 */
import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { CurrentActor, type Actor } from "../actor";
import { uuidFromString, withTransaction } from "../db";
import { EventKindsLayer } from "../events";
import { readEventsOfKind } from "../events/testing";
import { readNotificationBodiesAbout } from "../notifications/testing";
import { EventKindCatalogLayer, PluginHost } from "../plugins";
import { buildPluginStack } from "../plugins/testing";
import { SettingsLayer } from "../settings";
import {
  WorkflowRuns,
  WorkflowService,
  WorkflowServiceLayer,
  WorkflowSignals,
  WorkflowEntities,
  WorkflowValidity,
  WorkflowValidityLayer,
} from "./index";
import { buildFileTaskSource } from "./testing";
import { describeInvalidWorkflow } from "./validity";

type Deps = WorkflowService | WorkflowValidity | PluginHost | SqlClient.SqlClient;

const layer = Layer.mergeAll(WorkflowServiceLayer, WorkflowValidityLayer).pipe(
  Layer.provideMerge(EventKindsLayer.pipe(Layer.provide(EventKindCatalogLayer))),
  Layer.provide(Layer.succeed(WorkflowRuns)({ hasUnfinishedRun: () => Effect.succeed(false) })),
  Layer.provide(Layer.succeed(WorkflowSignals)({ readKind: () => Effect.succeedNone })),
  Layer.provide(Layer.succeed(WorkflowEntities)({ readKind: () => Effect.succeedNone })),
  Layer.provideMerge(SettingsLayer),
  Layer.provideMerge(buildPluginStack()),
);

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

/**
 * Runs `effect` as the user, after booting the plugin host with no plugins so
 * that the built-in actions, such as `task.create`, are registered.
 */
const run = <A, E>(effect: Effect.Effect<A, E, Deps>) =>
  Effect.runPromise(
    Effect.andThen(
      Effect.flatMap(PluginHost, (host) => host.boot([])),
      effect,
    ).pipe(Effect.provideService(CurrentActor, USER), Effect.provide(layer)),
  );

/**
 * Sets the action of the stored workflow's first step, bypassing validation,
 * as if the action had been registered once and has gone since.
 */
const setStoredAction = (workflowId: string, action: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    Effect.asVoid(
      withTransaction(
        sql,
        sql`
      UPDATE workflows SET definition = json_set(definition, '$.steps[0].action', ${action})
      WHERE id = ${uuidFromString(workflowId)}`,
      ),
    ),
  );

/** Returns the invalid mark of the stored workflow, as `workflow.read` returns it. */
const readInvalidSince = (workflowId: string) =>
  Effect.map(
    Effect.flatMap(WorkflowService, (workflows) => workflows.read(workflowId)),
    (workflow) => workflow.invalidSince,
  );

const revalidate = Effect.flatMap(WorkflowValidity, (validity) =>
  validity.revalidateStoredWorkflows(),
);

describe("revalidateStoredWorkflows", () => {
  it("leaves valid workflows unmarked, marks failing and undecodable workflows once, and clears marks on recovery", async () => {
    const result = await run(
      Effect.gen(function* () {
        const workflows = yield* WorkflowService;
        const create = (name: string) =>
          Effect.map(
            workflows.create({ source: buildFileTaskSource(name) }),
            ({ workflow }) => workflow.id,
          );
        const intact = yield* create("Intact");
        const broken = yield* create("Broken");
        const legacy = yield* create("Legacy");

        // All valid: writes nothing.
        yield* revalidate;
        const initial = {
          intact: yield* readInvalidSince(intact),
          invalidated: yield* readEventsOfKind("workflow.invalidated"),
          revalidated: yield* readEventsOfKind("workflow.revalidated"),
        };

        // Break `broken` via missing action, and `legacy` via undecodable stored definition.
        yield* setStoredAction(broken, "gone/action");
        const sql = yield* SqlClient.SqlClient;
        yield* withTransaction(
          sql,
          sql`
          UPDATE workflows SET definition = json_set(definition, '$.triggers', json(${JSON.stringify(
            [
              {
                id: "on_task",
                kind: "start",
                on: { kind: "task.created" },
                spawnBound: { maxRuns: 20_000, windowSeconds: 3600 },
              },
            ],
          )}))
          WHERE id = ${uuidFromString(legacy)}`,
        );

        yield* revalidate;
        const markedAt = yield* readInvalidSince(broken);
        const legacyMarkedAt = yield* readInvalidSince(legacy);
        const intactAfter = yield* readInvalidSince(intact);

        // Second pass leaves already-marked workflows unchanged.
        yield* revalidate;
        const stillMarkedAt = yield* readInvalidSince(broken);
        const brokenBodies = yield* readNotificationBodiesAbout("core.workflow-invalid", {
          kind: "workflow",
          id: broken,
        });
        const legacyBodies = yield* readNotificationBodiesAbout("core.workflow-invalid", {
          kind: "workflow",
          id: legacy,
        });

        // Fix `broken` and revalidate.
        yield* setStoredAction(broken, "task.create");
        yield* revalidate;

        return {
          initial,
          broken,
          legacy,
          markedAt,
          legacyMarkedAt,
          intactAfter,
          stillMarkedAt,
          brokenBodies,
          legacyBodies,
          clearedTo: yield* readInvalidSince(broken),
          invalidated: yield* readEventsOfKind("workflow.invalidated"),
          revalidated: yield* readEventsOfKind("workflow.revalidated"),
        };
      }),
    );

    expect(result.initial).toEqual({ intact: undefined, invalidated: [], revalidated: [] });
    expect(result.markedAt).toEqual(expect.any(String));
    expect(result.legacyMarkedAt).toEqual(expect.any(String));
    expect(result.intactAfter).toBeUndefined();
    expect(result.stillMarkedAt).toBe(result.markedAt);
    expect(result.brokenBodies).toHaveLength(1);
    expect(result.brokenBodies[0]).toContain(
      "its triggers start no runs and `run.start` refuses it",
    );
    expect(result.brokenBodies[0]).toContain("gone/action");
    expect(result.legacyBodies).toHaveLength(1);
    expect(result.legacyBodies[0]).toContain("triggers.0.spawnBound.maxRuns");
    expect(result.clearedTo).toBeUndefined();
    expect(result.invalidated.map(({ actor, payload }) => ({ actor, payload }))).toEqual(
      expect.arrayContaining([
        { actor: "system", payload: { workflowId: result.broken } },
        { actor: "system", payload: { workflowId: result.legacy } },
      ]),
    );
    expect(result.invalidated).toHaveLength(2);
    expect(result.revalidated.map(({ actor, payload }) => ({ actor, payload }))).toEqual([
      { actor: "system", payload: { workflowId: result.broken } },
    ]);
  });
});

describe("describeInvalidWorkflow", () => {
  it("lists up to three errors as inline code and appends a remainder count only when truncated", () => {
    const errors = ["a", "b", "c", "d", "e"].map((id) => ({
      path: ["steps", id],
      message: `Step ${id} is broken.`,
    }));
    const lines = describeInvalidWorkflow(errors).split("\n");
    expect(lines.slice(-5)).toEqual([
      "What did not validate:",
      "- ` steps.a: Step a is broken. `",
      "- ` steps.b: Step b is broken. `",
      "- ` steps.c: Step c is broken. `",
      "- and 2 more",
    ]);

    const single = describeInvalidWorkflow([{ path: ["name"], message: "Name is missing." }]);
    expect(single.endsWith("What did not validate:\n- ` name: Name is missing. `")).toBe(true);

    const quoted = describeInvalidWorkflow([
      { path: ["steps", "a"], message: "Unknown action `[x](http://evil.example)`." },
    ]);
    expect(quoted.split("\n").at(-1)).toBe(
      "- `` steps.a: Unknown action `[x](http://evil.example)`. ``",
    );
  });
});

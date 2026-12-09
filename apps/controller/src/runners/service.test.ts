/**
 * Tests for `RunnerService` called in process, for the rules that need no
 * transport.
 *
 * The grant check is tested here because it cannot be reached over HTTP: v1
 * authenticates only the user, and the user has every grant, so no credential
 * a request can send is missing `infra.read` or `infra.write`. The lifecycle
 * and conflict errors are tested here because the service decides them, and
 * testing them over HTTP would only test the status mapping again.
 */
import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import type { RunnerDetail, RunnerLifecycle } from "@hercule/contract";
import { CurrentActor, type Actor } from "../actor";
import { nowIso, withTransaction } from "../db";
import { AuditLogLayer } from "../events";
import { NotifierLayer } from "../notifications";
import { ServingPromotionStateLayer } from "../promotion/testing";
import { readEventsOfKind } from "../events/testing";
import { buildAnnouncementRecorder, TestDatabase } from "../db/testing";
import { RunnerMetricsServiceLayer } from "../runner-metrics";
import { Settings, SettingsLayer } from "../settings";
import { runnerRepository } from "./repository";
import {
  JoinTokensLayer,
  RunnerConnectionsLayer,
  RunnerService,
  RunnerServiceLayer,
} from "./index";

const layer = RunnerServiceLayer.pipe(
  Layer.provideMerge(JoinTokensLayer),
  Layer.provideMerge(RunnerConnectionsLayer),
  Layer.provideMerge(RunnerMetricsServiceLayer),
  Layer.provideMerge(SettingsLayer),
  Layer.provideMerge(NotifierLayer),
  Layer.provideMerge(ServingPromotionStateLayer),
  Layer.provideMerge(AuditLogLayer),
  Layer.provideMerge(TestDatabase),
);

/** The services a test in this file may use. */
type Provided = RunnerService | Settings | SqlClient.SqlClient;

/** A valid id that matches no runner: the grant check fails before the lookup. */
const UNKNOWN_ID = "0199e0e7-9999-7000-8000-000000000000";

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-1111-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-2222-7000-8000-000000000000", tokenHash: "hash" },
};

const runError = <A, E>(effect: Effect.Effect<A, E, Provided>) =>
  Effect.runPromise(Effect.flip(effect).pipe(Effect.provide(layer)) as Effect.Effect<E>);

/** Runs one test against a fresh database, as the user. */
const runAsUser = <A, E>(effect: Effect.Effect<A, E, Provided>): Promise<A> =>
  Effect.runPromise(
    effect.pipe(Effect.provideService(CurrentActor, USER), Effect.provide(layer), Effect.orDie),
  );

const insertRunner = (
  name: string,
  lifecycle: RunnerLifecycle = "active",
  labels: ReadonlyArray<string> = [],
): Effect.Effect<RunnerDetail, never, Provided> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runners = yield* runnerRepository;
    const at = yield* nowIso;
    return yield* withTransaction(
      sql,
      runners.insert({
        name,
        connectivity: "offline",
        lifecycle,
        reserved: false,
        labels,
        credentialHash: `hash-${name}`,
        at,
      }),
    );
  }).pipe(Effect.orDie);

describe("a caller with no actor", () => {
  it("is forbidden from runner operations without the required grant before looking up or writing", async () => {
    for (const [op, grant, call] of [
      ["query", "infra.read", (runners: RunnerService["Service"]) => runners.query({})],
      ["read", "infra.read", (runners: RunnerService["Service"]) => runners.read(UNKNOWN_ID)],
      [
        "update",
        "infra.write",
        (runners: RunnerService["Service"]) => runners.update({ id: UNKNOWN_ID, name: "iris" }),
      ],
      [
        "createJoinToken",
        "infra.write",
        (runners: RunnerService["Service"]) => runners.createJoinToken(),
      ],
    ] as const) {
      const error = await runError(
        Effect.flatMap(RunnerService, (runners): Effect.Effect<unknown, unknown> => call(runners)),
      );
      expect(error, op).toMatchObject({
        error: { code: "forbidden", details: { grant } },
      });
    }
    const rows = await Effect.runPromise(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`SELECT token_hash FROM runner_join_tokens`,
      ).pipe(Effect.provide(layer), Effect.orDie),
    );
    expect(rows).toHaveLength(0);
  });
});

describe("the errors the service returns on its own", () => {
  it("enforces lifecycle transitions, case-sensitive name uniqueness, and reserving the default runner", async () => {
    const result = await runAsUser(
      Effect.gen(function* () {
        const runners = yield* RunnerService;
        const settings = yield* Settings;
        const active = yield* insertRunner("iris", "active", ["gpu"]);
        const draining = yield* insertRunner("atlas", "draining");
        const retired = yield* insertRunner("vega", "retired");

        const lifecycleErrors = yield* Effect.forEach(
          [
            runners.drain(draining.id),
            runners.drain(retired.id),
            runners.undrain(active.id),
            runners.undrain(retired.id),
            runners.retire({ id: retired.id }),
          ],
          Effect.flip,
        );
        const lifecyclesAfter = yield* Effect.forEach([active, draining, retired], (runner) =>
          Effect.map(runners.read(runner.id), (row) => row.lifecycle),
        );
        const trail = yield* Effect.forEach(
          ["runner.drained", "runner.undrained", "runner.retired"] as const,
          (kind) => readEventsOfKind(kind),
        );

        const taken = yield* Effect.flip(runners.update({ id: active.id, name: "atlas" }));
        const refused = yield* runners.read(active.id);
        const cased = yield* runners.update({ id: active.id, name: "Atlas" });
        const free = yield* runners.update({ id: active.id, name: "orion" });

        const at = yield* nowIso;
        yield* withTransaction(
          yield* SqlClient.SqlClient,
          settings.setDefaultRunnerId(active.id, at),
        );
        const reserveError = yield* Effect.flip(runners.update({ id: active.id, reserved: true }));
        const afterReserve = yield* runners.read(active.id);

        return {
          lifecycleErrors,
          lifecyclesAfter,
          trail,
          taken,
          refused,
          cased,
          free,
          reserveError,
          afterReserve,
        };
      }),
    );

    for (const error of result.lifecycleErrors) {
      expect(error).toMatchObject({ error: { code: "invalid_state" } });
    }
    expect(result.lifecyclesAfter, "nothing moved").toEqual(["active", "draining", "retired"]);
    expect(result.trail.flat(), "nothing was written down").toEqual([]);
    expect(result.taken).toMatchObject({ error: { code: "conflict" } });
    expect(result.refused, "the refused rename changed nothing").toMatchObject({
      name: "iris",
      labels: ["gpu"],
    });
    expect([result.cased.name, result.free.name]).toEqual(["Atlas", "orion"]);
    expect(result.reserveError).toMatchObject({ error: { code: "conflict" } });
    expect(result.afterReserve.reserved).toBe(false);
  });
});

describe("a lifecycle change", () => {
  it("is announced on the provider topic, because it changes where accounts can run", async () => {
    const recorder = buildAnnouncementRecorder();

    const runnerId = await Effect.runPromise(
      Effect.gen(function* () {
        const runners = yield* RunnerService;
        const runner = yield* insertRunner("iris");
        yield* runners.drain(runner.id);
        yield* runners.undrain(runner.id);
        yield* runners.retire({ id: runner.id });
        return runner.id;
      }).pipe(
        Effect.provideService(CurrentActor, USER),
        Effect.provide(layer),
        Effect.provide(recorder.listener),
        Effect.orDie,
      ),
    );

    const providerChanges = recorder.announced.filter(
      (change) => change._tag === "record" && change.topic === "provider",
    );
    expect(providerChanges).toEqual([
      { _tag: "record", topic: "provider", id: runnerId, kind: "updated" },
      { _tag: "record", topic: "provider", id: runnerId, kind: "updated" },
      { _tag: "record", topic: "provider", id: runnerId, kind: "updated" },
    ]);
  });
});

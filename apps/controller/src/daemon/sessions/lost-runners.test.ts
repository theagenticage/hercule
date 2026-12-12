/**
 * Tests the sweep around `SessionService.endOnLostRunners`: what it passes to
 * the rule, when the first pass runs, and that the agent steps of the ended
 * sessions fail. The rule itself is tested with the sessions service.
 *
 * The services are stubs that record each call, because these tests only
 * check what the sweep calls and when.
 */
import { describe, expect, it } from "vitest";
import { Effect, Fiber, Layer } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { mintUuid, uuidToString, withTransaction } from "../../db";
import { TestDatabase } from "../../db/testing";
import { ServingPromotionStateLayer } from "../../promotion/testing";
import { RunService } from "../../runs";
import { SessionService } from "../../sessions";
import { sweepSessionsOnLostRunners } from "./lost-runners";

const at = "2026-09-22T10:00:00.000Z";

const HOUR_MS = 3_600_000;

/**
 * Builds a runner row with this connectivity, last seen `seenAgoMs` ago, or
 * never when it is undefined. Those are the only fields the sweep reads.
 */
const insertRunner = (connectivity: "online" | "unreachable", seenAgoMs: number | undefined) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const id = mintUuid();
    const name = uuidToString(id);
    const lastSeenAt =
      seenAgoMs === undefined ? null : new Date(Date.now() - seenAgoMs).toISOString();
    yield* withTransaction(
      sql,
      sql`
        INSERT INTO runners (id, name, connectivity, lifecycle, reserved, labels,
                             credential_hash, last_seen_at, created_at, updated_at)
        VALUES (${id}, ${name}, ${connectivity}, 'active', 0, '[]', ${name}, ${lastSeenAt},
                ${at}, ${at})
      `,
    );
    return name;
  });

describe("sweepSessionsOnLostRunners", () => {
  it("runs its first pass at once, passes the runners heard from within eight hours to the rule, and fails the ended sessions' steps", async () => {
    const ended = [{ id: "an-ended-session", runId: "a-run" }];
    const passes: Array<ReadonlyArray<string>> = [];
    const failedSteps: Array<{ ended: ReadonlyArray<unknown>; message: string }> = [];
    const recording = Layer.merge(
      Layer.succeed(SessionService, {
        endOnLostRunners: (connected: ReadonlyArray<string>) =>
          Effect.sync(() => {
            passes.push(connected);
            return ended;
          }),
      } as unknown as SessionService["Service"]),
      Layer.succeed(RunService, {
        failStepsOfEndedSessions: (sessions: ReadonlyArray<unknown>, message: string) =>
          Effect.sync(() => {
            failedSteps.push({ ended: sessions, message });
          }),
      } as unknown as RunService["Service"]),
    );

    const { heardFrom } = await Effect.runPromise(
      Effect.gen(function* () {
        // Online counts however long ago its last pong was recorded.
        const online = yield* insertRunner("online", 9 * HOUR_MS);
        const outOfReach = yield* insertRunner("unreachable", 7 * HOUR_MS);
        yield* insertRunner("unreachable", 9 * HOUR_MS);
        yield* insertRunner("unreachable", undefined);
        // The default interval is a minute, so no second pass runs during this
        // test: the call seen is the first pass.
        const sweeping = yield* Effect.forkChild(sweepSessionsOnLostRunners);
        while (failedSteps.length === 0) yield* Effect.yieldNow;
        yield* Fiber.interrupt(sweeping);
        return { heardFrom: [online, outOfReach].toSorted() };
      }).pipe(
        Effect.provide(
          Layer.merge(recording, ServingPromotionStateLayer.pipe(Layer.provideMerge(TestDatabase))),
        ),
        Effect.orDie,
      ),
    );

    expect(passes.map((runners) => runners.toSorted())).toEqual([heardFrom]);
    expect(failedSteps).toEqual([
      {
        ended,
        message: "The step's session ended because its runner was not heard from for 8 hours.",
      },
    ]);
  });
});

/**
 * Tests which Connections Entity Refresh reads through, that each store
 * passes the promotion gate, and that a read a plugin disable raced is never
 * stored. The host, database and Connections are real; the plugin's lookup,
 * the Entity Observations port and the promotion gate are recording fakes.
 */
import { describe, expect, it } from "vitest";
import { Deferred, Effect, Fiber, Layer } from "effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";
import {
  PluginError,
  type EntityLookup,
  type EntityObservation,
  type IngestConnection,
} from "@hercule/plugin-host";
import type { ConnectionStatus } from "@hercule/contract";
import { PromotionState } from "../promotion";
import { EntityObservations } from "./entity-observations";
import { EntityRefresh, EntityRefreshLayer } from "./entity-refresh";
import { PluginHost, Plugins } from "./index";
import { asUser, buildLookupPlugin, buildPluginStack, insertLookupConnection } from "./testing";

/** What reached the fake lookup, port and gate, and how the next calls behave. */
interface Fake {
  /** What `refreshRefs` and `refreshBranches` were asked, by account id, in order. */
  readonly asked: Array<{ readonly accountId: string; readonly asked: ReadonlyArray<string> }>;
  /** The Connection id and the number of observations of each store, in order. */
  readonly stored: Array<readonly [string, number]>;
  /** How many stores passed the promotion gate. */
  gated: number;
  /** Makes every read of this account id fail. */
  failsFor: string | undefined;
  /** When set, every read waits for it, so a test can hold a read open. */
  gate: Deferred.Deferred<void> | undefined;
  /** What the plugin's stop runs. */
  stop: Effect.Effect<void>;
}

/** Builds a lookup that answers each ref or branch it is asked with one ticket. */
const buildLookup = (fake: Fake): EntityLookup => {
  const read = (connection: IngestConnection, asked: ReadonlyArray<string>) =>
    Effect.gen(function* () {
      fake.asked.push({ accountId: connection.accountId, asked });
      if (fake.gate !== undefined) yield* Deferred.await(fake.gate);
      if (connection.accountId === fake.failsFor) {
        return yield* Effect.fail(new PluginError({ message: "the tracker is down" }));
      }
      return asked.map((_, index): EntityObservation => ({
        kind: "ticket",
        ref: `tracker:ticket:${String(index)}`,
        title: "A ticket",
        url: "https://tracker.example/ticket",
        lifecycle: "open",
        fields: {},
        concerns: [],
        sourceUpdatedAt: "2026-01-01T00:00:00Z",
      }));
    });
  return {
    recognize: () => [],
    search: () => Effect.succeed([]),
    resolve: () => Effect.succeed({ missing: "unknown" }),
    refreshRefs: (connection, _context, refs) => read(connection, refs),
    refreshBranches: (connection, _context, branches) =>
      read(
        connection,
        branches.map(({ remote, branch }) => `${remote}#${branch}`),
      ),
  };
};

/** Boots the fake plugin, inserts one Connection per account id, and runs the test body. */
const runWith = <A>(
  accounts: ReadonlyArray<string | readonly [string, ConnectionStatus]>,
  body: (
    fake: Fake,
    refresh: EntityRefresh["Service"],
    ids: ReadonlyMap<string, string>,
  ) => Effect.Effect<A, never, SqlClient.SqlClient | Plugins>,
): Promise<A> => {
  const fake: Fake = {
    asked: [],
    stored: [],
    gated: 0,
    failsFor: undefined,
    gate: undefined,
    stop: Effect.void,
  };
  const port: Pick<EntityObservations["Service"], "refresh"> = {
    refresh: (reporter, read) =>
      Effect.sync(() => {
        fake.stored.push([reporter.connectionId, read.length]);
      }),
  };
  const promotion = {
    whenServing: <B, E, R>(work: Effect.Effect<B, E, R>) =>
      Effect.suspend(() => {
        fake.gated += 1;
        return work;
      }),
  };
  const layer = EntityRefreshLayer.pipe(
    Layer.provide(Layer.succeed(EntityObservations, port as EntityObservations["Service"])),
    Layer.provide(Layer.succeed(PromotionState, promotion as unknown as PromotionState["Service"])),
    Layer.provideMerge(buildPluginStack()),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const host = yield* PluginHost;
      const stop = Effect.suspend(() => fake.stop);
      yield* host.boot([buildLookupPlugin("tracker", buildLookup(fake), stop)]);
      const ids = new Map<string, string>();
      for (const [index, account] of accounts.entries()) {
        const [accountId, status] = typeof account === "string" ? [account, undefined] : account;
        ids.set(accountId, (yield* insertLookupConnection("tracker", accountId, index, status)).id);
      }
      return yield* body(fake, yield* EntityRefresh, ids);
    }).pipe(Effect.provide(layer), Effect.provide(TestClock.layer())) as Effect.Effect<A>,
  );
};

/** Lets the other fibers run for a while, so a store that could run has run. */
const yieldToOthers = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));

describe("what is read, and through which Connections", () => {
  it("reads a ref through the Connections that observed it, or through all when none of them can, and stores each read through the promotion gate", async () => {
    const fake = await runWith(["a", "b", ["c", "disabled"]], (fake, refresh, ids) =>
      Effect.gen(function* () {
        yield* refresh.refresh({
          refs: [
            { ref: "tracker:ticket:1", observedBy: [ids.get("b")!] },
            { ref: "tracker:ticket:2", observedBy: [] },
            // Only a disabled Connection observed it, so the eligible ones read it.
            { ref: "tracker:ticket:3", observedBy: [ids.get("c")!] },
            // No kind of the plugin owns it.
            { ref: "elsewhere:ticket:4", observedBy: [] },
          ],
          branches: [],
        });
        return { ...fake, ids };
      }),
    );

    expect(fake.asked).toEqual([
      { accountId: "a", asked: ["tracker:ticket:2", "tracker:ticket:3"] },
      { accountId: "b", asked: ["tracker:ticket:1", "tracker:ticket:2", "tracker:ticket:3"] },
    ]);
    expect(fake.stored).toEqual([
      [fake.ids.get("a"), 2],
      [fake.ids.get("b"), 3],
    ]);
    expect(fake.gated).toBe(2);
  });

  it("reads a branch through every eligible Connection, or only the one its Resource is bound to", async () => {
    const asked = await runWith(["a", "b"], (fake, refresh, ids) =>
      Effect.gen(function* () {
        yield* refresh.refresh({
          refs: [],
          branches: [
            { remote: "tracker.example/web", branch: "slots", connectionId: null },
            { remote: "tracker.example/web", branch: "fix", connectionId: ids.get("b")! },
          ],
        });
        return fake.asked;
      }),
    );

    expect(asked).toEqual([
      { accountId: "a", asked: ["tracker.example/web#slots"] },
      { accountId: "b", asked: ["tracker.example/web#slots", "tracker.example/web#fix"] },
    ]);
  });

  it("stores nothing from a failing Connection, and keeps what the others read", async () => {
    const { stored, ids } = await runWith(["a", "b"], (fake, refresh, ids) =>
      Effect.gen(function* () {
        fake.failsFor = "a";
        yield* refresh.refresh({
          refs: [{ ref: "tracker:ticket:1", observedBy: [] }],
          branches: [],
        });
        return { stored: fake.stored, ids };
      }),
    );

    expect(stored).toEqual([[ids.get("b"), 1]]);
  });
});

describe("a plugin that stops while a read is out", () => {
  const REQUEST = { refs: [{ ref: "tracker:ticket:1", observedBy: [] }], branches: [] };

  it("stores nothing from a read that began before the plugin was disabled and enabled again", async () => {
    const stored = await runWith(["a"], (fake, refresh) =>
      Effect.gen(function* () {
        fake.gate = yield* Deferred.make<void>();
        const reading = yield* Effect.forkChild(refresh.refresh(REQUEST));
        yield* yieldToOthers;

        const plugins = yield* Plugins;
        yield* Effect.orDie(asUser(plugins.disable("tracker")));
        yield* Effect.orDie(asUser(plugins.enable("tracker")));
        yield* Deferred.succeed(fake.gate, undefined);
        yield* Fiber.join(reading);
        return fake.stored;
      }),
    );

    expect(stored).toEqual([]);
  });

  it("stores nothing from a read that answers while a disable stops the plugin", async () => {
    const stored = await runWith(["a"], (fake, refresh) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const done = yield* Deferred.make<void>();
        fake.stop = Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(done));
        fake.gate = yield* Deferred.make<void>();
        const reading = yield* Effect.forkChild(refresh.refresh(REQUEST));
        yield* yieldToOthers;

        const plugins = yield* Plugins;
        const disabling = yield* Effect.forkChild(Effect.orDie(asUser(plugins.disable("tracker"))));
        yield* Deferred.await(started);
        // The read answers while the plugin stops, so its store waits for the disable.
        yield* Deferred.succeed(fake.gate, undefined);
        yield* yieldToOthers;
        yield* Deferred.succeed(done, undefined);
        yield* Fiber.join(disabling);
        yield* Fiber.join(reading);
        return fake.stored;
      }),
    );

    expect(stored).toEqual([]);
  });
});

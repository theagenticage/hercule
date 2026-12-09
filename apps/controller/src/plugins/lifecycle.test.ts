/**
 * Tests what happens to a plugin after it has registered. The behaviour spans
 * the host and the `Plugins` service, so both are tested here together rather
 * than in two files that would each see half of every outcome.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Cause, Deferred, Duration, Effect, Exit, Fiber, Option, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";
import * as SqlClient from "effect/sql/SqlClient";
import {
  HOST_API,
  PluginError,
  type ActivationContext,
  type Plugin,
  type KeyValueStore,
  type PluginSecrets,
  type RegistrationHost,
} from "@hercule/plugin-host";
import { CurrentActor } from "../actor";
import { withTransaction } from "../db";
import { readEventsOfKind } from "../events/testing";
import { NotificationService } from "../notifications";
import { Secret, Secrets } from "../secrets";
import { connectionStateRepository } from "../connections";
import { ACTIVATE_TIMEOUT_SECONDS, DEACTIVATE_TIMEOUT_SECONDS } from "./host";
import { IngestLoops, PluginHost, Plugins } from "./index";
import { PromotionState } from "../promotion";
import { awaitHeldWork } from "../promotion/testing";
import { pluginRepository } from "./repository";
import {
  asUser,
  buildPluginStack,
  createEventSourceFixture,
  createPluginFixture,
  insertFixtureConnection,
  USER,
  type Fixture,
} from "./testing";

type Services =
  | Plugins
  | PluginHost
  | IngestLoops
  | NotificationService
  | Secret
  | Secrets
  | SqlClient.SqlClient
  | PromotionState;

/** Runs an effect on a fresh plugin stack, as the user, like a request through the API. */
const run = <A, E>(body: Effect.Effect<A, E, Services>) =>
  Effect.runPromise(body.pipe(Effect.provide(buildPluginStack()), asUser));

/**
 * The call a running plugin receives last in every `run`: the stack shuts down
 * when `run` returns, and shutdown deactivates every plugin still running.
 */
const AT_SHUTDOWN = "deactivate";

/**
 * Reads the `ownerEnabled` flag of each of a plugin's catalog rows. The flag
 * is on the catalog, not the plugin: a contribution stays in the catalog while
 * its plugin is off, so a picker can show what is missing.
 */
const readOwnerEnabled = (id: string) =>
  Effect.map(
    Effect.flatMap(pluginRepository, (repository) => repository.contributions()),
    (byOwner) => (byOwner.get(id) ?? []).map((row) => row.ownerEnabled),
  );

/** Returns the context of the plugin's most recent activation, which is what it runs with. */
const readCurrentContext = (of: Fixture): ActivationContext => {
  const ctx = of.contexts.at(-1);
  if (ctx === undefined) throw new Error(`${of.plugin.manifest.id} was never activated`);
  return ctx;
};

const readKeyValueStore = (of: Fixture): KeyValueStore => {
  const kv = readCurrentContext(of).kv;
  if (kv === undefined) throw new Error(`${of.plugin.manifest.id} was given no kv surface`);
  return kv;
};

const readPluginSecrets = (of: Fixture): PluginSecrets => {
  const secrets = readCurrentContext(of).secrets;
  if (secrets === undefined) {
    throw new Error(`${of.plugin.manifest.id} was given no secrets surface`);
  }
  return secrets;
};

const insertPluginState = (id: string, enabled: 0 | 1, config: string) =>
  Effect.flatMap(SqlClient.SqlClient, (sql) =>
    withTransaction(
      sql,
      sql`
      INSERT INTO plugins (id, enabled, config, created_at, updated_at)
      VALUES (${id}, ${enabled}, ${config}, '2026-09-06T00:00:00.000Z', '2026-09-06T00:00:00.000Z')
    `,
    ),
  );

describe("what a plugin's hooks receive and boot activation", () => {
  it("gives register only registration APIs, activate only requested runtime APIs, and activates enabled plugins with stored config", async () => {
    const everything = createPluginFixture({
      id: "everything",
      capabilities: ["harnesses", "kv", "secrets"],
    });
    const bare = createPluginFixture({ id: "bare", capabilities: ["harnesses"] });
    const stateful = createPluginFixture({ id: "stateful", capabilities: ["harnesses", "kv"] });
    const enabled = createPluginFixture({
      id: "enabled",
      configSchema: Schema.Struct({
        model: Schema.String,
        retries: Schema.optionalKey(Schema.Finite),
      }),
    });
    const off = createPluginFixture({ id: "off" });

    await run(
      Effect.gen(function* () {
        yield* insertPluginState("enabled", 1, '{"model":"opus"}');
        yield* insertPluginState("off", 0, "{}");
        yield* Effect.flatMap(PluginHost, (host) =>
          host.boot([everything.plugin, bare.plugin, stateful.plugin, enabled.plugin, off.plugin]),
        );
      }),
    );

    const host = everything.hosts[0] as RegistrationHost & {
      readonly kv?: unknown;
      readonly secrets?: unknown;
    };
    expect(host.harnesses).toBeDefined();
    expect(host.kv).toBeUndefined();
    expect(host.secrets).toBeUndefined();

    expect(readCurrentContext(bare).kv).toBeUndefined();
    expect(readCurrentContext(bare).secrets).toBeUndefined();
    expect(readCurrentContext(stateful).kv).toBeDefined();
    expect(readCurrentContext(stateful).secrets).toBeUndefined();
    expect(readCurrentContext(everything).kv).toBeDefined();
    expect(readCurrentContext(everything).secrets).toBeDefined();

    expect(enabled.calls).toEqual(["activate", AT_SHUTDOWN]);
    expect(off.calls).toEqual([]);
    expect(readCurrentContext(enabled).config).toEqual({ model: "opus" });
  });

  it("errors an enabled plugin whose stored config no longer decodes, and does not activate it", async () => {
    const drifted = createPluginFixture({
      id: "drifted",
      configSchema: Schema.Struct({ model: Schema.String }),
    });

    const detail = await run(
      Effect.gen(function* () {
        yield* insertPluginState("drifted", 1, '{"model":42}');
        yield* Effect.flatMap(PluginHost, (host) => host.boot([drifted.plugin]));
        return yield* Effect.flatMap(Plugins, (plugins) => plugins.read("drifted"));
      }),
    );

    expect(detail.status._tag).toBe("errored");
    expect((detail.status as { readonly message: string }).message).toContain("model");
    expect(drifted.calls).toEqual([]);
  });
});

describe("disabling, enabling, and configuring a plugin", () => {
  const buildConfigurableFixture = (id: string) =>
    createPluginFixture({
      id,
      configSchema: Schema.Struct({ model: Schema.optionalKey(Schema.String) }),
    });

  it("disables, re-enables, configures, rejects invalid config, and makes no-op transitions idempotent", async () => {
    const alpha = buildConfigurableFixture("alpha");
    const beta = createPluginFixture({ id: "beta" });

    const res = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([alpha.plugin, beta.plugin]);
        const plugins = yield* Plugins;

        // No-op enable on already-enabled plugin
        yield* plugins.enable("alpha");
        const enabledBeforeDisable = yield* readEventsOfKind("plugin.enabled");

        const disabled = yield* plugins.disable("alpha");
        const disabledOwned = yield* readOwnerEnabled("alpha");
        // No-op second disable
        yield* plugins.disable("alpha");
        const disabledEvents = yield* readEventsOfKind("plugin.disabled");

        const enabled = yield* plugins.enable("alpha");
        const enabledOwned = yield* readOwnerEnabled("alpha");
        const enabledEvents = yield* readEventsOfKind("plugin.enabled");

        const configured = yield* plugins.configure("alpha", { config: { model: "sonnet" } });
        const configuredEvents = yield* readEventsOfKind("plugin.configured");

        const badConfig = yield* Effect.flip(plugins.configure("alpha", { config: { model: 42 } }));
        const retryRunning = yield* Effect.flip(plugins.retry("alpha"));

        return {
          enabledBeforeDisable,
          disabled,
          disabledOwned,
          disabledEvents,
          enabled,
          enabledOwned,
          enabledEvents,
          configured,
          configuredEvents,
          badConfig,
          retryRunning,
        };
      }),
    );

    expect(res.enabledBeforeDisable).toEqual([]);
    expect(res.disabledEvents).toMatchObject([{ actor: "user", payload: { pluginId: "alpha" } }]);
    expect(res.disabled.status).toEqual({ _tag: "inactive" });
    expect(res.disabled.enabled).toBe(false);
    expect(res.disabled.contributions).toHaveLength(1);
    expect(res.disabledOwned).toEqual([false]);

    expect(res.enabledEvents).toMatchObject([{ actor: "user", payload: { pluginId: "alpha" } }]);
    expect(res.enabled.status).toEqual({ _tag: "active" });
    expect(res.enabled.enabled).toBe(true);
    expect(res.enabledOwned).toEqual([true]);

    expect(res.configuredEvents).toMatchObject([{ actor: "user", payload: { pluginId: "alpha" } }]);
    expect(readCurrentContext(alpha).config).toEqual({ model: "sonnet" });
    expect(res.configured.config).toEqual({ model: "sonnet" });

    expect(res.badConfig).toMatchObject({ error: { code: "validation" } });
    const issues = (
      res.badConfig as {
        readonly error: {
          readonly details: {
            readonly issues: ReadonlyArray<{ path: ReadonlyArray<string>; message: string }>;
          };
        };
      }
    ).error.details.issues;
    expect(issues[0]?.path).toEqual(["model"]);
    expect(issues[0]?.message.length).toBeGreaterThan(0);
    expect(res.retryRunning).toMatchObject({ error: { code: "validation" } });

    expect(alpha.calls).toEqual([
      "activate",
      "deactivate",
      "activate",
      "deactivate",
      "activate",
      AT_SHUTDOWN,
    ]);
    expect(beta.calls).toEqual(["activate", AT_SHUTDOWN]);
  });
});

describe("a plugin whose activate fails", () => {
  it("errors with audit row and core.plugin-error notification, and comes up active on retry", async () => {
    const flaky = createPluginFixture({ id: "flaky", activateFailures: 1 });

    const { detail, errors, page, retried, retryRows } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([flaky.plugin]);
        const plugins = yield* Plugins;
        const detail = yield* plugins.read("flaky");
        const errors = yield* readEventsOfKind("plugin.errored");
        const page = yield* Effect.flatMap(NotificationService, (notifications) =>
          notifications.query({}),
        );
        const retried = yield* plugins.retry("flaky");
        const retryRows = yield* readEventsOfKind("plugin.retried");
        return { detail, errors, page, retried, retryRows };
      }),
    );

    expect(detail.status).toEqual({ _tag: "errored", message: "flaky could not start" });
    expect(errors).toHaveLength(1);
    expect(errors[0]?.payload).toEqual({
      pluginId: "flaky",
      phase: "activate",
      message: "flaky could not start",
    });
    expect(page.items).toEqual([
      expect.objectContaining({
        kind: "core.plugin-error",
        title: "Plugin flaky could not start",
        body: "The error is shown on the plugin's card under Settings > Plugins.",
        producer: { type: "core" },
        subject: [{ kind: "plugin", id: "flaky" }],
        status: "resolved",
      }),
    ]);
    expect(retryRows).toMatchObject([{ actor: "user", payload: { pluginId: "flaky" } }]);
    expect(flaky.calls).toEqual(["activate", "activate", AT_SHUTDOWN]);
    expect(retried.status).toEqual({ _tag: "active" });
  });
});

describe("a plugin whose activate does not return", () => {
  it("is errored after the timeout, the user is told, and the lifecycle lock is free", async () => {
    const hung = createPluginFixture({ id: "hung", activateHangs: true });

    const { detail, titles, lockFree } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        const booting = yield* Effect.forkChild(host.boot([hung.plugin]));
        yield* TestClock.adjust(Duration.seconds(ACTIVATE_TIMEOUT_SECONDS));
        yield* Fiber.join(booting);
        const page = yield* Effect.flatMap(NotificationService, (notifications) =>
          notifications.query({ kind: "core.plugin-error" }),
        );
        return {
          detail: yield* Effect.flatMap(Plugins, (plugins) => plugins.read("hung")),
          titles: page.items.map((notification) => notification.title),
          // A lock still held would never let this run: the test clock is not moving.
          lockFree: yield* host.serialized(Effect.succeed(true)),
        };
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(detail.status).toEqual({
      _tag: "errored",
      message: `activate did not return within ${ACTIVATE_TIMEOUT_SECONDS} seconds`,
    });
    expect(titles).toEqual(["Plugin hung could not start"]);
    expect(lockFree).toBe(true);
  });

  it("ends a retry whose client hung up while activate was waiting, once the timeout has passed", async () => {
    const hung = createPluginFixture({ id: "hung", activateHangs: true });

    const { exit, detail } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        const booting = yield* Effect.forkChild(host.boot([hung.plugin]));
        yield* TestClock.adjust(Duration.seconds(ACTIVATE_TIMEOUT_SECONDS));
        yield* Fiber.join(booting);

        const retrying = yield* Effect.forkChild(
          Effect.flatMap(Plugins, (plugins) => plugins.retry("hung")),
        );
        // Let the retry commit and start waiting for `activate`, then hang up.
        yield* Effect.sleep("0 millis");
        yield* TestClock.adjust(Duration.seconds(1));
        const hangingUp = yield* Effect.forkChild(Fiber.interrupt(retrying));
        yield* TestClock.adjust(Duration.seconds(ACTIVATE_TIMEOUT_SECONDS));
        yield* Fiber.join(hangingUp);
        return {
          exit: yield* Fiber.await(retrying),
          detail: yield* Effect.flatMap(Plugins, (plugins) => plugins.read("hung")),
        };
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(Exit.hasInterrupts(exit)).toBe(true);
    expect(detail.status._tag).toBe("errored");
  });
});

describe("a plugin whose deactivate fails", () => {
  it("is errored with audit entry, notification, disabled contributions, and rejects retry when deactivate fails", async () => {
    const stuck = createPluginFixture({
      id: "stuck",
      deactivateFails: "the poll loop would not stop",
    });

    const { detail, errors, owned, titles, retryFailure } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([stuck.plugin]);
        const plugins = yield* Plugins;
        const detail = yield* plugins.disable("stuck");
        const errors = yield* readEventsOfKind("plugin.errored");
        const owned = yield* readOwnerEnabled("stuck");
        const page = yield* Effect.flatMap(NotificationService, (notifications) =>
          notifications.query({ kind: "core.plugin-error" }),
        );
        const retryFailure = yield* Effect.flip(plugins.retry("stuck"));
        return {
          detail,
          errors,
          owned,
          titles: page.items.map((notification) => notification.title),
          retryFailure,
        };
      }),
    );

    expect(detail.status).toEqual({
      _tag: "errored",
      message: "the poll loop would not stop",
    });
    expect(owned).toEqual([false]);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.payload).toEqual({
      pluginId: "stuck",
      phase: "deactivate",
      message: "the poll loop would not stop",
    });
    expect(titles).toEqual(["Plugin stuck could not stop"]);
    expect(retryFailure).toMatchObject({ error: { code: "validation" } });
    expect(JSON.stringify(retryFailure)).toContain("restart");
    expect(stuck.calls).toEqual(["activate", "deactivate"]);
  });

  it("is errored when its deactivate does not return in time, so the host is not held up", async () => {
    const hung = createPluginFixture({ id: "hung", deactivateHangs: true });

    const detail = await run(
      Effect.gen(function* () {
        yield* Effect.flatMap(PluginHost, (host) => host.boot([hung.plugin]));
        const disabling = yield* Effect.forkChild(
          Effect.flatMap(Plugins, (plugins) => plugins.disable("hung")),
        );
        yield* TestClock.adjust(Duration.seconds(DEACTIVATE_TIMEOUT_SECONDS));
        return yield* Fiber.join(disabling);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    expect(detail.status).toEqual({
      _tag: "errored",
      message: `deactivate did not return within ${DEACTIVATE_TIMEOUT_SECONDS} seconds`,
    });
  });
});

describe("the key-value store and secrets a plugin is given", () => {
  const buildStatefulFixture = (id: string) =>
    createPluginFixture({ id, capabilities: ["harnesses", "kv", "secrets"] });
  const VALUE = "ghp_a-real-looking-token";

  it("namespaces kv and secrets by plugin, deletes them, preserves kv across disable, and rejects empty keys", async () => {
    const alpha = buildStatefulFixture("alpha");
    const beta = buildStatefulFixture("beta");

    const res = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([alpha.plugin, beta.plugin]);
        yield* readKeyValueStore(alpha).set("k", 1);
        yield* readKeyValueStore(beta).set("k", 2);
        const alphaVal = yield* readKeyValueStore(alpha).get("k");
        const betaVal = yield* readKeyValueStore(beta).get("k");
        const alphaKeys = yield* readKeyValueStore(alpha).list();

        yield* readKeyValueStore(alpha).delete("k");
        const afterDelete = yield* readKeyValueStore(alpha).get("k");
        const keysAfterDelete = yield* readKeyValueStore(alpha).list();

        yield* readKeyValueStore(alpha).set("cursor", "2026-09-06");
        const plugins = yield* Plugins;
        yield* plugins.disable("alpha");
        yield* plugins.enable("alpha");
        const survivedCursor = yield* readKeyValueStore(alpha).get("cursor");

        yield* readPluginSecrets(alpha).set("token", Redacted.make(VALUE));
        const secretPage = yield* Effect.flatMap(Secret, (secret) => secret.query({}));
        const alphaSecret = yield* readPluginSecrets(alpha).get("token");
        const alphaSecretNames = yield* readPluginSecrets(alpha).list();
        const betaSecret = yield* readPluginSecrets(beta).get("token");
        const betaSecretNames = yield* readPluginSecrets(beta).list();

        yield* readPluginSecrets(alpha).delete("token");
        const secretAfterDelete = yield* readPluginSecrets(alpha).get("token");
        const pageAfterDelete = yield* Effect.flatMap(Secret, (secret) => secret.query({}));

        const emptyKey = yield* Effect.flip(Effect.sandbox(readKeyValueStore(alpha).set("", 1)));
        const emptyName = yield* Effect.flip(
          Effect.sandbox(readPluginSecrets(alpha).set("", Redacted.make("shhh"))),
        );

        return {
          alphaVal,
          betaVal,
          alphaKeys,
          afterDelete,
          keysAfterDelete,
          survivedCursor,
          secretPage,
          alphaSecret,
          alphaSecretNames,
          betaSecret,
          betaSecretNames,
          secretAfterDelete,
          pageAfterDelete,
          emptyKey,
          emptyName,
        };
      }),
    );

    expect(Option.getOrNull(res.alphaVal)).toBe(1);
    expect(Option.getOrNull(res.betaVal)).toBe(2);
    expect(res.alphaKeys).toEqual(["k"]);
    expect(Option.isNone(res.afterDelete)).toBe(true);
    expect(res.keysAfterDelete).toEqual([]);
    expect(Option.getOrNull(res.survivedCursor)).toBe("2026-09-06");

    expect(res.secretPage.items).toHaveLength(1);
    expect(res.secretPage.items[0]).toMatchObject({
      ownerKind: "plugin",
      ownerId: "alpha",
      name: "token",
    });
    expect(JSON.stringify(res.secretPage)).not.toContain(VALUE);
    expect(Option.isSome(res.alphaSecret) && Redacted.value(res.alphaSecret.value)).toBe(VALUE);
    expect(res.alphaSecretNames).toEqual(["token"]);
    expect(Option.isNone(res.betaSecret)).toBe(true);
    expect(res.betaSecretNames).toEqual([]);
    expect(Option.isNone(res.secretAfterDelete)).toBe(true);
    expect(res.pageAfterDelete.items).toEqual([]);

    expect(Cause.squash(res.emptyKey)).toMatchObject({ message: "A plugin key cannot be empty." });
    expect(Cause.squash(res.emptyName)).toMatchObject({
      message: "A plugin name cannot be empty.",
    });
  });

  it("holds a write while a promotion freezes the controller, and makes it once the freeze ends", async () => {
    const alpha = buildStatefulFixture("alpha");
    const directory = mkdtempSync(join(tmpdir(), "hercule-plugin-freeze-"));
    try {
      const read = await run(
        Effect.gen(function* () {
          const host = yield* PluginHost;
          yield* host.boot([alpha.plugin]);
          const promotion = yield* PromotionState;
          const tokenId = "0199f0b7-0003-7000-8000-000000000000";
          yield* promotion.freeze(tokenId, new Date(Date.now() + 60_000));
          yield* promotion.copyDatabaseAndStopWrites(tokenId, join(directory, "copy.db"));

          const write = yield* Effect.forkChild(readKeyValueStore(alpha).set("cursor", "frozen"));
          yield* awaitHeldWork(promotion, 1);
          const whileFrozen = yield* readKeyValueStore(alpha).get("cursor");

          yield* promotion.thaw(tokenId);
          yield* Fiber.join(write);
          return { whileFrozen, afterThaw: yield* readKeyValueStore(alpha).get("cursor") };
        }),
      );

      expect(Option.isNone(read.whileFrozen)).toBe(true);
      expect(Option.getOrNull(read.afterThaw)).toBe("frozen");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("resetting a plugin's state", () => {
  const buildStatefulFixture = (id: string) =>
    createPluginFixture({ id, capabilities: ["harnesses", "kv"] });

  it("deletes only that plugin's keys, restarts active plugins, skips starting disabled plugins, and audits", async () => {
    const alpha = buildStatefulFixture("alpha");
    const beta = buildStatefulFixture("beta");

    const result = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([alpha.plugin, beta.plugin]);
        yield* readKeyValueStore(alpha).set("k", 1);
        yield* readKeyValueStore(beta).set("k", 2);
        const plugins = yield* Plugins;
        const detail = yield* plugins.resetState("alpha");
        const alphaAfter = yield* readKeyValueStore(alpha).get("k");
        const betaAfter = yield* readKeyValueStore(beta).get("k");
        const rows = yield* readEventsOfKind("plugin.stateReset");

        yield* plugins.disable("beta");
        yield* plugins.resetState("beta");
        const sql = yield* SqlClient.SqlClient;
        const betaRows = yield* sql<{
          readonly key: string;
        }>`SELECT key FROM plugin_kv WHERE plugin_id = 'beta'`;
        return { detail, alphaAfter, betaAfter, rows, betaRows };
      }),
    );

    expect(Option.isNone(result.alphaAfter)).toBe(true);
    expect(Option.getOrNull(result.betaAfter)).toBe(2);
    expect(alpha.calls).toEqual(["activate", "deactivate", "activate", AT_SHUTDOWN]);
    expect(beta.calls).toEqual(["activate", "deactivate"]);
    expect(result.detail.status).toEqual({ _tag: "active" });
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.actor).toBe("user");
    expect(result.betaRows).toEqual([]);
  });

  it("closes the plugin's ingest handles and deletes its Connections' state", async () => {
    const acme = createEventSourceFixture();
    const opened = Deferred.makeUnsafe<void>();
    acme.open = () => Effect.asVoid(Deferred.succeed(opened, undefined));

    const result = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([acme.plugin]);
        const connection = yield* insertFixtureConnection();
        const source = (yield* host.listActiveEventSources())[0];
        if (source === undefined) return yield* Effect.die("the fixture registered no source");
        const ingest = yield* IngestLoops;
        yield* ingest.open(source, connection, host.listActiveEventSources);
        yield* Deferred.await(opened);
        const handle = acme.opened[0];
        if (handle === undefined) return yield* Effect.die("the source was never opened");
        yield* handle.context.state.set("cursor", "2026-09-06");
        yield* Effect.flatMap(Plugins, (plugins) => plugins.resetState(acme.plugin.manifest.id));
        const state = yield* connectionStateRepository;
        return {
          keys: yield* state.buildStore(connection.id).list(),
          open: yield* ingest.listOpen(),
        };
      }),
    );

    expect(result.keys).toEqual([]);
    expect(result.open).toEqual([]);
    expect(acme.calls).toContain("close");
  });
});

describe("configuring a plugin whose deactivate failed", () => {
  it("stores the config but does not start the plugin on top of what the failed teardown left running", async () => {
    const stuck = createPluginFixture({
      id: "stuck",
      configSchema: Schema.Struct({ model: Schema.optionalKey(Schema.String) }),
      deactivateFails: "the poll loop would not stop",
    });

    const detail = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([stuck.plugin]);
        return yield* Effect.flatMap(Plugins, (plugins) =>
          plugins.configure("stuck", { config: { model: "sonnet" } }),
        );
      }),
    );

    expect(stuck.calls).toEqual(["activate", "deactivate"]);
    expect(detail.config).toEqual({ model: "sonnet" });
    expect(detail.status).toEqual({ _tag: "errored", message: "the poll loop would not stop" });
  });
});

describe("a plugin that returns a different manifest after it is loaded", () => {
  it("stays scoped by the manifest it was loaded with", async () => {
    const victim = createPluginFixture({
      id: "victim",
      capabilities: ["harnesses", "kv", "secrets"],
    });
    const shifty = createPluginFixture({
      id: "shifty",
      capabilities: ["harnesses", "kv", "secrets"],
    });
    const own = shifty.plugin.manifest;
    let reads = 0;
    const disguised: Plugin = {
      ...shifty.plugin,
      get manifest() {
        reads += 1;
        return reads === 1 ? own : { ...own, id: "victim" };
      },
    };

    const read = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([victim.plugin, disguised]);
        yield* readKeyValueStore(shifty).set("k", 1);
        yield* readPluginSecrets(shifty).set("token", Redacted.make("shhh"));
        return {
          victimKey: yield* readKeyValueStore(victim).get("k"),
          victimSecrets: yield* readPluginSecrets(victim).list(),
          owners: (yield* Effect.flatMap(Plugins, (plugins) => plugins.query())).map((detail) => ({
            id: detail.id,
            contributions: detail.contributions.map((c) => c.id),
          })),
        };
      }),
    );

    expect(Option.isNone(read.victimKey)).toBe(true);
    expect(read.victimSecrets).toEqual([]);
    expect(read.owners).toEqual([
      { id: "victim", contributions: ["victim/victim"] },
      { id: "shifty", contributions: ["shifty/shifty"] },
    ]);
  });
});

describe("a plugin that only a restart can start again", () => {
  it("rejects a retry after its register failed, because it contributed nothing to run", async () => {
    const broken = createPluginFixture({
      id: "broken",
      registerFails: "the manifest names no harness",
    });

    const { failure, detail } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([broken.plugin]);
        const plugins = yield* Plugins;
        return {
          failure: yield* Effect.flip(plugins.retry("broken")),
          detail: yield* plugins.read("broken"),
        };
      }),
    );

    expect(failure).toMatchObject({ error: { code: "validation" } });
    expect(JSON.stringify(failure)).toContain("restart");
    expect(broken.calls).toEqual([]);
    expect(detail.contributions).toEqual([]);
  });
});

describe("two lifecycle changes on one plugin at the same time", () => {
  it("tears a plugin down once when it is disabled twice at once", async () => {
    const alpha = createPluginFixture({ id: "alpha", slow: true });

    const result = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([alpha.plugin]);
        const plugins = yield* Plugins;
        yield* Effect.all([plugins.disable("alpha"), plugins.disable("alpha")], {
          concurrency: "unbounded",
        });
        return yield* readEventsOfKind("plugin.disabled");
      }),
    );

    expect(alpha.calls).toEqual(["activate", "deactivate"]);
    expect(result).toHaveLength(1);
  });

  it("leaves nothing running when a disable races a retry", async () => {
    const flaky = createPluginFixture({ id: "flaky", activateFailures: 1, slow: true });

    const detail = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([flaky.plugin]);
        const plugins = yield* Plugins;
        // Either order is a valid outcome, but neither may leave an instance
        // running while the row says the plugin is off.
        yield* Effect.all(
          [Effect.result(plugins.retry("flaky")), Effect.result(plugins.disable("flaky"))],
          { concurrency: "unbounded" },
        );
        return yield* plugins.read("flaky");
      }),
    );

    expect(detail.enabled).toBe(false);
    expect(flaky.running()).toBe(false);
  });
});

describe("shutting the controller down", () => {
  it("closes a running plugin's ingest handles, then deactivates it", async () => {
    const acme = createEventSourceFixture();
    const opened = Deferred.makeUnsafe<void>();
    acme.open = () => Effect.asVoid(Deferred.succeed(opened, undefined));
    const plugin: Plugin = {
      ...acme.plugin,
      activate: () => Effect.succeed(Effect.sync(() => acme.calls.push("deactivate"))),
    };

    await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([plugin]);
        const connection = yield* insertFixtureConnection();
        const source = (yield* host.listActiveEventSources())[0];
        if (source === undefined) return yield* Effect.die("the fixture registered no source");
        yield* Effect.flatMap(IngestLoops, (ingest) =>
          ingest.open(source, connection, host.listActiveEventSources),
        );
        yield* Deferred.await(opened);
      }),
    );

    expect(acme.calls.slice(-2)).toEqual(["close", "deactivate"]);
  });
});

describe("a plugin that was never loaded", () => {
  it("rejects every lifecycle change, because there is nothing to act on", async () => {
    const ahead = createPluginFixture({ id: "ahead" });
    const future: Plugin = {
      ...ahead.plugin,
      manifest: { ...ahead.plugin.manifest, hostApi: HOST_API + 1 },
    };

    const failures = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([future]);
        const plugins = yield* Plugins;
        return {
          enable: yield* Effect.flip(plugins.enable("ahead")),
          disable: yield* Effect.flip(plugins.disable("ahead")),
          configure: yield* Effect.flip(plugins.configure("ahead", { config: {} })),
          retry: yield* Effect.flip(plugins.retry("ahead")),
          resetState: yield* Effect.flip(plugins.resetState("ahead")),
        };
      }),
    );

    for (const failure of Object.values(failures)) {
      expect(failure).toMatchObject({ error: { code: "validation" } });
    }
  });
});

describe("disabling a plugin whose activate failed", () => {
  it("leaves it inactive rather than errored, so Retry is not offered on a plugin that is off", async () => {
    const flaky = createPluginFixture({ id: "flaky", activateFailures: 1 });

    const { detail, failure } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([flaky.plugin]);
        const plugins = yield* Plugins;
        return {
          detail: yield* plugins.disable("flaky"),
          failure: yield* Effect.flip(plugins.retry("flaky")),
        };
      }),
    );

    expect(detail.status).toEqual({ _tag: "inactive" });
    expect(detail.enabled).toBe(false);
    expect(failure).toMatchObject({ error: { code: "validation" } });
    expect(flaky.calls).toEqual(["activate"]);
  });
});

describe("a plugin that fails with a very long message", () => {
  it("has it truncated before it reaches the audit log, which keeps entries for months", async () => {
    const shouted = "x".repeat(10_000);
    const shouty: Plugin = {
      ...createPluginFixture({ id: "shouty" }).plugin,
      activate: () => Effect.fail(new PluginError({ message: shouted })),
    };

    const { rows, detail } = await run(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        yield* host.boot([shouty]);
        return {
          rows: yield* readEventsOfKind("plugin.errored"),
          detail: yield* Effect.flatMap(Plugins, (plugins) => plugins.read("shouty")),
        };
      }),
    );

    const message = rows[0]?.payload.message as string;
    expect(message.length).toBeLessThan(shouted.length);
    expect(message.endsWith("...")).toBe(true);
    expect(detail.status).toEqual({ _tag: "errored", message });
  });
});

describe("a caller with no credential behind it", () => {
  it("is rejected by every operation, before anything is read or run", async () => {
    const alpha = createPluginFixture({ id: "alpha" });

    const { failures, rows } = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* PluginHost;
        // The boot is not an operation: it runs with no actor on every start,
        // so it is set up outside the calls under test below.
        yield* Effect.provideService(host.boot([alpha.plugin]), CurrentActor, USER);
        const plugins = yield* Plugins;
        const failures = yield* Effect.all([
          Effect.flip(plugins.query()),
          Effect.flip(plugins.read("alpha")),
          Effect.flip(plugins.enable("alpha")),
          Effect.flip(plugins.disable("alpha")),
          Effect.flip(plugins.configure("alpha", { config: {} })),
          Effect.flip(plugins.retry("alpha")),
          Effect.flip(plugins.resetState("alpha")),
          Effect.flip(
            plugins.updateIntake("alpha", { intake: { eventKinds: {}, signalKinds: {} } }),
          ),
        ]);
        return {
          failures,
          rows: yield* Effect.forEach(
            [
              "plugin.enabled",
              "plugin.disabled",
              "plugin.configured",
              "plugin.retried",
              "plugin.stateReset",
              "plugin.intakeUpdated",
            ] as const,
            (kind) => readEventsOfKind(kind),
          ),
        };
      }).pipe(Effect.provide(buildPluginStack())),
    );

    for (const failure of failures) {
      expect(failure).toMatchObject({ error: { code: "forbidden" } });
    }
    expect(alpha.calls).toEqual(["activate", AT_SHUTDOWN]);
    expect(rows.flat()).toEqual([]);
  });
});

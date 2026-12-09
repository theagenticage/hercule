/**
 * Tests `connection.listChoices` on the real connection service, over a real
 * database, with a test connection type whose `listChoices` is a stub. The
 * stub records what the plugin was called with, so the tests check that the
 * core passes the connection's credentials and stored config through.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect, Layer, Schema } from "effect";
import * as SqlClient from "effect/sql/SqlClient";
import { PluginError, type ConfigChoice } from "@hercule/plugin-host";
import { CurrentActor, type Actor } from "../actor";
import { buildHomePaths, HerculeHome } from "../config";
import { withTransaction } from "../db";
import { TestDatabase } from "../db/testing";
import { AuditLogLayer } from "../events";
import { NotifierLayer } from "../notifications";
import { ServingPromotionStateLayer } from "../promotion/testing";
import { PluginIntake } from "../intake-settings";
import { masterKeyLayer, Secrets, SecretLayer, secretsLayer } from "../secrets";
import { ActivePlugins } from "./active-plugins";
import { PluginConfigs } from "./plugin-configs";
import { ConnectionObserver } from "./observer";
import { ConnectionEntityFacts } from "./entity-facts";
import { ConnectionReferences } from "./references";
import { ConnectionTypes, ConnectionTypesLayer, type RegisteredConnectionType } from "./runtime";
import { ConnectionService, ConnectionServiceLayer } from "./service";

const TYPE = "test/team-type";

const USER: Actor = {
  _tag: "user",
  userId: "0199e0e7-0000-7000-8000-000000000000",
  credential: { kind: "login", id: "0199e0e7-0001-7000-8000-000000000000", tokenHash: "x" },
};

let homes: Array<string> = [];

afterEach(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
  homes = [];
});

/** Whether the stack reports the test plugin as running. Each test sets it. */
let pluginIsActive = true;

const buildStack = () => {
  const home = mkdtempSync(join(tmpdir(), "hercule-list-choices-"));
  homes.push(home);
  return ConnectionServiceLayer.pipe(
    Layer.provide(Layer.succeed(ConnectionReferences)({ list: () => Effect.succeed([]) })),
    // This test builds no Tasks, so no fact follows a delete.
    Layer.provide(
      Layer.succeed(ConnectionEntityFacts)({ recordFactsOfDeletion: (_id, deletion) => deletion }),
    ),
    Layer.provide(
      Layer.succeed(ConnectionObserver)({
        connectionCreated: () => Effect.void,
        connectionDeleted: () => Effect.void,
      }),
    ),
    Layer.provide(
      Layer.succeed(ActivePlugins)({ isActive: () => Effect.sync(() => pluginIsActive) }),
    ),
    // Listing choices never reads Intake settings, so the stub has no methods.
    Layer.provide(Layer.mock(PluginIntake)({})),
    Layer.provideMerge(ConnectionTypesLayer),
    Layer.provideMerge(Layer.succeed(PluginConfigs)({ of: () => Effect.succeed({}) })),
    Layer.provideMerge(SecretLayer),
    Layer.provideMerge(secretsLayer.pipe(Layer.provide(masterKeyLayer("file")))),
    Layer.provideMerge(NotifierLayer),
    Layer.provideMerge(AuditLogLayer),
    Layer.provideMerge(ServingPromotionStateLayer),
    Layer.provideMerge(TestDatabase),
    Layer.provideMerge(Layer.succeed(HerculeHome, buildHomePaths(home, join(home, "data")))),
  );
};

interface Call {
  readonly field: string;
  readonly credentials: Record<string, string>;
  readonly config: unknown;
}

/**
 * Builds a connection type with a `team` field that loads choices and a
 * `note` field that does not. Its `listChoices` records each call and answers
 * with `answer`.
 */
const buildType = (
  calls: Array<Call>,
  answer: () => Effect.Effect<ReadonlyArray<ConfigChoice>, PluginError>,
): RegisteredConnectionType => ({
  pluginId: "test",
  contribution: {
    type: TYPE,
    displayName: "Team type",
    setup: [{ kind: "credentials", fields: [{ name: "token", label: "Token" }] }],
    configSchema: Schema.Struct({
      team: Schema.optionalKey(Schema.String.annotate({ choices: true })),
      note: Schema.optionalKey(Schema.String),
    }),
    validate: () => Effect.succeed({ displayName: "octocat", accountId: "583231" }),
    listChoices: (field, connection) => {
      calls.push({ field, ...connection });
      return answer();
    },
  },
  feeds: {},
});

/** Registers the type, creates a connection of it, and runs `use` on its id. */
const runWithConnection = <A, E>(
  type: RegisteredConnectionType,
  use: (id: string) => Effect.Effect<A, E, ConnectionService | Secrets | SqlClient.SqlClient>,
): Promise<A> =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* Effect.flatMap(ConnectionTypes, (registry) => registry.replace([type]));
      const connections = yield* ConnectionService;
      const { id } = yield* connections.create({
        type: TYPE,
        config: { team: "backend" },
        credentials: { token: "secret-token" },
      });
      return yield* use(id);
    }).pipe(Effect.provideService(CurrentActor, USER), Effect.provide(buildStack())),
  );

/** Returns the message of a refusal, which the service's errors carry under `error`. */
const readMessage = (failure: unknown): string =>
  (failure as { error: { message: string } }).error.message;

/** Runs a call that must fail, and returns its failure. */
const readFailure = <A, E>(effect: Effect.Effect<A, E, ConnectionService | Secrets>) =>
  Effect.flip(effect);

/** Calls `connection.listChoices` for the `team` field of a connection. */
const listTeamChoices = (id: string) =>
  Effect.flatMap(ConnectionService, (connections) =>
    connections.listChoices({ id, field: "team" }),
  );

describe("connection.listChoices", () => {
  it("passes credentials and config to the plugin, filters empty/duplicate values, and enforces the 1,000-choice cap", async () => {
    pluginIsActive = true;
    const calls: Array<Call> = [];
    const type = buildType(calls, () =>
      Effect.succeed([
        { value: "", label: "Nobody" },
        { value: "backend", label: "Backend" },
        { value: "web", label: "Web" },
        { value: "backend", label: "Backend, again" },
      ]),
    );

    const answer = await runWithConnection(type, listTeamChoices);
    expect(answer).toEqual({
      choices: [
        { value: "backend", label: "Backend" },
        { value: "web", label: "Web" },
      ],
    });
    expect(calls).toEqual([
      { field: "team", credentials: { token: "secret-token" }, config: { team: "backend" } },
    ]);

    const buildCount = (count: number) =>
      buildType([], () =>
        Effect.succeed(
          Array.from({ length: count }, (_, index) => ({
            value: String(index),
            label: `Team ${String(index)}`,
          })),
        ),
      );
    expect((await runWithConnection(buildCount(1000), listTeamChoices)).choices).toHaveLength(1000);
    const overCap = await runWithConnection(buildCount(1001), (id) =>
      readFailure(listTeamChoices(id)),
    );
    expect(overCap).toMatchObject({ error: { code: "invalid_state" } });
    expect(readMessage(overCap)).toContain("1001");
  });

  it("refuses unknown connections, unmarked/unknown fields, inactive plugins, and missing credentials without calling the plugin", async () => {
    pluginIsActive = true;
    const calls: Array<Call> = [];
    const type = buildType(calls, () => Effect.succeed([]));

    const notFound = await runWithConnection(type, () =>
      readFailure(
        Effect.flatMap(ConnectionService, (connections) =>
          connections.listChoices({ id: "0199e0e7-0002-7000-8000-000000000000", field: "team" }),
        ),
      ),
    );
    expect(notFound).toMatchObject({ error: { code: "not_found" } });

    for (const [label, field] of [
      ["a field without the choices mark", "note"],
      ["a field the config schema does not have", "nothing"],
    ] as const) {
      const failure = await runWithConnection(type, (id) =>
        readFailure(
          Effect.flatMap(ConnectionService, (connections) =>
            connections.listChoices({ id, field }),
          ),
        ),
      );
      expect(failure, label).toMatchObject({ error: { code: "validation" } });
    }

    pluginIsActive = false;
    const inactive = await runWithConnection(type, (id) => readFailure(listTeamChoices(id)));
    expect(inactive).toMatchObject({ error: { code: "invalid_state" } });
    expect(readMessage(inactive)).toContain("not running (disabled, or failed to start)");
    expect(readMessage(inactive)).toContain("Settings");

    pluginIsActive = true;
    const noCreds = await runWithConnection(type, (id) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const secrets = yield* Secrets;
        yield* withTransaction(sql, secrets.delete({ kind: "connection", id }, "token"));
        return yield* readFailure(listTeamChoices(id));
      }),
    );
    expect(noCreds).toMatchObject({ error: { code: "invalid_state" } });
    expect(readMessage(noCreds)).toContain("holds no credentials");
    expect(calls).toEqual([]);
  });

  it("maps plugin errors, defects, throws, and malformed choice shapes to invalid_state", async () => {
    pluginIsActive = true;
    const pluginErr = await runWithConnection(
      buildType([], () =>
        Effect.fail(
          new PluginError({ message: "Sentry refused the token; reconnect the Connection" }),
        ),
      ),
      (id) => readFailure(listTeamChoices(id)),
    );
    expect(pluginErr).toMatchObject({
      error: {
        code: "invalid_state",
        message: "Sentry refused the token; reconnect the Connection",
      },
    });

    const defect = await runWithConnection(
      buildType([], () => Effect.die(new Error("cannot read property of undefined"))),
      (id) => readFailure(listTeamChoices(id)),
    );
    expect(defect).toMatchObject({
      error: { code: "invalid_state", message: "cannot read property of undefined" },
    });

    const base = buildType([], () => Effect.succeed([]));
    const throwing: RegisteredConnectionType = {
      ...base,
      contribution: {
        ...base.contribution,
        listChoices: () => {
          throw new Error("listChoices is not implemented");
        },
      },
    };
    expect(
      await runWithConnection(throwing, (id) => readFailure(listTeamChoices(id))),
    ).toMatchObject({
      error: { code: "invalid_state", message: "listChoices is not implemented" },
    });

    const badShape = await runWithConnection(
      buildType([], () =>
        Effect.succeed([{ value: 7, label: "Backend" }] as unknown as ReadonlyArray<ConfigChoice>),
      ),
      (id) => readFailure(listTeamChoices(id)),
    );
    expect(badShape).toMatchObject({ error: { code: "invalid_state" } });
    expect(readMessage(badShape)).toContain("wrong shape");
  });
});

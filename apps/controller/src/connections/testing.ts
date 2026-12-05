/**
 * Test helpers shared by the connection tests that run the controller over
 * HTTP or call the service directly: the connection record the API returns,
 * and the test plugins that contribute connection types.
 */
import { expect } from "vitest";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type {
  ActivationContext,
  ConnectionsRuntime,
  ExternalAccount,
  Plugin,
} from "@hercule/plugin-host";
import { buildHomePaths, HerculeHome } from "../config";
import { EntityObservationsLayer, IngestExecutorLayer, OpenSignalsLayer } from "../daemon/ingest";
import { TestDatabase } from "../db/testing";
import { AuditLogLayer, PlatformEventsLayer } from "../events";
import { get } from "../http/testing";
import { NotifierLayer } from "../notifications";
import { PluginConfigsLayer, PluginHostLayer } from "../plugins";
import { ServingPromotionStateLayer } from "../promotion/testing";
import { masterKeyLayer, SecretLayer, secretsLayer } from "../secrets";
import { ActivePlugins } from "./active-plugins";
import { ConnectionEntityFacts } from "./entity-facts";
import { ConnectionObserver } from "./observer";
import { ConnectionReferences } from "./references";
import { ConnectionTypesLayer } from "./runtime";
import { ConnectionServiceLayer } from "./service";

/** A connection as the API returns it. */
export interface ConnectionRecord {
  readonly id: string;
  readonly type: string;
  readonly label: string;
  readonly displayName: string;
  readonly status: string;
  readonly statusDetail?: string;
  readonly labels: ReadonlyArray<string>;
  readonly config: Record<string, unknown>;
  readonly feedIntervals: Readonly<Record<string, number>>;
  readonly credentials: ReadonlyArray<{ readonly name: string; readonly rotatedAt?: string }>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A plugin and the activation contexts the host passed to it. */
export interface TestPlugin {
  readonly plugin: Plugin;
  readonly contexts: Array<ActivationContext>;
}

/**
 * Builds the display name a test type's `validate` returns for a token: the
 * token reversed. The name still shows which token was checked, but it never
 * contains the token, so a test can search a whole response body for the
 * token and fail on any leak.
 */
export const buildAccountName = (token: string): string => `acct:${[...token].reverse().join("")}`;

/** The account id of every test token that names no account of its own. */
const DEFAULT_ACCOUNT_ID = "account-1";

/**
 * Builds the account a test type's `validate` returns for a token. The name
 * comes from `buildAccountName`. The id is the text after `@` in the token, or
 * `DEFAULT_ACCOUNT_ID` when the token has no `@`. So tokens without `@` all
 * belong to one account under different names, as after a rename, and a test
 * signs in to another account with a token such as `good-1@account-2`.
 */
export const buildAccount = (token: string): ExternalAccount => ({
  displayName: buildAccountName(token),
  accountId: token.split("@")[1] ?? DEFAULT_ACCOUNT_ID,
});

/** Builds a JSON response, as a provider's OAuth endpoints send. */
export const buildJsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Reads one connection through the API, and fails the test unless the request succeeds. */
export const readConnection = async (
  base: string,
  token: string,
  id: string,
): Promise<ConnectionRecord> => {
  const response = await get(base, `/api/v1/connections/${id}`, token);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as ConnectionRecord;
};

/** Lists the connections through the API, and fails the test unless the request succeeds. */
export const listConnections = async (
  base: string,
  token: string,
): Promise<ReadonlyArray<ConnectionRecord>> => {
  const response = await get(base, "/api/v1/connections", token);
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: ReadonlyArray<ConnectionRecord> }).items;
};

/**
 * Returns the `ConnectionsRuntime` the host passed to a plugin at its last
 * activation. Throws when the plugin was never activated, or was activated
 * without one.
 */
export const readConnectionsSurface = (stub: TestPlugin): ConnectionsRuntime => {
  const ctx = stub.contexts.at(-1);
  if (ctx === undefined) throw new Error("the plugin was never activated");
  if (ctx.connections === undefined) throw new Error("the plugin was given no connections surface");
  return ctx.connections;
};

/**
 * Builds the real connection service over the real repositories, a temporary
 * database file and a key file in `home`. The caller removes `home`. This
 * builds no other domain, so no record names a Connection and a delete
 * records no Task fact.
 */
export const buildConnectionServiceStack = (home: string) =>
  ConnectionServiceLayer.pipe(
    Layer.provide(Layer.succeed(ConnectionReferences)({ list: () => Effect.succeed([]) })),
    Layer.provide(
      Layer.succeed(ConnectionEntityFacts)({ recordFactsOfDeletion: (_id, deletion) => deletion }),
    ),
    Layer.provide(
      Layer.succeed(ConnectionObserver)({
        connectionCreated: () => Effect.void,
        connectionDeleted: () => Effect.void,
      }),
    ),
    // The test types are registered by hand and no plugin was booted for them,
    // so the plugin host would report every one as not running.
    Layer.provide(Layer.succeed(ActivePlugins)({ isActive: () => Effect.succeed(true) })),
    Layer.provideMerge(
      PluginHostLayer.pipe(
        Layer.provide([IngestExecutorLayer, OpenSignalsLayer, EntityObservationsLayer]),
      ),
    ),
    Layer.provideMerge(ConnectionTypesLayer),
    Layer.provideMerge(PluginConfigsLayer),
    Layer.provideMerge(SecretLayer),
    Layer.provideMerge(secretsLayer.pipe(Layer.provide(masterKeyLayer("file")))),
    Layer.provideMerge(NotifierLayer),
    Layer.provideMerge(AuditLogLayer),
    // The ingest records Task facts, which are Platform Events.
    Layer.provideMerge(PlatformEventsLayer),
    Layer.provideMerge(ServingPromotionStateLayer),
    Layer.provideMerge(TestDatabase),
    Layer.provideMerge(Layer.succeed(HerculeHome, buildHomePaths(home, join(home, "data")))),
  );
